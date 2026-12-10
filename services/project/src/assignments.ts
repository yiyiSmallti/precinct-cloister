import type { KeyObject } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { sha256, verifyOrgToken } from '@precinct/cloister-access/crypto'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import { field, obj, Problem, sessionToken } from './access.ts'
import { Flow, lockIssue, type Client } from './flow.ts'
import { deliver, nextRound } from './deliveries.ts'

function uuid(v: unknown) {
  if (typeof v !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v))
    throw new Problem(400, 'expected UUID')
  return v.toLowerCase()
}

const statusSql = `CASE WHEN o.expires_at<=clock_timestamp() AND (o.status IN ('pending','later')
  OR (o.mode='external' AND o.status='accepted')) THEN 'expired' ELSE o.status END`
export const boardIssues = `SELECT i.*,o.id AS offer_id,${statusSql} AS dispatch_status,o.mode AS dispatch_mode,
  EXISTS(SELECT FROM project_dispatch_receipts a WHERE a.offer_id=o.id AND a.phase='offer') AS dispatch_notified
  FROM issues i LEFT JOIN project_assignment_offers o ON o.issue_id=i.id AND o.generation=i.generation
  WHERE i.project_id=$1 ORDER BY i.created_at,i.id`

async function receiverOwned(q: Queryable, id: string, actor: string, binding?: string) {
  const owned = await q.query(
    `SELECT 1 FROM project_dispatch_receivers WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL
    AND ($3::text IS NULL OR binding=$3)`,
    [uuid(id), actor, binding ?? null]
  )
  if (!owned.rowCount) throw new Problem(404, 'receiver not available')
}

// Use the Issue as the serialization point for decisions, reports, withdrawal and reassignment.
// Read and validate the offer AFTER taking that lock, including after a concurrent generation change.
async function current(c: Client, id: string, actor: string, receiver: string) {
  const lookup = (
    await c.query(
      `SELECT o.issue_id,i.project_id FROM project_assignment_offers o JOIN issues i ON i.id=o.issue_id
    WHERE o.id=$1 AND o.assignee=$2`,
      [uuid(id), actor]
    )
  ).rows[0]
  if (!lookup) throw new Problem(404, 'assignment not available')
  const i = await lockIssue(c, lookup.project_id, lookup.issue_id)
  const o = (
    await c.query(
      `SELECT o.*,p.name AS project_name,${statusSql} AS effective_status
    FROM project_assignment_offers o JOIN projects p ON p.id=$2
    JOIN project_members m ON m.project_id=p.id AND m.user_id=o.assignee
    JOIN users u ON u.org_user_id=m.user_id AND u.left_at IS NULL
    WHERE o.id=$1 AND o.assignee=$3 FOR SHARE OF m,u`,
      [id, i.project_id, actor]
    )
  ).rows[0]
  if (!o || i.assignee !== actor) throw new Problem(404, 'assignment not available')
  if (i.generation !== o.generation || i.state === 'closed') throw new Problem(409, 'assignment superseded')
  if (receiver !== 'cloud') await receiverOwned(c, receiver, actor)
  return { i, o }
}

function info({ i, o }: Awaited<ReturnType<typeof current>>, receiver: string) {
  return {
    id: o.id,
    title: i.title,
    project_name: o.project_name,
    project_id: i.project_id,
    issue_id: i.id,
    assignee: i.assignee,
    generation: i.generation,
    status: o.effective_status,
    mode: o.mode,
    selected_here: o.mode === 'cloud' ? receiver === 'cloud' : o.receiver === receiver,
    expires_at: o.expires_at
  }
}

export class OfferTaken extends Problem {
  readonly offer: ReturnType<typeof info>

  constructor(offer: ReturnType<typeof info>) {
    super(409, 'assignment was selected on another receiver')
    this.offer = offer
  }
}

export async function getOffer(db: Db, id: string, actor: string, receiver: string) {
  receiver = receiver === 'cloud' ? receiver : uuid(receiver)
  return tx(db, async (c) => {
    const data = await current(c, id, actor, receiver)
    return { ...info(data, receiver), body: data.i.body, kind: data.i.kind, repo: data.i.repo }
  })
}

