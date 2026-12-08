// Sync service HTTP API (contracts/v1/api.md: 同步, 租约; SPEC 3.2).
//
// Namespacing: every object belongs to the org_user_id of the caller's org_token. Blob bytes are stored once
// per sha256, but a user can read or reference only blobs they uploaded themselves.
// Fencing: each write to a workspace or bot workspace locks that resource's lease row and checks the
// lease_token inside the same transaction, so a holder that lost its lease (transfer, reclaim, expiry)
// cannot write, not even with a request that started before it lost it.
import { Readable } from 'node:stream'
import { createHash, timingSafeEqual, type KeyObject } from 'node:crypto'
import Fastify, { type FastifyRequest } from 'fastify'
import type pg from 'pg'
import { API_VERSION, loadContracts } from '@precinct/cloister-contracts'
import { audit } from '@precinct/cloister-access/audit'
import { projectChangeTables } from '@precinct/cloister-access/bot-record'
import { orgTokenPublicKey, secret, sha256 as sha256hex, verifyOrgToken } from '@precinct/cloister-access/crypto'
import { type Db, type Queryable, tx } from '@precinct/cloister-access/db'
import type { EventHub } from '@precinct/cloister-access/events'
import { BlobStore, DigestMismatch, TooLarge, lockDigest } from './blobs.ts'
import type { Config } from './config.ts'
import { registerProjectRevisions } from './project-revisions.ts'
import { registerKnowledge } from './knowledge.ts'
import { registerSessions } from './sessions.ts'
import { HttpError } from '@precinct/cloister-access/http-error'

export { HttpError } from '@precinct/cloister-access/http-error'

