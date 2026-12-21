import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'
import { field, member, Problem } from './access.ts'
import { type Client, Flow, type Issue } from './flow.ts'

// The current dispatch's checkpoint and its proposal describe the same round and
// may arrive in either order. Earlier dispatches keep their reservations even if
// reassignment prevented their proposals from becoming deliveries.
export async function nextFileRound(
  c: Client,
  project: string,
  issue: string,
  generation: number
): Promise<number> {
  const result = await c.query(
    `SELECT coalesce(max(round), 0) + 1 AS next FROM (
      SELECT max(round) AS round FROM deliveries WHERE issue_id=$1
      UNION ALL
      SELECT max(round) FROM project_checkpoints WHERE issue_id=$1 AND (generation<$2 OR (generation=$2 AND retired))
      UNION ALL
      SELECT max(round) FROM project_revision_proposals
        WHERE project_id=$3 AND workspace_id=$3 AND issue_id=$1 AND generation<$2 AND round>0
    ) AS reservations`,
    [issue, generation, project]
  )
  return result.rows[0].next
}

export async function nextRound(c: Client, i: Issue) {
  if (i.kind === 'file') return nextFileRound(c, i.project_id, i.id, i.generation)
  return (await c.query('SELECT coalesce(max(round),0)+1 AS next FROM deliveries WHERE issue_id=$1', [i.id]))
    .rows[0].next as number
}
export async function deliver(
  c: Client,
  flow: Flow,
  i: Issue,
  round: number,
  key: string,
  reference: Record<string, any>
) {
  const d = (
    await c.query(
      `INSERT INTO deliveries(id,issue_id,generation,round,kind,reference,state,report_key)
    VALUES($1,$2,$3,$4,$5,$6,'open',$7) ON CONFLICT DO NOTHING RETURNING *`,
      [randomUUID(), i.id, i.generation, round, i.kind, reference, key]
    )
  ).rows[0]
  if (!d) return
  await flow.record(c, i, i.kind === 'answer' && !i.review ? i.state : 'review', 'delivered', 'project', {
    delivery_id: d.id,
    round
  })
  if (!i.review) await approve(c, flow, i, d, 'project')
  else await flow.notice(c, i, i.creator, '请评审')
}

async function approve(c: Client, flow: Flow, i: Issue, d: any, actor: string) {
  if (i.kind === 'file') {
    const ref = d.reference
    const p = (
      await c.query('SELECT * FROM sync_promote_project_revision($1,$1,$2,$3,$4,$5,$6,$7)', [
        i.project_id,
        i.id,
        ref.task_id,
        ref.assignment_id,
        ref.run,
        d.round,
        ref.proposal_id
      ])
    ).rows[0]
    if (p.status === 'conflict' || p.status === 'stale') {
      await c.query("UPDATE deliveries SET state='changes_requested' WHERE id=$1", [d.id])
      const reason =
        p.status === 'conflict'
          ? '项目工作区基线已变，请基于最新版本 ' + p.current_revision + ' 重新交付。'
          : '任务运行版本已变，请在当前任务重新交付。'
      if (p.status === 'conflict')
        await flow.command(c, i, 'project.rebase', 'project', {
          task_id: ref.task_id,
          assignment_id: ref.assignment_id,
          expected_run: ref.run
        })
      await flow.rework(c, i, 'project', reason, false, 'revision_conflict')
      return
    }
    if (p.status !== 'promoted') throw new Problem(409, 'proposal no longer available')
    await c.query(
      "UPDATE deliveries SET reference=reference || jsonb_build_object('revision',$2::integer) WHERE id=$1",
      [d.id, p.revision]
    )
  }
  await c.query("UPDATE deliveries SET state='merged' WHERE id=$1", [d.id])
  await flow.finish(c, i, 'merged', actor, { delivery_id: d.id })
}

