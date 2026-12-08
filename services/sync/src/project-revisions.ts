import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import type { BlobStore } from './blobs.ts'
import { HttpError } from '@precinct/cloister-access/http-error'

interface Entry { path: string; sha256: string; size: number; mode?: number }
interface Identity {
  project_id: string; workspace_id: string; issue_id: string; task_id: string; assignment_id: string
  run: number; round: number
}
type Proposal = Identity & {
  proposal_id: string; parent: number; generation: number; ticket_id: string; org_user_id: string
  entries: Entry[]; state: string; revision: number | null
  report_seq: number | null; report_capture_id: string | null
}
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const shaPattern = /^[0-9a-f]{64}$/
const validId = (x: unknown): x is string => typeof x === 'string' && idPattern.test(x)
const integer = (x: unknown, min: number): x is number =>
  Number.isInteger(x) && Number(x) >= min && Number(x) <= 2147483647
const error = (message: string) => new HttpError(400, 'invalid_request', message)
const missing = () => new HttpError(404, 'not_found', 'project revision, task or file not found')
const conflict = (message: string) => new HttpError(409, 'stale_proposal', message)
const namespace = (project: string) => 'project:' + project

function workspace(req: FastifyRequest): { project: string; ws: string; n?: string; proposal?: string } {
  const p = req.params as Record<string, string>
  if (!validId(p.project) || p.project !== p.ws) throw missing()
  return p as { project: string; ws: string; n?: string; proposal?: string }
}

function identity(project: string, ws: string, input: Record<string, unknown>, query = false): Identity {
  const { issue_id, task_id, assignment_id } = input
  const fromQuery = (v: unknown) => typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN
  const run = query ? fromQuery(input.run) : input.run
  const round = query ? fromQuery(input.round) : input.round
  if (!validId(issue_id) || !validId(task_id) || !validId(assignment_id) || !integer(run, 1) || !integer(round, 0))
    throw error('issue_id, task_id, assignment_id, run and round are required')
  return { project_id: project, workspace_id: ws, issue_id, task_id, assignment_id, run, round }
}

function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && Buffer.byteLength(path) <= 4096 &&
    !/[\\\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')
}

function manifest(input: unknown): Entry[] {
  if (!Array.isArray(input)) throw error('entries must be an array')
  const seen = new Set<string>()
  const entries = input.map(e => {
    if (!e || !validPath(e.path) || seen.has(e.path) || typeof e.sha256 !== 'string' || !shaPattern.test(e.sha256) ||
        !Number.isSafeInteger(e.size) || e.size < 0 || (e.mode !== undefined && (!integer(e.mode, 0) || e.mode > 0o777)))
      throw error('invalid or duplicate manifest entry')
    seen.add(e.path)
    return { path: e.path, sha256: e.sha256, size: e.size, ...(e.mode !== undefined ? { mode: e.mode } : {}) }
  })
  for (const e of entries) {
    const parts = e.path.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join('/'))) throw error('a manifest entry is also a directory')
    }
  }
  return entries
}

const identityWhere = `project_id=$1 AND workspace_id=$2 AND issue_id=$3 AND task_id=$4
  AND assignment_id=$5 AND run=$6 AND round=$7`
const args = (p: Identity) => [p.project_id, p.workspace_id, p.issue_id, p.task_id, p.assignment_id, p.run, p.round]
const view = ({ entries: _entries, ...p }: Proposal) => p

async function official(q: Queryable, user: string, ws: string, n: number | 'latest') {
  const clause = n === 'latest' ? 'ORDER BY revision DESC LIMIT 1' : 'AND revision=$3'
  return (await q.query(`SELECT * FROM revisions WHERE org_user_id=$1 AND workspace_id=$2 ${clause}`,
    n === 'latest' ? [user, ws] : [user, ws, n])).rows[0]
}

function numberOf(n: string | undefined): number | 'latest' {
  if (n === 'latest') return n
  if (!n || !/^\d+$/.test(n) || !integer(Number(n), 1)) throw missing()
  return Number(n)
}

function sameFile(a: Entry, b: Entry) {
  return a.sha256 === b.sha256 && (a.mode ?? 0o644) === (b.mode ?? 0o644)
}

