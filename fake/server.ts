#!/usr/bin/env node
// In-memory fake of Cloister API v1 (contracts/v1/api.md) with a fake WeCom.
// Every request body and every response body is validated against contracts v1, so the fake
// cannot drift from the schemas: a request that does not conform gets 400, and a response
// that does not conform is a bug in the fake and fails with 500.
//
// Fake-only control endpoints live under /_fake (see README.md). Tokens are opaque random
// strings, not JWTs. State is lost on restart.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadContracts, V1_DIR } from '@precinct/cloister-contracts'

type Json = Record<string, any>
type Holder = { kind: 'device' | 'task' | 'cloud_bot'; id: string }

export interface FakeOptions {
  port?: number
  host?: string
  /** Devices start pending until POST /_fake/devices/{id}/approve. Default false (auto-approve). */
  requireApproval?: boolean
  /** Bearer secret gatehouse-cloister presents on /v1/gateway/*. */
  gatewaySecret?: string
  orgId?: string
  /** Validate responses too (default true). */
  strictResponses?: boolean
  log?: (line: string) => void
}

class HttpError extends Error {
  status: number; code: string; extra: Json
  constructor(status: number, code: string, message: string, extra: Json = {}) { super(message); this.status = status; this.code = code; this.extra = extra }
}

const API_VERSION = '1.0.0'
const ORG_TOKEN_TTL_S = 15 * 60
const DEFAULT_LEASE_TTL_S = 1800
const now = () => new Date()
const iso = (d: Date = now()) => d.toISOString()
const plus = (s: number) => iso(new Date(Date.now() + s * 1000))
const rid = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')