export async function reviewDelivery(c: Client, flow: Flow, i: Issue, actor: string, b: Record<string, any>) {
  // A code delivery is approved, merged or closed on its Gitea PR. Asking for changes also works here, so a member
  // can send the PR back from Alcove's chat card without opening Gitea (2026-12-21): it reworks the way a Gitea
  // REQUEST_CHANGES review does, and gitea-sync holds that head until a new one arrives.
  if (i.kind === 'code' && b.action !== 'changes_requested') throw new Problem(409, 'review this pull request in Gitea')
  const id = field(b.delivery_id, 'delivery_id', 128)
  const d = (
    await c.query('SELECT * FROM deliveries WHERE issue_id=$1 ORDER BY round DESC LIMIT 1 FOR UPDATE', [i.id])
  ).rows[0]
  const reviewable = d?.state === 'open' || (i.kind === 'code' && d?.state === 'approved')
  if (i.state !== 'review' || !d || d.id !== id || d.generation !== i.generation || !reviewable)
    throw new Problem(409, 'delivery is not current')
  const text = b.text ? field(b.text, 'text') : ''
  switch (b.action) {
    case 'approve':
      await flow.record(c, i, i.state, 'approved', actor, { delivery_id: id, text })
      await approve(c, flow, i, d, actor)
      break
    case 'changes_requested':
      if (!text) throw new Problem(400, 'describe the requested changes')
      await c.query("UPDATE deliveries SET state='changes_requested' WHERE id=$1", [id])
      await flow.rework(c, i, actor, text, true, 'changes_requested', { text, delivery_id: id })
      break
    case 'reject':
      await c.query("UPDATE deliveries SET state='closed' WHERE id=$1", [id])
      await flow.finish(c, i, 'closed', actor, { delivery_id: id, text })
      break
    default:
      throw new Problem(400, 'unknown review action')
  }
}

export function registerFileReads(
  app: FastifyInstance,
  db: Db,
  cfg: Config,
  user: (r: FastifyRequest) => Promise<string>
) {
  for (const part of ['diff', 'file'])
    app.get('/v1/projects/:project/deliveries/:delivery/' + part, async (req, reply) => {
      const who = await user(req),
        { project, delivery } = req.params as Record<string, string>
      await member(db, project, who)
      const d = (
        await db.query(
          `SELECT d.issue_id,d.round,d.reference FROM deliveries d JOIN issues i ON i.id=d.issue_id
      WHERE i.project_id=$1 AND d.id=$2 AND d.kind='file'`,
          [project, delivery]
        )
      ).rows[0]
      if (!d) throw new Problem(404, 'delivery not found')
      const ref = d.reference
      const url = new URL(
        cfg.syncUrl +
          '/internal/v1/sync/projects/' +
          encodeURIComponent(project) +
          '/workspaces/' +
          encodeURIComponent(project) +
          '/proposals/' +
          encodeURIComponent(ref.proposal_id) +
          '/' +
          part
      )
      for (const [key, value] of Object.entries({
        issue_id: d.issue_id,
        round: d.round,
        task_id: ref.task_id,
        run: ref.run,
        assignment_id: ref.assignment_id
      }))
        url.searchParams.set(key, String(value))
      if (part === 'file') {
        const query = req.query as Record<string, string>
        url.searchParams.set('path', field(query.path, 'path', 4096))
        if (!['before', 'after'].includes(query.side)) throw new Problem(400, 'select before or after')
        url.searchParams.set('side', query.side)
      }
      const r = await fetch(url, {
        headers: { authorization: 'Bearer ' + cfg.serviceToken },
        redirect: 'error',
        signal: AbortSignal.timeout(30000)
      })
      if (!r.ok || !r.body) {
        await r.body?.cancel()
        throw new Problem(r.status === 404 ? 404 : 502, 'revision data unavailable')
      }
      reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff')
      if (part === 'file') reply.header('content-disposition', 'attachment')
      return reply
        .type(part === 'file' ? 'application/octet-stream' : 'application/json')
        .send(Readable.fromWeb(r.body as any))
    })
}
