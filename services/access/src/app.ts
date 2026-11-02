// Access layer HTTP API (contracts/v1/api.md: 接入, 控制台).
import { randomBytes, timingSafeEqual } from 'node:crypto'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { loadContracts } from '@precinct/cloister-contracts'
import { audit } from './audit.ts'
import type { Config } from './config.ts'
import { id, secret, seal, sha256, TokenSigner, unseal } from './crypto.ts'
import { type Db, type Queryable, tx } from './db.ts'
import type { EventHub } from './events.ts'
import { layers, putLayer, snapshot } from './policy.ts'
import { Wecom, WecomError } from './wecom.ts'

const ORG_TOKEN_TTL_S = 15 * 60
const OAUTH_STATE_TTL_S = 10 * 60
const DEFAULT_GRACE_DAYS = 7
const GATEWAY_TOKEN_TTL_S = 60 * 60

export class HttpError extends Error {
  status: number; code: string; extra: Record<string, unknown>
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) { super(message); this.status = status; this.code = code; this.extra = extra }
}

export interface AppDeps { cfg: Config; db: Db; events: EventHub; wecom?: Wecom }

export function buildApp({ cfg, db, events, wecom = new Wecom(cfg.wecom) }: AppDeps) {
  const app = Fastify({ logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false, bodyLimit: 1 << 20 })
  const contracts = loadContracts()
  const signer = new TokenSigner(cfg.signingKeyPem)

  const body = <T = any>(req: FastifyRequest, ref: string): T => {
    const r = contracts.validate(ref, req.body ?? {})
    if (!r.ok) throw new HttpError(400, 'invalid_request', `${ref}: ${r.errors.join('; ')}`)
    return req.body as T
  }

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra })
    if (err.validation || err.statusCode === 400 || err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') return reply.code(400).send({ error: 'invalid_request', message: err.message })
    if (err instanceof WecomError) return reply.code(401).send({ error: 'unauthorized', message: `WeCom login failed: ${err.message}` })
    app.log.error(err)
    return reply.code(500).send({ error: 'internal', message: 'internal error' })
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not_found', message: `no route ${req.method} ${req.url.split('?')[0]}` }))

  // ---------- helpers ----------
  const bearer = (req: FastifyRequest) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')

  async function orgAuth(req: FastifyRequest) {
    const claims = signer.verify(bearer(req))
    if (!claims || claims.org_id !== cfg.orgId) throw new HttpError(401, 'unauthorized', 'missing, invalid or expired org_token')
    const r = await db.query('SELECT d.state, u.org_user_id, u.department, u.display_name FROM devices d JOIN users u USING (org_user_id) WHERE d.device_id = $1', [claims.device_id])
    const row = r.rows[0]
    if (!row) throw new HttpError(401, 'unauthorized', 'unknown device')
    if (row.state === 'revoked' || row.state === 'rejected') throw new HttpError(401, 'revoked', `device ${row.state}`, { wipe: true })
    return { claims, user: row.org_user_id as string, department: row.department as string, device: claims.device_id }
  }

  function adminAuth(req: FastifyRequest) {
    const t = bearer(req)
    const a = Buffer.from(t), b = Buffer.from(cfg.adminToken)
    if (!t || a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, 'unauthorized', 'admin token required')
    return 'admin'
  }

  const deviceView = (d: any) => ({
    device_id: d.device_id, org_user_id: d.org_user_id, name: d.name, platform: d.platform, state: d.state,
    registered_at: new Date(d.registered_at).toISOString(), ...(d.approved_at ? { approved_at: new Date(d.approved_at).toISOString() } : {})
  })

  async function workspaceKey(q: Queryable, orgUserId: string, graceDays: number) {
    const r = await q.query('SELECT key_version, key_enc FROM workspace_keys WHERE org_user_id = $1 AND retired_at IS NULL ORDER BY key_version DESC LIMIT 1', [orgUserId])
    let row = r.rows[0]
    if (!row) {
      const enc = seal(cfg.kek, randomBytes(32))
      await q.query('INSERT INTO workspace_keys(org_user_id, key_version, key_enc) VALUES ($1, 1, $2) ON CONFLICT DO NOTHING', [orgUserId, enc])
      row = (await q.query('SELECT key_version, key_enc FROM workspace_keys WHERE org_user_id = $1 AND retired_at IS NULL ORDER BY key_version DESC LIMIT 1', [orgUserId])).rows[0]
    }
    return { key_version: row.key_version, alg: 'AES-256-GCM', key_b64: unseal(cfg.kek, row.key_enc).toString('base64'), not_after: new Date(Date.now() + graceDays * 86400e3).toISOString() }
  }

  /** Issues a new refresh token (and, once approved, an org_token and keys) for a device. */
  async function grant(deviceId: string, q: Queryable = db) {
    const r = await q.query('SELECT d.*, u.display_name, u.department FROM devices d JOIN users u USING (org_user_id) WHERE d.device_id = $1', [deviceId])
    const d = r.rows[0]
    const refresh = secret('rt')
    await q.query('INSERT INTO refresh_tokens(token_hash, device_id) VALUES ($1, $2)', [sha256(refresh), deviceId])
    const out: Record<string, unknown> = {
      org_id: cfg.orgId, org_user_id: d.org_user_id, display_name: d.display_name, ...(d.department ? { department: d.department } : {}),
      device_id: deviceId, device_state: d.state === 'approved' ? 'approved' : 'pending', refresh_token: refresh
    }
    if (d.state === 'approved') {
      const snap = await snapshot(q, cfg.orgId, { org_user_id: d.org_user_id, department: d.department })
      const version = snap.policy_version
      const grace = snap.rules?.workspaces?.local_org_workspace?.offline_grace_days ?? DEFAULT_GRACE_DAYS
      const now = Math.floor(Date.now() / 1000)
      out.org_token = signer.sign({ iss: 'cloister', sub: d.org_user_id, org_id: cfg.orgId, device_id: deviceId, policy_version: version, iat: now, exp: now + ORG_TOKEN_TTL_S, jti: id('jti') })
      out.expires_at = new Date((now + ORG_TOKEN_TTL_S) * 1000).toISOString()
      out.policy_version = version
      out.workspace_keys = [await workspaceKey(q, d.org_user_id, grace)]
    }
    return out
  }

  // ---------- health ----------
  app.get('/v1/health', async () => { await db.query('SELECT 1'); return { status: 'ok', version: '1.0.0' } })

  // ---------- WeCom round trip ----------
  app.get('/v1/access/wecom/authorize', async (req, reply) => {
    const q = req.query as Record<string, string>
    const redirect = q.redirect_uri
    if (!redirect || !cfg.clientRedirectAllow.test(redirect)) throw new HttpError(400, 'invalid_request', 'redirect_uri must be a loopback or alcove:// address')
    const mode = q.mode === 'web' ? 'web' : 'qr'
    const state = randomBytes(16).toString('hex')
    await db.query("DELETE FROM oauth_states WHERE created_at < now() - make_interval(secs => $1)", [OAUTH_STATE_TTL_S])
    await db.query('INSERT INTO oauth_states(state, client_redirect, client_state) VALUES ($1, $2, $3)', [state, redirect, q.state ?? ''])
    const callback = new URL('/v1/access/wecom/callback', cfg.publicUrl).toString()
    return reply.redirect(wecom.authorizeUrl(mode, callback, state), 302)
  })

  // WeCom redirects here (the app's trusted domain); we forward the code to the client's loopback/alcove:// address.
  app.get('/v1/access/wecom/callback', async (req, reply) => {
    const q = req.query as Record<string, string>
    const r = await db.query('DELETE FROM oauth_states WHERE state = $1 AND created_at > now() - make_interval(secs => $2) RETURNING client_redirect, client_state', [q.state ?? '', OAUTH_STATE_TTL_S])
    const row = r.rows[0]
    if (!row || !q.code) throw new HttpError(400, 'invalid_request', 'unknown or expired state, or missing code')
    const to = new URL(row.client_redirect)
    to.searchParams.set('code', q.code)
    to.searchParams.set('state', row.client_state)
    return reply.redirect(to.toString(), 302)
  })

  // ---------- join / refresh / leave ----------
  app.post('/v1/access/join', async req => {
    const b = body(req, 'api#/$defs/join_request')
    const member = await wecom.memberFromCode(b.code)
    const snap = await snapshot(db, cfg.orgId, { org_user_id: member.userid, department: member.department })
    const needApproval = snap.rules?.devices?.require_admin_approval !== false
    const maxDevices = snap.rules?.devices?.max_devices_per_user
    const deviceId = id('dev')
    // Registration and its first grant commit together, so a failed grant leaves no stranded device behind.
    const out = await tx(db, async c => {
      await c.query(`INSERT INTO users(org_user_id, display_name, department) VALUES ($1, $2, $3)
        ON CONFLICT (org_user_id) DO UPDATE SET display_name = EXCLUDED.display_name, department = EXCLUDED.department, updated_at = now()`, [member.userid, member.name, member.department])
      await c.query('SELECT 1 FROM users WHERE org_user_id = $1 FOR UPDATE', [member.userid])
      if (typeof maxDevices === 'number') {
        const n = Number((await c.query("SELECT count(*) AS n FROM devices WHERE org_user_id = $1 AND state IN ('pending', 'approved')", [member.userid])).rows[0].n)
        if (n >= maxDevices) return null
      }
      await c.query(`INSERT INTO devices(device_id, org_user_id, name, platform, client_version, state, approved_at, decided_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [deviceId, member.userid, b.device.name, b.device.platform, b.device.client_version ?? null,
        needApproval ? 'pending' : 'approved', needApproval ? null : new Date(), needApproval ? null : 'policy'])
      await audit(c, { origin: 'access', actor: member.userid, action: 'device.register', resource: `device:${deviceId}`, reason: needApproval ? 'pending admin approval' : 'auto-approved by policy' })
      return grant(deviceId, c)
    })
    if (!out) {
      // Written outside the transaction so the denial stays on record.
      await audit(db, { origin: 'access', actor: member.userid, action: 'device.register', resource: `user:${member.userid}`, result: 'denied', reason: `max_devices_per_user ${maxDevices}` })
      throw new HttpError(403, 'forbidden', `device limit reached (${maxDevices})`)
    }
    return out
  })

  app.post('/v1/access/refresh', async req => {
    const b = body(req, 'api#/$defs/refresh_request')
    // Consuming the old token and issuing the new grant commit together: if the grant fails, the old token still works.
    return tx(db, async c => {
      const r = await c.query('SELECT rt.device_id, rt.used_at, d.state FROM refresh_tokens rt JOIN devices d USING (device_id) WHERE rt.token_hash = $1 FOR UPDATE OF rt', [sha256(b.refresh_token)])
      const row = r.rows[0]
      if (!row) throw new HttpError(401, 'unauthorized', 'unknown refresh_token')
      if (row.state === 'revoked' || row.state === 'rejected') throw new HttpError(401, 'revoked', `device ${row.state}`, { wipe: true })
      if (row.state === 'pending') throw new HttpError(403, 'device_pending', 'waiting for admin approval')
      // Single use: the row lock makes concurrent refreshes with this token queue, and only the first finds it unused.
      if (row.used_at) throw new HttpError(401, 'unauthorized', 'refresh_token already used')
      await c.query('UPDATE refresh_tokens SET used_at = now() WHERE token_hash = $1', [sha256(b.refresh_token)])
      return grant(row.device_id, c)
    })
  })

  app.post('/v1/access/leave', async (req, reply) => {
    const a = await orgAuth(req)
    await tx(db, async c => {
      await c.query("UPDATE devices SET state = 'revoked', decided_by = $2 WHERE device_id = $1", [a.device, a.user])
      await audit(c, { origin: 'access', actor: a.user, action: 'org.leave', resource: `device:${a.device}` })
    })
    events.close(a.device)
    return reply.code(204).send()
  })

  app.get('/v1/access/devices/self', async req => {
    const a = await orgAuth(req)
    return deviceView((await db.query('SELECT * FROM devices WHERE device_id = $1', [a.device])).rows[0])
  })

  app.get('/v1/access/policy', async (req, reply) => {
    const a = await orgAuth(req)
    const snap = await snapshot(db, cfg.orgId, { org_user_id: a.user, department: a.department })
    reply.header('etag', `"${snap.policy_version}"`)
    if (req.headers['if-none-match'] === `"${snap.policy_version}"`) return reply.code(304).send()
    return snap
  })

  app.get('/v1/access/stream', async (req, reply) => {
    const a = await orgAuth(req)
    reply.hijack()
    await events.attach(a.device, reply.raw, Number(req.headers['last-event-id'] ?? 0) || 0)
  })

  // ---------- console (admin) ----------
  // ---------- local org-workspace execution: gateway_token, and the gateway policy Gatehouse calls ----------
  app.post('/v1/access/gateway-token', async req => {
    const a = await orgAuth(req)
    const b = body<{ workspace_id: string }>(req, 'api#/$defs/gateway_token_request')
    const ws = (await db.query('SELECT data_class FROM org_workspaces WHERE org_user_id = $1 AND workspace_id = $2', [a.user, b.workspace_id])).rows[0]
    if (!ws) throw new HttpError(404, 'not_found', `org workspace ${b.workspace_id} is not registered`)
    const snap = await snapshot(db, cfg.orgId, { org_user_id: a.user, department: a.department })
    const r = snap.rules ?? {}
    if (localDisabled(r)) {
      await audit(db, { origin: 'access', actor: a.user, action: 'gateway.token', resource: `workspace:${b.workspace_id}`, result: 'denied', reason: 'local execution disabled by policy', workspace_id: b.workspace_id, policy_version: snap.policy_version })
      throw new HttpError(403, 'forbidden', 'policy does not allow running org workspaces on devices')
    }
    const token = secret('gwt')
    const exp = new Date(Date.now() + GATEWAY_TOKEN_TTL_S * 1000)
    await db.query('INSERT INTO gateway_tokens(token_hash, org_user_id, device_id, workspace_id, data_class, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [sha256(token), a.user, a.device, b.workspace_id, ws.data_class, exp])
    // Expired tokens are of no use to anyone; drop them as new ones are issued.
    await db.query("DELETE FROM gateway_tokens WHERE expires_at < now() - interval '1 day'")
    return { gateway_token: token, expires_at: exp.toISOString(), ...(cfg.gatewayUrl ? { gateway_url: cfg.gatewayUrl } : {}), workspace_id: b.workspace_id, data_class: ws.data_class }
  })

  const localDisabled = (r: any) => r.executors?.local?.enabled === false || r.workspaces?.local_org_workspace?.enabled === false
  function gatewayAuth(req: FastifyRequest) {
    if (!cfg.gatewaySecret) throw new HttpError(503, 'unavailable', 'gateway policy is not configured (CLOISTER_GATEWAY_SECRET)')
    const t = bearer(req)
    const x = Buffer.from(t), y = Buffer.from(cfg.gatewaySecret)
    if (!t || x.length !== y.length || !timingSafeEqual(x, y)) throw new HttpError(401, 'unauthorized', 'gateway service secret required')
  }
  app.post('/v1/gateway/resolve', async req => {
    gatewayAuth(req)
    const b = body<{ token: string }>(req, 'gateway-context#/$defs/resolve_request')
    // The workspace's current class (it may have been raised since the token was issued), not the one at issue.
    const r = await db.query(`SELECT g.*, COALESCE(w.data_class, g.data_class) AS data_class, d.state AS device_state, u.department FROM gateway_tokens g
      JOIN devices d USING (device_id) JOIN users u ON u.org_user_id = g.org_user_id
      LEFT JOIN org_workspaces w ON w.org_user_id = g.org_user_id AND w.workspace_id = g.workspace_id WHERE g.token_hash = $1`, [sha256(b.token)])
    const t = r.rows[0]
    if (!t || new Date(t.expires_at).getTime() <= Date.now()) throw new HttpError(401, 'unauthorized', 'unknown or expired gateway_token')
    if (t.device_state !== 'approved') throw new HttpError(401, 'unauthorized', `device ${t.device_state}`)
    const snap = await snapshot(db, cfg.orgId, { org_user_id: t.org_user_id, department: t.department })
    const rules = snap.rules ?? {}
    // Policy changes apply to tokens already issued, not only to new ones.
    if (localDisabled(rules)) throw new HttpError(403, 'forbidden', 'policy does not allow running org workspaces on devices')
    return {
      tenant: cfg.orgId, user: t.org_user_id, ...(t.department ? { department: t.department } : {}), on_behalf_of: t.org_user_id,
      instance_id: t.device_id, workspace_id: t.workspace_id, data_class: t.data_class,
      allowed_groups: allowedGroups(rules, t.data_class),
      byo_api: { enabled: !!rules.byo_api?.enabled, ...(rules.byo_api?.max_data_class ? { max_class: rules.byo_api.max_data_class } : {}) },
      ...(rules.redaction ? { redaction: rules.redaction } : {}),
      policy_version: snap.policy_version, expires_at: new Date(t.expires_at).toISOString()
    }
  })
  /** models.allowed_groups narrowed by models.data_class_routing for the workspace's class (glob patterns, e.g. local-*). */
  function allowedGroups(rules: any, dataClass: string): string[] {
    const groups: string[] = rules.models?.allowed_groups ?? []
    const pats: string[] | undefined = rules.models?.data_class_routing?.[dataClass]
    if (!pats) return groups
    const res = pats.map(p => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'))
    return groups.filter(g => res.some(r => r.test(g)))
  }
  app.post('/v1/gateway/audit', async req => {
    gatewayAuth(req)
    const b = body<{ records: any[] }>(req, 'api#/$defs/audit_ingest')
    let n = 0
    for (const rec of b.records) {
      const ins = await db.query('INSERT INTO audit(id, ts, actor, action, record) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING', [rec.id, rec.ts, rec.actor, rec.action, rec])
      n += ins.rowCount ?? 0
    }
    return { accepted: n }
  })

  app.get('/v1/admin/devices', async req => {
    adminAuth(req)
    const q = req.query as Record<string, string>
    const r = q.state
      ? await db.query('SELECT * FROM devices WHERE state = $1 ORDER BY registered_at', [q.state])
      : await db.query('SELECT * FROM devices ORDER BY registered_at')
    return r.rows.map(deviceView)
  })

  app.post('/v1/admin/devices/:id/:action', async req => {
    const admin = adminAuth(req)
    const { id: deviceId, action } = req.params as { id: string; action: string }
    const next = ({ approve: 'approved', reject: 'rejected', revoke: 'revoked' } as Record<string, string>)[action]
    if (!next) throw new HttpError(400, 'invalid_request', 'action must be approve, reject or revoke')
    // State change, audit and events commit together: a failure rolls all back, success leaves a replayable wipe.
    const d = await tx(db, async c => {
      const r = await c.query(`UPDATE devices SET state = $2, decided_by = $3, approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END
        WHERE device_id = $1 AND (state = 'pending' OR ($2 = 'revoked' AND state = 'approved')) RETURNING *`, [deviceId, next, admin])
      const d = r.rows[0]
      if (!d) throw new HttpError(409, 'invalid_state', `device not found or cannot ${action} from its current state`)
      await audit(c, { origin: 'console', actor: admin, action: `device.${action}`, resource: `device:${deviceId}`, on_behalf_of: d.org_user_id })
      await events.publish(deviceId, { type: 'device.state', device_state: next }, c)
      // The hub ends the device's streams right after it has written the wipe frame.
      if (next === 'revoked') await events.publish(deviceId, { type: 'wipe' }, c)
      return d
    })
    return deviceView(d)
  })

  app.get('/v1/admin/audit', async req => {
    adminAuth(req)
    const q = req.query as Record<string, string>
    const where: string[] = []; const args: unknown[] = []
    if (q.actor) { args.push(q.actor); where.push(`actor = $${args.length}`) }
    if (q.action) { args.push(q.action); where.push(`action = $${args.length}`) }
    if (q.since) { args.push(q.since); where.push(`ts >= $${args.length}`) }
    args.push(Math.min(Number(q.limit ?? 200) || 200, 1000))
    const r = await db.query(`SELECT record FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT $${args.length}`, args)
    return r.rows.map(x => x.record)
  })

  app.get('/v1/admin/policy/layers', async req => {
    adminAuth(req)
    return (await layers(db)).map(l => ({ level: l.level, target: l.target, version: l.version, updated_at: l.updated_at, updated_by: l.updated_by, rules: l.rules }))
  })

  app.put('/v1/admin/policy/layers/:level/:target', async req => {
    const admin = adminAuth(req)
    const { level, target } = req.params as { level: string; target: string }
    const rules = (req.body as any)?.rules
    const probe = { level, target, version: 1, rules }
    const r = contracts.validate('policy#/$defs/layer', probe)
    if (!r.ok) throw new HttpError(400, 'invalid_request', `policy layer: ${r.errors.join('; ')}`)
    // The new rules, their audit record and the policy.updated events commit together (events go out on commit).
    const version = await tx(db, async c => {
      const served = (await layers(c)).find(l => l.level === 'edition')?.target
      if (level !== 'edition' || target !== served) throw new HttpError(400, 'invalid_request', `only the served edition layer (edition/${served}) can be changed before services/org lands (M5)`)
      const v = await putLayer(c, level, target, rules, admin)
      await audit(c, { origin: 'policy', actor: admin, action: 'policy.update', resource: `policy:${level}:${target}`, policy_version: v })
      await events.publishAll({ type: 'policy.updated', policy_version: v }, c)
      return v
    })
    return { policy_version: version }
  })

  return app
}

export type App = ReturnType<typeof buildApp>
export type { FastifyReply }