export async function startFake(opts: FakeOptions = {}) {
  const contracts = loadContracts()
  const orgId = opts.orgId ?? 'org_fake'
  const gwSecret = opts.gatewaySecret ?? 'fake-gw-secret'
  const strict = opts.strictResponses ?? true
  const log = opts.log ?? (() => {})
  const basePolicy = JSON.parse(readFileSync(join(V1_DIR, 'examples/valid/policy.snapshot.json'), 'utf8'))

  // ---------------- state ----------------
  const users = new Map<string, { org_user_id: string; display_name: string; department: string }>()
  const devices = new Map<string, Json>()                      // device_id -> api#/$defs/device
  const refresh = new Map<string, string>()                    // refresh_token -> device_id
  const orgTokens = new Map<string, { user: string; device: string; exp: number }>()
  const bizTokens = new Map<string, { user: string; scope: string; exp: number }>()
  const gwTokens = new Map<string, { user: string; exp: number; device?: string; instance?: string; workspace?: string; data_class: string; department?: string }>()
  const workspaceKeys = new Map<string, Json>()                // user -> workspace_key
  const policy = { version: basePolicy.policy_version as number, rules: structuredClone(basePolicy.rules) as Json }
  const leases = new Map<string, { lease: Json; token: string }>() // `${user}|${resource}`
  const blobs = new Map<string, Buffer>()                        // `${user}|${sha}`
  const revisions = new Map<string, Json[]>()                    // `${user}|${ws}`
  const streams = new Map<string, { data: Buffer; segments: Json[] }>() // `${user}|${ws}|${stream}`
  const botChanges = new Map<string, Json[]>()                   // user -> sqlite_change[]
  const instances = new Map<string, Json[]>()                    // user -> BotInstance[]
  const tasks = new Map<string, { user: string; device: string; spec: Json; state: Json; events: Json[] }>()
  const snapshots = new Map<string, { user: string; snap: Json }>()
  const audit: Json[] = []
  const auditIds = new Set<string>()
  const outbox: Json[] = []
  const triggers: Json[] = []
  const localTasks = new Map<string, { user: string; task: Json; updates: Json[] }>() // `${user}|${task_id}`
  const streamsByDevice = new Map<string, Set<ServerResponse>>()
  const eventLog: { device: string; ev: Json }[] = []
  let eventSeq = 0

  // ---------------- helpers ----------------
  const check = (ref: string, data: unknown, status = 400) => {
    const r = contracts.validate(ref, data)
    if (!r.ok) throw new HttpError(status, status === 400 ? 'invalid_request' : 'fake_contract_violation', `${ref}: ${r.errors.join('; ')}`)
  }
  const out = (ref: string | null, data: any) => { if (ref && strict) check(ref, data, 500); return data }
  const ensureUser = (id: string) => {
    if (!users.has(id)) {
      users.set(id, { org_user_id: id, display_name: id, department: 'default' })
      instances.set(id, [{ instance_id: `bi_cloud_${id}`, org_user_id: id, kind: 'cloud', state: 'active', last_seen: iso() }])
    }
    return users.get(id)!
  }
  const addAudit = (rec: Json) => {
    const full = { id: rid('aud'), ts: iso(), result: 'ok', ...rec }
    out('audit-record', full); audit.push(full); auditIds.add(full.id)
  }
  const publicLease = (l: Json) => { const { lease_token: _t, ...rest } = l; return rest }
  const policySnapshot = (user: string) => out('policy', {
    policy_version: policy.version, org_id: orgId, org_user_id: user, department: users.get(user)?.department,
    issued_at: iso(), layers: [{ level: 'edition', target: 'enterprise', version: policy.version }], rules: policy.rules
  })
  const keyFor = (user: string) => {
    if (!workspaceKeys.has(user)) workspaceKeys.set(user, { key_version: 1, alg: 'AES-256-GCM', key_b64: randomBytes(32).toString('base64'), not_after: plus(7 * 86400) })
    return workspaceKeys.get(user)!
  }
  const push = (device: string, ev: Json) => {
    const full = { id: String(++eventSeq), at: iso(), ...ev }
    out('api#/$defs/server_event', full)
    eventLog.push({ device, ev: full })
    for (const res of streamsByDevice.get(device) ?? []) res.write(`id: ${full.id}\nevent: ${full.type}\ndata: ${JSON.stringify(full)}\n\n`)
  }
  const pushUser = (user: string, ev: Json) => { for (const d of devices.values()) if (d.org_user_id === user && d.state === 'approved') push(d.device_id, ev) }

  // ---------------- auth ----------------
  const bearer = (req: IncomingMessage) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  const orgAuth = (req: IncomingMessage) => {
    const t = orgTokens.get(bearer(req))
    if (!t) throw new HttpError(401, 'unauthorized', 'missing or unknown org_token')
    const dev = devices.get(t.device)!
    if (dev.state === 'revoked') throw new HttpError(401, 'revoked', 'device removed from organization', { wipe: true })
    if (t.exp < Date.now()) throw new HttpError(401, 'unauthorized', 'org_token expired')
    return { user: t.user, device: t.device }
  }
  const bizAuth = (req: IncomingMessage, scopePrefix: string) => {
    const t = bizTokens.get(bearer(req))
    if (!t || t.exp < Date.now() || !t.scope.startsWith(scopePrefix)) throw new HttpError(401, 'unauthorized', `business_token with scope ${scopePrefix}* required`)
    return t
  }
  const orgOrBiz = (req: IncomingMessage, scope: string) => {
    if (bizTokens.has(bearer(req))) { const t = bizAuth(req, scope); return { user: t.user, device: '' } }
    return orgAuth(req)
  }
  const gwAuth = (req: IncomingMessage) => { if (bearer(req) !== gwSecret) throw new HttpError(401, 'unauthorized', 'gateway service secret required') }

  const grant = (deviceId: string) => {
    const dev = devices.get(deviceId)!
    const u = users.get(dev.org_user_id)!
    const rt = rid('rt'); refresh.set(rt, deviceId)
    const g: Json = { org_id: orgId, org_user_id: u.org_user_id, display_name: u.display_name, department: u.department, device_id: deviceId, device_state: dev.state === 'approved' ? 'approved' : 'pending', refresh_token: rt }
    if (dev.state === 'approved') {
      const tok = rid('ot'); orgTokens.set(tok, { user: u.org_user_id, device: deviceId, exp: Date.now() + ORG_TOKEN_TTL_S * 1000 })
      Object.assign(g, { org_token: tok, expires_at: plus(ORG_TOKEN_TTL_S), policy_version: policy.version, workspace_keys: [keyFor(u.org_user_id)] })
    }
    return out('api#/$defs/token_grant', g)
  }

  // ---------------- leases ----------------
  const leaseKey = (user: string, resource: string) => `${user}|${resource}`
  const currentLease = (user: string, resource: string) => {
    const l = leases.get(leaseKey(user, resource))
    if (l && l.lease.state === 'held' && Date.parse(l.lease.expires_at) < Date.now()) l.lease.state = 'expired'
    return l
  }
  const newLease = (user: string, resource: string, holder: Holder, ttl = DEFAULT_LEASE_TTL_S) => {
    const prev = leases.get(leaseKey(user, resource))
    const token = rid('lt')
    const lease = { resource, lease_token: token, generation: (prev?.lease.generation ?? 0) + 1, holder, state: 'held', acquired_at: iso(), expires_at: plus(ttl), ttl_s: ttl }
    leases.set(leaseKey(user, resource), { lease, token })
    return out('lease', lease)
  }
  const requireLease = (user: string, resource: string, token: string | undefined) => {
    const l = currentLease(user, resource)
    if (!l || l.lease.state !== 'held' || l.token !== token) throw new HttpError(409, 'lease_conflict', `lease_token is not the current holder of ${resource}`, l ? { current: publicLease(l.lease) } : {})
    return l
  }
  const deviceOfHolder = (h: Holder) => (h.kind === 'device' ? h.id : null)
  const notifyLease = (user: string, lease: Json, holderDevice: string | null) => {
    for (const d of devices.values()) if (d.org_user_id === user && d.state === 'approved')
      push(d.device_id, { type: 'lease.changed', lease: d.device_id === holderDevice ? lease : publicLease(lease) })
  }

  // ---------------- tasks ----------------
  const emit = (taskId: string, ev: Json) => {
    const t = tasks.get(taskId)!
    const full = { task_id: taskId, ...(t.spec.ticket_id ? { ticket_id: t.spec.ticket_id } : {}), seq: t.events.length + 1, ts: iso(), ...ev }
    out('event', full); t.events.push(full)
    t.state.last_event_seq = full.seq; t.state.updated_at = full.ts
    pushUser(t.user, { type: 'task.event', event: full })
    return full
  }
  const snapshotTask = (taskId: string) => {
    const t = tasks.get(taskId)!
    const revs = revisions.get(`${t.user}|${t.spec.workspace_id}`) ?? []
    const snap = out('snapshot', {
      snapshot_id: rid('snap'), task_id: taskId, workspace_id: t.spec.workspace_id, revision: revs.at(-1)?.revision ?? 0,
      session_id: t.state.session_id, created_at: iso(), session_files: [],
      profile_lock: { profile: 'worker', dsh_version: t.spec.dsh_version, bundles: [{ name: '@precinct/platform-core', version: '0.0.0-fake' }] },
      metadata: { tokens_used: 0, last_event_seq: t.events.length }
    })
    snapshots.set(snap.snapshot_id, { user: t.user, snap })
    return snap
  }
  const returnLease = (taskId: string) => {
    const t = tasks.get(taskId)!
    const resource = `workspace:${t.spec.workspace_id}`
    const l = currentLease(t.user, resource)
    if (l && l.lease.holder.kind === 'task' && l.lease.holder.id === taskId && t.device) {
      const lease = newLease(t.user, resource, { kind: 'device', id: t.device })
      notifyLease(t.user, lease, t.device)
    }
  }

  // ---------------- bot ----------------
  const activeInstance = (user: string) => (instances.get(user) ?? []).find(i => i.state === 'active')
  const fanOut = (user: string, msg: Json) => { out('outbox-message', msg); outbox.push({ user, ...msg }); pushUser(user, { type: 'outbox.message', message: msg }) }
  const routeTrigger = (user: string, trigger: Json) => {
    out('trigger', trigger); triggers.push({ user, ...trigger })
    const active = activeInstance(user)
    if (active?.kind === 'device') push(active.device_id, { type: 'bot.turn', turn: { turn_id: rid('turn'), triggers: [trigger] } })
    else fanOut(user, { id: rid('out'), channel: trigger.channel ?? { source: 'client', thread: 'main', address: {} }, text: `（假云端 bot）收到：${trigger.text}`, kind: 'reply', at: iso() })
  }

  // ---------------- routing ----------------
  type Ctx = { req: IncomingMessage; res: ServerResponse; url: URL; params: string[]; body: () => Promise<any>; raw: () => Promise<Buffer> }
  type Handler = (c: Ctx) => Promise<{ status?: number; ref?: string | null; body?: any; headers?: Json; rawBody?: Buffer } | void>
  const routes: { method: string; re: RegExp; h: Handler }[] = []
  const on = (method: string, path: string, h: Handler) => routes.push({ method, re: new RegExp(`^${path.replace(/\{[^}]+\}/g, '([^/]+)')}$`), h })
  const json = async (c: Ctx, ref: string) => { const b = await c.body(); check(ref, b); return b }

  on('GET', '/v1/health', async () => ({ ref: null, body: { status: 'ok', version: API_VERSION, fake: true } }))

  // access
  on('GET', '/v1/access/wecom/authorize', async ({ url }) => {
    const redirect = url.searchParams.get('redirect_uri')
    if (!redirect) throw new HttpError(400, 'invalid_request', 'redirect_uri required')
    const user = url.searchParams.get('fake_user') ?? 'zhangsan'
    const to = new URL(redirect); to.searchParams.set('code', `fake:${user}`); to.searchParams.set('state', url.searchParams.get('state') ?? '')
    return { status: 302, headers: { location: to.toString() }, ref: null }
  })
  on('POST', '/v1/access/join', async c => {
    const b = await json(c, 'api#/$defs/join_request')
    const m = /^fake:([A-Za-z0-9][A-Za-z0-9._@-]*)$/.exec(b.code)
    if (!m) throw new HttpError(400, 'invalid_request', 'fake WeCom accepts code "fake:<userid>"')
    const u = ensureUser(m[1])
    const device = { device_id: rid('dev'), org_user_id: u.org_user_id, name: b.device.name, platform: b.device.platform, state: opts.requireApproval ? 'pending' : 'approved', registered_at: iso(), ...(opts.requireApproval ? {} : { approved_at: iso() }) }
    devices.set(device.device_id, device)
    addAudit({ origin: 'access', actor: u.org_user_id, action: 'device.register', resource: `device:${device.device_id}` })
    return { body: grant(device.device_id) }
  })
  on('POST', '/v1/access/refresh', async c => {
    const b = await json(c, 'api#/$defs/refresh_request')
    const deviceId = refresh.get(b.refresh_token)
    if (!deviceId) throw new HttpError(401, 'unauthorized', 'unknown refresh_token')
    const dev = devices.get(deviceId)!
    if (dev.state === 'revoked' || dev.state === 'rejected') throw new HttpError(401, 'revoked', `device ${dev.state}`, { wipe: true })
    if (dev.state === 'pending') throw new HttpError(403, 'device_pending', 'waiting for admin approval')
    refresh.delete(b.refresh_token)
    return { body: grant(deviceId) }
  })
  on('POST', '/v1/access/leave', async c => {
    const a = orgAuth(c.req)
    devices.get(a.device)!.state = 'revoked'
    addAudit({ origin: 'access', actor: a.user, action: 'org.leave', resource: `device:${a.device}` })
    return { status: 204 }
  })
  on('GET', '/v1/access/devices/self', async c => ({ ref: 'api#/$defs/device', body: devices.get(orgAuth(c.req).device) }))
  on('GET', '/v1/access/policy', async c => {
    const a = orgAuth(c.req)
    if (c.req.headers['if-none-match'] === `"${policy.version}"`) return { status: 304 }
    return { body: policySnapshot(a.user), headers: { etag: `"${policy.version}"` } }
  })
  on('GET', '/v1/access/stream', async ({ req, res }) => {
    const a = orgAuth(req)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    res.write(': connected\n\n')
    const last = Number(req.headers['last-event-id'] ?? 0)
    for (const e of eventLog) if (e.device === a.device && Number(e.ev.id) > last) res.write(`id: ${e.ev.id}\nevent: ${e.ev.type}\ndata: ${JSON.stringify(e.ev)}\n\n`)
    const set = streamsByDevice.get(a.device) ?? new Set(); set.add(res); streamsByDevice.set(a.device, set)
    req.on('close', () => set.delete(res))
    return { rawBody: undefined, status: -1 }
  })

  // sync: blobs
  on('POST', '/v1/sync/blobs/missing', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/blobs_missing_request')
    return { ref: 'api#/$defs/blobs_missing_response', body: { missing: b.sha256.filter((h: string) => !blobs.has(`${a.user}|${h}`)) } }
  })
  on('PUT', '/v1/sync/blobs/{sha}', async c => {
    const a = orgAuth(c.req); const data = await c.raw(); const sha = c.params[0]
    if (sha256(data) !== sha) throw new HttpError(400, 'invalid_request', 'sha256 of body does not match path')
    blobs.set(`${a.user}|${sha}`, data)
    return { ref: 'sync-object#/$defs/blob', body: { kind: 'blob', sha256: sha, size: data.length } }
  })
  on('GET', '/v1/sync/blobs/{sha}', async c => {
    const a = orgAuth(c.req); const data = blobs.get(`${a.user}|${c.params[0]}`)
    if (!data) throw new HttpError(404, 'not_found', 'blob not found')
    return { rawBody: data }
  })
  // sync: org workspace registry
  const orgWorkspaces = new Map<string, Json>()
  on('GET', '/v1/sync/workspaces', async c => {
    const a = orgAuth(c.req)
    const list = [...orgWorkspaces.entries()].filter(([k]) => k.startsWith(`${a.user}|`)).map(([, w]) => ({ ...w, latest_revision: (revisions.get(`${a.user}|${w.workspace_id}`) ?? []).at(-1)?.revision ?? 0 }))
    return { body: list }
  })
  on('PUT', '/v1/sync/workspaces/{ws}', async c => {
    const a = orgAuth(c.req); const ws = decodeURIComponent(c.params[0]); const b = await json(c, 'api#/$defs/workspace_meta')
    const order = ['public', 'internal', 'confidential']
    const prev = orgWorkspaces.get(`${a.user}|${ws}`)
    if (prev && order.indexOf(b.data_class) < order.indexOf(prev.data_class)) throw new HttpError(403, 'forbidden', 'data_class cannot be lowered')
    const w = { workspace_id: ws, name: b.name, data_class: b.data_class, created_at: prev?.created_at ?? iso(), updated_at: iso() }
    orgWorkspaces.set(`${a.user}|${ws}`, w)
    return { status: prev ? 200 : 201, ref: 'api#/$defs/org_workspace', body: { ...w, latest_revision: (revisions.get(`${a.user}|${ws}`) ?? []).at(-1)?.revision ?? 0 } }
  })
  on('POST', '/v1/access/gateway-token', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/gateway_token_request')
    const w = orgWorkspaces.get(`${a.user}|${b.workspace_id}`)
    if (!w) throw new HttpError(404, 'not_found', `org workspace ${b.workspace_id} is not registered`)
    const r = policy.rules
    if (r.executors?.local?.enabled === false || r.workspaces?.local_org_workspace?.enabled === false) throw new HttpError(403, 'forbidden', 'policy does not allow running org workspaces on devices')
    const tok = rid('gwt'); const exp = Date.now() + 3600e3
    gwTokens.set(tok, { user: a.user, exp, device: a.device, instance: a.device, workspace: b.workspace_id, data_class: w.data_class })
    return { ref: 'api#/$defs/gateway_token_grant', body: { gateway_token: tok, expires_at: iso(new Date(exp)), ...(process.env.FAKE_GATEWAY_URL ? { gateway_url: process.env.FAKE_GATEWAY_URL } : {}), workspace_id: b.workspace_id, data_class: w.data_class } }
  })
  on('POST', '/v1/access/bot-gateway-token', async c => {
    const a = orgAuth(c.req)
    if (policy.rules.executors?.local?.enabled === false) throw new HttpError(403, 'forbidden', 'policy does not allow running the bot on devices')
    const tok = rid('gwt'); const exp = Date.now() + 3600e3
    gwTokens.set(tok, { user: a.user, exp, device: a.device, instance: a.device, data_class: 'internal' })
    return { ref: 'api#/$defs/bot_gateway_token_grant', body: { gateway_token: tok, expires_at: iso(new Date(exp)), ...(process.env.FAKE_GATEWAY_URL ? { gateway_url: process.env.FAKE_GATEWAY_URL } : {}), data_class: 'internal' } }
  })
  // sync: revisions
  on('POST', '/v1/sync/workspaces/{ws}/revisions', async c => {
    const a = orgAuth(c.req); const ws = decodeURIComponent(c.params[0]); const b = await json(c, 'api#/$defs/revision_commit')
    const l = requireLease(a.user, `workspace:${ws}`, b.lease_token)
    const list = revisions.get(`${a.user}|${ws}`) ?? []
    const latest = list.at(-1)
    if ((latest?.revision ?? 0) !== b.parent) throw new HttpError(409, 'revision_conflict', `parent ${b.parent} is not latest`, latest ? { current: latest } : {})
    const missing = b.entries.filter((e: Json) => !blobs.has(`${a.user}|${e.sha256}`)).map((e: Json) => e.path)
    if (missing.length) throw new HttpError(400, 'invalid_request', `blobs missing for: ${missing.join(', ')}`)
    const rev = { kind: 'revision', workspace_id: ws, revision: b.parent + 1, parent: b.parent, created_at: iso(), author: l.lease.holder, lease_generation: l.lease.generation, entries: b.entries }
    list.push(rev); revisions.set(`${a.user}|${ws}`, list)
    addAudit({ origin: 'sync', actor: a.user, action: 'sync.commit', resource: `workspace:${ws}@${rev.revision}`, workspace_id: ws })
    return { status: 201, ref: 'sync-object#/$defs/revision', body: rev }
  })
  on('GET', '/v1/sync/workspaces/{ws}/revisions/{n}', async c => {
    const a = orgAuth(c.req); const list = revisions.get(`${a.user}|${decodeURIComponent(c.params[0])}`) ?? []
    const rev = c.params[1] === 'latest' ? list.at(-1) : list.find(r => r.revision === Number(c.params[1]))
    if (!rev) throw new HttpError(404, 'not_found', 'revision not found')
    return { ref: 'sync-object#/$defs/revision', body: rev }
  })
  // sync: streams
  const streamOf = (user: string, ws: string, stream: string) => {
    const k = `${user}|${ws}|${stream}`
    if (!streams.has(k)) streams.set(k, { data: Buffer.alloc(0), segments: [] })
    return streams.get(k)!
  }
  on('POST', '/v1/sync/workspaces/{ws}/streams/{stream}', async c => {
    const a = orgAuth(c.req); const ws = decodeURIComponent(c.params[0]); const stream = decodeURIComponent(c.params[1])
    const data = await c.raw()
    // Checked after the body is read, right before mutating, so a lease lost mid-upload is fenced.
    requireLease(a.user, `workspace:${ws}`, c.url.searchParams.get('lease_token') ?? undefined)
    const s = streamOf(a.user, ws, stream)
    const offset = Number(c.url.searchParams.get('offset'))
    if (offset !== s.data.length) throw new HttpError(409, 'offset_conflict', `offset must be ${s.data.length}`)
    if (!data.length || data.length > 4194304) throw new HttpError(400, 'invalid_request', 'segment must be 1 byte to 4 MiB')
    const seg = { kind: 'segment', workspace_id: ws, stream, index: s.segments.length, offset, length: data.length, sha256: sha256(data) }
    s.data = Buffer.concat([s.data, data]); s.segments.push(seg)
    return { ref: 'sync-object#/$defs/segment', body: seg }
  })
  on('GET', '/v1/sync/workspaces/{ws}/streams/{stream}', async c => {
    const a = orgAuth(c.req); const ws = decodeURIComponent(c.params[0]); const stream = decodeURIComponent(c.params[1]); const s = streamOf(a.user, ws, stream)
    return { ref: 'api#/$defs/stream_info', body: { workspace_id: ws, stream, length: s.data.length, segments: s.segments } }
  })
  on('GET', '/v1/sync/workspaces/{ws}/streams/{stream}/data', async c => {
    const a = orgAuth(c.req); const s = streamOf(a.user, decodeURIComponent(c.params[0]), decodeURIComponent(c.params[1]))
    return { rawBody: s.data.subarray(Number(c.url.searchParams.get('offset') ?? 0)) }
  })
  // sync: bot workspace change stream
  const IMMUTABLE = new Set(['trigger', 'decision', 'effect', 'outbox', 'memory'])
  on('POST', '/v1/sync/bot/changes', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/bot_changes_push')
    const l = currentLease(a.user, `bot:${a.user}`)
    const holder = !!l && l.lease.state === 'held' && l.token === b.lease_token
    const list = botChanges.get(a.user) ?? []; botChanges.set(a.user, list)
    const accepted: Json[] = []; const conflicts: Json[] = []
    for (const ch of b.changes) {
      if (!holder && !(IMMUTABLE.has(ch.table) && ch.op === 'insert')) { conflicts.push(ch); continue }
      const full = { ...ch, kind: 'sqlite_change', bot_user_id: a.user, seq: list.length + 1 }
      list.push(full); accepted.push(full)
    }
    return { ref: 'api#/$defs/bot_changes_page', body: { changes: accepted, last_seq: list.length, ...(conflicts.length ? { conflicts } : {}) } }
  })
  on('GET', '/v1/sync/bot/changes', async c => {
    const a = orgAuth(c.req); const list = botChanges.get(a.user) ?? []
    const after = Number(c.url.searchParams.get('after') ?? 0); const limit = Number(c.url.searchParams.get('limit') ?? 500)
    const page = list.filter(x => x.seq > after).slice(0, limit)
    return { ref: 'api#/$defs/bot_changes_page', body: { changes: page, last_seq: page.at(-1)?.seq ?? after } }
  })

  // leases
  const res = (c: Ctx) => {
    const r = decodeURIComponent(c.params[0])
    if (!/^(workspace|bot):/.test(r)) throw new HttpError(400, 'invalid_request', 'resource must be workspace:<id> or bot:<org_user_id>')
    if (r.startsWith('bot:') && r !== `bot:${orgAuth(c.req).user}`) throw new HttpError(403, 'forbidden', 'only your own bot workspace')
    return r
  }
  // Same rules as services/sync: acquire for your own device; a device target must be your approved device.
  const checkTarget = (user: string, h: Holder) => {
    if (h.kind !== 'device') return
    const d = devices.get(h.id)
    if (!d || d.org_user_id !== user || d.state !== 'approved') throw new HttpError(403, 'forbidden', `device ${h.id} is not an approved device of ${user}`)
  }
  on('GET', '/v1/leases/{r}', async c => {
    const a = orgAuth(c.req); const l = currentLease(a.user, res(c))
    if (!l) throw new HttpError(404, 'not_found', 'no lease')
    return { ref: 'lease', body: publicLease(l.lease) }
  })
  on('POST', '/v1/leases/{r}/acquire', async c => {
    const a = orgAuth(c.req); const r = res(c); const b = await json(c, 'api#/$defs/lease_acquire')
    if (b.holder.kind !== 'device' || b.holder.id !== a.device) throw new HttpError(403, 'forbidden', 'acquire with holder = your own device; use transfer to hand over')
    const l = currentLease(a.user, r)
    if (l && l.lease.state === 'held') throw new HttpError(409, 'lease_conflict', `${r} is held`, { current: publicLease(l.lease) })
    const lease = newLease(a.user, r, b.holder, b.ttl_s)
    notifyLease(a.user, lease, deviceOfHolder(b.holder))
    return { body: lease }
  })
  on('POST', '/v1/leases/{r}/renew', async c => {
    const a = orgAuth(c.req); const r = res(c); const b = await json(c, 'api#/$defs/lease_token_body')
    const l = requireLease(a.user, r, b.lease_token)
    l.lease.expires_at = plus(l.lease.ttl_s)
    return { ref: 'lease', body: l.lease }
  })
  on('POST', '/v1/leases/{r}/release', async c => {
    const a = orgAuth(c.req); const r = res(c); const b = await json(c, 'api#/$defs/lease_token_body')
    const l = requireLease(a.user, r, b.lease_token)
    l.lease.state = 'released'; l.token = ''
    notifyLease(a.user, l.lease, null)
    return { ref: 'lease', body: publicLease(l.lease) }
  })
  on('POST', '/v1/leases/{r}/transfer', async c => {
    const a = orgAuth(c.req); const r = res(c); const b = await json(c, 'api#/$defs/lease_transfer')
    requireLease(a.user, r, b.lease_token)
    checkTarget(a.user, b.to)
    const lease = newLease(a.user, r, b.to)
    notifyLease(a.user, lease, deviceOfHolder(b.to))
    return { body: lease }
  })
  on('POST', '/v1/leases/{r}/reclaim', async c => {
    const a = orgAuth(c.req); const r = res(c); const b = await json(c, 'api#/$defs/lease_reclaim')
    checkTarget(a.user, b.to)
    const l = currentLease(a.user, r)
    if (l) l.lease.state = 'reclaimed'
    const lease = newLease(a.user, r, b.to)
    addAudit({ origin: 'sync', actor: a.user, action: 'lease.reclaim', resource: r, reason: b.reason })
    notifyLease(a.user, lease, deviceOfHolder(b.to))
    return { body: lease }
  })

  // tasks
  on('POST', '/v1/tasks', async c => {
    const a = orgOrBiz(c.req, 'task.launch'); const b = await json(c, 'api#/$defs/task_request')
    const resource = `workspace:${b.workspace_id}`
    const l = currentLease(a.user, resource)
    const ok = l && l.lease.state === 'held' && (b.lease_token ? l.token === b.lease_token : l.lease.holder.kind === 'device' && l.lease.holder.id === a.device)
    if (!ok) throw new HttpError(409, 'lease_conflict', 'device must hold the workspace lease before dispatch', l ? { current: publicLease(l.lease) } : {})
    if (!(revisions.get(`${a.user}|${b.workspace_id}`) ?? []).some(r => r.revision === b.revision)) throw new HttpError(409, 'revision_conflict', `revision ${b.revision} not synced`)
    const taskId = rid('task')
    // The device that held the lease gets it back on pause/end, also for biz:task.launch callers.
    const returnDevice = l!.lease.holder.kind === 'device' ? l!.lease.holder.id : a.device
    const lease = newLease(a.user, resource, { kind: 'task', id: taskId })
    notifyLease(a.user, lease, null)
    const gw = rid('gwt'); gwTokens.set(gw, { user: a.user, exp: Date.now() + 3600e3, instance: taskId, workspace: b.workspace_id, data_class: b.data_class })
    const spec = out('task-spec', {
      task_id: taskId, ...(b.ticket_id ? { ticket_id: b.ticket_id } : {}), org_id: orgId, org_user_id: a.user, workspace_id: b.workspace_id,
      lease_token: lease.lease_token, executor: { kind: 'cloud', tier: b.tier }, profile: 'worker', dsh_version: '0.2.1-rc.3',
      workspace_source: { kind: 'sync', workspace_id: b.workspace_id, revision: b.revision }, ...(b.session_id ? { session_id: b.session_id } : {}),
      prompt: b.prompt, attachments: b.attachments ?? [], mandate_ref: b.mandate_ref, env_policy: 'strip_secrets',
      tokens: { gateway_key_ref: `fake:${gw}`, business_tokens: (b.business_scopes ?? []).map((s: string) => ({ scope: s, ttl_s: 3600 })) },
      limits: b.limits ?? {}, data_class: b.data_class, created_at: iso()
    })
    const state = { task_id: taskId, ...(b.ticket_id ? { ticket_id: b.ticket_id } : {}), workspace_id: b.workspace_id, state: 'running', tier: b.tier, session_id: b.session_id ?? rid('session'), last_event_seq: 0, updated_at: iso() }
    tasks.set(taskId, { user: a.user, device: returnDevice, spec, state, events: [] })
    emit(taskId, { type: 'started', summary: '已在云端开始（假执行器）' })
    addAudit({ origin: 'orchestrator', actor: a.user, action: 'task.create', resource: `task:${taskId}`, workspace_id: b.workspace_id, task_id: taskId, data_class: b.data_class })
    return { status: 201, ref: 'api#/$defs/task_state', body: state }
  })
  const task = (c: Ctx) => {
    const a = orgAuth(c.req); const t = tasks.get(c.params[0])
    if (!t || t.user !== a.user) throw new HttpError(404, 'not_found', 'task not found')
    return t
  }
  on('GET', '/v1/tasks/{id}', async c => ({ ref: 'api#/$defs/task_state', body: task(c).state }))
  on('GET', '/v1/tasks/{id}/events', async c => {
    const after = Number(c.url.searchParams.get('after') ?? 0)
    return { ref: null, body: task(c).events.filter(e => e.seq > after) }
  })
  on('POST', '/v1/tasks/{id}/pause', async c => {
    const t = task(c)
    if (t.state.state !== 'running') throw new HttpError(409, 'invalid_state', `task is ${t.state.state}`)
    const snap = snapshotTask(t.state.task_id)
    t.state.state = 'paused'; t.state.snapshot_id = snap.snapshot_id
    emit(t.state.task_id, { type: 'paused', summary: '已暂停并保存快照', snapshot_id: snap.snapshot_id })
    returnLease(t.state.task_id)
    return { ref: 'snapshot', body: snap }
  })
  on('POST', '/v1/tasks/{id}/resume', async c => {
    const t = task(c); const b = await json(c, 'api#/$defs/task_resume')
    if (t.state.state !== 'paused') throw new HttpError(409, 'invalid_state', `task is ${t.state.state}`)
    const resource = `workspace:${t.spec.workspace_id}`
    const l = currentLease(t.user, resource)
    if (l && l.lease.state === 'held' && !(l.lease.holder.kind === 'device' && l.lease.holder.id === t.device))
      throw new HttpError(409, 'lease_conflict', 'workspace lease is held elsewhere', { current: publicLease(l.lease) })
    if (l) l.lease.state = 'reclaimed'
    const lease = newLease(t.user, resource, { kind: 'task', id: t.state.task_id })
    notifyLease(t.user, lease, null)
    t.state.state = 'running'; if (b.tier) t.state.tier = b.tier
    emit(t.state.task_id, { type: 'resumed', summary: `已从快照 ${b.snapshot_id ?? t.state.snapshot_id} 恢复，同 session 续跑` })
    return { ref: 'api#/$defs/task_state', body: t.state }
  })
  on('POST', '/v1/tasks/{id}/cancel', async c => {
    const t = task(c)
    t.state.state = 'cancelled'
    emit(t.state.task_id, { type: 'dropped', summary: '已取消' })
    returnLease(t.state.task_id)
    return { ref: 'api#/$defs/task_state', body: t.state }
  })
  on('POST', '/v1/tasks/{id}/approve', async c => {
    const t = task(c); const b = await json(c, 'api#/$defs/task_approve')
    emit(t.state.task_id, { type: 'progress', summary: `审批 ${b.approval_id}：${b.decision}` })
    return { ref: 'api#/$defs/task_state', body: t.state }
  })
  on('POST', '/v1/tasks/{id}/answer', async c => {
    const t = task(c); const b = await json(c, 'api#/$defs/task_answer')
    emit(t.state.task_id, { type: 'progress', summary: `已收到回答 ${b.question_id}` })
    return { ref: 'api#/$defs/task_state', body: t.state }
  })
  on('GET', '/v1/snapshots/{id}', async c => {
    const a = orgAuth(c.req); const s = snapshots.get(c.params[0])
    if (!s || s.user !== a.user) throw new HttpError(404, 'not_found', 'snapshot not found')
    return { ref: 'snapshot', body: s.snap }
  })

  // bot
  on('GET', '/v1/bot/instances', async c => ({ ref: null, body: instances.get(orgAuth(c.req).user) ?? [] }))
  on('POST', '/v1/bot/instances', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/bot_instance_register')
    const dev = devices.get(b.device_id)
    if (!dev || dev.org_user_id !== a.user || dev.state !== 'approved') throw new HttpError(403, 'forbidden', 'device must be an approved device of the caller')
    const list = instances.get(a.user)!
    let inst = list.find(i => i.device_id === b.device_id)
    if (!inst) { inst = { instance_id: rid('bi'), org_user_id: a.user, kind: 'device', device_id: b.device_id, ...(b.display_name ? { display_name: b.display_name } : {}), state: 'standby', last_seen: iso() }; list.push(inst) }
    return { status: 201, ref: 'bot-instance', body: inst }
  })
  on('POST', '/v1/bot/instances/{id}/activate', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/bot_activate')
    const list = instances.get(a.user)!; const target = list.find(i => i.instance_id === c.params[0])
    if (!target) throw new HttpError(404, 'not_found', 'instance not found')
    const current = list.find(i => i.state === 'active')
    if (current?.kind === 'device' && current !== target && !b.force && !streamsByDevice.get(current.device_id)?.size)
      throw new HttpError(409, 'lease_conflict', 'active device instance is unreachable; retry with force to reclaim')
    for (const i of list) i.state = i === target ? 'active' : 'standby'
    const holder: Holder = target.kind === 'cloud' ? { kind: 'cloud_bot', id: target.instance_id } : { kind: 'device', id: target.device_id }
    const prev = currentLease(a.user, `bot:${a.user}`); if (prev) prev.lease.state = b.force ? 'reclaimed' : 'released'
    const lease = newLease(a.user, `bot:${a.user}`, holder)
    target.lease_generation = lease.generation; target.last_seen = iso()
    if (b.force) addAudit({ origin: 'bothost', actor: a.user, action: 'lease.reclaim', resource: `bot:${a.user}`, reason: 'forced primary switch' })
    notifyLease(a.user, lease, deviceOfHolder(holder))
    pushUser(a.user, { type: 'bot.instance', instance: target })
    return { ref: 'bot-instance', body: target }
  })
  on('POST', '/v1/bot/messages', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/client_message')
    const thread = b.thread_id ?? 'main'
    const trigger = { id: `trg_client_${sha256(Buffer.from(`${a.user}|${b.client_msg_id}`)).slice(0, 32)}`, source: 'client', threads: [{ source: 'client', id: thread }], actor: { source: 'client', id: a.user }, human: true, addressed: 'direct', at: iso(), text: b.text, channel: { source: 'client', thread, address: { device: a.device } }, meta: { client_msg_id: b.client_msg_id } }
    if (!triggers.some(t => t.user === a.user && t.id === trigger.id)) routeTrigger(a.user, trigger)
    return { status: 202, ref: 'trigger', body: trigger }
  })
  on('POST', '/v1/bot/actions/{id}', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/action_response')
    const msg = outbox.find(m => m.user === a.user && m.id === b.message_id)
    if (!msg) throw new HttpError(404, 'not_found', 'message not found')
    const action = (msg.actions ?? []).find((x: Json) => x.id === c.params[0] && x.kind === b.kind)
    if (!action) throw new HttpError(400, 'invalid_request', `message has no ${b.kind} action ${c.params[0]}`)
    addAudit({ origin: 'bothost', actor: a.user, action: `bot.action_${b.kind}`, resource: `message:${b.message_id}/${action.id}` })
    // Settled here without waking the engine; a ticket-bound message gets a follow-up Trigger
    // on the same source and thread (daily-tools host interface).
    if (msg.ticketId) {
      const trigger = { id: `trg_action_${sha256(Buffer.from(`${b.message_id}|${action.id}`)).slice(0, 32)}`, source: msg.channel.source, threads: [{ source: msg.channel.source, id: msg.channel.thread }], actor: { source: msg.channel.source, id: a.user }, human: true, at: iso(), text: action.label, channel: msg.channel, meta: { action: { messageId: b.message_id, actionId: action.id, kind: b.kind } } }
      if (!triggers.some(t => t.user === a.user && t.id === trigger.id)) { out('trigger', trigger); triggers.push({ user: a.user, ...trigger }) }
    }
    return { status: 204 }
  })
  on('POST', '/v1/bot/outbox', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/outbox_post')
    const active = activeInstance(a.user)
    if (active?.kind !== 'device' || active.device_id !== a.device) throw new HttpError(403, 'forbidden', 'only the active device instance may post outbox messages')
    let n = 0
    for (const m of b.messages) if (!outbox.some(o => o.user === a.user && o.id === m.id)) { fanOut(a.user, m); n++ }
    return { ref: 'api#/$defs/accepted', body: { accepted: n } }
  })
  // local tasks (1.3.0): the engine side is driven with /_fake/local-tasks
  const localTask = (user: string, id: string) => {
    const t = localTasks.get(`${user}|${id}`); if (!t) throw new HttpError(404, 'not_found', 'no such local task')
    return t
  }
  on('POST', '/v1/bot/local-tasks/{id}/answer', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/local_task_answer')
    if (b.accepted && !b.workspace_id) throw new HttpError(400, 'invalid_request', 'workspace_id is required to accept')
    const t = localTask(a.user, c.params[0]).task
    const want = b.accepted ? 'accepted' : 'declined'
    if (t.state !== 'requested') {
      if (t.device_id === a.device && t.state === want) return { ref: 'api#/$defs/accepted', body: { accepted: 1 } }
      throw new HttpError(409, 'conflict', `local task ${t.task_id} is already ${t.state}`)
    }
    if (Date.parse(t.expires_at) < Date.now()) throw new HttpError(409, 'conflict', `local task ${t.task_id} expired`)
    Object.assign(t, { state: want, device_id: a.device, workspace_id: b.workspace_id, reason: b.reason, answered_at: iso() })
    pushUser(a.user, { type: 'local_task', local_task: { task_id: t.task_id, op: 'settled', state: want, device_id: a.device } })
    addAudit({ origin: 'bothost', actor: a.user, action: `bot.local_task_${b.accepted ? 'accept' : 'decline'}`, resource: `local_task:${t.task_id}`, ...(b.workspace_id ? { workspace_id: b.workspace_id } : {}) })
    return { ref: 'api#/$defs/accepted', body: { accepted: 1 } }
  })
  on('POST', '/v1/bot/local-tasks/{id}/updates', async c => {
    const a = orgAuth(c.req); const b = await json(c, 'api#/$defs/local_task_update')
    const lt = localTask(a.user, c.params[0])
    if (lt.task.device_id !== a.device || (lt.task.state !== 'accepted' && lt.task.state !== 'ended')) throw new HttpError(403, 'forbidden', 'only the device that accepted the task reports on it')
    if (lt.updates.some(u => u.id === b.event.id)) return { ref: 'api#/$defs/accepted', body: { accepted: 0 } }
    lt.updates.push(b.event)
    const e = b.event
    if (e.kind === 'failed' || e.kind === 'ended' || (e.kind === 'report' && e.final && e.state !== 'blocked' && e.state !== 'progress')) lt.task.state = 'ended'
    return { ref: 'api#/$defs/accepted', body: { accepted: 1 } }
  })
  on('POST', '/v1/deliveries', async c => {
    const t = bizAuth(c.req, 'inbox.post:'); const b = await json(c, 'api#/$defs/delivery_request')
    if (t.scope !== `inbox.post:${b.to_org_user_id}`) throw new HttpError(403, 'forbidden', `scope ${t.scope} does not cover ${b.to_org_user_id}`)
    ensureUser(b.to_org_user_id)
    const trigger = { id: rid('trg_delivery'), source: 'delivery', threads: [{ source: 'delivery', id: t.user }], actor: { source: 'delivery', id: t.user }, human: false, at: iso(), text: b.text, meta: { kind: b.kind ?? 'info', ...(b.ticket_id ? { ticket_id: b.ticket_id } : {}) } }
    routeTrigger(b.to_org_user_id, trigger)
    addAudit({ origin: 'delivery', actor: t.user, action: 'delivery.post', resource: `user:${b.to_org_user_id}` })
    return { status: 202, ref: 'trigger', body: trigger }
  })

  // gateway policy
  on('POST', '/v1/gateway/resolve', async c => {
    gwAuth(c.req); const b = await json(c, 'gateway-context#/$defs/resolve_request')
    const t = gwTokens.get(b.token)
    if (!t || t.exp < Date.now()) throw new HttpError(401, 'unauthorized', 'unknown or expired gateway_token')
    if (t.device && devices.get(t.device)?.state !== 'approved') throw new HttpError(401, 'unauthorized', 'device is no longer approved')
    const u = users.get(t.user)!; const r = policy.rules
    const model = b.request_meta?.model
    const ctx = {
      tenant: orgId, user: t.user, department: t.department ?? u.department, on_behalf_of: t.user, ...(t.instance ? { instance_id: t.instance } : {}), ...(t.workspace ? { workspace_id: t.workspace } : {}),
      data_class: t.data_class, allowed_groups: r.models?.allowed_groups ?? [], byo_api: { enabled: !!r.byo_api?.enabled, ...(r.byo_api?.max_data_class ? { max_class: r.byo_api.max_data_class } : {}) },
      budget: { tokens_remaining: 1000000, period: 'month' }, ...(r.redaction ? { redaction: r.redaction } : {}), policy_version: policy.version, expires_at: iso(new Date(t.exp))
    }
    if (model === 'forbidden-model') throw new HttpError(403, 'forbidden', 'model not allowed by policy')
    return { ref: 'gateway-context', body: ctx }
  })
  on('POST', '/v1/gateway/audit', async c => {
    gwAuth(c.req); const b = await json(c, 'api#/$defs/audit_ingest')
    let n = 0
    for (const r of b.records) if (!auditIds.has(r.id)) { audit.push(r); auditIds.add(r.id); n++ }
    return { ref: 'api#/$defs/accepted', body: { accepted: n } }
  })

  // ---------------- fake control ----------------
  on('GET', '/_fake/state', async () => ({ ref: null, body: { users: [...users.values()], devices: [...devices.values()], policy_version: policy.version, tasks: [...tasks.values()].map(t => t.state), leases: [...leases.values()].map(l => publicLease(l.lease)) } }))
  on('POST', '/_fake/devices/{id}/{action}', async c => {
    const d = devices.get(c.params[0]); if (!d) throw new HttpError(404, 'not_found', 'device not found')
    const action = c.params[1]
    if (action === 'approve') { d.state = 'approved'; d.approved_at = iso() }
    else if (action === 'reject') d.state = 'rejected'
    else if (action === 'revoke') { d.state = 'revoked'; push(d.device_id, { type: 'wipe' }) }
    else throw new HttpError(400, 'invalid_request', 'action: approve | reject | revoke')
    addAudit({ origin: 'console', actor: 'fake-admin', action: `device.${action}`, resource: `device:${d.device_id}` })
    push(d.device_id, { type: 'device.state', device_state: d.state })
    return { ref: 'api#/$defs/device', body: d }
  })
  on('PUT', '/_fake/policy', async c => {
    const b = await c.body(); const next = { ...policy.rules, ...b }
    check('policy', { policy_version: policy.version + 1, org_id: orgId, issued_at: iso(), rules: next })
    policy.rules = next; policy.version++
    addAudit({ origin: 'policy', actor: 'fake-admin', action: 'policy.update', resource: 'policy:edition', policy_version: policy.version })
    for (const d of devices.values()) if (d.state === 'approved') push(d.device_id, { type: 'policy.updated', policy_version: policy.version })
    return { ref: null, body: { policy_version: policy.version } }
  })
  on('POST', '/_fake/gateway-tokens', async c => {
    const b = await c.body(); if (!b?.org_user_id) throw new HttpError(400, 'invalid_request', 'org_user_id required')
    ensureUser(b.org_user_id)
    if (b.department !== undefined && (typeof b.department !== 'string' || !b.department)) throw new HttpError(400, 'invalid_request', 'department must be a non-empty string')
    const tok = rid('gwt'); const ttl = b.ttl_s ?? 3600
    gwTokens.set(tok, { user: b.org_user_id, exp: Date.now() + ttl * 1000, data_class: b.data_class ?? 'internal', instance: b.instance_id, workspace: b.workspace_id, department: b.department })
    return { ref: null, body: { token: tok, expires_at: plus(ttl) } }
  })
  on('POST', '/_fake/business-tokens', async c => {
    const b = await c.body(); if (!b?.org_user_id || !b?.scope) throw new HttpError(400, 'invalid_request', 'org_user_id and scope required')
    ensureUser(b.org_user_id)
    const tok = rid('bzt'); const ttl = Math.min(b.ttl_s ?? 3600, 3600)
    bizTokens.set(tok, { user: b.org_user_id, scope: b.scope, exp: Date.now() + ttl * 1000 })
    return { ref: null, body: { token: tok, expires_at: plus(ttl) } }
  })
  on('POST', '/_fake/tasks/{id}/emit', async c => {
    const t = tasks.get(c.params[0]); if (!t) throw new HttpError(404, 'not_found', 'task not found')
    const b = await c.body()
    const ev = emit(t.state.task_id, b)
    if (b.type === 'finished' || b.type === 'failed' || b.type === 'dropped') { t.state.state = b.type === 'finished' ? 'finished' : b.type === 'failed' ? 'failed' : 'cancelled'; returnLease(t.state.task_id) }
    return { ref: 'event', body: ev }
  })
  on('POST', '/_fake/local-tasks', async c => {
    const b = await c.body()
    if (!b?.org_user_id || !b?.task_id || !b?.title || !b?.prompt) throw new HttpError(400, 'invalid_request', 'org_user_id, task_id, title and prompt required')
    ensureUser(b.org_user_id)
    const key = `${b.org_user_id}|${b.task_id}`
    if (!localTasks.has(key)) {
      const task = { task_id: b.task_id, ticket_id: b.ticket_id ?? `tkt_${b.task_id}`, title: b.title, prompt: b.prompt, state: 'requested', expires_at: plus(b.answer_s ?? 300) }
      localTasks.set(key, { user: b.org_user_id, task, updates: [] })
      pushUser(b.org_user_id, { type: 'local_task', local_task: { task_id: task.task_id, op: 'launch', title: task.title, prompt: task.prompt, expires_at: task.expires_at } })
    }
    return { ref: null, body: localTasks.get(key)!.task }
  })
  on('GET', '/_fake/local-tasks', async () => ({ ref: null, body: [...localTasks.values()].map(t => ({ org_user_id: t.user, ...t.task, updates: t.updates })) }))
  on('POST', '/_fake/local-tasks/{id}/{op}', async c => {
    const b = (await c.body()) ?? {}
    const lt = [...localTasks.values()].find(t => t.task.task_id === c.params[0] && (!b.org_user_id || t.user === b.org_user_id))
    if (!lt) throw new HttpError(404, 'not_found', 'no such local task')
    const t = lt.task
    if (c.params[1] === 'input') {
      if (t.state !== 'accepted') return { ref: null, body: { delivered: false } }
      push(t.device_id, { type: 'local_task', local_task: { task_id: t.task_id, op: 'input', input_id: b.input_id ?? rid('in'), text: String(b.text ?? '') } })
      return { ref: null, body: { delivered: true } }
    }
    if (c.params[1] === 'stop') {
      const ev = { type: 'local_task', local_task: { task_id: t.task_id, op: 'stop', reason: String(b.reason ?? '') } }
      if (t.state === 'requested') pushUser(lt.user, ev); else if (t.state === 'accepted') push(t.device_id, ev)
      if (t.state === 'requested' || t.state === 'accepted') t.state = 'ended'
      return { ref: null, body: { ok: true } }
    }
    if (c.params[1] === 'expire') {
      if (t.state === 'requested') { t.state = 'expired'; pushUser(lt.user, { type: 'local_task', local_task: { task_id: t.task_id, op: 'settled', state: 'expired' } }) }
      return { ref: null, body: t }
    }
    throw new HttpError(400, 'invalid_request', 'op: input | stop | expire')
  })
  on('POST', '/_fake/triggers', async c => {
    const b = await c.body(); const user = b.org_user_id; if (!user) throw new HttpError(400, 'invalid_request', 'org_user_id required')
    ensureUser(user); const { org_user_id: _u, ...trigger } = b
    check('trigger', trigger); routeTrigger(user, trigger)
    return { ref: 'trigger', body: trigger }
  })
  on('GET', '/_fake/audit', async () => ({ ref: null, body: audit }))
  on('GET', '/_fake/outbox', async () => ({ ref: null, body: outbox }))
  on('POST', '/_fake/outbox', async c => {
    const b = await c.body(); const user = b.org_user_id; if (!user) throw new HttpError(400, 'invalid_request', 'org_user_id required')
    ensureUser(user); const { org_user_id: _u, ...msg } = b
    check('outbox-message', msg); fanOut(user, msg)
    return { ref: 'outbox-message', body: msg }
  })
  on('GET', '/_fake/triggers', async () => ({ ref: null, body: triggers }))
  on('GET', '/_fake/task-specs', async () => ({ ref: null, body: [...tasks.values()].map(t => t.spec) }))

  // ---------------- server ----------------
  const server = createServer(async (req, resp) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    let rawCache: Buffer | undefined
    const raw = async () => {
      if (rawCache) return rawCache
      const chunks: Buffer[] = []; for await (const ch of req) chunks.push(ch as Buffer)
      return (rawCache = Buffer.concat(chunks))
    }
    const body = async () => {
      const b = await raw(); if (!b.length) return {}
      try { return JSON.parse(b.toString('utf8')) } catch { throw new HttpError(400, 'invalid_request', 'body is not JSON') }
    }
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue
        const m = r.re.exec(url.pathname); if (!m) continue
        const result = (await r.h({ req, res: resp, url, params: m.slice(1), body, raw })) ?? {}
        if (result.status === -1) return // streaming response owns the socket
        const status = result.status ?? 200
        if (result.rawBody) { resp.writeHead(status, { 'content-type': 'application/octet-stream', ...result.headers }); resp.end(result.rawBody); }
        else if (status === 204 || status === 304 || status === 302) { resp.writeHead(status, result.headers ?? {}); resp.end() }
        else {
          const payload = out(result.ref === undefined ? null : result.ref, result.body)
          resp.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...result.headers }); resp.end(JSON.stringify(payload))
        }
        log(`${req.method} ${url.pathname} ${status}`)
        return
      }
      throw new HttpError(404, 'not_found', `no route ${req.method} ${url.pathname}`)
    } catch (err) {
      const e = err instanceof HttpError ? err : new HttpError(500, 'internal', (err as Error).message)
      const payload = { error: e.code, message: e.message, ...e.extra }
      check('api#/$defs/error', payload, 500)
      resp.writeHead(e.status, { 'content-type': 'application/json; charset=utf-8' }); resp.end(JSON.stringify(payload))
      log(`${req.method} ${url.pathname} ${e.status} ${e.code}: ${e.message}`)
    }
  })
  await new Promise<void>(resolve => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  const url = `http://${opts.host ?? '127.0.0.1'}:${addr.port}`
  return {
    url,
    close: () => new Promise<void>(resolve => { for (const set of streamsByDevice.values()) for (const r of set) r.end(); server.closeAllConnections(); server.close(() => resolve()) })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const fake = await startFake({
    port: Number(process.env.PORT ?? 8787), host: process.env.HOST ?? '127.0.0.1',
    requireApproval: process.env.FAKE_REQUIRE_APPROVAL === '1', gatewaySecret: process.env.FAKE_GW_SECRET,
    log: line => console.log(line)
  })
  console.log(`cloister-fake listening on ${fake.url} (contracts v1, gateway secret: ${process.env.FAKE_GW_SECRET ?? 'fake-gw-secret'})`)
}
