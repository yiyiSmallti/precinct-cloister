import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyRequest } from 'fastify'
import { orgTokenPublicKey } from '@precinct/cloister-access/crypto'
import { audit } from '@precinct/cloister-access/audit'
import { tx, type Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'
import { device, field, member, obj, Problem } from './access.ts'
import { registerAssignments, boardIssues } from './assignments.ts'
import { Flow, lockIssue } from './flow.ts'
import { reviewDelivery, registerFileReads } from './deliveries.ts'
import { registerWeb } from './web.ts'
import { registerReceiverRelease } from './receiver-release.ts'

export function buildApp(db: Db, cfg: Config, flow: Flow) {
  const app = Fastify({ bodyLimit: 256 * 1024 })
  const key = orgTokenPublicKey(cfg.tokenKeyPem)
  const user = (req: FastifyRequest) => device(db, req, key, cfg.orgId, !!cfg.webBoardUrl)
  const params = (req: FastifyRequest) => req.params as Record<string, string>
  app.setErrorHandler((err, _req, reply) => {
    const status = (err as Error & { statusCode?: number }).statusCode ?? 500
    if (status >= 500) console.error('project request failed:', (err as Error).name, (err as any).code ?? '')
    return reply.code(status).send({
      error:
        status === 404
          ? 'not_found'
          : status === 403
            ? 'forbidden'
            : status === 409
              ? 'conflict'
              : status === 401
                ? 'unauthorized'
                : status >= 500
                  ? 'internal'
                  : 'invalid_request',
      message: status >= 500 ? 'project service error' : (err as Error).message
    })
  })
  app.get('/v1/health', async () => ({ status: 'ok' }))
  if (cfg.webBoardUrl && cfg.receiverArchive) registerReceiverRelease(app, db, cfg.receiverArchive)
  app.get('/v1/projects', async (req) => {
    const actor = await user(req)
    return {
      projects: (
        await db.query(
          `SELECT p.*,m.role FROM projects p JOIN project_members m ON m.project_id=p.id
      WHERE m.user_id=$1 ORDER BY p.created_at,p.id`,
          [actor]
        )
      ).rows
    }
  })
  app.get('/v1/project/release-sources', async (req, reply) => {
    const actor = await user(req)
    const sources = await db.query(
      `SELECT p.id AS project_id, p.name AS project_name, r.repo, r.upstream_id
       FROM project_members m JOIN projects p ON p.id=m.project_id
       JOIN project_repos r ON r.project_id=p.id WHERE m.user_id=$1
       ORDER BY p.name, p.id, r.repo`, [actor]
    )
    return reply.header('cache-control', 'private, no-store').send({ sources: sources.rows })
  })

  app.post('/v1/projects', async (req, reply) => {
    const actor = await user(req),
      name = field(obj(req.body).name, 'name', 200),
      id = randomUUID()
    const result = await tx(db, async (c) => {
      const p = (
        await c.query('INSERT INTO projects(id,name,owner_id) VALUES ($1,$2,$3) RETURNING *', [
          id,
          name,
          actor
        ])
      ).rows[0]
      await c.query("INSERT INTO project_members VALUES($1,$2,'owner')", [id, actor])
      await c.query(
        "INSERT INTO org_workspaces(org_user_id,workspace_id,name,data_class) VALUES ($1,$2,$3,'internal')",
        ['project:' + id, id, name]
      )
      await audit(c, { origin: 'project', actor, action: 'project.create', resource: 'project:' + id })
      await flow.changed(c, id)
      return { ...p, workspace_id: id }
    })
    return reply.code(201).send(result)
  })
  app.post('/v1/projects/:project/members', async (req) => {
    const actor = await user(req),
      { project } = params(req),
      account = field(obj(req.body).user_id, 'user_id', 128)
    return tx(db, async (c) => {
      await member(c, project, actor, true)
      if (
        !(await c.query('SELECT 1 FROM users WHERE org_user_id=$1 AND left_at IS NULL', [account])).rowCount
      )
        throw new Problem(404, 'organization member not found')
      await c.query("INSERT INTO project_members VALUES ($1,$2,'member') ON CONFLICT DO NOTHING", [
        project,
        account
      ])
      await audit(c, {
        origin: 'project',
        actor,
        action: 'project.member',
        resource: 'project:' + project,
        reason: account
      })
      await flow.changed(c, project)
      return { user_id: account }
    })
  })
  app.delete('/v1/projects/:project/members/:account', async (req) => {
    const actor = await user(req),
      { project, account } = params(req)
    return tx(db, async (c) => {
      await c.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [project])
      await member(c, project, actor, true)
      if (account === actor) throw new Problem(409, 'the project owner must remain a member')
      if (
        (
          await c.query(
            "SELECT 1 FROM issues WHERE project_id=$1 AND assignee=$2 AND state NOT IN ('closed','completed') LIMIT 1",
            [project, account]
          )
        ).rowCount
      ) {
        throw new Problem(409, 'reassign or close this member’s open issues first')
      }
      const removed = await c.query(
        "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2 AND role='member'",
        [project, account]
      )
      if (!removed.rowCount) throw new Problem(404, 'member not found')
      await audit(c, {
        origin: 'project',
        actor,
        action: 'project.member_removed',
        resource: 'project:' + project,
        reason: account
      })
      await flow.changed(c, project)
      return { user_id: account, removed: true }
    })
  })
  app.patch('/v1/projects/:project', async (req) => {
    const actor = await user(req),
      { project } = params(req),
      b = obj(req.body)
    if (typeof b.auto_merge !== 'boolean') throw new Problem(400, 'auto_merge must be a boolean')
    return tx(db, async (c) => {
      await member(c, project, actor, true)
      const row = (
        await c.query('UPDATE projects SET auto_merge=$2 WHERE id=$1 RETURNING *', [project, b.auto_merge])
      ).rows[0]
      await audit(c, {
        origin: 'project',
        actor,
        action: 'project.configure',
        resource: 'project:' + project,
        reason: 'auto_merge=' + b.auto_merge
      })
      await flow.changed(c, project)
      return row
    })
  })
  app.get('/v1/projects/:project/board', async (req) => {
    const actor = await user(req),
      { project } = params(req)
    return tx(db, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await member(c, project, actor)
      const rows = async (sql: string) => (await c.query(sql, [project])).rows
      const issues = await rows(boardIssues)
      const members =
        await rows(`SELECT m.user_id,m.role,u.display_name FROM project_members m JOIN users u ON u.org_user_id=m.user_id
        WHERE project_id=$1 AND u.left_at IS NULL ORDER BY m.user_id`)
      const counts = new Map<string, number>()
      for (const issue of issues) {
        if (issue.state === 'assigned' || issue.state === 'running')
          counts.set(issue.assignee, (counts.get(issue.assignee) ?? 0) + 1)
      }
      const load = members.map((m) => ({ user_id: m.user_id, count: counts.get(m.user_id) ?? 0 }))
      const deliveries = await rows(
        'SELECT d.* FROM deliveries d JOIN issues i ON i.id=d.issue_id WHERE i.project_id=$1 ORDER BY d.created_at,d.round'
      )
      const events = await rows(
        'SELECT e.* FROM issue_events e JOIN issues i ON i.id=e.issue_id WHERE i.project_id=$1 ORDER BY e.id'
      )
      const repos = await rows('SELECT repo,reviewer FROM project_repos WHERE project_id=$1 ORDER BY repo')
      return { issues, members, load, deliveries, events, repos }
    })
  })
  app.get('/v1/projects/:project/issues/:id', async (req) => {
    const actor = await user(req),
      { project, id } = params(req)
    return tx(db, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      await member(c, project, actor)
      const issue = (await c.query('SELECT * FROM issues WHERE project_id=$1 AND id=$2', [project, id]))
        .rows[0]
      if (!issue) throw new Problem(404, 'issue not found')
      const deliveries = (await c.query('SELECT * FROM deliveries WHERE issue_id=$1 ORDER BY round', [id]))
        .rows
      const events = (await c.query('SELECT * FROM issue_events WHERE issue_id=$1 ORDER BY id', [id])).rows
      return { issue, deliveries, events }
    })
  })
  app.post('/v1/projects/:project/issues', async (req, reply) => {
    const actor = await user(req),
      { project } = params(req),
      b = obj(req.body)
    const title = field(b.title, 'title', 300),
      body = b.body === '' || b.body === undefined ? '' : field(b.body, 'body')
    const assignee = field(b.assignee, 'assignee', 128),
      kind = field(b.kind, 'kind', 10)
    if (
      !['file', 'code', 'answer'].includes(kind) ||
      (b.review !== undefined && typeof b.review !== 'boolean')
    )
      throw new Problem(400, 'invalid deliverable or review flag')
    if (kind === 'code' && b.review === false) throw new Problem(400, 'code requires review')
    const repo = kind === 'code' ? field(b.repo, 'repo', 256) : null
    const id = randomUUID(),
      decision = b.decision_id === undefined ? null : field(b.decision_id, 'decision_id', 128)
    const result = await tx(db, async (c) => {
      await member(c, project, actor)
      await c.query('SELECT id FROM projects WHERE id=$1 FOR SHARE', [project])
      await member(c, project, assignee)
      if (decision) {
        if (
          !(
            await c.query('SELECT 1 FROM org_bot_decisions WHERE decision_id=$1 AND would_accept FOR SHARE', [
              decision
            ])
          ).rowCount
        )
          throw new Problem(404, 'proposal not found')
        if ((await c.query('SELECT 1 FROM issues WHERE decision_id=$1', [decision])).rowCount)
          throw new Problem(409, 'decision already proposed')
      }
      if (repo) await requireRepo(c, project, repo)
      const ins = await c.query(
        `INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,decision_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (decision_id) DO NOTHING RETURNING *`,
        [
          id,
          project,
          actor,
          assignee,
          title,
          body,
          kind,
          b.review ?? true,
          repo,
          decision ? 'proposed' : 'pending',
          decision
        ]
      )
      if (!ins.rowCount) throw new Problem(409, 'decision already proposed')
      const issue = ins.rows[0]
      await flow.record(c, issue, issue.state, decision ? 'proposed' : 'created', actor)
      if (!decision) await flow.offer(c, issue)
      return issue
    })
    return reply.code(201).send(result)
  })
  app.post('/v1/projects/:project/issues/:id/:action', async (req, reply) => {
    const actor = await user(req),
      { project, id, action } = params(req),
      b = obj(req.body ?? {})
    const result = await tx(db, async (c) => {
      await c.query('SELECT id FROM projects WHERE id=$1 FOR SHARE', [project])
      await member(c, project, actor)
      const i = await lockIssue(c, project, id)
      if (['closed', 'completed'].includes(i.state)) throw new Problem(409, 'issue is settled')
      switch (action) {
        case 'confirm':
          if (i.state !== 'proposed') throw new Problem(409, 'issue is not a proposal')
          await flow.record(c, i, 'pending', 'confirmed', actor)
          await flow.offer(c, i)
          break
        case 'comments': {
          const text = field(b.text, 'text')
          await flow.record(c, i, i.state, 'comment', actor, { text })
          if (i.ticket_id) await flow.command(c, i, 'issue.comment', actor, { text })
          break
        }
        case 'assign': {
          if (i.state === 'proposed') throw new Problem(409, 'confirm the proposal first')
          const assignee = field(b.assignee, 'assignee', 128)
          await member(c, project, assignee)
          if (i.trigger_id || (await c.query('SELECT FROM project_assignment_offers WHERE issue_id=$1 AND generation=$2',[i.id,i.generation])).rowCount)
            await flow.unassign(c, i, actor, 'reassigned')
          await c.query('UPDATE issues SET assignee=$2 WHERE id=$1', [i.id, assignee])
          i.assignee = assignee
          await flow.record(c, i, 'pending', 'reassigned', actor, { assignee })
          await flow.offer(c, i)
          break
        }
        case 'close': {
          const reason = field(b.reason, 'reason')
          await flow.stop(c, i, actor, reason)
          await c.query(
            "UPDATE deliveries SET state='closed' WHERE issue_id=$1 AND state IN ('open','approved')",
            [i.id]
          )
          if (i.kind === 'file')
            await c.query('SELECT sync_discard_project_proposals($1,$1,$2)', [i.project_id, i.id])
          if (i.kind === 'code') {
            // closed + a nonterminal claim is the durable retirement request, also
            // consumed by signed webhooks and by the periodic Gitea reconciler.
            await c.query(
              `UPDATE issues SET anomaly='gitea_retirement_pending' WHERE id=$1
              AND EXISTS (SELECT FROM gitea_pulls WHERE issue_id=$1 AND terminal IS NULL)`,
              [i.id]
            )
          }
          await flow.record(c, i, 'closed', 'withdrawn', actor, { reason })
          break
        }
        case 'reviews':
          await reviewDelivery(c, flow, i, actor, b)
          break
        default:
          throw new Problem(404, 'unknown issue action')
      }
      return i
    })
    if (action !== 'close' || result.kind !== 'code') return result
    // Release the Issue lock and commit the local fence before calling Gitea.
    if (app.hasDecorator('retireWithdrawnPulls')) {
      try {
        await app.getDecorator<(id: string) => Promise<void>>('retireWithdrawnPulls')(id)
      } catch (error) {
        app.log.warn({ issue: id, error: (error as Error).name }, 'Gitea withdrawal awaits reconciliation')
      }
    }
    const closed = (await db.query('SELECT * FROM issues WHERE id=$1', [id])).rows[0]
    return reply.code(closed.anomaly === 'gitea_retirement_pending' ? 202 : 200).send(closed)
  })
  registerFileReads(app, db, cfg, user)
  registerAssignments(app, db, flow, user, key, cfg.webBoardUrl)
  registerWeb(app, db, cfg, flow)
  return app
}

async function requireRepo(c: import('pg').PoolClient, project: string, repo: string) {
  const found = await c.query('SELECT 1 FROM project_repos WHERE project_id=$1 AND repo=$2', [project, repo])
  if (!found.rowCount) throw new Problem(400, 'repository is not bound to this project')
}