// Called only by the trusted browser POST after its session/Origin/CSRF checks.
export async function decideOffer(
  db: Db,
  flow: Flow,
  id: string,
  actor: string,
  receiver: string,
  decision: 'start' | 'later'
) {
  receiver = receiver === 'cloud' ? receiver : uuid(receiver)
  if (decision !== 'start' && decision !== 'later') throw new Problem(400, 'invalid decision')
  return tx(db, async (c) => {
    const data = await current(c, id, actor, receiver),
      { i, o } = data
    const previous = info(data, receiver)
    if (decision === 'start' && ['accepted', 'running', 'completed', 'failed'].includes(previous.status)) {
      if (!previous.selected_here) throw new OfferTaken(previous)
      return previous
    }
    const mode = receiver === 'cloud' ? 'cloud' : 'external'
    const awaitingDevice = mode === 'external' && Boolean(i.trigger_id) && ['pending', 'awaiting'].includes(i.state)
    if (
      !['pending', 'later'].includes(previous.status) ||
      (!awaitingDevice && (i.state !== 'pending' || i.ticket_id || i.trigger_id))
    )
      throw new Problem(409, 'assignment no longer awaits confirmation')
    if (decision === 'later') {
      if (o.status === 'pending') {
        await c.query("UPDATE project_assignment_offers SET status='later' WHERE id=$1", [id])
        await flow.record(c, i, i.state, 'dispatch_deferred', actor)
      }
      return { ...previous, status: 'later' }
    }
    if (awaitingDevice && i.trigger_id) {
      await flow.command(c, i, 'thread.stop', actor, { reason: 'selected external receiver' })
      await c.query('UPDATE issues SET ticket_id=NULL,trigger_id=NULL,accepted_at=NULL WHERE id=$1', [i.id])
      i.ticket_id = null
      i.trigger_id = null
    }
    await c.query("UPDATE project_assignment_offers SET status='accepted',mode=$2,receiver=$3 WHERE id=$1", [
      id,
      mode,
      mode === 'external' ? receiver : null
    ])
    await flow.record(c, i, mode === 'external' ? 'assigned' : 'pending', 'dispatch_confirmed', actor, {
      mode
    })
    if (mode === 'cloud') await flow.dispatchCloud(c, i, actor)
    return { ...previous, status: 'accepted', mode, selected_here: true }
  })
}

