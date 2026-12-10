// The organization's session repository (ADR 0013 第 6、7 节; contracts/v1/api.md 「会话仓库」, API 1.10.0).
//
// Writing: a device's cloister plugin puts a session's manifest, then appends its events as JSONL segments, each with
// an idempotency key (segment_id) and at the session's current length (offset, in events). The first member and device
// to write a session are its only writer. Server-side NER may mask names before a segment is stored.
// Reading: the member themself; members of the session's project for sessions on one of its Issues; the project's
// owners also for sessions in its code workspace without an Issue; holders of the directory permission sessions.read
// and the administrator for all; the org bot manifests and summaries only. Every read of someone else's session, let
// through or refused, is audited (session.read).
// Retention: once a day, sessions that ended more than sessions.retention_days ago lose their events, attachments and
// search text and keep their stub (the manifest's links, start and end, member, executor, usage) and their audit.
import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type pg from 'pg'
import { audit } from '@precinct/cloister-access/audit'
import { type Db, type Queryable, tx } from '@precinct/cloister-access/db'
import { HttpError } from '@precinct/cloister-access/http-error'
import { canReadAllSessions, effectiveManagedDepartments, loadActorAuth } from '@precinct/cloister-access/roles'
import { type BlobStore, DIGEST_LOCK, lockDigest } from './blobs.ts'
import type { Config, SessionsConfig } from './config.ts'
import { Detector, maskEvents } from './ner.ts'

const SEGMENT_MAX = 4 * 1024 * 1024
/** A session's events stop being accepted past this many stored bytes (ADR 0013 第 2 节「上限」). */
const SESSION_MAX_BYTES = 200 * 1024 * 1024
const PAGE_BYTES = 1024 * 1024
const PAGE_MAX = 1000
const SWEEP_LOCK = 727013
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const SHA_RE = /^[0-9a-f]{64}$/
const SEGMENT_ID_RE = /^(.+):(\d+)-(\d+):([0-9a-f]{64})$/
const JSON_TYPE = 'application/json; charset=utf-8'

export interface SessionsPolicy {
  upload: 'required' | 'off'
  include_reasoning: boolean
  attachments: boolean
  redaction: Record<string, 'mask' | 'keep'>
  ner: 'auto' | 'off'
  retention_days: number
  visibility: 'project' | 'self'
}
const DEFAULT_POLICY: SessionsPolicy = { upload: 'required', include_reasoning: false, attachments: true, redaction: {}, ner: 'auto', retention_days: 365, visibility: 'project' }

/** The organization's sessions policy (edition layer, rules.sessions), with the contract's defaults filled in. */
export async function sessionsPolicy(q: Queryable): Promise<SessionsPolicy & { version?: number }> {
  const r = (await q.query("SELECT version, rules FROM policy_layers WHERE level = 'edition' ORDER BY target LIMIT 1")).rows[0]
  const s = r?.rules?.sessions ?? {}
  return { ...DEFAULT_POLICY, ...s, redaction: { ...(s.redaction ?? {}) }, ...(r ? { version: Number(r.version) } : {}) }
}

type Reader =
  | { kind: 'admin' }
  | { kind: 'bot'; user: 'org:bot' }
  | { kind: 'member'; user: string; device: string }

interface Caller { user: string; device: string }

export interface SessionsDeps {
  cfg: Config
  db: Db
  blobs: BlobStore
  orgAuth: (req: FastifyRequest) => Promise<Caller>
  isService: (req: FastifyRequest) => boolean
  validate: <T>(req: FastifyRequest, ref: string) => T
  rawBody: (req: FastifyRequest, max: number) => Promise<Buffer>
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : undefined)
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const strip = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T
/**
 * PostgreSQL text holds no NUL, which valid JSON may carry as an escape: the fields derived from events (search text,
 * summary, attachment kind) drop it. The stored segment keeps the bytes as sent.
 */
const noNul = (s: string) => s.replace(/\x00/g, '')