function sendFile(reply: FastifyReply, blobs: BlobStore, entries: Entry[], requested: unknown) {
  const entry = validPath(requested) ? entries.find(e => e.path === requested) : undefined
  if (!entry || !shaPattern.test(entry.sha256)) throw missing()
  return reply.header('content-type', 'application/octet-stream').header('content-length', String(entry.size))
    .header('content-disposition', 'attachment').header('x-content-type-options', 'nosniff')
    .header('cache-control', 'private, no-store').send(blobs.read(entry.sha256))
}

const previewBytes = 32 * 1024
async function textFile(blobs: BlobStore, entry: Entry | undefined) {
  if (!entry) return ''
  if (entry.size > previewBytes || !shaPattern.test(entry.sha256)) return undefined
  const file = await open(blobs.path(entry.sha256), 'r')
  try {
    const data = Buffer.alloc(previewBytes + 1)
    const { bytesRead } = await file.read(data, 0, data.length, 0)
    const contents = data.subarray(0, bytesRead)
    if (bytesRead > previewBytes || bytesRead !== entry.size || contents.includes(0)) return undefined
    try { return new TextDecoder('utf-8', { fatal: true }).decode(contents) } catch { return undefined }
  } finally { await file.close() }
}

function lineChanges(before: string, after: string) {
  const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const a = lines(before); const b = lines(after)
  if (a.length + b.length > 800) return undefined
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  }
  const out: { op: 'context' | 'add' | 'remove'; line: string }[] = []
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) out.push({ op: 'context', line: a[i++] }), j++
    else if (j < b.length && (i === a.length || lcs[i][j + 1] > lcs[i + 1][j])) out.push({ op: 'add', line: b[j++] })
    else out.push({ op: 'remove', line: a[i++] })
  }
  return out
}