export function registerAssignments(
  app: FastifyInstance,
  db: Db,
  flow: Flow,
  user: (req: FastifyRequest) => Promise<string>,
  key: KeyObject,
  boardOrigin?: string
) {
  const base = '/v1/project/dispatch'
  async function endpoint(req: FastifyRequest, receiver: unknown, discover = false) {
    const actor = await user(req),
      id = uuid(receiver)
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const device = token && verifyOrgToken(key, token, Date.now())?.device_id
    const session = !token && sessionToken(req)
    const proof = req.headers['x-cloister-receiver-proof']
    if (
      proof !== undefined &&
      (typeof proof !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(proof) ||
        Buffer.from(proof, 'base64url').toString('base64url') !== proof)
    )
      throw new Problem(400, 'invalid receiver proof')
    const binding =
      typeof proof === 'string'
        ? 'proof:' + sha256(proof)
        : device
          ? 'device:' + device
          : session
            ? 'session:' + sha256(session)
            : null
    if (!binding) throw new Problem(401, 'authenticated receiver required')
    const meta = (header: string, queryKey: string) => {
      const raw = (req.query as Record<string, unknown> | undefined)?.[queryKey] ?? req.headers[header]
      if (typeof raw !== 'string') return null
      let v = raw
      if (raw === req.headers[header]) {
        try { v = decodeURIComponent(raw) } catch { v = raw }
      }
      const t = v.trim()
      return t && t.length <= 100 && !/[\u0000-\u001f\u007f]/.test(t) ? t : null
    }
    const label = meta('x-cloister-receiver-label', 'label')
    const kind = meta('x-cloister-receiver-kind', 'kind')
    if (discover)
      await db.query(
        `INSERT INTO project_dispatch_receivers(id,owner_id,binding,label,kind,created_at,last_seen_at) VALUES($1,$2,$3,$4,$5,now(),now())
      ON CONFLICT (id) DO UPDATE SET
        last_seen_at=now(),
        created_at=COALESCE(project_dispatch_receivers.created_at, now()),
        label=COALESCE(EXCLUDED.label, project_dispatch_receivers.label),
        kind=COALESCE(EXCLUDED.kind, project_dispatch_receivers.kind)
      WHERE project_dispatch_receivers.owner_id=$2 AND project_dispatch_receivers.binding=$3 AND project_dispatch_receivers.revoked_at IS NULL`,
        [id, actor, binding, label, kind]
      )
    await receiverOwned(db, id, actor, binding)
    return { actor, receiver: id }
  }
  app.get(base + '/inbox', async (req, reply) => {
    const { actor, receiver } = await endpoint(req, (req.query as any).receiver, true)
    const { rows } = await db.query(
      `SELECT o.id,i.project_id,p.name AS project_name,i.id AS issue_id,i.generation,
      i.title,CASE WHEN o.status='pending' THEN 'offer' ELSE 'start' END AS phase
      FROM project_assignment_offers o JOIN issues i ON i.id=o.issue_id AND i.generation=o.generation AND i.assignee=o.assignee
      JOIN projects p ON p.id=i.project_id JOIN project_members m ON m.project_id=p.id AND m.user_id=o.assignee
      WHERE o.assignee=$1 AND (
        (o.status='pending' AND i.state IN ('pending','awaiting') AND o.expires_at>now() AND NOT EXISTS (
          SELECT FROM project_dispatch_receipts a WHERE a.offer_id=o.id AND a.receiver=$2 AND a.phase='offer'))
        OR (o.mode='external' AND o.receiver=$2 AND (
          (o.status='accepted' AND i.state='assigned' AND o.expires_at>now())
          OR (o.status='running' AND i.state='running' AND NOT EXISTS (
            SELECT FROM project_dispatch_receipts a WHERE a.offer_id=o.id AND a.receiver=$2 AND a.phase='start')))))
      ORDER BY o.expires_at,o.id LIMIT 100`,
      [actor, receiver]
    )
    if (!boardOrigin && rows.length) throw new Problem(503, 'board confirmation origin unavailable')
    return reply
      .header('cache-control', 'no-store')
      .send({
        items: rows.map((r) => ({
          ...r,
          decision_url: boardOrigin + '/board/dispatch/' + r.id + '/' + receiver
        }))
      })
  })
  app.post(base + '/:id/ack', async (req) => {
    const b = obj(req.body),
      { actor, receiver } = await endpoint(req, b.receiver)
    if (!['start', 'offer'].includes(b.phase)) throw new Problem(400, 'invalid delivery phase')
    const id = uuid((req.params as any).id)
    return tx(db, async (c) => {
      const { o, i } = await current(c, id, actor, receiver)
      if (o.effective_status === 'expired' || o.status === 'cancelled' || i.state === 'closed')
        throw new Problem(409, 'assignment inactive')
      if (
        b.phase === 'offer' &&
        !['pending', 'later'].includes(o.status) &&
        !(
          await c.query(
            "SELECT FROM project_dispatch_receipts WHERE offer_id=$1 AND receiver=$2 AND phase='offer'",
            [id, receiver]
          )
        ).rowCount
      )
        throw new Problem(409, 'offer already decided')
      if (b.phase === 'start' && (o.mode !== 'external' || o.receiver !== receiver))
        throw new Problem(409, 'receiver not selected')
      if (b.phase === 'start' && (!o.claimed_at || !['running', 'completed', 'failed'].includes(o.status)))
        throw new Problem(409, 'claim the assignment before acknowledging start')
      const inserted = await c.query('INSERT INTO project_dispatch_receipts VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [
        id,
        receiver,
        b.phase
      ])
      if (inserted.rowCount && b.phase === 'offer') await flow.changed(c, i.project_id)
      return { id, phase: b.phase, acknowledged: true }
    })
  })
  app.post(base + '/:id/claim', async (req, reply) => {
    const { actor, receiver } = await endpoint(req, obj(req.body).receiver),
      id = uuid((req.params as any).id)
    const result = await tx(db, async (c) => {
      const { o, i } = await current(c, id, actor, receiver)
      if (
        o.mode !== 'external' ||
        o.receiver !== receiver ||
        !['accepted', 'running'].includes(o.effective_status) ||
        !['assigned', 'running'].includes(i.state)
      )
        throw new Problem(409, 'no active confirmed assignment for receiver')
      if (o.status === 'accepted') {
        // Pre-upgrade receipts written before a claim do not prove delivery.
        await c.query("DELETE FROM project_dispatch_receipts WHERE offer_id=$1 AND receiver=$2 AND phase='start'", [id, receiver])
        await c.query("UPDATE project_assignment_offers SET status='running',claimed_at=now() WHERE id=$1", [
          id
        ])
        await flow.record(c, i, 'running', 'external_claimed', actor)
      }
      return {
        id,
        issue_id: i.id,
        project_id: i.project_id,
        generation: i.generation,
        title: i.title,
        body: i.body,
        kind: i.kind,
        repo: i.repo,
        assignee: i.assignee,
        review: i.review
      }
    })
    return reply.header('cache-control', 'no-store').send(result)
  })
  app.post(base + '/:id/report', async (req) => {
    const b = obj(req.body),
      { actor, receiver } = await endpoint(req, b.receiver),
      id = uuid((req.params as any).id)
    const summary = field(b.summary, 'summary')
    if (!['completed', 'failed'].includes(b.state)) throw new Problem(400, 'invalid result state')
    return tx(db, async (c) => {
      const { o, i } = await current(c, id, actor, receiver)
      if (o.mode !== 'external' || o.receiver !== receiver || !o.claimed_at)
        throw new Problem(409, 'receiver has no claim')
      if (o.status === b.state && o.result_summary === summary)
        return { id, state: o.status, issue_state: i.state }
      if (o.status !== 'running' || i.state !== 'running')
        throw new Problem(409, 'assignment no longer running')
      await c.query('UPDATE project_assignment_offers SET status=$2,result_summary=$3 WHERE id=$1', [
        id,
        b.state,
        summary
      ])
      if (b.state === 'completed' && i.kind === 'answer') {
        await deliver(c, flow, i, await nextRound(c, i), 'external:' + id, {
          kind: 'answer',
          text: summary,
          sources: []
        })
      } else {
        // File promotion and code merge require native evidence; a receiver cannot attest either.
        await flow.record(c, i, b.state === 'failed' ? 'blocked' : 'waiting', 'external_report', actor, {
          state: b.state,
          summary
        })
      }
      return { id, state: b.state, issue_state: i.state }
    })
  })
}
