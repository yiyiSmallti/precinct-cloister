import { randomUUID, timingSafeEqual } from 'node:crypto'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { orgTokenPublicKey, sha256 } from '@precinct/cloister-access/crypto'
import { audit } from '@precinct/cloister-access/audit'
import { tx, type Db } from '@precinct/cloister-access/db'
import { authorizedWebSession } from '@precinct/cloister-access/member-admission'
import type { Config } from './config.ts'
import { assignmentScope, requireAssignment, device, field, member, obj, Problem, requireProjectsEnabled, sessionToken, webMember } from './access.ts'
import type { CiPreviews } from './ci-previews.ts'
import { revokeIssuePreviews } from './previews.ts'
import { registerAssignments, boardIssues } from './assignments.ts'
import { Flow, lockIssue } from './flow.ts'
import { reviewDelivery, registerFileReads } from './deliveries.ts'
import { registerWeb } from './web.ts'
import { registerIndexCapabilities } from './index-capabilities.ts'
import { registerReceiverRelease } from './receiver-release.ts'

export function buildApp(db: Db, cfg: Config, flow: Flow) {
  const app = Fastify({ bodyLimit: 256 * 1024 })
  const ciPreviews: CiPreviews = { config: cfg.preview }
  app.decorate('ciPreviews', ciPreviews)
  // A tab can outlive its login. Reject a changed browser session before any handler acts.
  app.addHook('onRequest', async (req, reply) => {
    const view = req.headers['x-cloister-view']
    if (view === undefined) return
    const token = sessionToken(req)
    reply.header('cache-control', 'private, no-store')
    if (!token || view !== sha256('cloister-view:' + token))
      return reply.code(412).send({ error: 'board_session_changed' })
  })
  const key = orgTokenPublicKey(cfg.tokenKeyPem)
  const user = (req: FastifyRequest) => device(db, req, key, cfg.orgId, !!cfg.webBoardUrl)
  const params = (req: FastifyRequest) => req.params as Record<string, string>
  // Without a service token configured, no request is a service's.
  const serviceToken = Buffer.from(cfg.serviceToken ?? '')
  const isService = (req: FastifyRequest) => {
    if (!serviceToken.length) return false
    const bearer = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''))
    return bearer.length === serviceToken.length && timingSafeEqual(bearer, serviceToken)
  }
  const serviceAuth = (req: FastifyRequest) => {
    if (!isService(req)) throw new Problem(401, 'service token required')
  }
  // ADR 0008 决定 1: the org bot reads but never acts — every dispatch/state-change/approve call in
  // its name is refused and audited. Internal service endpoints (views, propose) are exempt; they are its lane.
  app.addHook('preHandler', async (req) => {
    if (!isService(req)) return
    if ((req.headers['x-cloister-on-behalf-of'] ?? '') !== 'org:bot') return
    if (req.method === 'GET' || req.url.startsWith('/internal/v1/project/')) return
    await audit(db, { origin: 'project', actor: 'org:bot', action: 'orgbot.forbidden', resource: `${req.method} ${req.url}`, result: 'denied' })
    throw new Problem(403, 'the org bot only reads; it cannot act')
  })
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
  const receiverAgentInstall = cfg.webBoardUrl && cfg.receiverArchive && cfg.receiverTrust
    ? registerReceiverRelease(app, db, cfg.receiverArchive, cfg.webBoardUrl, serviceToken, cfg.receiverTrust)
    : false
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

  // ADR 0008 决定 5 (device file delivery): the assignee's device submits the worktree manifest as a
  // pending revision after a local run. Blobs were uploaded to the member's own sync namespace; the refs are
  // mirrored into the project namespace here (bytes are content-addressed and stored once). The ticket row's
  // ready report then names this proposal as deliverable.revision and the projection forms the delivery.
  app.post('/v1/projects/:project/issues/:id/file-delivery', async (req, reply) => {
    const actor = await user(req)
    const { project, id } = params(req)
    const b = obj(req.body)
    if (!Array.isArray(b.entries) || !b.entries.length || b.entries.length > 2000) throw new Problem(400, 'entries must be a non-empty array')
    const entries = b.entries.map((e: any) => {
      if (!e || typeof e.path !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256 ?? '') || !Number.isInteger(e.size))
        throw new Problem(400, 'entries need path, sha256 and size')
      return { path: e.path, sha256: e.sha256, size: e.size, ...(Number.isInteger(e.mode) ? { mode: e.mode } : {}) }
    })
    if (b.parent !== undefined && (!Number.isInteger(b.parent) || b.parent < 0)) throw new Problem(400, 'parent must be a revision number')
    const result = await tx(db, async (c) => {
      await member(c, project, actor)
      const i = await lockIssue(c, project, id)
      if (i.assignee !== actor) throw new Problem(403, 'only the assignee may deliver for this issue')
      if (i.kind !== 'file') throw new Problem(409, 'issue is not a file delivery')
      if (!['running', 'waiting', 'blocked', 'review'].includes(i.state)) throw new Problem(409, 'issue not started')
      if (!i.ticket_id) throw new Problem(409, 'issue has no dispatch ticket')
      // One manifest per dispatch waits for its ready report (round 0 until delivered). The same manifest
      // again is a retry after a lost reply and gets the same revision; a different one is refused until
      // the waiting one is delivered, instead of failing on the table's unique key.
      const waiting = (
        await c.query(
          `SELECT proposal_id,parent,entries FROM project_revision_proposals WHERE project_id=$1 AND workspace_id=$1
          AND issue_id=$2 AND task_id=$3 AND assignment_id=$4 AND run=1 AND round=0`,
          [project, id, 'device:' + i.ticket_id, i.ticket_id]
        )
      ).rows[0]
      if (waiting) {
        const key = (es: any[], parent: unknown) =>
          JSON.stringify([Number(parent), es.map((e: any) => [e.path, e.sha256, e.size, e.mode ?? null])])
        if (key(waiting.entries, waiting.parent) === key(entries, b.parent ?? 0)) return { revision: waiting.proposal_id }
        throw new Problem(409, 'another manifest of this dispatch waits for its ready report: deliver it first')
      }
      const ns = 'project:' + project
      const shas = [...new Set(entries.map((e: any) => e.sha256))] as string[]
      // The member must own every blob ref; they are mirrored into the project namespace for the proposal.
      // FOR KEY SHARE: a session purge in sync removing one of these references waits for this commit, then sees the proposal.
      const owned = (await c.query('SELECT sha256 FROM blob_refs WHERE org_user_id=$1 AND sha256=ANY($2) FOR KEY SHARE', [actor, shas])).rows.length
      if (owned !== shas.length) throw new Problem(400, 'upload every file blob to sync first')
      await c.query(
        `INSERT INTO blob_refs(org_user_id,sha256) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`,
        [ns, shas]
      )
      const proposalId = randomUUID()
      const ins = await c.query(
        `INSERT INTO project_revision_proposals
        (project_id,workspace_id,issue_id,task_id,assignment_id,run,round,proposal_id,parent,generation,ticket_id,org_user_id,entries)
        VALUES ($1,$1,$2,$3,$4,1,0,$5,$6,$7,$8,$9,$10) RETURNING proposal_id`,
        [project, id, 'device:' + i.ticket_id, i.ticket_id, proposalId, b.parent ?? 0, i.generation, i.ticket_id, actor, JSON.stringify(entries)]
      )
      await audit(c, { origin: 'project', actor, action: 'project.file_delivery', resource: 'issue:' + id })
      return { revision: ins.rows[0].proposal_id }
    })
    return reply.code(201).send(result)
  })

  // ADR 0008 决定 1: the board's 知识 tab. Members read the review queue; only directory permission
  // knowledge.review approves or rejects — services/project checks it, sync applies.
  const syncCall = async (method: string, path: string, onBehalf: string, body?: unknown) => {
    const r = await fetch(cfg.syncUrl + path, {
      method,
      headers: { authorization: 'Bearer ' + cfg.serviceToken, 'x-cloister-on-behalf-of': onBehalf, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    })
    const json = await r.json().catch(() => undefined)
    if (r.status >= 400) throw new Problem(r.status === 404 ? 404 : 502, json?.message ?? 'sync knowledge error')
    return json
  }
  const mayReview = async (actor: string) =>
    !!(await db.query("SELECT 1 FROM users WHERE org_user_id=$1 AND left_at IS NULL AND permissions \? 'knowledge.review'", [actor])).rowCount
  app.get('/v1/org/knowledge/revisions', async (req) => {
    const actor = await user(req)
    const state = typeof (req.query as Record<string, string>).state === 'string' ? (req.query as Record<string, string>).state : 'proposed'
    const r = await syncCall('GET', '/internal/v1/sync/knowledge/revisions?state=' + encodeURIComponent(state), actor)
    return { ...r, may_review: await mayReview(actor) }
  })
  app.get('/v1/org/knowledge/revisions/:id', async (req) => {
    const actor = await user(req)
    const r = await syncCall('GET', '/internal/v1/sync/knowledge/revisions/' + encodeURIComponent(params(req).id), actor)
    return { ...r, may_review: await mayReview(actor) }
  })
  app.post('/v1/org/knowledge/revisions/:id/:action', async (req) => {
    const actor = await user(req)
    const { id, action } = params(req)
    if (!['approve', 'reject'].includes(action)) throw new Problem(404, 'unknown knowledge action')
    if (!(await mayReview(actor))) {
      await audit(db, { origin: 'project', actor, action: 'knowledge.' + action, resource: 'knowledge_revision:' + id, result: 'denied', reason: 'no knowledge.review permission' })
      throw new Problem(403, '需要知识评审权限')
    }
    return syncCall('POST', `/internal/v1/sync/knowledge/revisions/${encodeURIComponent(id)}/${action}`, actor, {})
  })

  // ADR 0013 第 8 节「提为知识」: a member picks a range of a session they may read in full and the knowledge entry it
  // belongs in. bothost asks sync (in the member's name: it checks the session access and audits the read) and passes it
  // to the org bot, which drafts the pending revision; nothing here writes knowledge.
  app.post('/v1/org/knowledge/suggestions', async (req, reply) => {
    const actor = await user(req)
    const b = (req.body ?? {}) as Record<string, unknown>
    const r = await fetch(cfg.bothostUrl + '/internal/v1/bot/knowledge/suggestions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + cfg.serviceToken, 'content-type': 'application/json' },
      body: JSON.stringify({ member: actor, id: b.id, session_id: b.session_id, from_seq: b.from_seq, to_seq: b.to_seq, target: b.target,
        ...(typeof b.note === 'string' && b.note.trim() ? { note: b.note.trim() } : {}) }),
      signal: AbortSignal.timeout(15000)
    })
    const json = await r.json().catch(() => undefined)
    if (r.status >= 400) throw new Problem([400, 403, 404, 409].includes(r.status) ? r.status : 502, json?.message ?? 'knowledge suggestion failed')
    return reply.code(202).send(json)
  })

  // ADR 0013 S3: the board's 会话 pages. sync decides who sees what and audits every read of someone else's session;
  // this only forwards in the signed-in member's name, passes sync's answer through (403 stays 403) and adds the
  // names of the projects and Issues the sessions hang on, for the rows to show.
  const SESSION_FILTERS = ['project', 'issue', 'member', 'workspace', 'kind', 'executor', 'status', 'model', 'has_pr', 'q', 'since', 'until', 'limit']
  const syncRead = async (path: string, onBehalf: string) => {
    const r = await fetch(cfg.syncUrl + path, {
      headers: { authorization: 'Bearer ' + cfg.serviceToken, 'x-cloister-on-behalf-of': onBehalf },
      signal: AbortSignal.timeout(15000)
    })
    const text = await r.text()
    if (r.status >= 400) {
      let message = 'sync sessions error'
      try { message = JSON.parse(text).message ?? message } catch {}
      if (r.status === 404 && path.startsWith('/v1/sessions?')) throw new Problem(404, '连廊还没有开启会话仓库')
      throw new Problem([400, 403, 404].includes(r.status) ? r.status : 502, message)
    }
    return text
  }
  /**
   * The names of the projects and Issues sessions hang on, only those of projects the caller is a member of: a
   * session's links are what its writer put in its manifest, so being able to read the session does not make a
   * project's name or an Issue's title the caller's to read.
   */
  const sessionNames = async (rows: any[], actor: string) => {
    const pids = [...new Set(rows.flatMap(s => [s.scope_project, s.project_id]).filter((x): x is string => typeof x === 'string'))]
    const iids = [...new Set(rows.map(s => s.issue_id).filter((x): x is string => typeof x === 'string'))]
    const projects = pids.length ? (await db.query(`SELECT p.id, p.name FROM projects p JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
      WHERE p.id = ANY($1)`, [pids, actor])).rows : []
    const issues = iids.length ? (await db.query(`SELECT i.id, i.project_id, i.title FROM issues i JOIN project_members m ON m.project_id = i.project_id AND m.user_id = $2
      WHERE i.id = ANY($1)`, [iids, actor])).rows : []
    return {
      projects: Object.fromEntries(projects.map(p => [p.id, p.name])),
      issues: Object.fromEntries(issues.map(i => [i.id, { title: i.title, project_id: i.project_id }]))
    }
  }
  app.get('/v1/org/sessions', async (req, reply) => {
    const actor = await user(req)
    const q = req.query as Record<string, unknown>
    const out = new URLSearchParams()
    for (const k of SESSION_FILTERS) if (typeof q[k] === 'string' && q[k]) out.set(k, q[k] as string)
    if (q.mine === '1') out.set('member', actor)
    const list = JSON.parse(await syncRead('/v1/sessions?' + out, actor))
    return reply.header('cache-control', 'private, no-store').send({ ...list, ...(await sessionNames(list.sessions, actor)) })
  })
  app.get('/v1/org/sessions/:id', async (req, reply) => {
    const actor = await user(req)
    const s = JSON.parse(await syncRead('/v1/sessions/' + encodeURIComponent(params(req).id), actor))
    return reply.header('cache-control', 'private, no-store').send({ session: s, ...(await sessionNames([s], actor)) })
  })
  app.get('/v1/org/sessions/:id/events', async (req, reply) => {
    const actor = await user(req)
    const q = req.query as Record<string, unknown>
    const out = new URLSearchParams()
    for (const k of ['offset', 'limit']) if (typeof q[k] === 'string' && q[k]) out.set(k, q[k] as string)
    const page = await syncRead(`/v1/sessions/${encodeURIComponent(params(req).id)}/events?${out}`, actor)
    return reply.type('application/json; charset=utf-8').header('cache-control', 'private, no-store').send(page)
  })

  app.post('/internal/v1/project/web/sessions/validate', async (req, reply) => {
    if (!cfg.webBoardUrl || !sessionToken(req) || req.headers.authorization !== undefined)
      throw new Problem(401, 'web session cookie required')
    const actor = await user(req)
    const hashes = obj(req.body).session_hashes
    if (!Array.isArray(hashes) || hashes.length > 1000 ||
        !hashes.every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)))
      throw new Problem(400, 'invalid session hashes')
    const { rows } = await db.query<{ session_hash: string }>(
      `SELECT s.session_hash FROM web_sessions s JOIN users u USING(org_user_id)
       WHERE s.session_hash=ANY($1::text[]) AND s.org_user_id=$2
         AND s.revoked_at IS NULL AND s.expires_at > now() AND u.left_at IS NULL
         AND ${authorizedWebSession}`, [hashes, actor])
    return reply.header('cache-control', 'private, no-store').send({ valid_session_hashes: rows.map(row => row.session_hash) })
  })

  // ADR 0008: the org bot's project.read — read-only board views. Keyset pagination on id, untrusted content.
  app.get('/internal/v1/project/views/:view', async (req) => {
    serviceAuth(req)
    const { view } = params(req)
    const q = req.query as Record<string, string>
    const project = typeof q.project === 'string' && q.project ? q.project : null
    const cursor = typeof q.cursor === 'string' && q.cursor ? q.cursor : null
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200)
    const page = async (sql: string, args: unknown[], order = '1', key = (r: any) => String(r.id)) => {
      const rows = (await db.query(sql + ' ORDER BY ' + order + ' LIMIT ' + (limit + 1), args)).rows
      const items = rows.slice(0, limit)
      return { items, ...(rows.length > limit ? { cursor: key(items.at(-1)) } : {}) }
    }
    const where = (extra: string, args: unknown[]) => {
      const parts = [extra]
      if (project) { args.push(project); parts.push(`project_id=$${args.length}`) }
      if (cursor) { args.push(cursor); parts.push(`id>$${args.length}`) }
      return 'WHERE ' + parts.filter(Boolean).join(' AND ')
    }
    switch (view) {
      case 'issues': {
        const args: unknown[] = []
        return page(`SELECT id,project_id,creator,assignee,kind,title,state,parent,blocked_by,proposed_by,created_at,updated_at FROM issues ${where('true', args)}`, args)
      }
      case 'deliveries': {
        const args: unknown[] = []
        const w = ['true']
        if (project) { args.push(project); w.push(`i.project_id=$${args.length}`) }
        if (cursor) { args.push(cursor); w.push(`d.id>$${args.length}`) }
        return page(`SELECT d.id,d.issue_id,d.round,d.kind,d.state,d.ci,d.created_at FROM deliveries d JOIN issues i ON i.id=d.issue_id WHERE ${w.join(' AND ')}`, args)
      }
      case 'reviews': {
        const args: unknown[] = []
        const w = ["d.state IN ('open','changes_requested')"]
        if (project) { args.push(project); w.push(`i.project_id=$${args.length}`) }
        if (cursor) { args.push(cursor); w.push(`d.id>$${args.length}`) }
        return page(`SELECT d.id,d.issue_id,d.round,d.kind,d.state,d.created_at FROM deliveries d JOIN issues i ON i.id=d.issue_id WHERE ${w.join(' AND ')}`, args)
      }
      case 'ci': {
        const args: unknown[] = []
        const w = ['true']
        if (project) { args.push(project); w.push(`project_id=$${args.length}`) }
        // gitea_pulls is keyed by (issue_id, generation); the cursor is that pair.
        if (cursor) {
          const at = cursor.lastIndexOf(':')
          const gen = Number(cursor.slice(at + 1))
          if (at < 1 || !Number.isInteger(gen)) throw new Problem(400, 'invalid cursor')
          args.push(cursor.slice(0, at), gen)
          w.push(`(issue_id,generation)>($${args.length - 1},$${args.length})`)
        }
        return page(`SELECT issue_id,generation,project_id,repo,pr,branch,base,ci,terminal FROM gitea_pulls WHERE ${w.join(' AND ')}`, args,
          'issue_id,generation', (r) => r.issue_id + ':' + r.generation)
      }
      case 'signals': {
        const args: unknown[] = []
        const w = ['anomaly IS NOT NULL']
        if (project) { args.push(project); w.push(`project_id=$${args.length}`) }
        if (cursor) { args.push(cursor); w.push(`id>$${args.length}`) }
        return page(`SELECT id,project_id,title,state,assignee,anomaly,updated_at FROM issues WHERE ${w.join(' AND ')}`, args)
      }
      default:
        throw new Problem(404, 'unknown view')
    }
  })
  app.post('/internal/v1/project/advice', async (req) => {
    serviceAuth(req)
    const b = obj(req.body)
    const text = field(b.text, 'text', 4000)
    return tx(db, async (c) => {
      const i = await lockIssue(c, field(b.project_id, 'project_id', 128), field(b.issue_id, 'issue_id', 128))
      if (i.assignee || i.generation !== b.generation || !['pending', 'blocked'].includes(i.state))
        return { added: false }
      const eligible = await c.query(
        `SELECT 1 FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='issue.created'
         AND payload->>'event_id'=$2 AND payload->>'generation'=$3
         AND NOT EXISTS (SELECT FROM issue_events WHERE issue_id=$1 AND event='comment' AND actor='org:bot')`,
        [i.id, field(b.event_id, 'event_id', 128), String(i.generation)])
      if (!eligible.rowCount) return { added: false }
      await flow.record(c, i, i.state, 'comment', 'org:bot', { text })
      return { added: true }
    })
  })
  // ADR 0008 设计第 7 节: an engine's issue.propose. The proposal attaches to the project (and parent
  // Issue) of the dispatch the ticket belongs to; the confirming member becomes creator on confirm.
  app.post('/internal/v1/project/propose', async (req, reply) => {
    serviceAuth(req)
    const b = obj(req.body)
    const ticketId = field(b.ticket_id, 'ticket_id', 128),
      title = field(b.title, 'title', 300),
      body = b.body === '' || b.body === undefined ? '' : field(b.body, 'body')
    const proposedBy = field(b.proposed_by, 'proposed_by', 128)
    const result = await tx(db, async (c) => {
      const src = (
        await c.query('SELECT * FROM issues WHERE ticket_id=$1 AND state NOT IN ($2,$3) ORDER BY updated_at DESC LIMIT 1 FOR UPDATE', [ticketId, 'completed', 'closed'])
      ).rows[0]
      if (!src) throw new Problem(404, 'the ticket is not a project dispatch')
      const assignee = b.assignee === undefined ? src.assignee : field(b.assignee, 'assignee', 128)
      await member(c, src.project_id, assignee)
      const id = randomUUID()
      const ins = await c.query(
        `INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,parent,proposed_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'proposed',$10,$11) RETURNING *`,
        [id, src.project_id, proposedBy, assignee, title, body, src.kind, src.review, src.repo, src.id, proposedBy]
      )
      const issue = ins.rows[0]
      await flow.record(c, issue, 'proposed', 'proposed', proposedBy, { ticket_id: ticketId })
      return { proposalId: id }
    })
    return reply.code(201).send(result)
  })

  app.post('/internal/v1/project/preview/validate', async (req, reply) => {
    serviceAuth(req)
    reply.header('cache-control', 'no-store')
    const target = field(obj(req.body).target, 'target', 60)
    if (!ciPreviews.resolve) throw new Problem(503, 'preview validation unavailable')
    const preview = await ciPreviews.resolve(target, null)
    return { target_id: target, valid: preview !== null }
  })

  // Internal preview gateway authorization: verifies the caller's web session cookie
  // and target visibility (PR preview: project member + ready gate; cloud session preview:
  // exclusively the owning member of that active session).
  app.post('/internal/v1/project/preview/authorize', async (req) => {
    serviceAuth(req)
    const b = obj(req.body)
    const cookie = typeof b.cookie === 'string' ? b.cookie.trim() : ''
    const target = field(b.target, 'target', 200)
    if (!cookie) throw new Problem(401, 'web session cookie required')
    const sessionUser = await webMember(db, cookie)
    if (!sessionUser) throw new Problem(401, 'web session expired or revoked')

    if (target === 'default') {
      return {
        allowed: true,
        kind: 'default',
        member: sessionUser.org_user_id,
        display_name: sessionUser.display_name,
        target_id: 'default',
        label: 'main'
      }
    }

    if (target.startsWith('session-')) {
      const taskId = target.slice('session-'.length)
      if (!taskId || taskId.length > 128) throw new Problem(400, 'invalid session target')
      const task = (
        await db.query('SELECT task_id, org_user_id, state, spec FROM tasks WHERE task_id=$1', [taskId])
      ).rows[0]
      if (!task || task.state !== 'running') throw new Problem(404, 'active cloud session not found')
      if (task.org_user_id !== sessionUser.org_user_id) {
        throw new Problem(403, 'cloud session preview is restricted to the session owner')
      }
      return {
        allowed: true,
        kind: 'session',
        member: sessionUser.org_user_id,
        display_name: sessionUser.display_name,
        target_id: target,
        task_id: task.task_id,
        label: `云会话 ${task.task_id.slice(0, 8)}`,
        orchestrator_url: cfg.orchestratorUrl
      }
    }

    if (target.startsWith('pr-')) {
      await requireProjectsEnabled(db)
      if (target.startsWith('pr-ci-')) {
        const preview = await ciPreviews.resolve?.(target, sessionUser.org_user_id)
        if (!preview) throw new Problem(404, 'preview is not open')
        const current = await webMember(db, cookie)
        if (current?.org_user_id !== sessionUser.org_user_id) throw new Problem(401, 'web session expired or revoked')
        return {
          allowed: true, kind: 'pr', member: current.org_user_id, display_name: current.display_name,
          target_id: target, ...preview, label: `PR #${preview.pr} · ${preview.sha.slice(0, 7)}`
        }
      }
      const preview = (
        await db.query(
          `SELECT p.target_id, p.project_id, p.issue_id, p.delivery_id, p.repo, p.pr, p.sha, p.state,
                  i.state AS issue_state, i.generation AS issue_generation,
                  d.generation AS delivery_generation, d.state AS delivery_state, d.ci AS delivery_ci
             FROM delivery_previews p
             JOIN issues i ON i.id=p.issue_id
             JOIN deliveries d ON d.id=p.delivery_id
            WHERE p.target_id=$1`,
          [target]
        )
      ).rows[0]
      if (
        !preview ||
        preview.state !== 'ready' ||
        ['closed', 'completed'].includes(preview.issue_state) ||
        preview.delivery_generation !== preview.issue_generation ||
        !['open', 'approved'].includes(preview.delivery_state) ||
        preview.delivery_ci !== 'success'
      ) {
        throw new Problem(404, 'preview is not open')
      }
      await member(db, preview.project_id, sessionUser.org_user_id)
      return {
        allowed: true,
        kind: 'pr',
        member: sessionUser.org_user_id,
        display_name: sessionUser.display_name,
        target_id: preview.target_id,
        project_id: preview.project_id,
        issue_id: preview.issue_id,
        delivery_id: preview.delivery_id,
        repo: preview.repo,
        pr: preview.pr,
        sha: preview.sha,
        label: `PR #${preview.pr} · ${String(preview.sha).slice(0, 7)}`
      }
    }

    throw new Problem(404, 'unknown preview target')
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
      b = obj(req.body),
      account = field(b.user_id, 'user_id', 128),
      role = b.role === undefined ? 'member' : b.role
    if (role !== 'owner' && role !== 'member') throw new Problem(400, 'role must be owner or member')
    return tx(db, async (c) => {
      await member(c, project, actor, true)
      if (
        !(await c.query('SELECT 1 FROM users WHERE org_user_id=$1 AND left_at IS NULL', [account])).rowCount
      )
        throw new Problem(404, 'organization member not found')
      await c.query('INSERT INTO project_members VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [
        project,
        account,
        role
      ])
      await audit(c, {
        origin: 'project',
        actor,
        action: 'project.member',
        resource: 'project:' + project,
        reason: role === 'owner' ? account + '=owner' : account
      })
      await flow.changed(c, project)
      return { user_id: account, role }
    })
  })
  app.patch('/v1/projects/:project/members/:account', async (req) => {
    const actor = await user(req),
      { project, account } = params(req),
      role = obj(req.body).role
    if (role !== 'owner' && role !== 'member') throw new Problem(400, 'role must be owner or member')
    return tx(db, async (c) => {
      await c.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [project])
      await member(c, project, actor, true)
      const cur = (
        await c.query(
          `SELECT m.role FROM project_members m JOIN users u ON u.org_user_id=m.user_id
           WHERE m.project_id=$1 AND m.user_id=$2 AND u.left_at IS NULL`,
          [project, account]
        )
      ).rows[0]
      if (!cur) throw new Problem(404, 'member not found')
      if (cur.role === 'owner' && role === 'member') {
        const owners = Number(
          (
            await c.query(
              `SELECT count(*) FROM project_members m JOIN users u ON u.org_user_id=m.user_id
               WHERE m.project_id=$1 AND m.role='owner' AND u.left_at IS NULL`,
              [project]
            )
          ).rows[0].count
        )
        if (owners <= 1) throw new Problem(409, 'the project must keep at least one owner')
      }
      if (cur.role !== role) {
        await c.query('UPDATE project_members SET role=$3 WHERE project_id=$1 AND user_id=$2', [
          project,
          account,
          role
        ])
        await audit(c, {
          origin: 'project',
          actor,
          action: 'project.member_role',
          resource: 'project:' + project,
          reason: `${account}=${role}`
        })
        await flow.changed(c, project)
      }
      return { user_id: account, role }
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
        `SELECT d.*, p.target_id AS preview_target_id, p.state AS preview_state, p.preview_url
         FROM deliveries d
         JOIN issues i ON i.id=d.issue_id
         LEFT JOIN delivery_previews p ON p.delivery_id=d.id
         WHERE i.project_id=$1
         ORDER BY d.created_at,d.round`
      )
      const events = await rows(
        'SELECT e.* FROM issue_events e JOIN issues i ON i.id=e.issue_id WHERE i.project_id=$1 ORDER BY e.id'
      )
      const repos = await rows('SELECT repo,reviewer FROM project_repos WHERE project_id=$1 ORDER BY repo')
      return { issues, members, load, deliveries, events, repos, viewer_id: actor, assignable: await assignmentScope(c, project, actor) }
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
      const deliveries = (
        await c.query(
          `SELECT d.*, p.target_id AS preview_target_id, p.state AS preview_state, p.preview_url
           FROM deliveries d
           LEFT JOIN delivery_previews p ON p.delivery_id=d.id
           WHERE d.issue_id=$1
           ORDER BY d.round`,
          [id]
        )
      ).rows
      const events = (await c.query('SELECT * FROM issue_events WHERE issue_id=$1 ORDER BY id', [id])).rows
      return { issue, deliveries, events }
    })
  })
  // Index only saves a proposal. The normal, user-authenticated confirm action is the sole dispatch path.
  async function draftIndexIssue(actor: string, input: unknown, reply: FastifyReply) {
    const b = obj(input)
    const trigger = field(b.trigger_id, 'trigger_id', 128)
    const title = field(b.title, 'title', 200)
    const body = field(b.body, 'body', 12000)
    const assignee = field(b.assignee, 'assignee', 128)
    const selector = b.project == null ? null : field(b.project, 'project', 200)
    const kind = b.kind == null ? 'answer' : field(b.kind, 'kind', 10)
    if (!['answer', 'file', 'code'].includes(kind)) throw new Problem(400, 'invalid deliverable')
    const repo = kind === 'code' ? field(b.repo, 'repo', 256) : null
    if (kind !== 'code' && b.repo != null) throw new Problem(400, 'a repository is only valid for a code proposal')
    // A replay of the same owner message must not create another proposal, even after confirmation.
    const d = sha256(JSON.stringify(['index-issue-draft', actor, trigger]))
    const id = `${d.slice(0,8)}-${d.slice(8,12)}-5${d.slice(13,16)}-8${d.slice(17,20)}-${d.slice(20,32)}`
    const result = await tx(db, async c => {
      await requireProjectsEnabled(c)
      const matches = (await c.query<{ id: string }>(
        `SELECT p.id FROM projects p JOIN project_members m ON m.project_id=p.id
         JOIN users u ON u.org_user_id=m.user_id AND u.left_at IS NULL
         WHERE m.user_id=$1 AND ($2::text IS NULL OR p.id=$2 OR lower(p.name)=lower($2))
         ORDER BY (p.id=$2) DESC NULLS LAST, p.id LIMIT 2 FOR SHARE OF p,m,u`, [actor, selector])).rows
      if (!matches.length) throw new Problem(404, 'no accessible project matched')
      if (matches.length > 1 && matches[0]!.id !== selector) throw new Problem(409, 'specify the project by its exact name or ID')
      const project = matches[0]!.id
      await requireAssignment(c, project, actor, assignee)
      if (repo) await requireRepo(c, project, repo)
      const proposer = 'bot:' + actor
      const inserted = (await c.query(
        `INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,proposed_by,index_origin)
         VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8,'proposed',$9,true) ON CONFLICT(id) DO NOTHING RETURNING *`,
        [id, project, actor, assignee, title, body, kind, repo, proposer])).rows[0]
      if (inserted) {
        await flow.record(c, inserted, 'proposed', 'proposed', proposer, { source: 'index_chat' })
        return { id, project_id: project, state: 'proposed', created: true }
      }
      const old = (await c.query('SELECT project_id,assignee,title,body,kind,repo,state,proposed_by FROM issues WHERE id=$1', [id])).rows[0]
      if (!old || old.proposed_by !== proposer || old.project_id !== project || old.assignee !== assignee ||
          old.title !== title || old.body !== body || old.kind !== kind || old.repo !== repo)
        throw new Problem(409, 'this message already has an Issue proposal; review it on the board')
      return { id, project_id: project, state: old.state as string, created: false }
    })
    return reply.code(result.created ? 201 : 200).send(result)
  }
  app.post('/v1/projects/index-drafts', async (req, reply) => {
    const actor = await user(req)
    return draftIndexIssue(actor, req.body, reply)
  })
  app.post('/internal/v1/project/index-drafts', async (req, reply) => {
    serviceAuth(req)
    const actor = field(obj(req.body).org_user_id, 'org_user_id', 128)
    if (actor === 'org:bot') throw new Problem(403, 'member identity required')
    return draftIndexIssue(actor, req.body, reply)
  })
  app.post('/v1/projects/:project/issues', async (req, reply) => {
    const actor = await user(req),
      { project } = params(req),
      b = obj(req.body)
    const title = field(b.title, 'title', 300),
      body = b.body === '' || b.body === undefined ? '' : field(b.body, 'body')
    const assignee = b.assignee == null || b.assignee === '' ? null : field(b.assignee, 'assignee', 128),
      kind = field(b.kind, 'kind', 10)
    if (
      !['file', 'code', 'answer'].includes(kind) ||
      (b.review !== undefined && typeof b.review !== 'boolean')
    )
      throw new Problem(400, 'invalid deliverable or review flag')
    if (kind === 'code' && b.review === false) throw new Problem(400, 'code requires review')
    const repo = kind === 'code' ? field(b.repo, 'repo', 256) : null
    // ADR 0008 决定 3: parent/sub-issue and blocked_by dependencies. A blocked Issue waits in state
    // blocked — outside every dispatch loop — until all blockers complete (flow.finish unblocks it).
    const parent = b.parent === undefined || b.parent === null ? null : field(b.parent, 'parent', 128)
    const blockedBy = b.blocked_by === undefined ? [] : b.blocked_by
    if (!Array.isArray(blockedBy) || blockedBy.some((x: unknown) => typeof x !== 'string' || (x as string).length > 128) || blockedBy.length > 50)
      throw new Problem(400, 'invalid blocked_by')
    const id = randomUUID(),
      decision = b.decision_id === undefined ? null : field(b.decision_id, 'decision_id', 128)
    const result = await tx(db, async (c) => {
      await member(c, project, actor)
      await c.query('SELECT id FROM projects WHERE id=$1 FOR SHARE', [project])
      if (assignee) await requireAssignment(c, project, actor, assignee)
      else if (decision) throw new Problem(400, 'a proposal requires an assignee')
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
      if (parent) {
        const p = (await c.query('SELECT 1 FROM issues WHERE id=$1 AND project_id=$2', [parent, project])).rowCount
        if (!p) throw new Problem(404, 'parent issue not found')
      }
      let openBlockers: string[] = []
      if (blockedBy.length) {
        const rows = (
          await c.query(`SELECT id,state FROM issues WHERE id=ANY($1::text[]) AND project_id=$2`, [blockedBy, project])
        ).rows
        if (rows.length !== new Set(blockedBy).size) throw new Problem(404, 'a blocking issue was not found')
        openBlockers = rows.filter((r: { state: string }) => r.state !== 'completed').map((r: { id: string }) => r.id)
      }
      const state = decision ? 'proposed' : openBlockers.length ? 'blocked' : 'pending'
      const ins = await c.query(
        `INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,decision_id,parent,blocked_by,blocked_reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (decision_id) DO NOTHING RETURNING *`,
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
          state,
          decision,
          parent,
          JSON.stringify(blockedBy),
          openBlockers.length ? '等待 ' + openBlockers.join('、') : null
        ]
      )
      if (!ins.rowCount) throw new Problem(409, 'decision already proposed')
      const issue = ins.rows[0]
      await flow.record(c, issue, issue.state, decision ? 'proposed' : openBlockers.length ? 'blocked' : 'created', actor, openBlockers.length ? { blocked_by: openBlockers } : {})
      if (!assignee) await flow.command(c, issue, 'issue.created', actor, { org_user_id: 'org:bot' })
      if (!decision && !openBlockers.length) await flow.offer(c, issue)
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
      const indexSnapshot = b.index_snapshot
      if (indexSnapshot && (indexSnapshot.generation !== i.generation || indexSnapshot.state !== i.state ||
          indexSnapshot.assignee !== i.assignee)) throw new Problem(409, 'the Issue changed since the proposed action')
      if (['closed', 'completed'].includes(i.state)) throw new Problem(409, 'issue is settled')
      switch (action) {
        case 'confirm':
          if (i.state !== 'proposed') throw new Problem(409, 'issue is not a proposal')
          if (!i.assignee) throw new Problem(409, 'proposal has no assignee')
          if (!i.parent && i.proposed_by === 'bot:' + i.creator && i.creator !== actor)
            throw new Problem(403, 'only the author can confirm this Index proposal')
          await requireAssignment(c, project, actor, i.assignee)
          // An engine proposal keeps the engine in proposed_by; the confirming member owns it from here.
          if ((i as any).proposed_by) {
            await c.query('UPDATE issues SET creator=$2 WHERE id=$1', [i.id, actor])
            i.creator = actor
          }
          if (await holdBlocked(c, flow, i, 'confirmed', actor)) break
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
          await requireAssignment(c, project, actor, assignee, i.assignee)
          if (i.trigger_id || (await c.query('SELECT FROM project_assignment_offers WHERE issue_id=$1 AND generation=$2',[i.id,i.generation])).rowCount) {
            await flow.unassign(c, i, actor, 'reassigned')
            await revokeIssuePreviews(c, i.project_id, i.id, 'reassigned')
          }
          await c.query('UPDATE issues SET assignee=$2 WHERE id=$1', [i.id, assignee])
          i.assignee = assignee
          if (await holdBlocked(c, flow, i, 'reassigned', actor, { assignee })) break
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
          await revokeIssuePreviews(c, i.project_id, i.id, 'closed')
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
        case 'revise-plan': {
          if (actor !== i.assignee) throw new Problem(403, 'only the assignee may revise the plan')
          if (i.state !== 'awaiting' || b.generation !== i.generation) throw new Problem(409, 'stale plan')
          const text = field(b.text, 'text', 2000)
          const previous_ticket = i.ticket_id
          await flow.unassign(c, i, actor, 'revise plan', true)
          await flow.record(c, i, 'pending', 'plan_revision', actor, { text, previous_ticket })
          await flow.offer(c, i)
          break
        }
        case 'start': {
          // ADR 0008 决定 3: only the assignee may take the Issue out of 待确认. The command
          // reaches the engine as plan.update through bothost; the state flip itself arrives with
          // the ticket row turning running.
          if (i.state !== 'awaiting') throw new Problem(409, 'issue is not awaiting start')
          if (actor !== i.assignee) throw new Problem(403, 'only the assignee may start the dispatch')
          await flow.command(c, i, 'plan.update', actor, { change: { kind: 'start' } })
          break
        }
        case 'return': {
          if (i.state !== 'awaiting') throw new Problem(409, 'issue is not awaiting start')
          if (actor !== i.assignee) throw new Problem(403, 'only the assignee may return the dispatch')
          const reason = b.reason === undefined ? '' : field(b.reason, 'reason')
          await flow.command(c, i, 'plan.update', actor, { change: { kind: 'return', ...(reason ? { reason } : {}) } })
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
  registerIndexCapabilities(app, db, user, serviceAuth, cfg.webBoardUrl)
  registerFileReads(app, db, cfg, user)
  registerAssignments(app, db, flow, user, key, cfg.webBoardUrl)
  registerWeb(app, db, cfg, flow, key, receiverAgentInstall)
  return app
}

// ADR 0008 决定 3: confirmation and reassignment keep an Issue with unfinished blockers in blocked;
// flow.finish offers it once the last blocker completes.
async function holdBlocked(c: import('pg').PoolClient, flow: Flow, i: any, event: string, actor: string, detail: Record<string, unknown> = {}) {
  const blockers = Array.isArray(i.blocked_by) ? i.blocked_by : []
  if (!blockers.length) return false
  const open = (await c.query(`SELECT id FROM issues WHERE id=ANY($1::text[]) AND state<>'completed'`, [blockers])).rows.map((r: { id: string }) => r.id)
  if (!open.length) return false
  await c.query('UPDATE issues SET blocked_reason=$2 WHERE id=$1', [i.id, '等待 ' + open.join('、')])
  await flow.record(c, i, 'blocked', event, actor, { ...detail, blocked_by: open })
  return true
}

async function requireRepo(c: import('pg').PoolClient, project: string, repo: string) {
  const found = await c.query('SELECT 1 FROM project_repos WHERE project_id=$1 AND repo=$2', [project, repo])
  if (!found.rowCount) throw new Problem(400, 'repository is not bound to this project')
}