const SEGMENT_MAX = 4 * 1024 * 1024
// A page of the bot's conversation log stays around this size (at least one event), well inside what the hosts relay in
// one frame (4 MiB at the bot host's daily link).
const LOG_PAGE_BYTES = 1024 * 1024
const PAGE_MAX = 1000
const LEASE_LOCK = 727004
/** Bot-workspace tables that never change after insert; they merge by union, also from a non-holder. */
// The bot workspace's history, which a writer that does not hold the bot lease may still add to (union merge). Its effect and
// outbox rows are not: they are work for whoever runs the bot, and one that does not would have it done again where it runs.
const UNION_TABLES = new Set(['trigger', 'decision', 'memory'])
const SHA_RE = /^[0-9a-f]{64}$/
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const RESOURCE_RE = /^(workspace|bot):[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/

type Holder = { kind: 'device' | 'task' | 'cloud_bot'; id: string }
interface LeaseRow { org_user_id: string; resource: string; generation: number; holder: Holder; state: string; token_hash: string | null; acquired_at: Date; expires_at: Date; ttl_s: number; reclaimed_by: string | null }
interface Caller { user: string; device: string }

export interface AppDeps { cfg: Config; db: Db; events: EventHub; blobs: BlobStore }

export function buildApp({ cfg, db, events, blobs }: AppDeps) {
  const app = Fastify({ logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false, bodyLimit: 16 << 20,
    // Workspace ids go up to 128 characters (plus the `workspace:` prefix in lease routes) and stream paths up to 512,
    // URL-encoded; the router's default 100-character parameter limit would 404 them before validation.
    routerOptions: { maxParamLength: 8192 } })
  const contracts = loadContracts()
  const tokenKey: KeyObject = orgTokenPublicKey(cfg.tokenKeyPem)

  // Anything that is not JSON reaches the handler as the raw request stream (blob and segment bytes).
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload))

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra })
    if (err.validation || err.statusCode === 400 || err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') return reply.code(400).send({ error: 'invalid_request', message: err.message })
    if (err.statusCode === 413) return reply.code(413).send({ error: 'invalid_request', message: err.message })
    app.log.error(err)
    return reply.code(500).send({ error: 'internal', message: 'internal error' })
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not_found', message: `no route ${req.method} ${req.url.split('?')[0]}` }))

  // ---------- helpers ----------
  const body = <T = any>(req: FastifyRequest, ref: string): T => {
    const r = contracts.validate(ref, req.body ?? {})
    if (!r.ok) throw new HttpError(400, 'invalid_request', `${ref}: ${r.errors.join('; ')}`)
    return req.body as T
  }
  const params = (req: FastifyRequest) => req.params as Record<string, string>
  const query = (req: FastifyRequest) => req.query as Record<string, string | undefined>
  const digits = (v: string, name: string) => {
    if (!/^\d+$/.test(v)) throw new HttpError(400, 'invalid_request', `${name} must be a non-negative integer`)
    return v
  }
  const int = (v: string | undefined, name: string, dflt?: number) => {
    if (v === undefined || v === '') { if (dflt !== undefined) return dflt; throw new HttpError(400, 'invalid_request', `${name} is required`) }
    return Number(digits(v, name))
  }
  const workspaceParam = (req: FastifyRequest) => {
    const ws = params(req).ws
    if (!ID_RE.test(ws)) throw new HttpError(400, 'invalid_request', 'workspace id is not a valid id')
    return ws
  }

  const serviceToken = cfg.serviceToken ? Buffer.from(cfg.serviceToken) : undefined
  const bearerOf = (req: FastifyRequest) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  function isService(req: FastifyRequest): boolean {
    const b = Buffer.from(bearerOf(req))
    return !!serviceToken && b.length === serviceToken.length && timingSafeEqual(b, serviceToken)
  }
  async function orgAuth(req: FastifyRequest): Promise<Caller> {
    // A Cloister service (the orchestrator, writing back a task's workspace) acts in a user's namespace. It has no
    // device, so it cannot acquire leases; it writes only with a lease token a device handed to the task.
    if (isService(req)) {
      const onBehalf = String(req.headers['x-cloister-on-behalf-of'] ?? '')
      if (!ID_RE.test(onBehalf)) throw new HttpError(400, 'invalid_request', 'service calls need X-Cloister-On-Behalf-Of: <org_user_id>')
      return { user: onBehalf, device: '' }
    }
    const claims = verifyOrgToken(tokenKey, bearerOf(req))
    if (!claims || claims.org_id !== cfg.orgId) throw new HttpError(401, 'unauthorized', 'missing, invalid or expired org_token')
    const r = await db.query('SELECT state, org_user_id FROM devices WHERE device_id = $1', [claims.device_id])
    const row = r.rows[0]
    if (!row) throw new HttpError(401, 'unauthorized', 'unknown device')
    if (row.state === 'revoked' || row.state === 'rejected') throw new HttpError(401, 'revoked', `device ${row.state}`, { wipe: true })
    if (row.org_user_id.startsWith('project:')) throw new HttpError(403, 'forbidden', 'use a project membership to read its workspace')
    return { user: row.org_user_id, device: claims.device_id }
  }

  registerProjectRevisions(app, { db, blobs, isService, orgAuth })

  /** Raw body as a buffer, at most `max` bytes. */
  async function rawBody(req: FastifyRequest, max: number): Promise<Buffer> {
    const src = req.body as Readable | undefined
    if (!src || typeof (src as any)[Symbol.asyncIterator] !== 'function') throw new HttpError(400, 'invalid_request', 'send the bytes as application/octet-stream')
    const parts: Buffer[] = []; let n = 0
    for await (const chunk of src as AsyncIterable<Buffer>) {
      n += chunk.length
      if (n > max) throw new HttpError(413, 'invalid_request', `body exceeds ${max} bytes`)
      parts.push(chunk)
    }
    return Buffer.concat(parts)
  }

  const sessionReaders = registerSessions(app, { cfg, db, blobs, orgAuth, isService, validate: body, rawBody })
  registerKnowledge(
    app,
    db,
    (req) => {
      if (!isService(req)) throw new HttpError(401, 'unauthorized', 'service token required')
    },
    (req) => String(req.headers['x-cloister-on-behalf-of'] ?? ''),
    sessionReaders
  )

  // ---------- leases ----------
  const iso = (d: Date) => new Date(d).toISOString()
  const effectiveState = (l: LeaseRow) => (l.state === 'held' && new Date(l.expires_at).getTime() <= Date.now() ? 'expired' : l.state)
  /** The contract view of a lease. lease_token only goes to its holder, right when it is issued. */
  const leaseView = (l: LeaseRow, token?: string) => ({
    resource: l.resource, generation: l.generation, holder: l.holder, state: effectiveState(l),
    acquired_at: iso(l.acquired_at), expires_at: iso(l.expires_at), ttl_s: l.ttl_s,
    ...(l.reclaimed_by ? { reclaimed_by: l.reclaimed_by } : {}), ...(token ? { lease_token: token } : {})
  })
  async function loadLease(q: Queryable, user: string, resource: string, lock = false): Promise<LeaseRow | undefined> {
    // FOR UPDATE cannot lock a row that does not exist yet, so lockers first serialize on a per-resource
    // transaction lock; two first-time acquires then cannot both see "no lease".
    if (lock) await q.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LEASE_LOCK, `${user}|${resource}`])
    const r = await q.query(`SELECT * FROM leases WHERE org_user_id = $1 AND resource = $2${lock ? ' FOR UPDATE' : ''}`, [user, resource])
    return r.rows[0]
  }
  /** Locks the lease row and checks the token. Throws lease_conflict unless the token holds the lease now. */
  async function requireHolder(c: pg.PoolClient, user: string, resource: string, token: string | undefined) {
    const l = await loadLease(c, user, resource, true)
    if (!l || effectiveState(l) !== 'held' || !token || l.token_hash !== sha256hex(token))
      throw new HttpError(409, 'lease_conflict', `lease_token does not hold ${resource}`, l ? { current: leaseView(l) } : {})
    return l
  }
  /** Writes a new lease generation for `holder` and tells the user's devices. Returns the holder's view, with token. */
  /** `reclaimedBy`: the generation comes from a forced reclaim, by this member; it stays on the lease until the next generation. */
  async function issueLease(c: pg.PoolClient, user: string, resource: string, holder: Holder, ttl: number, prev?: LeaseRow, reclaimedBy?: string) {
    const token = secret('lt')
    const r = await c.query(`INSERT INTO leases(org_user_id, resource, generation, holder, state, token_hash, acquired_at, expires_at, ttl_s, reclaimed_by)
      VALUES ($1, $2, $3, $4, 'held', $5, now(), now() + make_interval(secs => $6), $6, $7)
      ON CONFLICT (org_user_id, resource) DO UPDATE SET generation = EXCLUDED.generation, holder = EXCLUDED.holder, state = 'held',
        token_hash = EXCLUDED.token_hash, acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at, ttl_s = EXCLUDED.ttl_s, reclaimed_by = EXCLUDED.reclaimed_by
      RETURNING *`, [user, resource, (prev?.generation ?? 0) + 1, holder, sha256hex(token), ttl, reclaimedBy ?? null])
    const lease = r.rows[0] as LeaseRow
    await notifyLease(c, user, lease, token)
    return leaseView(lease, token)
  }
  /** lease.changed to each approved device of the user; the holding device's copy carries the token. */
  async function notifyLease(c: pg.PoolClient, user: string, l: LeaseRow, token?: string) {
    const devs = await c.query("SELECT device_id FROM devices WHERE org_user_id = $1 AND state = 'approved' ORDER BY device_id", [user])
    await events.publishMany(devs.rows.map(d => {
      const mine = token && l.holder.kind === 'device' && l.holder.id === d.device_id
      return { deviceId: d.device_id as string, ev: { type: 'lease.changed', lease: leaseView(l, mine ? token : undefined) } }
    }), c)
  }
  /** A device holder must be one of the caller's approved devices. */
  async function checkHolder(q: Queryable, a: Caller, h: Holder) {
    if (h.kind !== 'device') return
    const r = await q.query("SELECT 1 FROM devices WHERE device_id = $1 AND org_user_id = $2 AND state = 'approved'", [h.id, a.user])
    if (!r.rowCount) throw new HttpError(403, 'forbidden', `device ${h.id} is not an approved device of ${a.user}`)
  }
  const resourceParam = (req: FastifyRequest, a: Caller) => {
    const r = params(req).resource
    if (!RESOURCE_RE.test(r)) throw new HttpError(400, 'invalid_request', 'resource must be workspace:<id> or bot:<org_user_id>')
    if (r.startsWith('bot:') && r !== `bot:${a.user}`) throw new HttpError(403, 'forbidden', 'only your own bot workspace')
    return r
  }

  // ---------- health ----------
  app.get('/v1/health', async () => { await db.query('SELECT 1'); return { status: 'ok', version: API_VERSION } })

  // ---------- blobs ----------
  // ---------- org workspaces ----------
  const CLASS_RANK: Record<string, number> = { public: 0, internal: 1, confidential: 2 }
  const workspaceView = (w: any) => ({
    workspace_id: w.workspace_id, name: w.name, data_class: w.data_class, latest_revision: Number(w.latest_revision ?? 0),
    created_at: iso(w.created_at), updated_at: iso(w.updated_at)
  })
  const WS_SELECT = `SELECT w.*, (SELECT COALESCE(max(revision), 0) FROM revisions r WHERE r.org_user_id = w.org_user_id AND r.workspace_id = w.workspace_id) AS latest_revision
    FROM org_workspaces w`
  app.get('/v1/sync/workspaces', async req => {
    const a = await orgAuth(req)
    const r = await db.query(`${WS_SELECT} WHERE w.org_user_id = $1 ORDER BY w.created_at, w.workspace_id`, [a.user])
    return r.rows.map(workspaceView)
  })
  app.put('/v1/sync/workspaces/:ws', async (req, reply) => {
    const a = await orgAuth(req)
    const ws = workspaceParam(req)
    const b = body<{ name: string; data_class: string }>(req, 'api#/$defs/workspace_meta')
    const created = await tx(db, async c => {
      // Insert first: a concurrent registration of the same id then waits on the row lock below instead of
      // both seeing no row and the later one overwriting the class.
      const ins = await c.query(`INSERT INTO org_workspaces(org_user_id, workspace_id, name, data_class) VALUES ($1, $2, $3, $4)
        ON CONFLICT (org_user_id, workspace_id) DO NOTHING RETURNING workspace_id`, [a.user, ws, b.name, b.data_class])
      const cur = ins.rowCount ? undefined
        : (await c.query('SELECT data_class FROM org_workspaces WHERE org_user_id = $1 AND workspace_id = $2 FOR UPDATE', [a.user, ws])).rows[0]
      if (cur && CLASS_RANK[b.data_class] < CLASS_RANK[cur.data_class])
        throw new HttpError(403, 'forbidden', `data_class can only become stricter (${cur.data_class} → ${b.data_class})`)
      if (cur) await c.query('UPDATE org_workspaces SET name = $3, data_class = $4, updated_at = now() WHERE org_user_id = $1 AND workspace_id = $2', [a.user, ws, b.name, b.data_class])
      if (!cur || cur.data_class !== b.data_class)
        await audit(c, { origin: 'sync', actor: a.user, action: cur ? 'workspace.reclassify' : 'workspace.register', resource: `workspace:${ws}`, workspace_id: ws, reason: b.data_class })
      return !cur
    })
    const r = await db.query(`${WS_SELECT} WHERE w.org_user_id = $1 AND w.workspace_id = $2`, [a.user, ws])
    return reply.code(created ? 201 : 200).send(workspaceView(r.rows[0]))
  })

  function registerBlobRoutes(prefix: string, scope: (req: FastifyRequest) => Promise<string>, privateCodeSnapshot = false) {
    const refs = privateCodeSnapshot ? 'code_snapshot_blob_refs' : 'blob_refs'
    const key = privateCodeSnapshot ? 'namespace' : 'org_user_id'
    app.post(prefix + '/missing', async req => {
      const id = await scope(req)
      const b = body(req, 'api#/$defs/blobs_missing_request')
      const have = await db.query(`SELECT sha256 FROM ${refs} WHERE ${key} = $1 AND sha256 = ANY($2)`, [id, b.sha256])
      const got = new Set(have.rows.map(r => r.sha256))
      return { missing: [...new Set<string>(b.sha256)].filter(h => !got.has(h)) }
    })

    app.put(prefix + '/:sha', async req => {
      const id = await scope(req)
      const sha = params(req).sha
      if (!SHA_RE.test(sha)) throw new HttpError(400, 'invalid_request', 'sha256 must be 64 lowercase hex characters')
      const src = req.body as Readable | undefined
      if (!src || typeof (src as any).pipe !== 'function') throw new HttpError(400, 'invalid_request', 'send the bytes as application/octet-stream')
      // The bytes are always hashed, even when the blob is already stored: knowing a hash is not enough to gain access.
      // The checked bytes go into place and the reference is committed under the digest lock, so a session purge
      // reclaiming the same bytes either finishes first (and the file is written again) or sees this reference.
      let size: number
      try {
        size = await blobs.put(sha, src, cfg.blobMaxBytes, (place, n) => tx(db, async c => {
          await lockDigest(c, sha)
          await place()
          await c.query('INSERT INTO blobs(sha256, size) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sha, n])
          await c.query(`INSERT INTO ${refs}(${key}, sha256) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, sha])
        }))
      } catch (e) {
        if (e instanceof DigestMismatch) throw new HttpError(400, 'invalid_request', e.message)
        if (e instanceof TooLarge) throw new HttpError(413, 'invalid_request', e.message)
        throw e
      }
      return { kind: 'blob', sha256: sha, size }
    })

    app.get(prefix + '/:sha', async (req, reply) => {
      const id = await scope(req)
      const sha = params(req).sha
      const r = await db.query(`SELECT b.size FROM ${refs} r JOIN blobs b USING (sha256) WHERE r.${key} = $1 AND r.sha256 = $2`, [id, sha])
      if (!r.rowCount) throw new HttpError(404, 'not_found', 'blob not found')
      if (privateCodeSnapshot) reply.header('cache-control', 'private, no-store')
      reply.header('content-type', 'application/octet-stream').header('content-length', String(r.rows[0].size))
      return reply.send(blobs.read(sha))
    })
  }
  registerBlobRoutes('/v1/sync/blobs', async req => (await orgAuth(req)).user)
  registerBlobRoutes('/internal/v1/sync/code-snapshots/:namespace/blobs', async req => {
    if (!isService(req)) throw new HttpError(401, 'unauthorized', 'service token required')
    const id = params(req).namespace
    if (!SHA_RE.test(id)) throw new HttpError(404, 'not_found', 'snapshot namespace not found')
    return id
  }, true)

  // ---------- revisions ----------
  const revisionView = (r: any) => ({
    kind: 'revision', workspace_id: r.workspace_id, revision: r.revision, parent: r.parent, created_at: iso(r.created_at),
    author: r.author, ...(r.lease_generation > 0 ? { lease_generation: r.lease_generation } : {}), entries: r.entries
  })
  // A revision's manifest can be large: it goes out as the database's own JSON text of it, never parsed and written again.
  const REV_COLS = 'workspace_id, revision, parent, created_at, author, lease_generation, entries::text AS entries'
  const revisionJson = (r: any) => {
    const head = JSON.stringify(revisionView({ ...r, entries: null }))
    return `${head.slice(0, -'null}'.length)}${r.entries}}`
  }
  const JSON_TYPE = 'application/json; charset=utf-8'

  app.post('/v1/sync/workspaces/:ws/revisions', async (req, reply) => {
    const a = await orgAuth(req)
    const ws = workspaceParam(req)
    const b = body(req, 'api#/$defs/revision_commit')
    const rev = await tx(db, async c => {
      const l = await requireHolder(c, a.user, `workspace:${ws}`, b.lease_token)
      const head = (await c.query('SELECT revision FROM revisions WHERE org_user_id = $1 AND workspace_id = $2 ORDER BY revision DESC LIMIT 1', [a.user, ws])).rows[0]
      if ((head?.revision ?? 0) !== b.parent) {
        // Only now the latest revision itself, with its manifest: the conflict hands it back.
        const latest = head && (await c.query('SELECT * FROM revisions WHERE org_user_id = $1 AND workspace_id = $2 AND revision = $3', [a.user, ws, head.revision])).rows[0]
        throw new HttpError(409, 'revision_conflict', `parent ${b.parent} is not the latest revision (${head?.revision ?? 0})`, latest ? { current: revisionView(latest) } : {})
      }
      const shas = [...new Set(b.entries.map((e: any) => e.sha256))]
      // FOR KEY SHARE: a session purge removing one of these references waits for this commit, then sees the revision.
      const have = new Set((await c.query('SELECT sha256 FROM blob_refs WHERE org_user_id = $1 AND sha256 = ANY($2) FOR KEY SHARE', [a.user, shas])).rows.map(r => r.sha256))
      const missing = b.entries.filter((e: any) => !have.has(e.sha256)).map((e: any) => e.path)
      if (missing.length) throw new HttpError(400, 'invalid_request', `blobs not uploaded for: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ' …' : ''}`)
      const row = (await c.query(`INSERT INTO revisions(org_user_id, workspace_id, revision, parent, author, lease_generation, entries)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${REV_COLS}`, [a.user, ws, b.parent + 1, b.parent, l.holder, l.generation, JSON.stringify(b.entries)])).rows[0]
      await audit(c, { origin: 'sync', actor: a.user, action: 'sync.commit', resource: `workspace:${ws}@${row.revision}`, workspace_id: ws })
      return row
    })
    return reply.code(201).type(JSON_TYPE).send(revisionJson(rev))
  })

  app.get('/v1/sync/workspaces/:ws/revisions/:n', async (req, reply) => {
    const a = await orgAuth(req)
    const ws = workspaceParam(req)
    const n = params(req).n
    const r = n === 'latest'
      ? await db.query(`SELECT ${REV_COLS} FROM (SELECT * FROM revisions WHERE org_user_id = $1 AND workspace_id = $2 ORDER BY revision DESC LIMIT 1) r`, [a.user, ws])
      : await db.query(`SELECT ${REV_COLS} FROM revisions WHERE org_user_id = $1 AND workspace_id = $2 AND revision = $3`, [a.user, ws, int(n, 'revision')])
    if (!r.rowCount) throw new HttpError(404, 'not_found', 'revision not found')
    return reply.type(JSON_TYPE).send(revisionJson(r.rows[0]))
  })

  // ---------- streams (session JSONL) ----------
  const segmentView = (s: any) => ({ kind: 'segment', workspace_id: s.workspace_id, stream: s.stream, index: s.idx, offset: Number(s.off), length: s.length, sha256: s.sha256 })
  const segmentsOf = async (q: Queryable, user: string, ws: string, stream: string) =>
    (await q.query('SELECT * FROM stream_segments WHERE org_user_id = $1 AND workspace_id = $2 AND stream = $3 ORDER BY idx', [user, ws, stream])).rows
  const streamParam = (req: FastifyRequest) => {
    const s = params(req).stream
    if (!s || s.length > 512) throw new HttpError(400, 'invalid_request', 'stream must be 1 to 512 characters')
    return s
  }

  app.post('/v1/sync/workspaces/:ws/streams/:stream', async req => {
    const a = await orgAuth(req)
    const ws = workspaceParam(req); const stream = streamParam(req)
    const offset = int(query(req).offset, 'offset')
    const data = await rawBody(req, SEGMENT_MAX)
    if (!data.length) throw new HttpError(400, 'invalid_request', 'segment must be 1 byte to 4 MiB')
    const sha = createHash('sha256').update(data).digest('hex')
    const seg = await tx(db, async c => {
      await requireHolder(c, a.user, `workspace:${ws}`, query(req).lease_token)
      const last = (await c.query('SELECT idx, off, length FROM stream_segments WHERE org_user_id = $1 AND workspace_id = $2 AND stream = $3 ORDER BY idx DESC LIMIT 1', [a.user, ws, stream])).rows[0]
      const length = last ? Number(last.off) + last.length : 0
      if (offset !== length) throw new HttpError(409, 'offset_conflict', `offset must be ${length}`, { current: { workspace_id: ws, stream, length } })
      // The bytes (content-addressed) go in under the digest lock, in the transaction that commits the segment.
      await lockDigest(c, sha)
      await blobs.putBuffer(data)
      return (await c.query(`INSERT INTO stream_segments(org_user_id, workspace_id, stream, idx, off, length, sha256)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [a.user, ws, stream, last ? last.idx + 1 : 0, offset, data.length, sha])).rows[0]
    })
    return segmentView(seg)
  })

  app.get('/v1/sync/workspaces/:ws/streams/:stream', async req => {
    const a = await orgAuth(req)
    const ws = workspaceParam(req); const stream = streamParam(req)
    const segs = await segmentsOf(db, a.user, ws, stream)
    const last = segs.at(-1)
    return { workspace_id: ws, stream, length: last ? Number(last.off) + last.length : 0, segments: segs.map(segmentView) }
  })

  app.get('/v1/sync/workspaces/:ws/streams/:stream/data', async (req, reply) => {
    const a = await orgAuth(req)
    const ws = workspaceParam(req); const stream = streamParam(req)
    const offset = BigInt(digits(query(req).offset || '0', 'offset'))
    // Segments are contiguous and append-only. Seek to the segment containing the byte,
    // then read the suffix in index order, all in one database snapshot.
    const segs = offset > 9223372036854775807n ? [] : (await db.query(
      `SELECT sha256, length, greatest($4::bigint-off,0)::integer AS skip FROM stream_segments
       WHERE org_user_id=$1 AND workspace_id=$2 AND stream=$3 AND off > $4::bigint-length
         AND off >= (SELECT off FROM stream_segments WHERE org_user_id=$1 AND workspace_id=$2
           AND stream=$3 AND off<=$4::bigint ORDER BY off DESC LIMIT 1)
       ORDER BY off`, [a.user, ws, stream, offset.toString()]
    )).rows
    const total = segs.reduce((n, s) => n + BigInt(s.length - s.skip), 0n)
    const store = blobs
    async function* bytes() {
      for (const s of segs) yield* store.read(s.sha256, s.skip)
    }
    reply.header('content-type', 'application/octet-stream').header('content-length', String(total))
    return reply.send(Readable.from(bytes()))
  })

  // ---------- bot workspace change stream ----------

  app.post('/v1/sync/bot/changes', async req => {
    const a = await orgAuth(req)
    const b = body(req, 'api#/$defs/bot_changes_push')
    return tx(db, async c => {
      const l = await loadLease(c, a.user, `bot:${a.user}`, true)
      // Checked again under the resource lock the purge takes: a request that passed authentication before the member
      // left must not put records back once their bot workspace is destroyed (inserts into immutable tables need no lease).
      const out = (await c.query(`SELECT (SELECT left_at IS NOT NULL FROM users WHERE org_user_id = $1) AS left,
        (SELECT state FROM devices WHERE device_id = $2) AS device`, [a.user, a.device || null])).rows[0]
      if (out.left || (a.device && out.device !== 'approved')) throw new HttpError(401, 'revoked', 'the member left the organization or the device was revoked', { wipe: true })
      const holder = !!l && effectiveState(l) === 'held' && l.token_hash === sha256hex(b.lease_token)
      await c.query('INSERT INTO bot_change_heads(org_user_id) VALUES ($1) ON CONFLICT DO NOTHING', [a.user])
      let seq = Number((await c.query('SELECT last_seq FROM bot_change_heads WHERE org_user_id = $1 FOR UPDATE', [a.user])).rows[0].last_seq)
      const accepted: any[] = []
      // Refused changes, each with the stream's seq at the point the push reached it: the record it is handed back with is
      // the stream's latest at or below that seq, so a change accepted earlier in this same push counts and a later one not.
      const refused: { ch: any; upTo: number }[] = []
      for (const ch of b.changes) {
        // A non-holder may only add rows to the history (union merge). Anything else it changed, made while the bot ran
        // elsewhere, is refused and handed back with the record as the stream has it (`current`, null when the stream
        // has no such record), so the writer can put its copy back and show the member what was not taken.
        if (!holder && !(UNION_TABLES.has(ch.table) && ch.op === 'insert')) { refused.push({ ch, upTo: seq }); continue }
        // Server fields last, so a client cannot choose its own seq or namespace.
        accepted.push({ ...ch, kind: 'sqlite_change', bot_user_id: a.user, seq: ++seq })
      }
      // One statement for all of them, in seq order.
      if (accepted.length) await c.query(`INSERT INTO bot_changes(org_user_id, seq, change)
        SELECT $1, s, ch::jsonb FROM unnest($2::bigint[], $3::text[]) AS t(s, ch)`, [a.user, accepted.map(f => f.seq), accepted.map(f => JSON.stringify(f))])
      const conflicts: any[] = []
      if (refused.length) {
        const cur = (await c.query(`SELECT r.i, x.change FROM unnest($2::text[], $3::text[], $4::bigint[]) WITH ORDINALITY AS r(tbl, pk, up_to, i)
          LEFT JOIN LATERAL (SELECT change FROM bot_changes WHERE org_user_id = $1 AND change->>'table' = r.tbl AND change->'pk' = r.pk::jsonb AND seq <= r.up_to
            ORDER BY seq DESC LIMIT 1) x ON true ORDER BY r.i`,
        [a.user, refused.map(r => r.ch.table), refused.map(r => JSON.stringify(r.ch.pk)), refused.map(r => r.upTo)])).rows
        refused.forEach(({ ch }, k) => {
          const cur1 = cur[k]?.change
          conflicts.push({ ...ch, current: cur1 ? { seq: cur1.seq, op: cur1.op, ...(cur1.op !== 'delete' && cur1.row ? { row: cur1.row } : {}) } : null })
        })
      }
      await c.query(
        `WITH advanced AS (UPDATE bot_change_heads SET last_seq=$2 WHERE org_user_id=$1 RETURNING 1)
         SELECT pg_notify('cloister_project_changes','') FROM advanced WHERE $3::boolean`,
        [a.user, seq, accepted.some(ch => projectChangeTables.includes(ch.table))]
      )
      return { changes: accepted, last_seq: seq, ...(conflicts.length ? { conflicts } : {}) }
    })
  })

  app.get('/v1/sync/bot/changes', async (req, reply) => {
    const a = await orgAuth(req)
    const after = int(query(req).after, 'after', 0)
    const limit = Math.min(Math.max(int(query(req).limit, 'limit', 500), 1), PAGE_MAX)
    // The changes go out as the database's JSON text of them (a page is up to a thousand records), not parsed and written
    // again. The seq in a change is the server's, the row's (bigint, as text here).
    // The limit first, then the text: a sort before the limit would otherwise turn every matching row into text.
    const r = await db.query(`SELECT change::text AS change, seq FROM (SELECT change, seq FROM bot_changes WHERE org_user_id = $1 AND seq > $2
      ORDER BY seq LIMIT $3) c ORDER BY seq`, [a.user, after, limit])
    const last = r.rows.length ? r.rows.at(-1).seq : String(after)
    return reply.type(JSON_TYPE).send(`{"changes":[${r.rows.map(x => x.change).join(',')}],"last_seq":${last}}`)
  })

  // ---------- bot conversation log ----------
  // The member's bot's main conversation (its dsh Session's events), one logical log that follows the bot like the change
  // stream. Only the bot lease's holder appends, and only at the end: `offset` is the length the writer believes the log
  // has. Anything else means the bot ran elsewhere meanwhile, and the log as it is wins.
  app.post('/v1/sync/bot/log', async req => {
    const a = await orgAuth(req)
    const b = body(req, 'api#/$defs/bot_log_push')
    b.events.forEach((e: any, i: number) => {
      if (e.seq !== b.offset + i) throw new HttpError(400, 'invalid_request', `events[${i}].seq is ${e.seq}, not ${b.offset + i}: events go at their position, in order`)
    })
    return tx(db, async c => {
      // The bot lease's row lock serializes this with lease moves, the change stream and the purge.
      const l = await loadLease(c, a.user, `bot:${a.user}`, true)
      const out = (await c.query(`SELECT (SELECT left_at IS NOT NULL FROM users WHERE org_user_id = $1) AS left,
        (SELECT state FROM devices WHERE device_id = $2) AS device`, [a.user, a.device || null])).rows[0]
      if (out.left || (a.device && out.device !== 'approved')) throw new HttpError(401, 'revoked', 'the member left the organization or the device was revoked', { wipe: true })
      if (!l || effectiveState(l) !== 'held' || l.token_hash !== sha256hex(b.lease_token))
        throw new HttpError(409, 'lease_conflict', `lease_token does not hold bot:${a.user}`, l ? { current: leaseView(l) } : {})
      const length = Number((await c.query('SELECT coalesce(max(seq) + 1, 0) AS n FROM bot_log WHERE org_user_id = $1', [a.user])).rows[0].n)
      if (b.offset !== length) throw new HttpError(409, 'offset_conflict', `the log is ${length} events long, not ${b.offset}`, { current: { length } })
      if (b.events.length) {
        await c.query(`INSERT INTO bot_log(org_user_id, seq, event) SELECT $1, $2 + i - 1, e FROM unnest($3::text[]) WITH ORDINALITY AS t(e, i)`,
          [a.user, b.offset, b.events.map((e: unknown) => JSON.stringify(e))])
      }
      return { length: length + b.events.length }
    })
  })

  app.get('/v1/sync/bot/log', async (req, reply) => {
    const a = await orgAuth(req)
    const offset = int(query(req).offset, 'offset', 0)
    const limit = Math.min(Math.max(int(query(req).limit, 'limit', 200), 1), PAGE_MAX)
    return tx(db, async c => {
      // Repeatable read: the page and the length are of the same log.
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
      const length = Number((await c.query('SELECT coalesce(max(seq) + 1, 0) AS n FROM bot_log WHERE org_user_id = $1', [a.user])).rows[0].n)
      // The byte budget is kept by the database (octet_length reads a stored value's size without loading it), so events
      // past it are never fetched: at least the first, then as many as fit.
      const rows = (await c.query(`SELECT event FROM (
          SELECT seq, event, row_number() OVER (ORDER BY seq) AS n, sum(octet_length(event)) OVER (ORDER BY seq) AS total
          FROM (SELECT seq, event FROM bot_log WHERE org_user_id = $1 AND seq >= $2 ORDER BY seq LIMIT $3) l
        ) t WHERE n = 1 OR total <= $4 ORDER BY seq`, [a.user, offset, limit, LOG_PAGE_BYTES])).rows
      const events: string[] = rows.map(r => r.event)
      // The events go out as the text they came in as.
      return reply.type('application/json').send(`{"events":[${events.join(',')}],"length":${length}}`)
    })
  })

  // A member left (PRD F7): bot host, acting for them with the service token, removes their bot workspace's change
  // stream, its conversation log and its lease. Their devices cannot call this: it is how the cloud copy of the bot's memory is destroyed.
  app.delete('/v1/sync/bot', async (req, reply) => {
    const a = await orgAuth(req)
    if (a.device) throw new HttpError(403, 'forbidden', 'only Cloister services purge a bot workspace')
    const n = await tx(db, async c => {
      await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LEASE_LOCK, `${a.user}|bot:${a.user}`])
      const r = await c.query('DELETE FROM bot_changes WHERE org_user_id = $1', [a.user])
      await c.query('DELETE FROM bot_change_heads WHERE org_user_id = $1', [a.user])
      // And the bot's conversation log.
      const log = await c.query('DELETE FROM bot_log WHERE org_user_id = $1', [a.user])
      // The stream starts over at seq 1 now (the member may join again). The watchdog's projection of it (services/watchdog)
      // counts in those seqs: its cursor would skip the new stream up to the old head, and its tickets are the departed
      // bot's. It goes in this transaction, under the lock the watchdog projects under. Its tables exist only where the
      // watchdog was deployed.
      if ((await c.query("SELECT to_regclass('watchdog_bot_cursor') IS NOT NULL AS deployed")).rows[0].deployed) {
        await c.query('SELECT pg_advisory_xact_lock(727400, hashtext($1))', [a.user])
        for (const t of ['watchdog_bot_cursor', 'watchdog_bot_tickets', 'watchdog_ticket_actions']) await c.query(`DELETE FROM ${t} WHERE org_user_id = $1`, [a.user])
      }
      // The lease is ended, not deleted: its generation must keep increasing when the member joins again and the bot
      // workspace is taken anew (lease.schema), or a holder that remembers the old generation would take the new lease
      // for an older one.
      await c.query(`UPDATE leases SET state = 'released', token_hash = NULL, expires_at = now(), reclaimed_by = NULL
        WHERE org_user_id = $1 AND resource = $2`, [a.user, `bot:${a.user}`])
      await audit(c, { origin: 'sync', actor: 'bothost', action: 'memory.destroy', resource: `bot:${a.user}`, on_behalf_of: a.user, reason: `member left; ${r.rowCount ?? 0} bot workspace change(s) and ${log.rowCount ?? 0} conversation event(s) removed` })
      return r.rowCount ?? 0
    })
    return reply.code(200).send({ removed: n })
  })

  // ---------- leases ----------
  app.get('/v1/leases/:resource', async req => {
    const a = await orgAuth(req)
    const l = await loadLease(db, a.user, resourceParam(req, a))
    if (!l) throw new HttpError(404, 'not_found', 'no lease')
    return leaseView(l)
  })

  app.post('/v1/leases/:resource/acquire', async req => {
    const a = await orgAuth(req)
    const r = resourceParam(req, a)
    const b = body(req, 'api#/$defs/lease_acquire')
    // A device acquires for itself; handing a lease to a task or another device goes through transfer.
    if (b.holder.kind !== 'device' || b.holder.id !== a.device) throw new HttpError(403, 'forbidden', 'acquire with holder = your own device; use transfer to hand over')
    return tx(db, async c => {
      const l = await loadLease(c, a.user, r, true)
      if (l && effectiveState(l) === 'held') throw new HttpError(409, 'lease_conflict', `${r} is held`, { current: leaseView(l) })
      return issueLease(c, a.user, r, b.holder, b.ttl_s ?? cfg.leaseTtlS, l)
    })
  })

  app.post('/v1/leases/:resource/renew', async req => {
    const a = await orgAuth(req)
    const r = resourceParam(req, a)
    const b = body(req, 'api#/$defs/lease_token_body')
    return tx(db, async c => {
      await requireHolder(c, a.user, r, b.lease_token)
      // Counted from when the lease row is locked, not from when this transaction began (now()): a renewal that waited
      // for the lock behind a later one must not move the expiry back. GREATEST: a renewal never shortens the lease.
      const l = (await c.query(`UPDATE leases SET expires_at = GREATEST(expires_at, clock_timestamp() + make_interval(secs => ttl_s))
        WHERE org_user_id = $1 AND resource = $2 RETURNING *`, [a.user, r])).rows[0]
      return leaseView(l, b.lease_token)
    })
  })

  app.post('/v1/leases/:resource/release', async req => {
    const a = await orgAuth(req)
    const r = resourceParam(req, a)
    const b = body(req, 'api#/$defs/lease_token_body')
    return tx(db, async c => {
      await requireHolder(c, a.user, r, b.lease_token)
      const l = (await c.query("UPDATE leases SET state = 'released', token_hash = NULL, expires_at = now() WHERE org_user_id = $1 AND resource = $2 RETURNING *", [a.user, r])).rows[0]
      await notifyLease(c, a.user, l)
      return leaseView(l)
    })
  })

  app.post('/v1/leases/:resource/transfer', async req => {
    const a = await orgAuth(req)
    const r = resourceParam(req, a)
    const b = body(req, 'api#/$defs/lease_transfer')
    return tx(db, async c => {
      const l = await requireHolder(c, a.user, r, b.lease_token)
      await checkHolder(c, a, b.to)
      const lease = await issueLease(c, a.user, r, b.to, l.ttl_s, l)
      await audit(c, { origin: 'sync', actor: a.user, action: 'lease.transfer', resource: r, reason: `to ${b.to.kind}:${b.to.id}, generation ${lease.generation}` })
      return lease
    })
  })

  app.post('/v1/leases/:resource/reclaim', async req => {
    const a = await orgAuth(req)
    const r = resourceParam(req, a)
    const b = body(req, 'api#/$defs/lease_reclaim')
    // A user action: from one of their devices, or (bot host acting for the user on WeCom) the one-tap switch of the
    // bot back to the cloud, which may only move the bot workspace to the cloud instance.
    if (!a.device && !(r.startsWith('bot:') && b.to.kind === 'cloud_bot')) throw new HttpError(403, 'forbidden', 'reclaim is a user action from a device')
    return tx(db, async c => {
      await checkHolder(c, a, b.to)
      // The new generation replaces the old holder's token at once; the audit record keeps who was displaced.
      const l = await loadLease(c, a.user, r, true)
      // reclaimed_by tells the displaced holder (lease.changed) and later readers that this generation was forced, and by whom.
      const lease = await issueLease(c, a.user, r, b.to, l?.ttl_s ?? cfg.leaseTtlS, l, a.user)
      await audit(c, { origin: 'sync', actor: a.user, action: 'lease.reclaim', resource: r, reason: b.reason, ...(l ? { on_behalf_of: `${l.holder.kind}:${l.holder.id}` } : {}) })
      return lease
    })
  })

  return app
}
