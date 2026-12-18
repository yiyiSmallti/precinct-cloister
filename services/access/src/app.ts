import { boardPath, loginRefusalPath } from './web-return.ts'
// Access layer HTTP API (contracts/v1/api.md: 接入, 控制台).
import { createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { API_VERSION, loadContracts } from '@precinct/cloister-contracts'
import { notifyPendingDevice } from './admin-notify.ts'
import { audit } from './audit.ts'
import type { Config } from './config.ts'
import { id, rawPublicKey, secret, seal, sha256, TokenSigner, unseal, verifyRunnerToken } from './crypto.ts'
import { type Db, type Queryable, tx } from './db.ts'
import { approvedMember, decideMemberRequest, getGiteaMemberReview, listMemberRequests, setGiteaMemberReview, webAdmissionDecisionAllows } from './member-admission.ts'
import { resolveWecomMember, wecomBindReturnPath } from './wecom-binding.ts'
import { registerDirectory } from './directory.ts'
import { type Forge, forgeCredential, forgetForgeGrant, queueProvision, requestForgeAccount, revokeForgeTokens, runProvisionJobs } from './forge.ts'
import { registerForgeBinding } from './forge-bind.ts'
import { syncRepoGrants } from './forge-grants.ts'
import { HttpError } from './http-error.ts'
import { createInvite, INVITE_REFUSED, inviteView, joinLink, lockInviteIdentity, normalizeInvite, revokeInvite, type InviteRequest } from './invites.ts'
import type { EventHub } from './events.ts'
import { layers, putLayer, snapshot } from './policy.ts'
import { effectiveOrgRole, effectivePermissions, isOrgRole, normalizeDepartmentList, normalizePermissions } from './roles.ts'
import { Wecom, WecomError } from './wecom.ts'

const ORG_TOKEN_TTL_S = 15 * 60
const OAUTH_STATE_TTL_S = 10 * 60
const DEFAULT_GRACE_DAYS = 7
const GATEWAY_TOKEN_TTL_S = 60 * 60
/** The class of an organisation member's bot conversation at the gateway: internal (it is the member's work talk). */
const BOT_DATA_CLASS = 'internal'
/** A web sign-in ticket only carries the browser from access to the board, right away. */
const WEB_TICKET_TTL_S = 60
/** An enrollment code (API 1.15.0) carries one Alcove device of the member in, within ten minutes. */
const ENROLLMENT_TTL_S = 10 * 60
/** How often access works off Gitea provision jobs and deletes revoked devices' Gitea tokens. */
/** How often the Gitea sweep runs (accounts, tokens, repository grants); CLOISTER_FORGE_SWEEP_MS for tests. */
const FORGE_SWEEP_MS = Number(process.env.CLOISTER_FORGE_SWEEP_MS) > 0 ? Number(process.env.CLOISTER_FORGE_SWEEP_MS) : 60_000
const ENROLLMENT_REFUSED = 'the enrollment code is not valid: it may be mistyped, used, expired, or for another Alcove device; ask your other device for a new one'

/** The states of inviteView as SQL, so a listing filters before its limit (the newest rows may all be used). */
const INVITE_STATE_SQL: Record<string, string> = {
  open: 'used_at IS NULL AND revoked_at IS NULL AND expires_at > now()',
  used: 'used_at IS NOT NULL',
  revoked: 'used_at IS NULL AND revoked_at IS NOT NULL',
  expired: 'used_at IS NULL AND revoked_at IS NULL AND expires_at <= now()'
}
/** Thrown inside the join transaction so that a refused join leaves nothing behind (an invite stays unused). */
class DeviceLimit extends Error { max: number; constructor(max: number) { super('device limit'); this.max = max } }
/** The health row standing in for a watchdog that has never sent a heartbeat. */
export const WATCHDOG_NOT_RUNNING = 'watchdog 未运行'
const NO_WECOM = 'WeCom sign-in is not set up for this organization; join with an invite code from your administrator'
const NO_WEB = 'web sign-in needs WeCom sign-in and CLOISTER_WEB_BOARD_URL'
/** X-Admin-Name: who at the console acts, for the audit record (letters, digits, space, . _ @ -; at most 64). */
const ADMIN_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._@-]{0,63}$/u
/**
 * A device that cannot use the organization any more: 401 revoked + wipe, as before (older clients know only that),
 * and device_state saying whether an administrator rejected it while it waited or revoked it later.
 */
const deviceGone = (state: string) => new HttpError(401, 'revoked', `device ${state}`, { wipe: true, device_state: state === 'rejected' ? 'rejected' : 'revoked' })
/** A page of the board to come back to after sign-in; anything else (another site, another service) is refused. */
export { boardPath } from './web-return.ts'

export { HttpError } from './http-error.ts'
export { normalizeInvite } from './invites.ts'

export interface AppDeps { cfg: Config; db: Db; events: EventHub; wecom?: Wecom }