/** The text an event contributes to search (ADR: messages, tool names and arguments, reports, summaries). */
function searchText(e: Record<string, any>): { kind: string; text: string } | undefined {
  const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v))
  switch (e.type) {
    case 'message': return typeof e.text === 'string' && e.text ? { kind: 'message', text: e.text } : undefined
    case 'tool': return { kind: 'tool', text: `${str(e.tool)} ${str(e.args)}`.trim() }
    case 'compaction': return typeof e.text === 'string' && e.text ? { kind: 'compaction', text: e.text } : undefined
    case 'report': return { kind: 'report', text: reportText(e) }
    default: return undefined
  }
}
function reportText(e: Record<string, any>): string {
  if (typeof e.text === 'string') return e.text
  if (typeof e.summary === 'string') return e.summary
  const { seq: _s, type: _t, at: _a, ...rest } = e
  return JSON.stringify(rest)
}
/** The last pull request among events: an artifact of kind pr with an http(s) url; the board shows and filters on it. */
function prOf(events: Record<string, any>[]): { url: string; branch?: string; state?: string } | undefined {
  const e = [...events].reverse().find(e => e.type === 'artifact' && e.kind === 'pr' && typeof e.url === 'string' && /^https?:\/\//.test(e.url) && e.url.length <= 2048)
  if (!e) return undefined
  const short = (v: unknown) => (typeof v === 'string' && v.length <= 256 ? noNul(v) : undefined)
  return strip({ url: noNul(e.url), branch: short(e.branch), state: short(e.state ?? e.status) })
}
/** An attachment an event refers to: a sha256 in its top-level blob (or sha256) field. */
function attachmentOf(e: Record<string, any>): { kind: string; sha: string; size: number | null } | undefined {
  const sha = [e.blob, e.sha256].find(v => typeof v === 'string' && SHA_RE.test(v))
  if (!sha) return undefined
  const size = [e.size, e.bytes].find(v => Number.isInteger(v) && v >= 0)
  return { kind: noNul(String(e.kind ?? e.type ?? 'blob')), sha, size: size ?? null }
}

/** A write refused because the caller is not the session's writer; carries the audit record written after rollback. */
class WriterDenied extends HttpError {
  readonly record: Parameters<typeof audit>[1]
  constructor(record: Parameters<typeof audit>[1]) { super(403, 'forbidden', 'this session is written by another device'); this.record = record }
}

export function registerSessions(app: FastifyInstance, d: SessionsDeps) {
  const { cfg, db, blobs, orgAuth, isService, validate, rawBody } = d
  const sc: SessionsConfig | undefined = cfg.sessions
  const detector = sc?.nerAddr ? new Detector(sc.nerAddr, sc.nerTimeoutMs) : undefined
  app.addHook('onClose', async () => detector?.close())

  // Without a key there is no repository: every session route is 404, which clients take as 「not supported yet」 and
  // keep the sessions on the device.
  const enabled = () => { if (!sc) throw new HttpError(404, 'not_found', 'this Cloister has no session repository configured') }

  const params = (req: FastifyRequest) => req.params as Record<string, string>
  const query = (req: FastifyRequest) => req.query as Record<string, string | undefined>
  const idParam = (req: FastifyRequest) => {
    const id = params(req).id
    if (!ID_RE.test(id)) throw new HttpError(400, 'invalid_request', 'session id is not a valid id')
    return id
  }
  const int = (v: string | undefined, name: string, dflt?: number) => {
    if (v === undefined || v === '') { if (dflt !== undefined) return dflt; throw new HttpError(400, 'invalid_request', `${name} is required`) }
    if (!/^\d{1,15}$/.test(v)) throw new HttpError(400, 'invalid_request', `${name} must be a non-negative integer`)
    return Number(v)
  }
  const adminToken = cfg.adminToken ? Buffer.from(cfg.adminToken) : undefined
  const isAdmin = (req: FastifyRequest) => {
    const b = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''))
    return !!adminToken && b.length === adminToken.length && timingSafeEqual(b, adminToken)
  }
  async function reader(req: FastifyRequest): Promise<Reader> {
    if (isAdmin(req)) return { kind: 'admin' }
    const a = await orgAuth(req)
    if (a.user === 'org:bot') return { kind: 'bot', user: 'org:bot' }
    return { kind: 'member', user: a.user, device: a.device }
  }
  async function writer(req: FastifyRequest): Promise<Caller> {
    if (isService(req) || isAdmin(req)) throw new HttpError(403, 'forbidden', 'sessions are written by the device that ran them')
    return orgAuth(req)
  }

  // Tables of the project service, in the same database where it is deployed. Positive answers are cached.
  const present = new Set<string>()
  async function has(table: string) {
    if (present.has(table)) return true
    const ok = (await db.query('SELECT to_regclass($1) IS NOT NULL AS ok', [table])).rows[0].ok
    if (ok) present.add(table)
    return ok as boolean
  }
  async function permitted(user: string, permission: string) {
    const r = await db.query('SELECT permissions ? $2 AS ok FROM users WHERE org_user_id = $1 AND left_at IS NULL', [user, permission])
    return !!r.rows[0]?.ok
  }

  // ---------- views ----------
  const COLS = `s.*, (u.left_at IS NOT NULL) AS member_left, u.display_name AS member_name`
  const FROM = 'sessions s LEFT JOIN users u ON u.org_user_id = s.member'
  const view = (r: any) => strip({
    ...r.manifest,
    id: r.id, member: r.member, device: r.device,
    workspace_id: r.workspace_id, project_id: r.project_id, issue_id: r.issue_id,
    kind: r.kind, runtime: r.runtime, executor: r.executor, mode: r.mode, model: r.model, title: r.title,
    status: r.status, usage: r.usage, started_at: iso(r.started_at), ended_at: iso(r.ended_at),
    length: Number(r.length), bytes: Number(r.bytes), summary: r.summary, summary_seq: r.summary_seq == null ? undefined : Number(r.summary_seq), ner_state: r.ner_state, ner_hits: r.ner_hits,
    member_left: !!r.member_left, member_name: r.member_name, scope_project: r.scope_project, pr: r.pr, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
    purged_at: iso(r.purged_at), purge_reason: r.purge_reason
  })
  const segView = (s: any) => ({ segment_id: s.segment_id, offset: Number(s.off), first_seq: Number(s.first_seq), last_seq: Number(s.last_seq) })

  /** What a reader may see of one session: the whole of it, manifest and summary only, or nothing. */
  async function access(r: Reader, s: any, policy: SessionsPolicy): Promise<'full' | 'summary' | 'none'> {
    if (r.kind === 'admin') return 'full'
    if (r.kind === 'bot') return policy.visibility === 'self' ? 'none' : 'summary'
    if (s.member === r.user) return 'full'
    const auth = await loadActorAuth(db, r.user)
    if (auth && canReadAllSessions(auth)) return 'full'
    if (auth?.org_role === 'dept_lead') {
      const managed = await effectiveManagedDepartments(db, auth)
      if (managed.length) {
        const ownerDept = (await db.query('SELECT department FROM users WHERE org_user_id = $1', [s.member])).rows[0]?.department ?? ''
        if (ownerDept && managed.includes(ownerDept)) return 'full'
      }
    }
    if (policy.visibility !== 'project' || !s.scope_project || !(await has('project_members'))) return 'none'
    const m = (await db.query(`SELECT m.role FROM project_members m JOIN users u ON u.org_user_id = m.user_id AND u.left_at IS NULL
      WHERE m.project_id = $1 AND m.user_id = $2`, [s.scope_project, r.user])).rows[0]
    if (!m) return 'none'
    return s.issue_id || m.role === 'owner' ? 'full' : 'none'
  }
  /** Audits a read of someone else's session; the member reading their own is not recorded. */
  async function auditRead(r: Reader, s: any, ok: boolean, what: string, policyVersion?: number) {
    if (r.kind === 'member' && r.user === s.member) return
    await audit(db, {
      origin: 'sync', actor: r.kind === 'admin' ? 'admin' : r.user, action: 'session.read', resource: `session:${s.id}`, on_behalf_of: s.member,
      result: ok ? 'ok' : 'denied', reason: what, ...(ID_RE.test(s.workspace_id) ? { workspace_id: s.workspace_id } : {}),
      ...(policyVersion ? { policy_version: policyVersion } : {})
    })
  }
  async function load(q: Queryable, id: string, lock = false) {
    return (await q.query(lock ? 'SELECT * FROM sessions WHERE id = $1 FOR UPDATE' : `SELECT ${COLS} FROM ${FROM} WHERE s.id = $1`, [id])).rows[0]
  }
  /**
   * Refuses a write from anyone but the session's writer. The refusal is recorded by denialAudited once the writer's
   * transaction is rolled back and its connection released: an audit taken from the pool while that connection and the
   * session's row lock are held would let a burst of refused writes exhaust the pool waiting on each other.
   */
  function requireWriter(s: any, a: Caller, what: string) {
    if (s.member === a.user && s.device === a.device) return
    throw new WriterDenied({ origin: 'sync', actor: a.user, action: 'session.write', resource: `session:${s.id}`, result: 'denied',
      reason: `${what}: the session is written by ${s.member} on device ${s.device}, not ${a.user} on ${a.device}`,
      ...(ID_RE.test(s.workspace_id) ? { workspace_id: s.workspace_id } : {}) })
  }
  async function denialAudited<T>(work: Promise<T>): Promise<T> {
    try { return await work } catch (err) {
      if (err instanceof WriterDenied) await audit(db, err.record)
      throw err
    }
  }
  /** The project a session counts under for project members: its project, its Issue's, or its code workspace's. */
  async function scopeOf(q: Queryable, m: any): Promise<string | null> {
    if (m.project_id) return m.project_id
    if (m.issue_id && (await has('issues'))) {
      const p = (await q.query('SELECT project_id FROM issues WHERE id = $1', [m.issue_id])).rows[0]
      if (p) return p.project_id
    }
    if (await has('projects')) {
      const p = (await q.query('SELECT id FROM projects WHERE id = $1', [m.workspace_id])).rows[0]
      if (p) return p.id
    }
    return null
  }
  const nerActive = (p: SessionsPolicy) => p.ner === 'auto' && !!detector

  // ---------- config ----------
  app.get('/v1/sessions/config', async req => {
    enabled()
    const a = await orgAuth(req)
    if (!a.device) throw new HttpError(403, 'forbidden', 'the redaction key goes to devices')
    return { redaction_key: sc!.redactionKey.toString('base64'), key_id: sc!.keyId }
  })

  // ---------- manifest ----------
  app.put('/v1/sessions/:id', async (req, reply) => {
    enabled()
    const id = idParam(req)
    const a = await writer(req)
    const m = validate<any>(req, 'api#/$defs/session_manifest')
    if (!ID_RE.test(m.workspace_id)) throw new HttpError(400, 'invalid_request', 'workspace_id is not a valid id')
    const policy = await sessionsPolicy(db)
    const scope = await scopeOf(db, m)
    const cols = [m.workspace_id, m.project_id ?? null, m.issue_id ?? null, scope, m.kind, m.runtime, m.executor, m.mode, m.model ?? null, m.title ?? null,
      JSON.stringify(m), m.status, m.usage === undefined ? null : JSON.stringify(m.usage), m.started_at]
    const created = await denialAudited(tx(db, async c => {
      const ins = await c.query(`INSERT INTO sessions(id, member, device, workspace_id, project_id, issue_id, scope_project, kind, runtime, executor, mode, model, title,
          manifest, status, usage, started_at, ner_state)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [id, a.user, a.device, ...cols, nerActive(policy) ? 'done' : 'skipped'])
      if (ins.rowCount) return true
      const cur = await load(c, id, true)
      requireWriter(cur, a, 'manifest')
      // A manifest put after the session ended does not reopen it.
      await c.query(`UPDATE sessions SET workspace_id = $2, project_id = $3, issue_id = $4, scope_project = $5, kind = $6, runtime = $7, executor = $8,
          mode = $9, model = $10, title = $11, manifest = $12, status = CASE WHEN ended_at IS NULL THEN $13 ELSE status END,
          usage = COALESCE($14, usage), started_at = $15, updated_at = now() WHERE id = $1`, [id, ...cols])
      return false
    }))
    return reply.code(created ? 201 : 200).send(view(await load(db, id)))
  })

  app.put('/v1/sessions/:id/end', async req => {
    enabled()
    const id = idParam(req)
    const a = await writer(req)
    const b = validate<any>(req, 'api#/$defs/session_end')
    await denialAudited(tx(db, async c => {
      const cur = await load(c, id, true)
      if (!cur) throw new HttpError(404, 'not_found', 'no such session')
      requireWriter(cur, a, 'end')
      if (Date.parse(b.ended_at) < new Date(cur.started_at).getTime()) throw new HttpError(400, 'invalid_request', 'ended_at is before started_at')
      // idle is between turns, not an end (1.13.0).
      if (b.status === 'idle') throw new HttpError(400, 'invalid_request', 'idle is not an ending status')
      await c.query(`UPDATE sessions SET ended_at = $2, status = $3, usage = COALESCE($4, usage),
          manifest = manifest || jsonb_strip_nulls(jsonb_build_object('status', $3::text, 'usage', $4::jsonb)), updated_at = now() WHERE id = $1`,
        [id, b.ended_at, b.status, b.usage === undefined ? null : JSON.stringify(b.usage)])
    }))
    return view(await load(db, id))
  })

  // ---------- events ----------
  app.post('/v1/sessions/:id/events', async (req, reply) => {
    enabled()
    const id = idParam(req)
    const a = await writer(req)
    const offset = int(query(req).offset, 'offset')
    const segmentId = query(req).segment_id ?? ''
    const sm = SEGMENT_ID_RE.exec(segmentId)
    if (!sm || sm[1] !== id) throw new HttpError(400, 'invalid_request', 'segment_id must be <session id>:<first seq>-<last seq>:<sha256 hex>')
    const data = await rawBody(req, SEGMENT_MAX)
    if (!data.length) throw new HttpError(400, 'invalid_request', 'a segment is 1 byte to 4 MiB of JSONL')
    // One event per line; each a JSON object whose seq is its position, starting right after offset.
    const lines = data.toString('utf8').split('\n')
    if (lines.at(-1) === '') lines.pop()
    const events: Record<string, any>[] = lines.map((l, i) => {
      let e: any
      try { e = JSON.parse(l) } catch { throw new HttpError(400, 'invalid_request', `line ${i + 1} is not JSON`) }
      if (!e || typeof e !== 'object' || Array.isArray(e)) throw new HttpError(400, 'invalid_request', `line ${i + 1} is not a JSON object`)
      if (e.seq !== offset + 1 + i) throw new HttpError(400, 'invalid_request', `line ${i + 1} has seq ${JSON.stringify(e.seq)}, not ${offset + 1 + i}: events go at their position, in order, right after offset`)
      if (typeof e.type !== 'string' || !e.type) throw new HttpError(400, 'invalid_request', `line ${i + 1} has no type`)
      return e
    })
    if (!events.length) throw new HttpError(400, 'invalid_request', 'a segment has at least one event')
    const first = offset + 1, last = offset + events.length
    if (Number(sm[2]) !== first || Number(sm[3]) !== last) throw new HttpError(400, 'invalid_request', `segment_id names seq ${sm[2]}-${sm[3]}, the body has ${first}-${last}`)

    // The checks that need no work done first: writer, a repeat of a stored segment, the offset.
    const pre = async (q: Queryable, s: any) => {
      if (!s) throw new HttpError(400, 'invalid_request', 'put the session manifest (PUT /v1/sessions/{id}) before its events')
      requireWriter(s, a, 'events')
      const dup = (await q.query('SELECT 1 FROM session_segments WHERE session_id = $1 AND segment_id = $2', [id, segmentId])).rowCount
      if (dup) return { duplicate: true as const, length: Number(s.length) }
      if (s.purged_at) throw new HttpError(409, 'invalid_state', `the session's events were removed (${s.purge_reason}); it takes no more`)
      if (offset !== Number(s.length)) {
        const segs = (await q.query('SELECT * FROM session_segments WHERE session_id = $1 AND off >= $2 ORDER BY idx', [id, offset])).rows
        throw new HttpError(409, 'offset_conflict', `the session is ${s.length} events long, not ${offset}`, { current: { length: Number(s.length), segments: segs.map(segView) } })
      }
      if (Number(s.bytes) + data.length > SESSION_MAX_BYTES) throw new HttpError(413, 'invalid_request', `a session's events stop at ${SESSION_MAX_BYTES} bytes`)
      return undefined
    }
    const early = await denialAudited((async () => pre(db, await load(db, id)))())
    if (early) return early

    // Server-side NER, outside the transaction (it is network calls). A detector that fails leaves the segment as it came.
    const policy = await sessionsPolicy(db)
    let ner = false
    let hits: Record<string, number> = {}
    let stored = data
    if (nerActive(policy)) {
      try {
        const masks = (kind: string) => (policy.redaction[kind.toUpperCase()] ?? 'mask') === 'mask'
        const r = await maskEvents(events, detector!, masks, sc!.redactionKey)
        ner = true; hits = r.hits
        if (r.changed.size) stored = Buffer.from(lines.map((l, i) => (r.changed.has(i) ? JSON.stringify(events[i]) : l)).join('\n') + '\n')
      } catch (err) {
        req.log?.warn?.({ err: String(err) }, 'session NER unavailable; segment stored without it')
      }
    }
    const texts = events.map(e => { const t = searchText(e); return { seq: e.seq as number, t: t && { kind: t.kind, text: noNul(t.text) } } }).filter(x => x.t && x.t.text)
    const summary = [...events].reverse().find(e => (e.type === 'compaction' && typeof e.text === 'string') || e.type === 'report')
    const arts = events.map(e => ({ seq: e.seq as number, a: attachmentOf(e) })).filter(x => x.a)
    const pr = prOf(events)

    const sha = sha256(stored)
    const result = await denialAudited(tx(db, async c => {
      const s = await load(c, id, true)
      const again = await pre(c, s)
      if (again) return again
      // NER may have made the segment longer than the request: the cap counts what is stored.
      if (Number(s.bytes) + stored.length > SESSION_MAX_BYTES) throw new HttpError(413, 'invalid_request', `a session's events stop at ${SESSION_MAX_BYTES} bytes`)
      // The bytes go in under the digest lock, in the transaction that commits the segment referring to them: a purge
      // reclaiming identical bytes of another session either removed them before (and they are written again here) or
      // waits and then sees this segment. The member's attachments are held the same way against their removal.
      await lockDigest(c, sha)
      if (arts.length) {
        // Each attachment must be the member's uploaded blob, its reference locked here before the segment's bytes are
        // written. A purge releasing it (releaseBytes) may have removed the reference while this waited: the bytes are
        // going, so the member uploads them again.
        const shas = [...new Set(arts.map(x => x.a!.sha))]
        const have = new Set((await c.query('SELECT sha256 FROM blob_refs WHERE org_user_id = $1 AND sha256 = ANY($2) FOR KEY SHARE', [a.user, shas])).rows.map(r => r.sha256))
        const missing = shas.filter(h => !have.has(h))
        if (missing.length) throw new HttpError(400, 'invalid_request', `attachment blobs not uploaded (upload them, then send the segment again): ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? ' …' : ''}`)
      }
      await blobs.putBuffer(stored)
      const lastSeg = (await c.query('SELECT idx FROM session_segments WHERE session_id = $1 ORDER BY idx DESC LIMIT 1', [id])).rows[0]
      await c.query(`INSERT INTO session_segments(session_id, idx, off, length, bytes, sha256, segment_id, first_seq, last_seq, request_sha256, ner)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [id, lastSeg ? lastSeg.idx + 1 : 0, offset, events.length, stored.length, sha, segmentId, first, last, sha256(data), ner])
      if (texts.length) await c.query(`INSERT INTO session_text(session_id, seq, kind, text) SELECT $1, s, k, t FROM unnest($2::bigint[], $3::text[], $4::text[]) AS x(s, k, t)
        ON CONFLICT DO NOTHING`, [id, texts.map(x => x.seq), texts.map(x => x.t!.kind), texts.map(x => x.t!.text)])
      if (arts.length) await c.query(`INSERT INTO session_artifacts(session_id, seq, kind, sha256, size) SELECT $1, s, k, h, z FROM unnest($2::bigint[], $3::text[], $4::text[], $5::bigint[]) AS x(s, k, h, z)
        ON CONFLICT DO NOTHING`, [id, arts.map(x => x.seq), arts.map(x => x.a!.kind), arts.map(x => x.a!.sha), arts.map(x => x.a!.size)])
      // The summary from the stored (masked) text.
      const sumEv = summary ? events[summary.seq - first] : undefined
      const sumText = sumEv ? noNul(sumEv.type === 'compaction' ? sumEv.text : reportText(sumEv)) : null
      const hitsJson = JSON.stringify(hits)
      await c.query(`UPDATE sessions SET length = $2, bytes = bytes + $3, summary = COALESCE($4, summary), summary_seq = CASE WHEN $4::text IS NULL THEN summary_seq ELSE $8 END,
          ner_state = CASE WHEN $5 THEN ner_state ELSE 'skipped' END, pr = COALESCE($7::jsonb, pr),
          ner_hits = (SELECT COALESCE(jsonb_object_agg(k, COALESCE((ner_hits->>k)::int, 0) + COALESCE((($6::jsonb)->>k)::int, 0)), '{}'::jsonb)
            FROM (SELECT jsonb_object_keys(ner_hits) AS k UNION SELECT jsonb_object_keys($6::jsonb)) ks),
          updated_at = now() WHERE id = $1`, [id, last, stored.length, sumText, ner, hitsJson, pr ? JSON.stringify(pr) : null, sumEv ? sumEv.seq : null])
      return { length: last, segment: { segment_id: segmentId, offset, first_seq: first, last_seq: last, sha256: sha, request_sha256: sha256(data) } }
    }))
    return reply.code(200).send(result)
  })

  // ---------- reading ----------
  app.get('/v1/sessions', async req => {
    enabled()
    const r = await reader(req)
    const q = query(req)
    const policy = await sessionsPolicy(db)
    const where: string[] = []
    const args: unknown[] = []
    const arg = (v: unknown) => { args.push(v); return `$${args.length}` }
    for (const [param, col] of [['project', 's.scope_project'], ['issue', 's.issue_id'], ['member', 's.member'], ['workspace', 's.workspace_id'], ['kind', 's.kind'], ['executor', 's.executor'], ['status', 's.status'], ['model', 's.model']] as const) {
      const v = q[param]
      if (v) where.push(`${col} = ${arg(v)}`)
    }
    if (q.has_pr === '1' || q.has_pr === '0') where.push(`s.pr IS ${q.has_pr === '1' ? 'NOT ' : ''}NULL`)
    else if (q.has_pr) throw new HttpError(400, 'invalid_request', 'has_pr is 1 or 0')
    for (const [param, op] of [['since', '>='], ['until', '<']] as const) {
      const v = q[param]
      if (!v) continue
      if (Number.isNaN(Date.parse(v))) throw new HttpError(400, 'invalid_request', `${param} must be a timestamp`)
      where.push(`s.started_at ${op} ${arg(new Date(v).toISOString())}`)
    }
    if (q.q) {
      // Substring search; pg_trgm's index serves it where the extension is installed (migration 110), a scan otherwise.
      const pat = arg(`%${q.q.replace(/[\\%_]/g, m => '\\' + m)}%`)
      // The member's name too: a two-character Chinese name has no trigram and is found by the scan within the other filters.
      where.push(`(s.title ILIKE ${pat} OR s.summary ILIKE ${pat} OR u.display_name ILIKE ${pat} OR EXISTS (SELECT 1 FROM session_text t WHERE t.session_id = s.id AND t.text ILIKE ${pat}))`)
    }
    // Who sees what (ADR 0013 第 7 节 + org hierarchy), as a condition on the rows.
    const actorAuth = r.kind === 'member' ? await loadActorAuth(db, r.user) : undefined
    let everyone = r.kind === 'admin' || (actorAuth ? canReadAllSessions(actorAuth) : false)
    if (r.kind === 'bot') { if (policy.visibility === 'self') return { sessions: [] }; everyone = true }
    if (!everyone && r.kind === 'member') {
      const u = arg(r.user)
      const deptClause = actorAuth?.org_role === 'dept_lead'
        ? (() => {
            return effectiveManagedDepartments(db, actorAuth)
          })()
        : Promise.resolve<string[]>([])
      const managed = await deptClause
      const dept = managed.length ? ` OR (u.department <> '' AND u.department = ANY(${arg(managed)}::text[]))` : ''
      const project = policy.visibility === 'project' && (await has('project_members'))
        ? ` OR (s.scope_project IS NOT NULL AND EXISTS (SELECT 1 FROM project_members m JOIN users mu ON mu.org_user_id = m.user_id AND mu.left_at IS NULL
            WHERE m.project_id = s.scope_project AND m.user_id = ${u} AND (s.issue_id IS NOT NULL OR m.role = 'owner')))`
        : ''
      where.push(`(s.member = ${u}${dept}${project})`)
    }
    const limit = Math.min(Math.max(int(q.limit, 'limit', 100), 1), 500)
    const rows = (await db.query(`SELECT ${COLS} FROM ${FROM} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY s.started_at DESC, s.id LIMIT ${arg(limit)}`, args)).rows
    // Listing shows others' manifests and summaries: one record per listing that did.
    const others = rows.filter(s => !(r.kind === 'member' && s.member === r.user))
    if (others.length) await audit(db, { origin: 'sync', actor: r.kind === 'admin' ? 'admin' : r.user, action: 'session.read', resource: 'sessions',
      reason: `list: ${others.length} session(s) of others (${others.slice(0, 20).map(s => s.id).join(', ')}${others.length > 20 ? ', …' : ''})`, ...(policy.version ? { policy_version: policy.version } : {}) })
    return { sessions: rows.map(view) }
  })

  app.get('/v1/sessions/:id', async req => {
    enabled()
    const r = await reader(req)
    const id = idParam(req)
    const s = await load(db, id)
    if (!s) throw new HttpError(404, 'not_found', 'no such session')
    const policy = await sessionsPolicy(db)
    const may = await access(r, s, policy)
    await auditRead(r, s, may !== 'none', may === 'none' ? 'manifest: not permitted' : 'manifest', policy.version)
    if (may === 'none') throw new HttpError(403, 'forbidden', 'you may not read this session')
    return view(s)
  })

  app.get('/v1/sessions/:id/events', async (req, reply) => {
    enabled()
    const r = await reader(req)
    const id = idParam(req)
    const offset = int(query(req).offset, 'offset', 0)
    const limit = Math.min(Math.max(int(query(req).limit, 'limit', 200), 1), PAGE_MAX)
    const s = await load(db, id)
    if (!s) throw new HttpError(404, 'not_found', 'no such session')
    const policy = await sessionsPolicy(db)
    const may = await access(r, s, policy)
    const what = `events from ${offset}`
    if (may !== 'full') {
      await auditRead(r, s, false, `${what}: ${may === 'summary' ? 'the org bot reads manifests and summaries only' : 'not permitted'}`, policy.version)
      throw new HttpError(403, 'forbidden', may === 'summary' ? 'the org bot reads session manifests and summaries, not events' : 'you may not read this session')
    }
    await auditRead(r, s, true, what, policy.version)
    // The segments holding seq offset+1 on, in order; the page stops at limit events or about 1 MiB (at least one event).
    const segs = (await db.query('SELECT off, length, sha256 FROM session_segments WHERE session_id = $1 AND off + length > $2 ORDER BY idx', [id, offset])).rows
    const out: string[] = []
    let bytes = 0
    // The page ends at the first event that does not fit, also when a later segment holds smaller ones: events are
    // contiguous from offset, never skipped.
    let full = false
    for (const seg of segs) {
      const chunks: Buffer[] = []
      for await (const ch of blobs.read(seg.sha256)) chunks.push(ch as Buffer)
      const lines = Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean)
      for (let i = Math.max(0, offset - Number(seg.off)); i < lines.length; i++) {
        if (out.length >= limit || (out.length && bytes + lines[i].length > PAGE_BYTES)) { full = true; break }
        out.push(lines[i]); bytes += lines[i].length
      }
      if (full || out.length >= limit || bytes >= PAGE_BYTES) break
    }
    const tail = s.purged_at ? `,"purged_at":${JSON.stringify(iso(s.purged_at))}` : ''
    return reply.type(JSON_TYPE).send(`{"events":[${out.join(',')}],"length":${Number(s.length)}${tail}}`)
  })

  // ---------- removal ----------
  app.delete('/v1/sessions/:id', async req => {
    enabled()
    if (!isAdmin(req)) throw new HttpError(isService(req) ? 403 : 401, isService(req) ? 'forbidden' : 'unauthorized', 'admin token required')
    const id = idParam(req)
    const s = await load(db, id)
    if (!s) throw new HttpError(404, 'not_found', 'no such session')
    await purge(db, blobs, id, 'admin', 'admin', 'deleted by an administrator')
    return view(await load(db, id))
  })

  // The daily retention run, on demand (the service's own timer, or a test with its own clock). Inter-service token only.
  app.post('/internal/v1/sync/sessions/retention', async req => {
    enabled()
    if (!isService(req)) throw new HttpError(401, 'unauthorized', 'service token required')
    const b = (req.body ?? {}) as { now?: string }
    if (b.now !== undefined && (typeof b.now !== 'string' || Number.isNaN(Date.parse(b.now)))) throw new HttpError(400, 'invalid_request', 'now must be a timestamp')
    return sweepSessions(db, blobs, b.now ? new Date(b.now) : new Date())
  })

  // ---------- as a source of knowledge (ADR 0013 第 8 节) ----------
  /**
   * The text of a session's range from its stored (masked) search text: every kind for a member who may read it all,
   * only summaries and reports for the org bot (what it may read). At most EXCERPT_MAX characters.
   */
  async function excerpt(q: Queryable, id: string, from: number, to: number, summariesOnly: boolean) {
    const rows = (await q.query(`SELECT seq, kind, text FROM session_text WHERE session_id = $1 AND seq BETWEEN $2 AND $3
      ${summariesOnly ? "AND kind IN ('compaction', 'report')" : ''} ORDER BY seq`, [id, from, to])).rows
    let out = ''
    for (const r of rows) {
      const label = { message: '消息', tool: '工具', compaction: '压缩摘要', report: '报告' }[r.kind as string] ?? r.kind
      const line = `#${r.seq} ${label}：${r.text}\n`
      // What does not fit is cut, not dropped: a range whose first entry alone is longer still shows its beginning.
      if (out.length + line.length > EXCERPT_MAX) { out += line.slice(0, Math.max(0, EXCERPT_MAX - out.length)) + '…（摘录到此截断）\n'; break }
      out += line
    }
    return out.trimEnd()
  }
  const memberReader = (user: string): Reader => ({ kind: 'member', user, device: '' })
  return { access, auditRead, load, excerpt, memberReader, botReader: { kind: 'bot', user: 'org:bot' } as Reader }
}
export type SessionReaders = ReturnType<typeof registerSessions>
export type { Reader }
const EXCERPT_MAX = 8000

/**
 * Removes a session's events, attachments and search text and keeps its row as the stub. The bytes go from the blob
 * store once nothing else refers to them.
 */
export async function purge(db: Db, blobs: BlobStore, id: string, reason: 'retention' | 'admin', actor: string, why: string) {
  const freed = await tx(db, async c => {
    const s = (await c.query('SELECT * FROM sessions WHERE id = $1 FOR UPDATE', [id])).rows[0]
    if (!s || s.purged_at) return undefined
    const segs = (await c.query('DELETE FROM session_segments WHERE session_id = $1 RETURNING sha256', [id])).rows.map(r => r.sha256 as string)
    const arts = (await c.query('DELETE FROM session_artifacts WHERE session_id = $1 RETURNING sha256', [id])).rows.map(r => r.sha256 as string)
    const text = await c.query('DELETE FROM session_text WHERE session_id = $1', [id])
    await c.query("UPDATE sessions SET purged_at = now(), purge_reason = $2, summary = NULL, updated_at = now() WHERE id = $1", [id, reason])
    await audit(c, { origin: 'sync', actor, action: reason === 'admin' ? 'session.delete' : 'session.purge', resource: `session:${id}`, on_behalf_of: s.member,
      reason: `${why}; ${segs.length} segment(s), ${arts.length} attachment(s), ${text.rowCount ?? 0} search row(s) removed`,
      ...(ID_RE.test(s.workspace_id) ? { workspace_id: s.workspace_id } : {}) })
    return { member: s.member as string, segs: [...new Set(segs)], arts: [...new Set(arts)] }
  })
  if (!freed) return false
  await releaseBytes(db, blobs, freed.member, freed.segs, freed.arts)
  return true
}

/**
 * Releases what a purged session held. Each digest is handled under DIGEST_LOCK, held from the check until the file is
 * gone; every writer that stores bytes and commits a reference to them takes the same lock, so none can reuse the file
 * in between. An attachment is also the member's blob: their reference goes unless the member still uses it (another
 * of their sessions, a revision of theirs). It is deleted first, inside the check's transaction, so a commit that is
 * taking it (FOR KEY SHARE: revisions, project proposals, attachments of another session) finishes before the checks
 * and is seen by them. The file goes only once nothing at all refers to it; another member's reference keeps the file
 * but not this member's reference.
 */
async function releaseBytes(db: Db, blobs: BlobStore, member: string, segs: string[], arts: string[]) {
  const reg = async (t: string) => (await db.query('SELECT to_regclass($1) IS NOT NULL AS ok', [t])).rows[0].ok as boolean
  const proposals = await reg('project_revision_proposals')
  for (const sha of [...new Set([...segs, ...arts])]) {
    const c: pg.PoolClient = await db.connect()
    try {
      await c.query('SELECT pg_advisory_lock($1, hashtext($2))', [DIGEST_LOCK, sha])
      try {
        await c.query('BEGIN')
        try {
          if (arts.includes(sha)) {
            await c.query('DELETE FROM blob_refs WHERE org_user_id = $1 AND sha256 = $2', [member, sha])
            const own = (await c.query(`SELECT
                EXISTS (SELECT 1 FROM session_artifacts a JOIN sessions s ON s.id = a.session_id WHERE a.sha256 = $1 AND s.member = $2)
                OR EXISTS (SELECT 1 FROM revisions WHERE org_user_id = $2 AND entries @> jsonb_build_array(jsonb_build_object('sha256', $1::text)))
                AS used`, [sha, member])).rows[0].used
            if (own) { await c.query('ROLLBACK'); continue }
          }
          const used = (await c.query(`SELECT
              EXISTS (SELECT 1 FROM session_segments WHERE sha256 = $1) OR EXISTS (SELECT 1 FROM stream_segments WHERE sha256 = $1)
              OR EXISTS (SELECT 1 FROM session_artifacts WHERE sha256 = $1)
              OR EXISTS (SELECT 1 FROM blob_refs WHERE sha256 = $1)
              OR EXISTS (SELECT 1 FROM code_snapshot_blob_refs WHERE sha256 = $1)
              ${proposals ? "OR EXISTS (SELECT 1 FROM project_revision_proposals WHERE entries @> jsonb_build_array(jsonb_build_object('sha256', $1::text)))" : ''}
              AS used`, [sha])).rows[0].used
          if (used) { await c.query('COMMIT'); continue }
          await c.query('DELETE FROM blobs WHERE sha256 = $1', [sha])
          await c.query('COMMIT')
        } catch (err) { await c.query('ROLLBACK').catch(() => {}); throw err }
        await blobs.remove(sha)
      } finally { await c.query('SELECT pg_advisory_unlock($1, hashtext($2))', [DIGEST_LOCK, sha]) }
    } finally { c.release() }
  }
}

/** One retention run: purges the sessions that ended before now − sessions.retention_days (0: none). One replica at a time. */
export async function sweepSessions(db: Db, blobs: BlobStore, now: Date) {
  const policy = await sessionsPolicy(db)
  const days = policy.retention_days
  if (!days) return { retention_days: 0, purged: [] as string[] }
  const cutoff = new Date(now.getTime() - days * 86400e3)
  const c: pg.PoolClient = await db.connect()
  try {
    const got = (await c.query('SELECT pg_try_advisory_lock($1) AS ok', [SWEEP_LOCK])).rows[0].ok
    if (!got) return { retention_days: days, cutoff: cutoff.toISOString(), purged: [] as string[], skipped: 'another retention run is in progress' }
    try {
      const ids = (await c.query('SELECT id FROM sessions WHERE purged_at IS NULL AND ended_at IS NOT NULL AND ended_at < $1 ORDER BY ended_at', [cutoff])).rows.map(r => r.id as string)
      const purged: string[] = []
      for (const id of ids) if (await purge(db, blobs, id, 'retention', 'sync', `ended before ${cutoff.toISOString()} (sessions.retention_days ${days})`)) purged.push(id)
      return { retention_days: days, cutoff: cutoff.toISOString(), purged }
    } finally { await c.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK]) }
  } finally { c.release() }
}