export function registerProjectRevisions(app: FastifyInstance, {
  db, blobs, isService, orgAuth
}: {
  db: Db; blobs: BlobStore; isService: (req: FastifyRequest) => boolean
  orgAuth: (req: FastifyRequest) => Promise<{ user: string; device: string }>
}) {
  const head = '/v1/sync/projects/:project/workspaces/:ws/revisions/:n'
  const internal = '/internal/v1/sync/projects/:project/workspaces/:ws'
  const proposals = internal + '/proposals'
  function requireService(req: FastifyRequest) {
    if (!isService(req)) throw new HttpError(401, 'unauthorized', 'service token required')
  }

  async function memberRevision(req: FastifyRequest) {
    const { project, ws, n } = workspace(req)
    const caller = await orgAuth(req)
    // Deployment of Sync is independent of the optional Project service.
    if (!(await db.query("SELECT to_regclass('project_members') IS NOT NULL AS installed")).rows[0].installed) throw missing()
    const nr = numberOf(n)
    const r = (await db.query(`SELECT r.* FROM project_members m JOIN users u ON u.org_user_id=m.user_id
      JOIN org_workspaces w ON w.org_user_id=$3 AND w.workspace_id=$1
      JOIN revisions r ON r.org_user_id=w.org_user_id AND r.workspace_id=w.workspace_id
      WHERE m.project_id=$1 AND m.user_id=$2 AND u.left_at IS NULL
      ${nr === 'latest' ? 'ORDER BY r.revision DESC LIMIT 1' : 'AND r.revision=$4'}`,
      nr === 'latest' ? [ws, caller.user, namespace(project)] : [ws, caller.user, namespace(project), nr])).rows[0]
    if (!r) throw missing()
    return r
  }

  app.get(head, async (req, reply) => {
    const { org_user_id: _private, lease_generation, ...r } = await memberRevision(req)
    return reply.header('cache-control', 'private, no-store').send({
      kind: 'revision', ...r, ...(lease_generation > 0 ? { lease_generation } : {})
    })
  })
  app.get(head + '/file', async (req, reply) =>
    sendFile(reply, blobs, (await memberRevision(req)).entries, (req.query as Record<string, unknown>).path))

  app.get(internal + '/head', async req => {
    requireService(req)
    const { project, ws } = workspace(req)
    const row = (await db.query(`SELECT w.data_class, coalesce(max(r.revision), 0) AS revision
      FROM org_workspaces w LEFT JOIN revisions r USING (org_user_id, workspace_id)
      WHERE w.org_user_id=$1 AND w.workspace_id=$2 GROUP BY w.data_class`, [namespace(project), ws])).rows[0]
    if (!row) throw missing()
    return row
  })

  app.post(proposals, async (req, reply) => {
    requireService(req)
    const { project, ws } = workspace(req)
    const b = req.body as Record<string, unknown> | null
    if (!b || !integer(b.parent, 0)) throw error('parent must be a revision number')
    const p = identity(project, ws, b)
    const reportSeq = b.report_seq
    if (reportSeq !== undefined && (!integer(reportSeq, 1) || p.round === 0))
      throw error('report_seq requires a positive delivery round and event sequence')
    const user = namespace(project)
    const proposed = await tx(db, async c => {
      await c.query('SELECT pg_advisory_xact_lock(727004, hashtext($1))', [user + '|workspace:' + ws])
      if (!(await c.query('SELECT 1 FROM org_workspaces WHERE org_user_id=$1 AND workspace_id=$2', [user, ws])).rowCount) throw missing()
      if (!(await c.query("SELECT to_regclass('tasks') IS NOT NULL AS installed")).rows[0].installed) throw missing()
      const t = (await c.query(`SELECT state, base_revision, run, org_user_id, spec FROM tasks
        WHERE task_id=$1 AND workspace_id=$2 AND spec->'project' @> $3::jsonb FOR SHARE`,
        [p.task_id, ws, { project_id: project, issue_id: p.issue_id, assignment_id: p.assignment_id, kind: 'file' }])).rows[0]
      if (!t || t.spec.profile !== 'worker' || t.spec.executor?.kind !== 'cloud' ||
          !integer(t.spec.project.generation, 1) || !validId(t.spec.ticket_id)) throw missing()
      if (p.run !== t.run || b.parent !== t.base_revision || !['running', 'finished', 'paused'].includes(t.state))
        throw conflict('task run, state or base revision changed')
      const existing = (await c.query(`SELECT * FROM project_revision_proposals WHERE ${identityWhere}`, args(p))).rows[0] as Proposal | undefined
      if (existing?.state === 'discarded') throw conflict('proposal was discarded')
      if (existing) {
        if (existing.report_seq !== (reportSeq ?? null)) throw conflict('delivery round belongs to another report')
        return existing
      }
      if ((await c.query(`SELECT 1 FROM project_revision_closed_issues WHERE project_id=$1 AND workspace_id=$2 AND issue_id=$3`,
        [project, ws, p.issue_id])).rowCount) throw new HttpError(409, 'project_closed', 'the issue is closed')
      if (p.round && reportSeq === undefined && (await c.query(`SELECT 1 FROM project_task_report_captures
        WHERE task_id=$1 AND run=$2 LIMIT 1`, [p.task_id, p.run])).rowCount) throw error('report_seq is required for a captured ready report')
      if (p.round && (await c.query(`SELECT 1 FROM project_revision_proposals
        WHERE project_id=$1 AND workspace_id=$2 AND issue_id=$3 AND (round >= $4 OR state='promoted')`,
        [project, ws, p.issue_id, p.round])).rowCount) throw conflict('delivery round already exists or changed')
      let entries: Entry[]
      let captureId: string | null = null
      if (reportSeq !== undefined) {
        const capture = (await c.query(`SELECT x.capture_id,x.entries FROM project_task_report_captures x
          JOIN task_events e USING (task_id,seq) WHERE x.task_id=$1 AND x.seq=$2 AND x.run=$3
          AND e.event->>'type'='report' AND e.event->'report'->>'state'='ready'
          AND e.event->'report'->'deliverable'->>'kind'='file'
          AND e.event->>'report_capture_id'=x.capture_id`, [p.task_id, reportSeq, p.run])).rows[0]
        if (!capture) throw missing()
        if ((await c.query('SELECT 1 FROM project_revision_proposals WHERE task_id=$1 AND report_seq=$2', [p.task_id, reportSeq])).rowCount)
          throw conflict('report already belongs to a delivery round')
        entries = capture.entries
        captureId = capture.capture_id
      } else if (p.round > 0 && t.state !== 'running') {
        const archive = (await c.query(`SELECT entries FROM project_revision_proposals
          WHERE ${identityWhere} AND state='proposed'`, args({ ...p, round: 0 }))).rows[0]
        if (!archive) throw conflict('no completed archive for this task run')
        entries = archive.entries
      } else {
        if (t.state !== 'running') throw conflict('worker is no longer running')
        entries = manifest(b.entries)
        const shas = [...new Set(entries.map(e => e.sha256))]
        // FOR KEY SHARE OF f: a session purge removing one of these references waits for this commit (see releaseBytes).
        const have = new Map((await c.query(`SELECT b.sha256, b.size FROM blob_refs f JOIN blobs b USING (sha256)
          WHERE f.org_user_id=$1 AND f.sha256=ANY($2) FOR KEY SHARE OF f`, [user, shas])).rows.map(r => [r.sha256, Number(r.size)]))
        if (entries.some(e => have.get(e.sha256) !== e.size)) throw error('manifest blob is missing or has the wrong size')
      }
      if (b.parent && !await official(c, user, ws, b.parent as number)) throw missing()
      return (await c.query(`INSERT INTO project_revision_proposals
        (project_id,workspace_id,issue_id,task_id,assignment_id,run,round,proposal_id,parent,generation,ticket_id,org_user_id,entries,report_seq,report_capture_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
        [...args(p), randomUUID(), b.parent, t.spec.project.generation, t.spec.ticket_id, t.org_user_id, JSON.stringify(entries),
          reportSeq ?? null, captureId])).rows[0] as Proposal
    })
    return reply.code(201).send(view(proposed))
  })

  async function readProposal(req: FastifyRequest, byId: boolean) {
    requireService(req)
    const { project, ws, proposal } = workspace(req)
    if (byId && !validId(proposal)) throw missing()
    const p = identity(project, ws, req.query as Record<string, unknown>, true)
    const found = (await db.query(`SELECT * FROM project_revision_proposals WHERE ${identityWhere}
      AND state<>'discarded'${byId ? ' AND proposal_id=$8' : ''}`, byId ? [...args(p), proposal] : args(p))).rows[0] as Proposal | undefined
    if (!found) throw missing()
    return found
  }

  const parent = async (p: Proposal): Promise<Entry[]> =>
    p.parent === 0 ? [] : (await official(db, namespace(p.project_id), p.workspace_id, p.parent))?.entries ?? []

  app.get(proposals, async req => view(await readProposal(req, false)))
  app.get(proposals + '/:proposal/manifest', async req => (await readProposal(req, true)).entries)

  app.get(proposals + '/:proposal/diff', async (req, reply) => {
    const p = await readProposal(req, true)
    const requested = (req.query as Record<string, unknown>).path
    if (requested !== undefined && !validPath(requested)) throw missing()
    const before = new Map((await parent(p)).map(e => [e.path, e]))
    const after = new Map(p.entries.map(e => [e.path, e]))
    const changed = [...new Set([...before.keys(), ...after.keys()])].sort()
    const files = []
    let budget = 16
    for (const path of changed) {
      if (requested !== undefined && path !== requested) continue
      const a = before.get(path); const b = after.get(path)
      if (a && b && sameFile(a, b)) continue
      const change = a ? (b ? 'modified' : 'deleted') : 'added'
      let lines
      if (budget-- > 0) {
        const [oldText, newText] = await Promise.all([textFile(blobs, a), textFile(blobs, b)])
        if (oldText !== undefined && newText !== undefined) lines = lineChanges(oldText, newText)
      }
      files.push({ path, change, before: a ?? null, after: b ?? null, ...(lines ? { lines } : {}) })
    }
    return reply.header('cache-control', 'private, no-store').send({ ...view(p), files })
  })

  app.get(proposals + '/:proposal/file', async (req, reply) => {
    const p = await readProposal(req, true)
    const q = req.query as Record<string, unknown>
    const old = await parent(p)
    const entry = old.find(e => e.path === q.path)
    const next = p.entries.find(e => e.path === q.path)
    if ((q.side !== 'before' && q.side !== 'after') || (entry && next && sameFile(entry, next)))
      throw missing()
    return sendFile(reply, blobs, q.side === 'before' ? old : p.entries, q.path)
  })
}