export function buildApp({ cfg, db, events, wecom = cfg.wecom ? new Wecom(cfg.wecom) : undefined }: AppDeps) {
  const app = Fastify({ logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false, bodyLimit: 1 << 20 })
  const contracts = loadContracts()
  const signer = new TokenSigner(cfg.signingKeyPem)
  const claimKey = rawPublicKey(signer.publicKey)
  // The policy's ETag names the claim key too (API 1.12.0): a device that cached the policy before it carried
  // member_claim_keys, or before the signing key changed, gets the whole policy instead of a 304.
  const policyTag = (version: number) => `"${version}-k${sha256(claimKey).slice(0, 12)}"`
  /** Gitea for members (forge.ts), when configured. */
  const forge: Forge | undefined = cfg.forge && { db, cfg: cfg.forge, kek: cfg.kek, events, log: err => app.log.warn(err, 'Gitea step failed; will retry') }
  /** Due account jobs and the Gitea tokens of devices gone: every minute, and at once after a device or member goes. */
  let sweeping = false
  const forgeSweep = async () => {
    if (!forge || sweeping) return
    sweeping = true
    try { await runProvisionJobs(forge); await revokeForgeTokens(forge); await syncRepoGrants(forge) } catch (err) { forge.log?.(err) } finally { sweeping = false }
  }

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
    if (row.state === 'revoked' || row.state === 'rejected') throw deviceGone(row.state)
    return { claims, user: row.org_user_id as string, department: row.department as string, device: claims.device_id }
  }

  function adminAuth(req: FastifyRequest) {
    const t = bearer(req)
    const a = Buffer.from(t), b = Buffer.from(cfg.adminToken)
    if (!t || a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, 'unauthorized', 'admin token required')
    // The admin token is shared; the console may say which administrator acts (X-Admin-Name, percent-encoded when it
    // is not ASCII), so the audit record reads admin:<name>. Without it the actor stays `admin`.
    const raw = req.headers['x-admin-name']
    if (raw === undefined || raw === '') return 'admin'
    const value = Array.isArray(raw) ? raw.join(',') : raw
    let name = ''
    // Header bytes beyond ASCII would arrive as Latin-1 mojibake: a name in another script comes percent-encoded.
    if (/^[\x20-\x7e]+$/.test(value)) try { name = decodeURIComponent(value).trim() } catch { name = '' }
    if (!ADMIN_NAME_RE.test(name)) throw new HttpError(400, 'invalid_request', 'X-Admin-Name: 1 to 64 letters, digits, spaces or . _ @ - (percent-encoded UTF-8 when not ASCII)')
    return `admin:${name}`
  }

  /** A device as api#/$defs/device; display_name is its member's, when the row was read joined with users. */
  const deviceView = (d: any) => ({
    device_id: d.device_id, org_user_id: d.org_user_id, ...(d.display_name ? { display_name: d.display_name } : {}), name: d.name, platform: d.platform, state: d.state,
    registered_at: new Date(d.registered_at).toISOString(), ...(d.approved_at ? { approved_at: new Date(d.approved_at).toISOString() } : {})
  })

  async function workspaceKey(q: Queryable, orgUserId: string, graceDays: number) {
    const r = await q.query('SELECT key_version, key_enc FROM workspace_keys WHERE org_user_id = $1 AND retired_at IS NULL ORDER BY key_version DESC LIMIT 1', [orgUserId])
    let row = r.rows[0]
    if (!row) {
      const enc = seal(cfg.kek, randomBytes(32))
      // A new version after the retired ones: a member who left and joined again never gets the old key back.
      await q.query(`INSERT INTO workspace_keys(org_user_id, key_version, key_enc)
        SELECT $1, COALESCE(max(key_version), 0) + 1, $2 FROM workspace_keys WHERE org_user_id = $1 ON CONFLICT DO NOTHING`, [orgUserId, enc])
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
  app.get('/v1/health', async () => { await db.query('SELECT 1'); return { status: 'ok', version: API_VERSION } })

  // ---------- WeCom round trip ----------
  app.get('/v1/access/wecom/authorize', async (req, reply) => {
    if (!wecom) throw new HttpError(404, 'not_found', NO_WECOM)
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
    if (!wecom) throw new HttpError(404, 'not_found', NO_WECOM)
    const q = req.query as Record<string, string>
    const r = await db.query('DELETE FROM oauth_states WHERE state = $1 AND created_at > now() - make_interval(secs => $2) RETURNING client_redirect, client_state', [q.state ?? '', OAUTH_STATE_TTL_S])
    const row = r.rows[0]
    if (!row || !q.code) throw new HttpError(400, 'invalid_request', 'unknown or expired state, or missing code')
    const to = new URL(row.client_redirect)
    to.searchParams.set('code', q.code)
    to.searchParams.set('state', row.client_state)
    return reply.redirect(to.toString(), 302)
  })

  /**
   * The member row an account id names. One account, one member: the identity is not case-sensitive (the identity
   * lock, invites and admissions all compare lower()), so another spelling of an existing member is that member.
   * An exact spelling wins, so members that two spellings made before this rule keep their own rows. Joining a device
   * and web sign-in both go through this, so they always agree on who the account is.
   */
  async function memberSpelling(q: Queryable, userid: string): Promise<string | undefined> {
    return (await q.query(`SELECT org_user_id FROM users WHERE lower(org_user_id) = lower($1)
      ORDER BY org_user_id = $1 DESC, created_at, org_user_id LIMIT 1`, [userid])).rows[0]?.org_user_id
  }

  // ---------- web sign-in for the project board ----------
  // The board (services/project at CLOISTER_WEB_BOARD_URL) sends the browser here. WeCom signs the member in; access
  // hands the board a ticket good once and for a minute, which the board trades for its own session cookie
  // (services/project/src/web.ts). Both services recheck device and web authorization.
  app.get('/v1/access/web/login', async (req, reply) => {
    if (!wecom || !cfg.webBoardUrl) throw new HttpError(404, 'not_found', NO_WEB)
    const q = req.query as Record<string, string>
    // The board's /v1/project/web/login put the nonce in its cookie; only its hash comes here.
    if (!/^[0-9a-f]{64}$/.test(q.nonce ?? '')) throw new HttpError(400, 'invalid_request', 'start web sign-in from the board')
    const state = randomBytes(16).toString('hex')
    await db.query('DELETE FROM web_login_states WHERE created_at < now() - make_interval(secs => $1)', [OAUTH_STATE_TTL_S])
    await db.query('INSERT INTO web_login_states(state, return_to, nonce_hash) VALUES ($1, $2, $3)', [state, boardPath(q.return), q.nonce])
    // Inside the WeCom client the member is signed in already (web OAuth); a browser elsewhere scans a QR code.
    const mode = /wxwork/i.test(req.headers['user-agent'] ?? '') ? 'web' : 'qr'
    return reply.redirect(wecom.authorizeUrl(mode, new URL('/v1/access/web/callback', cfg.publicUrl).toString(), state), 302)
  })

  app.get('/v1/access/web/callback', async (req, reply) => {
    if (!wecom || !cfg.webBoardUrl) throw new HttpError(404, 'not_found', NO_WEB)
    const q = req.query as Record<string, string>
    const row = (await db.query('DELETE FROM web_login_states WHERE state = $1 AND created_at > now() - make_interval(secs => $2) RETURNING return_to, nonce_hash', [q.state ?? '', OAUTH_STATE_TTL_S])).rows[0]
    if (!row || !q.code) throw new HttpError(400, 'invalid_request', 'unknown or expired state, or missing code')
    const refuse = (why: string) => reply.redirect(new URL(loginRefusalPath(row.return_to, why), cfg.webBoardUrl).toString(), 302)
    let member: Awaited<ReturnType<Wecom['memberFromCode']>>
    try { member = await wecom.memberFromCode(q.code) } catch (e) {
      if (e instanceof WecomError) return refuse('wecom')
      throw e
    }
    // Resolve WeCom userid to the bound Cloister member (or legacy WeCom-native org_user_id).
    const resolved = await resolveWecomMember(db, member.userid)
    if (!resolved) {
      if (cfg.wecomAutoProvision) {
        const ticket = secret('wbt')
        await db.query('DELETE FROM web_provision_tickets WHERE expires_at < now()')
        await db.query(
          `INSERT INTO web_provision_tickets(ticket_hash, wecom_userid, wecom_name, wecom_department, wecom_email, return_to, nonce_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
          [sha256(ticket), member.userid, member.name, member.department, member.email ?? '', row.return_to, row.nonce_hash, WEB_TICKET_TTL_S]
        )
        const to = new URL('/v1/project/web/wecom/provision', cfg.webBoardUrl)
        to.searchParams.set('ticket', ticket)
        return reply.header('referrer-policy', 'no-referrer').redirect(to.toString(), 302)
      }
      await audit(db, { origin: 'access', actor: member.userid, action: 'web.signin', resource: `user:${member.userid}`, result: 'denied', reason: 'unbound or unknown WeCom account' })
      return refuse('not_member')
    }
    if (resolved.left_at) {
      await audit(db, { origin: 'access', actor: member.userid, action: 'web.signin', resource: `user:${member.userid}`, result: 'denied', reason: 'departed member' })
      return refuse('not_member')
    }
    const orgUserId = resolved.org_user_id
    const hasDevice = (await db.query(`SELECT 1 FROM users u WHERE u.org_user_id = $1 AND u.left_at IS NULL
      AND EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved')
      AND ${webAdmissionDecisionAllows('u.org_user_id')}`, [orgUserId])).rowCount ?? 0
    const hasAdmission = hasDevice ? null : await approvedMember(db, orgUserId)
    if (!hasDevice && !hasAdmission) {
      await audit(db, { origin: 'access', actor: orgUserId, action: 'web.signin', resource: `user:${orgUserId}`, result: 'denied', reason: 'device or web authorization denied' })
      return refuse('not_member')
    }
    const ticket = secret('wbt')
    await db.query('DELETE FROM web_tickets WHERE expires_at < now()')
    await db.query('INSERT INTO web_tickets(ticket_hash, org_user_id, return_to, nonce_hash, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))',
      [sha256(ticket), orgUserId, row.return_to, row.nonce_hash, WEB_TICKET_TTL_S])
    await audit(db, { origin: 'access', actor: orgUserId, action: 'web.signin', resource: `user:${orgUserId}` })
    const to = new URL('/v1/project/web/session', cfg.webBoardUrl)
    to.searchParams.set('ticket', ticket)
    return reply.header('referrer-policy', 'no-referrer').redirect(to.toString(), 302)
  })

  // ---------- bind a WeCom account to an already signed-in board member ----------
  app.get('/v1/access/web/wecom/bind', async (req, reply) => {
    if (!wecom || !cfg.webBoardUrl) throw new HttpError(404, 'not_found', NO_WEB)
    const q = req.query as Record<string, string>
    const intent = q.intent ?? ''
    await db.query('DELETE FROM web_bind_intents WHERE expires_at < now()')
    const row = intent
      ? (await db.query('DELETE FROM web_bind_intents WHERE intent_hash = $1 AND expires_at > now() RETURNING org_user_id, return_to, nonce_hash', [sha256(intent)])).rows[0]
      : undefined
    if (!row) return reply.redirect(new URL('/board/?wecom_error=expired', cfg.webBoardUrl).toString(), 302)
    const state = randomBytes(16).toString('hex')
    await db.query('DELETE FROM web_bind_states WHERE created_at < now() - make_interval(secs => $1)', [OAUTH_STATE_TTL_S])
    await db.query('INSERT INTO web_bind_states(state, org_user_id, return_to, nonce_hash) VALUES ($1, $2, $3, $4)', [state, row.org_user_id, row.return_to, row.nonce_hash])
    const mode = /wxwork/i.test(req.headers['user-agent'] ?? '') ? 'web' : 'qr'
    return reply.redirect(wecom.authorizeUrl(mode, new URL('/v1/access/web/wecom/bind/callback', cfg.publicUrl).toString(), state), 302)
  })

  app.get('/v1/access/web/wecom/bind/callback', async (req, reply) => {
    if (!wecom || !cfg.webBoardUrl) throw new HttpError(404, 'not_found', NO_WEB)
    const q = req.query as Record<string, string>
    const row = (await db.query('DELETE FROM web_bind_states WHERE state = $1 AND created_at > now() - make_interval(secs => $2) RETURNING org_user_id, return_to, nonce_hash',
      [q.state ?? '', OAUTH_STATE_TTL_S])).rows[0]
    if (!row || !q.code) return reply.redirect(new URL('/board/?wecom_error=expired', cfg.webBoardUrl).toString(), 302)
    let member: Awaited<ReturnType<Wecom['memberFromCode']>>
    try { member = await wecom.memberFromCode(q.code) } catch (e) {
      if (e instanceof WecomError) return reply.redirect(new URL(wecomBindReturnPath(row.return_to, 'wecom_error', 'wecom'), cfg.webBoardUrl).toString(), 302)
      throw e
    }
    const ticket = secret('wbt')
    await db.query('DELETE FROM web_bind_tickets WHERE expires_at < now()')
    await db.query(`INSERT INTO web_bind_tickets(ticket_hash, org_user_id, wecom_userid, wecom_name, return_to, nonce_hash, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
      [sha256(ticket), row.org_user_id, member.userid, member.name, row.return_to, row.nonce_hash, WEB_TICKET_TTL_S])
    const to = new URL('/v1/project/web/wecom/finish', cfg.webBoardUrl)
    to.searchParams.set('ticket', ticket)
    return reply.header('referrer-policy', 'no-referrer').redirect(to.toString(), 302)
  })

  // ---------- join / refresh / leave ----------
  app.post('/v1/access/join', async req => {
    const b = body(req, 'api#/$defs/join_request')
    // Who joins: WeCom sign-in says so (code), or the invite the admin made for them (invite_code, 1.8.0).
    let member: { userid: string; name: string; department: string }
    const inviteHash = b.invite_code !== undefined ? sha256(normalizeInvite(b.invite_code)) : undefined
    // Or one of the member's approved devices vouched for this Alcove (enrollment_code, 1.15.0).
    const enrollHash = b.enrollment_code !== undefined ? sha256(b.enrollment_code.trim()) : undefined
    let enrollment: { enrollment_id: string; issuer_device_id: string; mesh_device_id: string; mesh_public_key: string } | undefined
    if (enrollHash) {
      const e = (await db.query(`SELECT e.enrollment_id, e.org_user_id, e.issuer_device_id, e.mesh_device_id, e.mesh_public_key, u.display_name, u.department
        FROM device_enrollments e JOIN users u USING (org_user_id)
        WHERE e.code_hash = $1 AND e.used_at IS NULL AND e.expires_at > now()`, [enrollHash])).rows[0]
      if (!e) throw new HttpError(401, 'unauthorized', ENROLLMENT_REFUSED)
      if (e.mesh_device_id !== b.mesh?.device_id || e.mesh_public_key !== b.mesh?.public_key) {
        await audit(db, { origin: 'access', actor: e.org_user_id, action: 'device.enroll', resource: `enrollment:${e.enrollment_id}`, result: 'denied',
          reason: `bound to mesh device ${e.mesh_device_id}, presented ${b.mesh?.device_id}` })
        throw new HttpError(401, 'unauthorized', ENROLLMENT_REFUSED)
      }
      enrollment = e
      member = { userid: e.org_user_id, name: e.display_name, department: e.department }
    } else if (inviteHash) {
      const inv = (await db.query(`SELECT org_user_id, display_name, department FROM org_invites
        WHERE code_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        AND (NOT directory_managed OR directory_claimed_at IS NOT NULL)`, [inviteHash])).rows[0]
      if (!inv) throw new HttpError(401, 'unauthorized', INVITE_REFUSED)
      member = { userid: inv.org_user_id, name: inv.display_name, department: inv.department }
    } else {
      if (!wecom) throw new HttpError(400, 'invalid_request', NO_WECOM)
      member = await wecom.memberFromCode(b.code)
    }
    const snap = await snapshot(db, cfg.orgId, { org_user_id: member.userid, department: member.department })
    // A device the member's approved device vouched for is approved by that device, not by an administrator.
    const needApproval = !enrollment && snap.rules?.devices?.require_admin_approval !== false
    let provision = false
    const maxDevices = snap.rules?.devices?.max_devices_per_user
    const deviceId = id('dev')
    // Registration and its first grant commit together, so a failed grant leaves no stranded device behind.
    let inviteId: string | undefined
    let out: Record<string, unknown>
    try { out = await tx(db, async c => {
      await lockInviteIdentity(c, member.userid)
      let directoryInvite = false
      let inviteCreatedAt: unknown
      if (inviteHash) {
        // Taken here, in the transaction: two joins with one code cannot both pass (the second waits on the row and
        // then finds it used), and anything below that refuses the join rolls this back.
        const used = await c.query(`UPDATE org_invites SET used_at = now(), used_by_device = $2
          WHERE code_hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
          AND (NOT directory_managed OR directory_claimed_at IS NOT NULL) RETURNING invite_id, directory_managed, created_at`, [inviteHash, deviceId])
        if (!used.rowCount) throw new HttpError(401, 'unauthorized', INVITE_REFUSED)
        inviteId = used.rows[0].invite_id
        directoryInvite = used.rows[0].directory_managed
        inviteCreatedAt = used.rows[0].created_at
        if (directoryInvite && cfg.directoryAdmins?.some(id => id.toLowerCase() === member.userid.toLowerCase()))
          throw new HttpError(401, 'unauthorized', INVITE_REFUSED)
      }
      if (enrollment) {
        const used = await c.query(`UPDATE device_enrollments SET used_at = now(), used_by_device = $2
          WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING enrollment_id`, [enrollHash, deviceId])
        if (!used.rowCount) throw new HttpError(401, 'unauthorized', ENROLLMENT_REFUSED)
      }
      const wecomJoin = !inviteHash && !enrollment
      const wecomUserId = wecomJoin ? member.userid : null
      const wecomName = wecomJoin ? member.name : null
      if (!directoryInvite && !enrollment) {
        // A WeCom join bound to an existing member (e.g. Gitea account) joins that member; otherwise reuse spelling.
        const bound = wecomJoin ? (await resolveWecomMember(c, member.userid))?.org_user_id : undefined
        const same = bound ?? await memberSpelling(c, member.userid)
        if (same) member = { ...member, userid: same }
      }
      const identity = [member.userid, member.name, member.department]
      if (enrollment) {
        // The member exists already; an enrollment never creates or renames one.
      } else if (directoryInvite) {
        // A delegated invite registers a new account, or joins an existing account (active, or one that has left and
        // rejoins below) that already existed before the invite was created and has no approved device yet (never
        // allowing a case-collision or race takeover).
        const existing = (await c.query(`SELECT u.org_user_id,
            u.created_at < $2::timestamptz AS existed_before,
            EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved') AS has_device
          FROM users u WHERE lower(u.org_user_id) = lower($1) LIMIT 1`, [member.userid, inviteCreatedAt])).rows[0]
        if (existing) {
          const ok = existing.org_user_id === member.userid && !existing.has_device && existing.existed_before
          if (!ok) throw new HttpError(401, 'unauthorized', INVITE_REFUSED)
        } else {
          const created = await c.query(`INSERT INTO users(org_user_id, display_name, department)
            SELECT $1, $2, $3 WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(org_user_id) = lower($1))
            ON CONFLICT (org_user_id) DO NOTHING RETURNING org_user_id`, identity)
          if (!created.rowCount) throw new HttpError(401, 'unauthorized', INVITE_REFUSED)
        }
      } else if (wecomJoin) {
        await c.query(`INSERT INTO users(org_user_id, display_name, department, wecom_userid, wecom_name, wecom_bound_at)
          VALUES ($1, $2, $3, $4, $5, now())
          ON CONFLICT (org_user_id) DO UPDATE SET
            display_name = EXCLUDED.display_name,
            department = EXCLUDED.department,
            wecom_userid = COALESCE(users.wecom_userid, EXCLUDED.wecom_userid),
            wecom_name = CASE WHEN users.wecom_userid IS NULL THEN EXCLUDED.wecom_name ELSE users.wecom_name END,
            wecom_bound_at = COALESCE(users.wecom_bound_at, now()),
            updated_at = now()`, [...identity, wecomUserId, wecomName])
      } else {
        await c.query(`INSERT INTO users(org_user_id, display_name, department) VALUES ($1, $2, $3)
          ON CONFLICT (org_user_id) DO UPDATE SET display_name = EXCLUDED.display_name, department = EXCLUDED.department, updated_at = now()`, identity)
      }
      // The member's row lock is the one a departure holds: from here on a departure has either committed (its job is
      // visible below) or has not begun (it will find this device and revoke it).
      await c.query('SELECT 1 FROM users WHERE org_user_id = $1 FOR UPDATE', [member.userid])
      if (enrollment) {
        // Under the member's lock (the one device decisions and departures take): the voucher still holds.
        const ok = (await c.query(`SELECT 1 FROM devices d JOIN users u USING (org_user_id)
          WHERE d.device_id = $1 AND d.org_user_id = $2 AND d.state = 'approved' AND u.left_at IS NULL`, [enrollment.issuer_device_id, member.userid])).rowCount
        if (!ok) throw new HttpError(401, 'unauthorized', ENROLLMENT_REFUSED)
      }
      // Someone who just left: their cloud data must be gone before they start over, or the cleanup would take the new data.
      if ((await c.query("SELECT 1 FROM leave_jobs WHERE org_user_id = $1 AND state = 'pending'", [member.userid])).rowCount)
        throw new HttpError(409, 'conflict', 'your earlier membership is still being cleared; try again in a minute')
      await c.query('UPDATE users SET left_at = NULL WHERE org_user_id = $1 AND left_at IS NOT NULL', [member.userid])
      if (typeof maxDevices === 'number') {
        const n = Number((await c.query("SELECT count(*) AS n FROM devices WHERE org_user_id = $1 AND state IN ('pending', 'approved')", [member.userid])).rows[0].n)
        if (n >= maxDevices) throw new DeviceLimit(maxDevices)
      }
      const decidedBy = enrollment ? `device:${enrollment.issuer_device_id}` : 'policy'
      await c.query(`INSERT INTO devices(device_id, org_user_id, name, platform, client_version, state, approved_at, decided_by, mesh_device_id, mesh_public_key)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [deviceId, member.userid, b.device.name, b.device.platform, b.device.client_version ?? null,
        needApproval ? 'pending' : 'approved', needApproval ? null : new Date(), needApproval ? null : decidedBy,
        enrollment?.mesh_device_id ?? null, enrollment?.mesh_public_key ?? null])
      await audit(c, { origin: 'access', actor: member.userid, action: 'device.register', resource: `device:${deviceId}`,
        reason: [enrollment ? `auto-approved: vouched for by device ${enrollment.issuer_device_id}` : needApproval ? 'pending admin approval' : 'auto-approved by policy',
          ...(inviteId ? [`joined with invite ${inviteId}`] : []), ...(enrollment ? [`enrollment ${enrollment.enrollment_id}; mesh device ${enrollment.mesh_device_id}`] : [])].join('; ') })
      // An invited member gets a Gitea account once the join has committed; until then forge-credential says forge_not_ready.
      if (inviteId && cfg.forge?.autoProvision) { await queueProvision(c, member.userid); provision = true }
      return grant(deviceId, c)
    }) } catch (e) {
      // This Alcove is already another device of the organization's in use (the partial unique index, migration 013).
      if ((e as any)?.code === '23505' && enrollment) throw new HttpError(409, 'mesh_binding_conflict', 'this Alcove device is bound to another device of the organization')
      if (!(e instanceof DeviceLimit)) throw e
      // Written outside the transaction so the denial stays on record.
      await audit(db, { origin: 'access', actor: member.userid, action: 'device.register', resource: `user:${member.userid}`, result: 'denied', reason: `max_devices_per_user ${e.max}` })
      throw new HttpError(403, 'forbidden', `device limit reached (${e.max})`)
    }
    // The administrators hear of a device waiting for them (WeCom, through the bot host's queue). After the commit and
    // best effort: the join has happened whether or not they could be told.
    if (out.device_state === 'pending') {
      await notifyPendingDevice(db, { device_id: deviceId, org_user_id: member.userid, display_name: out.display_name as string | undefined, device_name: b.device.name },
        cfg.webBoardUrl, msg => app.log.warn(msg)).catch(err => app.log.error(err, `device ${deviceId} is pending approval; telling the administrators failed`))
    }
    if (provision && forge) void runProvisionJobs(forge, member.userid).catch(err => app.log.error(err))
    return out
  })

  app.post('/v1/access/refresh', async req => {
    const b = body(req, 'api#/$defs/refresh_request')
    // Consuming the old token and issuing the new grant commit together: if the grant fails, the old token still works.
    return tx(db, async c => {
      const r = await c.query('SELECT rt.device_id, rt.used_at, d.state FROM refresh_tokens rt JOIN devices d USING (device_id) WHERE rt.token_hash = $1 FOR UPDATE OF rt', [sha256(b.refresh_token)])
      const row = r.rows[0]
      if (!row) throw new HttpError(401, 'unauthorized', 'unknown refresh_token')
      if (row.state === 'revoked' || row.state === 'rejected') throw deviceGone(row.state)
      if (row.state === 'pending') throw new HttpError(403, 'device_pending', 'waiting for admin approval')
      // Single use: the row lock makes concurrent refreshes with this token queue, and only the first finds it unused.
      if (row.used_at) throw new HttpError(401, 'unauthorized', 'refresh_token already used')
      await c.query('UPDATE refresh_tokens SET used_at = now() WHERE token_hash = $1', [sha256(b.refresh_token)])
      return grant(row.device_id, c)
    })
  })

  /**
   * The member leaves or is removed (PRD F7): every device is revoked and told to wipe (now on its stream, or with
   * 401 revoked + wipe on its next call), their workspace key is retired so it is never issued again, gateway tokens
   * die, and a job is left for the bot host to treat their cloud data as policy says (memory.on_leave).
   */
  async function depart(c: Queryable, user: string, by: string, action: 'org.leave' | 'org.remove', origin: 'access' | 'console') {
    await lockInviteIdentity(c, user)
    const u = (await c.query('SELECT department, left_at FROM users WHERE org_user_id = $1 FOR UPDATE', [user])).rows[0]
    if (!u) throw new HttpError(404, 'not_found', 'no such member')
    if (u.left_at) throw new HttpError(409, 'invalid_state', 'the member has already left')
    const snap = await snapshot(c, cfg.orgId, { org_user_id: user, department: u.department })
    const mode = snap.rules?.memory?.on_leave === 'destroy' ? 'destroy' : 'export_then_destroy'
    await c.query('UPDATE users SET left_at = now(), wecom_userid = NULL, wecom_name = NULL, wecom_bound_at = NULL, updated_at = now() WHERE org_user_id = $1', [user])
    const jobId = id('leave')
    const devs = (await c.query("UPDATE devices SET state = 'revoked', decided_by = $2, leave_job = $3 WHERE org_user_id = $1 AND state IN ('pending', 'approved') RETURNING device_id", [user, by, jobId])).rows
    for (const d of devs.map(r => r.device_id as string).sort()) {
      await events.publish(d, { type: 'device.state', device_state: 'revoked' }, c)
      await events.publish(d, { type: 'wipe' }, c)
    }
    await c.query('UPDATE workspace_keys SET retired_at = now() WHERE org_user_id = $1 AND retired_at IS NULL', [user])
    await c.query('DELETE FROM gateway_tokens WHERE org_user_id = $1', [user])
    await c.query('UPDATE web_sessions SET revoked_at = now() WHERE org_user_id = $1 AND revoked_at IS NULL', [user])
    await c.query(`UPDATE member_admissions SET state='revoked', decided_at=clock_timestamp(), decided_by=$2, gitea_policy_approved=NULL
      WHERE org_user_id=$1 AND state IN ('pending','approved')`, [user, by])
    await c.query('DELETE FROM web_tickets WHERE org_user_id = $1', [user])
    await c.query('DELETE FROM web_bind_intents WHERE org_user_id = $1', [user])
    await c.query('DELETE FROM web_bind_states WHERE org_user_id = $1', [user])
    await c.query('DELETE FROM web_bind_tickets WHERE org_user_id = $1', [user])
    // A Gitea account the member bound gives no device another token (forge.ts); device tokens go with the devices.
    await forgetForgeGrant(c, user)
    await c.query('INSERT INTO leave_jobs(job_id, org_user_id, mode, requested_by) VALUES ($1, $2, $3, $4)', [jobId, user, mode, by])
    await audit(c, { origin, actor: by, action, resource: `user:${user}`, ...(by === user ? {} : { on_behalf_of: user }), policy_version: snap.policy_version, reason: `${devs.length} device(s) revoked; cloud data: ${mode}` })
    await c.query("SELECT pg_notify('cloister_leave', $1)", [user])
    return { job_id: jobId, mode, devices: devs.length }
  }

  app.post('/v1/access/leave', async (req, reply) => {
    const a = await orgAuth(req)
    await tx(db, c => depart(c, a.user, a.user, 'org.leave', 'access'))
    void forgeSweep()
    return reply.code(204).send()
  })

  app.get('/v1/access/devices/self', async req => {
    const a = await orgAuth(req)
    return deviceView((await db.query('SELECT d.*, u.display_name FROM devices d JOIN users u USING (org_user_id) WHERE d.device_id = $1', [a.device])).rows[0])
  })

  app.get('/v1/access/policy', async (req, reply) => {
    const a = await orgAuth(req)
    const snap = await snapshot(db, cfg.orgId, { org_user_id: a.user, department: a.department })
    const tag = policyTag(snap.policy_version)
    reply.header('etag', tag)
    if (req.headers['if-none-match'] === tag) return reply.code(304).send()
    // The keys member claims are checked with (POST /v1/access/member-claim) come with the policy: the device
    // fetched it over its org_token, so they are the organisation's.
    return { ...snap, member_claim_keys: [claimKey] }
  })

  // ---------- member claims (Charter ADR 0012 design 8, B7) ----------
  // What the member's Alcove shows its other devices to prove which organisation and member it belongs to. The
  // first claim binds the device to that Alcove's mesh identity; a claim for another one is refused, and a mesh
  // device already bound to another device in use cannot be claimed (the partial unique index, migration 013).
  app.post('/v1/access/member-claim', async req => {
    const a = await orgAuth(req)
    const b = body<{ mesh_device_id: string; mesh_public_key: string }>(req, 'api#/$defs/member_claim_request')
    const conflict = (why: string) => new HttpError(409, 'mesh_binding_conflict', why)
    const row = await tx(db, async c => {
      const d = (await c.query('SELECT state, org_user_id, mesh_device_id, mesh_public_key FROM devices WHERE device_id = $1 FOR UPDATE', [a.device])).rows[0]
      if (!d || d.state === 'revoked' || d.state === 'rejected') throw deviceGone(d?.state ?? 'unknown')
      if (d.state !== 'approved') throw new HttpError(403, 'device_pending', 'device awaits approval')
      if (d.mesh_device_id == null) {
        const taken = (await c.query("SELECT 1 FROM devices WHERE mesh_device_id = $1 AND device_id <> $2 AND state NOT IN ('revoked', 'rejected')", [b.mesh_device_id, a.device])).rowCount
        if (taken) throw conflict('this Alcove device is bound to another device of the organization')
        await c.query('UPDATE devices SET mesh_device_id = $2, mesh_public_key = $3 WHERE device_id = $1', [a.device, b.mesh_device_id, b.mesh_public_key])
        await audit(c, { origin: 'access', actor: d.org_user_id, action: 'device.mesh_bind', resource: `device:${a.device}`, reason: `mesh device ${b.mesh_device_id}` })
      }
      return d
    }).catch(e => {
      // Two devices binding one mesh id at once: the loser hits the unique index.
      if (e?.code === '23505') throw conflict('this Alcove device is bound to another device of the organization')
      throw e
    })
    if (row.mesh_device_id != null && (row.mesh_device_id !== b.mesh_device_id || row.mesh_public_key !== b.mesh_public_key)) {
      await audit(db, { origin: 'access', actor: row.org_user_id, action: 'member.claim', resource: `device:${a.device}`, result: 'denied', reason: `bound to mesh device ${row.mesh_device_id}, asked for ${b.mesh_device_id}` })
      throw conflict('this device is bound to another Alcove device; leave the organization and join again from that one')
    }
    const now = Math.floor(Date.now() / 1000), exp = now + (cfg.memberClaimTtlS ?? 12 * 3600)
    const claim = signer.signMemberClaim({ v: 1, iss: 'cloister', org_id: cfg.orgId, org_user_id: row.org_user_id, device_id: a.device, mesh_device_id: b.mesh_device_id, mesh_public_key: b.mesh_public_key, iat: now, exp })
    return { claim, expires_at: new Date(exp * 1000).toISOString() }
  })

  /** The caller's device, which must be approved and its member still in the organization. */
  async function approvedDevice(req: FastifyRequest) {
    const a = await orgAuth(req)
    const d = (await db.query('SELECT d.state, u.left_at FROM devices d JOIN users u USING (org_user_id) WHERE d.device_id = $1', [a.device])).rows[0]
    if (d?.state !== 'approved' || d.left_at) throw new HttpError(403, 'device_pending', 'device awaits approval')
    return a
  }

  // ---------- device enrollment (1.15.0): an approved device vouches for another Alcove device of its member ----------
  app.post('/v1/access/device-enrollments', async (req, reply) => {
    const a = await approvedDevice(req)
    const b = body<{ mesh_device_id: string; mesh_public_key: string; name?: string }>(req, 'api#/$defs/device_enrollment_request')
    const taken = (await db.query("SELECT 1 FROM devices WHERE mesh_device_id = $1 AND state NOT IN ('revoked', 'rejected')", [b.mesh_device_id])).rowCount
    if (taken) throw new HttpError(409, 'mesh_binding_conflict', 'this Alcove device is already a device of the organization')
    const code = secret('enr')
    const enrollmentId = id('enr')
    const exp = new Date(Date.now() + ENROLLMENT_TTL_S * 1000)
    await tx(db, async c => {
      await c.query("DELETE FROM device_enrollments WHERE expires_at < now() - interval '1 day'")
      await c.query(`INSERT INTO device_enrollments(code_hash, enrollment_id, org_user_id, issuer_device_id, mesh_device_id, mesh_public_key, name, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [sha256(code), enrollmentId, a.user, a.device, b.mesh_device_id, b.mesh_public_key, b.name ?? null, exp])
      await audit(c, { origin: 'access', actor: a.user, action: 'device.enrollment_create', resource: `enrollment:${enrollmentId}`,
        reason: `by device ${a.device} for mesh device ${b.mesh_device_id}${b.name ? ` (${b.name})` : ''}` })
    })
    return reply.code(201).send({ enrollment_code: code, expires_at: exp.toISOString() })
  })

  // ---------- Gitea credential (1.15.0), account binding (1.16.0) ----------
  app.post('/v1/access/forge-credential', async req => {
    if (!forge) throw new HttpError(404, 'not_found', 'Gitea is not set up for this organization')
    const a = await approvedDevice(req)
    return forgeCredential(forge, a.user, a.device)
  })
  // The member has no Gitea account of their own although Gitea has one by their name: Cloister makes a new one.
  app.post('/v1/access/forge-account', async (req, reply) => {
    if (!forge) throw new HttpError(404, 'not_found', 'Gitea is not set up for this organization')
    const a = await approvedDevice(req)
    await requestForgeAccount(forge, a.user)
    return reply.code(204).send()
  })

  if (forge) {
    registerForgeBinding(app, forge, approvedDevice)
    const timer = setInterval(() => void forgeSweep(), FORGE_SWEEP_MS)
    timer.unref()
    app.addHook('onClose', async () => clearInterval(timer))
  }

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

  // The member's daily bot engine on one of their devices: an organisation member's bot workspace is the
  // organisation's, so its model calls go through the gateway as an org workspace's do. Its conversation is internal.
  app.post('/v1/access/bot-gateway-token', async req => {
    const a = await orgAuth(req)
    const snap = await snapshot(db, cfg.orgId, { org_user_id: a.user, department: a.department })
    if (botLocalDisabled(snap.rules ?? {})) {
      await audit(db, { origin: 'access', actor: a.user, action: 'gateway.token', resource: `bot:${a.user}`, result: 'denied', reason: 'local execution disabled by policy', policy_version: snap.policy_version })
      throw new HttpError(403, 'forbidden', 'policy does not allow running on devices')
    }
    const token = secret('gwt')
    const exp = new Date(Date.now() + GATEWAY_TOKEN_TTL_S * 1000)
    await db.query('INSERT INTO gateway_tokens(token_hash, org_user_id, device_id, workspace_id, data_class, expires_at) VALUES ($1, $2, $3, NULL, $4, $5)',
      [sha256(token), a.user, a.device, BOT_DATA_CLASS, exp])
    await db.query("DELETE FROM gateway_tokens WHERE expires_at < now() - interval '1 day'")
    return { gateway_token: token, expires_at: exp.toISOString(), ...(cfg.gatewayUrl ? { gateway_url: cfg.gatewayUrl } : {}), data_class: BOT_DATA_CLASS }
  })

  const localDisabled = (r: any) => r.executors?.local?.enabled === false || r.workspaces?.local_org_workspace?.enabled === false
  const botLocalDisabled = (r: any) => r.executors?.local?.enabled === false
  function gatewayAuth(req: FastifyRequest) {
    if (!cfg.gatewaySecret) throw new HttpError(503, 'unavailable', 'gateway policy is not configured (CLOISTER_GATEWAY_SECRET)')
    const t = bearer(req)
    const x = Buffer.from(t), y = Buffer.from(cfg.gatewaySecret)
    if (!t || x.length !== y.length || !timingSafeEqual(x, y)) throw new HttpError(401, 'unauthorized', 'gateway service secret required')
  }
  const bizKey = cfg.bizPublicKeyPem ? createPublicKey(cfg.bizPublicKeyPem) : undefined
  // A cloud daily runner (task_id dr_*) or cloud sandbox task (any other task_id) holds a gateway.token signed by the
  // orchestrator (scope gateway, TTL <= 1h). Neither runs on a device, so device state and executors.local.enabled=false
  // do not apply. Daily runners resolve as the member's active cloud BotInstance; cloud tasks resolve to instance_id=task_id
  // with the task's workspace_id and current workspace data_class (falling back to spec.data_class).
  async function cloudRunnerToken(token: string) {
    const c = bizKey ? verifyRunnerToken(bizKey, token) : null
    if (!c || c.scope !== 'gateway' || c.org_id !== cfg.orgId || !c.task_id) return null
    // A token belongs to the membership it was issued in: one issued before the member's latest departure (in the
    // same second counts as before: iat has whole seconds) stays dead when they join again, as device gateway tokens
    // do, which the departure deletes.
    const iat = c.iat
    if (typeof iat !== 'number' || !Number.isFinite(iat)) throw new HttpError(401, 'unauthorized', 'gateway_token without an issue time')
    const expires_at = new Date(Math.min(c.exp * 1000, Date.now() + 3600_000))
    if (c.task_id.startsWith('dr_')) {
      const r = await db.query(`SELECT u.org_user_id, u.department, b.instance_id FROM users u
        JOIN bot_instances b ON b.org_user_id = u.org_user_id AND b.kind = 'cloud' AND b.state = 'active'
        WHERE u.org_user_id = $1 AND u.left_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM leave_jobs l WHERE l.org_user_id = u.org_user_id AND l.created_at >= to_timestamp($2))`, [c.sub, iat])
      if (!r.rows[0]) throw new HttpError(401, 'unauthorized', 'no active cloud bot instance for this gateway_token')
      return { ...r.rows[0], data_class: BOT_DATA_CLASS, expires_at, cloud: true }
    }
    const r = await db.query(`SELECT t.task_id, t.org_user_id, t.workspace_id, t.state AS task_state,
      COALESCE(w.data_class, t.spec->>'data_class') AS data_class, u.department
      FROM tasks t
      JOIN users u ON u.org_user_id = t.org_user_id AND u.left_at IS NULL
      LEFT JOIN org_workspaces w ON w.org_user_id = t.org_user_id AND w.workspace_id = t.workspace_id
      WHERE t.task_id = $1 AND t.org_user_id = $2
      AND NOT EXISTS (SELECT 1 FROM leave_jobs l WHERE l.org_user_id = u.org_user_id AND l.created_at >= to_timestamp($3))`, [c.task_id, c.sub, iat])
    const row = r.rows[0]
    if (!row || (row.task_state !== 'pending' && row.task_state !== 'running')) {
      throw new HttpError(401, 'unauthorized', 'unknown or ended cloud task for this gateway_token')
    }
    if (!row.data_class) throw new HttpError(401, 'unauthorized', 'cloud task has no data_class')
    return {
      org_user_id: row.org_user_id,
      department: row.department,
      instance_id: row.task_id,
      ...(row.workspace_id ? { workspace_id: row.workspace_id } : {}),
      data_class: row.data_class,
      expires_at,
      cloud: true,
    }
  }

  app.post('/v1/gateway/resolve', async req => {
    gatewayAuth(req)
    const b = body<{ token: string }>(req, 'gateway-context#/$defs/resolve_request')
    let t: any = await cloudRunnerToken(b.token)
    if (!t) {
      // The workspace's current class (it may have been raised since the token was issued), not the one at issue.
      const r = await db.query(`SELECT g.*, COALESCE(w.data_class, g.data_class) AS data_class, d.state AS device_state, u.department FROM gateway_tokens g
        JOIN devices d USING (device_id) JOIN users u ON u.org_user_id = g.org_user_id
        LEFT JOIN org_workspaces w ON w.org_user_id = g.org_user_id AND w.workspace_id = g.workspace_id WHERE g.token_hash = $1`, [sha256(b.token)])
      t = r.rows[0]
      if (!t || new Date(t.expires_at).getTime() <= Date.now()) throw new HttpError(401, 'unauthorized', 'unknown or expired gateway_token')
      if (t.device_state !== 'approved') throw new HttpError(401, 'unauthorized', `device ${t.device_state}`)
      t.instance_id = t.device_id
    }
    const snap = await snapshot(db, cfg.orgId, { org_user_id: t.org_user_id, department: t.department })
    const rules = snap.rules ?? {}
    // Policy changes apply to tokens already issued, not only to new ones. A bot token has no workspace; the local
    // switch only stops what runs on a device.
    if (!t.cloud && (t.workspace_id ? localDisabled(rules) : botLocalDisabled(rules))) throw new HttpError(403, 'forbidden', 'policy does not allow running on devices')
    return {
      tenant: cfg.orgId, user: t.org_user_id, ...(t.department ? { department: t.department } : {}), on_behalf_of: t.org_user_id,
      instance_id: t.instance_id, ...(t.workspace_id ? { workspace_id: t.workspace_id } : {}), data_class: t.data_class,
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
    const r = await db.query(`SELECT d.*, u.display_name FROM devices d JOIN users u USING (org_user_id)
      WHERE $1::text IS NULL OR d.state = $1 ORDER BY d.registered_at`, [q.state || null])
    return r.rows.map(deviceView)
  })

  async function decideDevice(c: Queryable, deviceId: string, action: string, actor: string, origin: string) {
    const next = ({ approve: 'approved', reject: 'rejected', revoke: 'revoked' } as Record<string, string>)[action]
    if (!next) throw new HttpError(400, 'invalid_request', 'action must be approve, reject or revoke')
    // Serialize decisions for the same member so two concurrent revocations
    // cannot each see the other's device as still approved and leave a cookie live.
    await c.query(`SELECT u.org_user_id FROM devices d JOIN users u USING(org_user_id)
      WHERE d.device_id=$1 FOR UPDATE OF u`, [deviceId])
    // State change, audit and events commit together: a failure rolls all back, success leaves a replayable wipe.
    const r = await c.query(`UPDATE devices SET state = $2, decided_by = $3, approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END
      WHERE device_id = $1 AND (state = 'pending' OR ($2 = 'revoked' AND state = 'approved')) RETURNING *`, [deviceId, next, actor])
    const d = r.rows[0]
    if (!d) throw new HttpError(409, 'invalid_state', `device not found or cannot ${action} from its current state`)
    d.display_name = (await c.query('SELECT display_name FROM users WHERE org_user_id = $1', [d.org_user_id])).rows[0]?.display_name
    await audit(c, { origin, actor, action: `device.${action}`, resource: `device:${deviceId}`, on_behalf_of: d.org_user_id })
    await events.publish(deviceId, { type: 'device.state', device_state: next }, c)
    // The hub ends the device's streams right after it has written the wipe frame.
    if (next === 'revoked') await events.publish(deviceId, { type: 'wipe' }, c)
    // End device-dependent cookies permanently; member-approved sessions have their own revocation path.
    if (next === 'revoked') await c.query(`UPDATE web_sessions SET revoked_at=now()
      WHERE org_user_id=$1 AND (member_approval_id IS NULL OR web_auth_method='legacy') AND revoked_at IS NULL
        AND (enrollment_device_id=$2 OR NOT EXISTS (SELECT FROM devices WHERE org_user_id=$1 AND state='approved'))`,
      [d.org_user_id, deviceId])
    return deviceView(d)
  }

  app.post('/v1/admin/devices/:id/:action', async req => {
    const actor = adminAuth(req)
    const { id: deviceId, action } = req.params as { id: string; action: string }
    const out = await tx(db, c => decideDevice(c, deviceId, action, actor, 'console'))
    void forgeSweep()
    return out
  })

  // ---------- members leaving (PRD F7) ----------
  app.post('/v1/admin/users/:id/remove', async req => {
    const admin = adminAuth(req)
    const out = await tx(db, c => depart(c, (req.params as { id: string }).id, admin, 'org.remove', 'console'))
    void forgeSweep()
    return out
  })
  // The export made before a departed member's cloud data was destroyed (policy memory.on_leave: export_then_destroy).
  // It is the member's memory: an administrator always sees that it exists and how big it is, and may delete it, but
  // reads its content only when policy memory.admin_access is `read`; a refused read is audited as denied.
  const exportRow = async (user: string, cols: string) => {
    const r = (await db.query(`SELECT ${cols} FROM leave_exports WHERE org_user_id = $1`, [user])).rows[0]
    if (!r) throw new HttpError(404, 'not_found', 'no export for this member')
    return r
  }
  async function adminMayRead(user: string, admin: string, what: string) {
    const dept = (await db.query('SELECT department FROM users WHERE org_user_id = $1', [user])).rows[0]?.department ?? ''
    const snap = await snapshot(db, cfg.orgId, { org_user_id: user, department: dept })
    const mode = snap.rules?.memory?.admin_access ?? 'none'
    const rec = { origin: 'console', actor: admin, action: 'memory.read', resource: `user:${user}`, on_behalf_of: user, policy_version: snap.policy_version }
    if (mode !== 'read') {
      await audit(db, { ...rec, result: 'denied', reason: `${what}: policy memory.admin_access is ${mode}` })
      throw new HttpError(403, 'forbidden', `policy does not let administrators read members' memory (memory.admin_access: ${mode})`)
    }
    await audit(db, { ...rec, reason: what })
  }
  // ADR 0008 决定 1: directory permissions granted by admins — knowledge.review first. The board's
  // 知识 tab reads them to decide who may approve the org bot's knowledge revisions.
  app.put('/v1/admin/users/:id/permissions', async req => {
    const admin = adminAuth(req)
    const id = (req.params as Record<string, string>).id
    const b = (req.body ?? {}) as Record<string, unknown>
    if (!Array.isArray(b.permissions) || b.permissions.some((x: unknown) => typeof x !== 'string' || !/^[a-z][a-z0-9_.]{0,63}$/.test(x as string)))
      throw new HttpError(400, 'invalid_request', 'permissions must be an array of permission names')
    if (effectivePermissions(id, b.permissions).length < normalizePermissions(b.permissions).length)
      throw new HttpError(409, 'conflict', 'directory.manage is limited to the administrator accounts in CLOISTER_ORG_ADMINS')
    const r = await db.query('UPDATE users SET permissions=$2 WHERE org_user_id=$1 AND left_at IS NULL RETURNING org_user_id', [id, JSON.stringify(b.permissions)])
    if (!r.rowCount) throw new HttpError(404, 'not_found', 'member not found')
    await audit(db, { origin: 'access', actor: admin, action: 'directory.permissions', resource: 'user:' + id, reason: (b.permissions as string[]).join(',') })
    return { org_user_id: id, permissions: b.permissions }
  })

  // Organization hierarchy role & department assignment (member < dept_lead < org_admin < org_owner).
  app.put('/v1/admin/users/:id/role', async req => {
    const admin = adminAuth(req)
    const id = (req.params as Record<string, string>).id
    const b = (req.body ?? {}) as Record<string, unknown>
    if (!isOrgRole(b.org_role))
      throw new HttpError(400, 'invalid_request', 'org_role must be one of member, dept_lead, org_admin, org_owner')
    if (effectiveOrgRole(id, b.org_role) !== b.org_role)
      throw new HttpError(409, 'conflict', 'administrators are set by CLOISTER_ORG_ADMINS: the accounts it lists stay org_admin or above, and no other account can be')
    if (b.department !== undefined && typeof b.department !== 'string')
      throw new HttpError(400, 'invalid_request', 'department must be a string')
    if (b.managed_departments !== undefined && (!Array.isArray(b.managed_departments) || b.managed_departments.some(x => typeof x !== 'string')))
      throw new HttpError(400, 'invalid_request', 'managed_departments must be an array of strings')
    const managed = b.managed_departments === undefined ? null : normalizeDepartmentList(b.managed_departments)
    const dept = b.department === undefined ? null : b.department.trim()
    const r = await db.query(
      `UPDATE users
       SET org_role = $2,
           department = COALESCE($3, department),
           managed_departments = COALESCE($4::jsonb, managed_departments),
           updated_at = now()
       WHERE org_user_id = $1 AND left_at IS NULL
       RETURNING org_user_id, org_role, department, managed_departments`,
      [id, b.org_role, dept, managed === null ? null : JSON.stringify(managed)]
    )
    if (!r.rowCount) throw new HttpError(404, 'not_found', 'member not found')
    const row = r.rows[0]
    await audit(db, {
      origin: 'access',
      actor: admin,
      action: 'directory.role',
      resource: 'user:' + id,
      reason: `role=${row.org_role}` + (row.department ? ` dept=${row.department}` : '')
    })
    return {
      org_user_id: row.org_user_id,
      org_role: row.org_role,
      department: row.department,
      managed_departments: normalizeDepartmentList(row.managed_departments)
    }
  })

  app.get('/v1/admin/departments', async req => {
    adminAuth(req)
    const rows = (await db.query('SELECT dept_id, parent_id, name, updated_at FROM departments ORDER BY dept_id')).rows
    return {
      departments: rows.map((r: any) => ({
        dept_id: r.dept_id,
        parent_id: r.parent_id,
        name: r.name,
        updated_at: new Date(r.updated_at).toISOString()
      }))
    }
  })

  app.put('/v1/admin/departments', async req => {
    const admin = adminAuth(req)
    const b = (req.body ?? {}) as Record<string, unknown>
    if (!Array.isArray(b.departments))
      throw new HttpError(400, 'invalid_request', 'departments must be an array')
    const items: Array<{ dept_id: string; parent_id: string; name: string }> = []
    for (const raw of b.departments) {
      if (!raw || typeof raw !== 'object') throw new HttpError(400, 'invalid_request', 'invalid department entry')
      const entry = raw as Record<string, unknown>
      const deptId = typeof entry.dept_id === 'string' ? entry.dept_id.trim() : ''
      const parentId = typeof entry.parent_id === 'string' ? entry.parent_id.trim() : ''
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      if (!deptId || deptId.length > 128) throw new HttpError(400, 'invalid_request', 'dept_id must be a non-empty string')
      if (parentId === deptId) throw new HttpError(400, 'invalid_request', 'department cannot be its own parent')
      items.push({ dept_id: deptId, parent_id: parentId, name })
    }
    await tx(db, async c => {
      for (const item of items) {
        await c.query(
          `INSERT INTO departments(dept_id, parent_id, name, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (dept_id) DO UPDATE SET parent_id = EXCLUDED.parent_id, name = EXCLUDED.name, updated_at = now()`,
          [item.dept_id, item.parent_id, item.name]
        )
      }
      await audit(c, { origin: 'access', actor: admin, action: 'directory.departments', resource: 'departments', reason: `upserted=${items.length}` })
    })
    return { departments: items }
  })

  app.get('/v1/admin/users/:id/export', async req => {
    adminAuth(req)
    const user = (req.params as { id: string }).id
    const r = await exportRow(user, `job_id, created_at, workspace IS NOT NULL AS has_workspace, octet_length(workspace) AS workspace_bytes,
      jsonb_array_length(export->'bot'->'triggers') AS triggers, jsonb_array_length(export->'bot'->'outbox') AS messages,
      jsonb_array_length(export->'bot'->'schedules') AS schedules, jsonb_array_length(export->'bot_workspace_changes') AS workspace_changes`)
    return {
      org_user_id: user, job_id: r.job_id, created_at: new Date(r.created_at).toISOString(), has_workspace: r.has_workspace,
      counts: { triggers: r.triggers, messages: r.messages, schedules: r.schedules, workspace_changes: r.workspace_changes, ...(r.has_workspace ? { workspace_bytes: r.workspace_bytes } : {}) }
    }
  })
  app.get('/v1/admin/users/:id/export/records', async req => {
    const admin = adminAuth(req)
    const user = (req.params as { id: string }).id
    const r = await exportRow(user, 'export')
    await adminMayRead(user, admin, 'leave export')
    return r.export
  })
  app.get('/v1/admin/users/:id/export/workspace', async (req, reply) => {
    const admin = adminAuth(req)
    const user = (req.params as { id: string }).id
    const r = await exportRow(user, 'workspace')
    if (!r.workspace) throw new HttpError(404, 'not_found', 'no bot workspace in the export of this member')
    await adminMayRead(user, admin, 'leave export, bot workspace')
    return reply.type('application/gzip').send(r.workspace)
  })
  // No longer needed (the member has it, or does not want it): the export is deleted.
  app.delete('/v1/admin/users/:id/export', async (req, reply) => {
    const admin = adminAuth(req)
    const user = (req.params as { id: string }).id
    const r = await db.query('DELETE FROM leave_exports WHERE org_user_id = $1', [user])
    if (!r.rowCount) throw new HttpError(404, 'not_found', 'no export for this member')
    await audit(db, { origin: 'console', actor: admin, action: 'memory.destroy', resource: `user:${user}`, on_behalf_of: user, reason: 'leave export deleted' })
    return reply.code(204).send()
  })

  // The departed member fetches their own export from one of the devices the departure revoked, which proves itself
  // with its last refresh token (unused: a revoked device cannot refresh). Their org_token no longer works anywhere.
  async function ownExport(req: FastifyRequest, cols: string) {
    const b = body(req, 'api#/$defs/refresh_request')
    const t = (await db.query(`SELECT rt.used_at, d.device_id, d.org_user_id, d.state, d.leave_job FROM refresh_tokens rt JOIN devices d USING (device_id) WHERE rt.token_hash = $1`, [sha256(b.refresh_token)])).rows[0]
    if (!t || t.used_at) throw new HttpError(401, 'unauthorized', 'unknown or used refresh_token')
    const r = t.state === 'revoked' && t.leave_job
      ? (await db.query(`SELECT ${cols} FROM leave_exports WHERE org_user_id = $1 AND job_id = $2`, [t.org_user_id, t.leave_job])).rows[0] : undefined
    // The same answer whether the device was revoked on its own, the member is still in, or nothing was exported.
    if (!r) throw new HttpError(404, 'not_found', 'no export for this device')
    return { r, user: t.org_user_id as string, device: t.device_id as string }
  }
  app.post('/v1/access/export', async req => {
    const { r, user, device } = await ownExport(req, 'export, created_at, workspace IS NOT NULL AS has_workspace')
    await audit(db, { origin: 'access', actor: user, action: 'memory.export', resource: `user:${user}`, reason: `leave export fetched from device ${device}` })
    return { org_user_id: user, created_at: new Date(r.created_at).toISOString(), has_workspace: r.has_workspace, export: r.export }
  })
  app.post('/v1/access/export/workspace', async (req, reply) => {
    const { r, user, device } = await ownExport(req, 'workspace')
    if (!r.workspace) throw new HttpError(404, 'not_found', 'the export has no bot workspace')
    await audit(db, { origin: 'access', actor: user, action: 'memory.export', resource: `user:${user}`, reason: `leave export (bot workspace) fetched from device ${device}` })
    return reply.type('application/gzip').send(r.workspace)
  })

  // The administrative overview contains project totals. Member actions use the project service.
  app.get('/v1/admin/projects', async req => {
    adminAuth(req)
    if (!(await db.query("SELECT to_regclass('projects') AS t")).rows[0].t) return { projects: [] }
    const rows = await db.query(`SELECT p.id, p.name, p.owner_id, i.state, count(i.id)::integer AS count
      FROM projects p LEFT JOIN issues i ON i.project_id=p.id
      GROUP BY p.id,i.state ORDER BY p.created_at,p.id,i.state`)
    return { projects: rows.rows }
  })

  // The watchdog's latest probe of each service, and its own heartbeat (the row `watchdog`). Without a heartbeat
  // nobody probes, which an empty list would not tell apart from all being well: the `watchdog` row then says so.
  app.get('/v1/admin/health', async req => {
    adminAuth(req)
    const has = (await db.query("SELECT to_regclass('watchdog_health') AS t")).rows[0].t
    const rows = has ? (await db.query('SELECT target, ok, detail, checked_at, changed_at FROM watchdog_health ORDER BY target')).rows : []
    const out = rows.map(x => ({ target: x.target, ok: x.ok, ...(x.detail ? { detail: x.detail } : {}), checked_at: new Date(x.checked_at).toISOString(), changed_at: new Date(x.changed_at).toISOString() }))
    if (!out.some(x => x.target === 'watchdog')) {
      const now = new Date().toISOString()
      out.push({ target: 'watchdog', ok: false, detail: WATCHDOG_NOT_RUNNING, checked_at: now, changed_at: now })
      out.sort((x, y) => x.target < y.target ? -1 : x.target > y.target ? 1 : 0)
    }
    return out
  })

  // What the org bot (WeCom groups, observe only) decided: by default the ones it would have accepted.
  app.get('/v1/admin/org-bot/decisions', async req => {
    adminAuth(req)
    const q = req.query as Record<string, string>
    if (!(await db.query("SELECT to_regclass('org_bot_decisions') AS t")).rows[0].t) return []
    const r = await db.query(`SELECT d.decision_id, d.trigger_id, d.kind, d.would_accept, d.reason, d.at, t.trigger FROM org_bot_decisions d
      LEFT JOIN bot_triggers t ON t.org_user_id = 'org:bot' AND t.trigger_id = d.trigger_id
      WHERE ($1::boolean IS NULL OR d.would_accept = $1) ORDER BY d.at DESC, d.decision_id LIMIT $2`,
    [q.would_accept === undefined ? true : q.would_accept === 'all' ? null : q.would_accept === 'true', Math.min(Number(q.limit ?? 200) || 200, 1000)])
    return r.rows.map(x => ({
      decision_id: x.decision_id, trigger_id: x.trigger_id, kind: x.kind, would_accept: x.would_accept, ...(x.reason ? { reason: x.reason } : {}), at: new Date(x.at).toISOString(),
      ...(x.trigger ? { source: x.trigger.source, chat_id: x.trigger.meta?.chat_id, actor: x.trigger.actor, text: x.trigger.text, ...(x.trigger.addressed ? { addressed: x.trigger.addressed } : {}) } : {})
    }))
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

  app.get('/v1/admin/gitea-member-review', async req => {
    adminAuth(req)
    return { required: await getGiteaMemberReview(db) }
  })
  app.put('/v1/admin/gitea-member-review', async req => {
    const actor = adminAuth(req)
    const input = req.body as { required?: unknown } | null
    if (!input || typeof input.required !== 'boolean' || Object.keys(input).length !== 1)
      throw new HttpError(400, 'invalid_request', 'expected a single boolean required field')
    const required = input.required
    return { required: await tx(db, c => setGiteaMemberReview(c, required, actor)) }
  })

  app.get('/v1/admin/member-requests', async req => {
    adminAuth(req)
    return listMemberRequests(db, req.query as Record<string, string>)
  })
  app.post('/v1/admin/member-requests/:id/:action', async req => {
    const actor = adminAuth(req)
    const { id, action } = req.params as { id: string; action: string }
    return tx(db, c => decideMemberRequest(c, id, action, actor))
  })

  // ---------- invites (1.8.0) ----------
  app.post('/v1/admin/invites', async (req, reply) => {
    const actor = adminAuth(req)
    const { row, code } = await createInvite(db, actor, body<InviteRequest>(req, 'api#/$defs/invite_request'))
    return reply.code(201).send({ ...inviteView(row), code, join_link: joinLink(cfg.publicUrl, code!) })
  })
  app.get('/v1/admin/invites', async req => {
    adminAuth(req)
    const q = req.query as Record<string, string>
    const where: string[] = []; const args: unknown[] = []
    if (q.state && q.state !== 'all') {
      const cond = INVITE_STATE_SQL[q.state]
      if (!cond) throw new HttpError(400, 'invalid_request', 'state is one of open, used, revoked, expired, all')
      where.push(cond)
    }
    if (q.org_user_id) { args.push(q.org_user_id); where.push(`org_user_id = $${args.length}`) }
    // The next page: the invites listed after this one.
    if (q.before) { args.push(q.before); where.push(`(created_at, invite_id) < (SELECT created_at, invite_id FROM org_invites WHERE invite_id = $${args.length})`) }
    args.push(Math.min(Number(q.limit ?? 200) || 200, 1000))
    const r = await db.query(`SELECT * FROM org_invites ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, invite_id DESC LIMIT $${args.length}`, args)
    return r.rows.map(inviteView)
  })
  app.delete('/v1/admin/invites/:id', async (req, reply) => {
    const actor = adminAuth(req)
    await revokeInvite(db, actor, (req.params as { id: string }).id)
    return reply.code(204).send()
  })

  registerDirectory(app, db, cfg, {
    inviteBody: req => body<InviteRequest>(req, 'api#/$defs/invite_request'),
    decideDevice: (c, device, action, actor) => decideDevice(c, device, action, actor, 'access'),
    removeMember: (c, member, actor) => depart(c, member, actor, 'org.remove', 'access')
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
