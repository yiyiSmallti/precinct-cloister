// Bot host HTTP API, cloud-task part (contracts/v1/api.md: 云端任务; SPEC 3.3, 3.4).
//
// The public /v1/tasks endpoints authenticate the device (org_token) or a sandbox (biz:task.launch), hand the
// device workspace lease over to the task, build the TaskSpec and drive the orchestrator's internal API.
// Device tasks give back their lease at pause, end and cancel. Project tasks use their assignment's private snapshot.
import { createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto'
import Fastify, { type FastifyRequest } from 'fastify'
import { API_VERSION, loadContracts } from '@precinct/cloister-contracts'
import { audit } from '@precinct/cloister-access/audit'
import { id, orgTokenPublicKey, sha256, verifyOrgToken } from '@precinct/cloister-access/crypto'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import type { EventHub } from '@precinct/cloister-access/events'
import type { TaskResume } from '../../../contracts/generated/ts/api.js'
import type { TaskSpec } from '../../../contracts/generated/ts/task-spec.js'
import { ORG_BOT, registerBot } from './bot.ts'
import type { Config } from './config.ts'
import { WecomChannel } from './wecom.ts'
import { lockIssue, registerProject, replicatedTicket } from './project.ts'

const HANDOVER_LOCK = 727005
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/

export class HttpError extends Error {
  status: number; code: string; extra: Record<string, unknown>
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) { super(message); this.status = status; this.code = code; this.extra = extra }
}

type Holder = { kind: 'device' | 'task' | 'cloud_bot'; id: string }
/** Who is calling: a device with its org_token (kept to act as that device on sync), or a sandbox's biz token. */
interface Caller { user: string; device?: string; bearer?: string }
interface TaskRow {
  task_id: string; org_user_id: string; workspace_id: string; return_to: Holder | null
  spec: TaskSpec; run: number; snapshot_id: string | null
}

export interface AppDeps { cfg: Config; db: Db; events: EventHub }

export function buildApp({ cfg, db, events }: AppDeps) {
  const app = Fastify({ logger: process.env.LOG_LEVEL ? { level: process.env.LOG_LEVEL } : false, bodyLimit: 4 << 20 })
  const contracts = loadContracts()
  const tokenKey: KeyObject = orgTokenPublicKey(cfg.tokenKeyPem)
  const bizKey: KeyObject | undefined = cfg.bizPublicKeyPem ? createPublicKey(cfg.bizPublicKeyPem) : undefined

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra })
    if (err.validation || err.statusCode === 400 || err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') return reply.code(400).send({ error: 'invalid_request', message: err.message })
    app.log.error(err)
    return reply.code(500).send({ error: 'internal', message: 'internal error' })
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not_found', message: `no route ${req.method} ${req.url.split('?')[0]}` }))

  // ---------- helpers ----------
  const body = <T = any>(req: FastifyRequest, ref: string): T => {
    const r = contracts.validate(ref, req.body ?? {})
    if (!r.ok) throw new HttpError(400, 'invalid_request', `${ref}: ${r.errors.join('; ')}`)
    return (req.body ?? {}) as T
  }
  const params = (req: FastifyRequest) => req.params as Record<string, string>

  /** Calls another Cloister service. Errors come back as HttpError with the upstream's code and fields. */
  async function upstream(base: string, method: string, path: string, opts: { bearer?: string; onBehalf?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = { authorization: `Bearer ${opts.bearer ?? cfg.serviceToken}` }
    if (opts.onBehalf) headers['x-cloister-on-behalf-of'] = opts.onBehalf
    if (opts.body !== undefined) headers['content-type'] = 'application/json'
    const r = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
    const text = await r.text()
    let json: any; try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
    if (r.status >= 400) {
      const { error, message, ...extra } = json ?? {}
      throw new HttpError(r.status, error ?? 'upstream_error', message ?? `${method} ${path}: ${r.status}`, extra)
    }
    return json
  }
  const orch = (method: string, path: string, b?: unknown) => upstream(cfg.orchestratorUrl, method, path, { body: b })
  const syncAs = (user: string, method: string, path: string, b?: unknown) => upstream(cfg.syncUrl, method, path, { onBehalf: user, body: b })
  const projectAs = cfg.projectUrl
    ? (method: string, path: string, b?: unknown) => upstream(cfg.projectUrl!, method, path, { onBehalf: ORG_BOT, body: b })
    : undefined
  const leasePath = (ws: string) => `/v1/leases/${encodeURIComponent(`workspace:${ws}`)}`

  const serviceToken = Buffer.from(cfg.serviceToken)
  function serviceAuth(req: FastifyRequest) {
    const bearer = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''))
    if (bearer.length !== serviceToken.length || !timingSafeEqual(bearer, serviceToken))
      throw new HttpError(401, 'unauthorized', 'service token required')
  }
  async function deviceAuth(req: FastifyRequest): Promise<Caller> {
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const claims = verifyOrgToken(tokenKey, bearer)
    if (!claims || claims.org_id !== cfg.orgId) throw new HttpError(401, 'unauthorized', 'missing, invalid or expired org_token')
    const row = (await db.query('SELECT state, org_user_id FROM devices WHERE device_id = $1', [claims.device_id])).rows[0]
    if (!row) throw new HttpError(401, 'unauthorized', 'unknown device')
    if (row.state === 'revoked' || row.state === 'rejected') throw new HttpError(401, 'revoked', `device ${row.state}`, { wipe: true })
    if (row.state !== 'approved') throw new HttpError(403, 'device_pending', 'device is waiting for approval')
    return { user: row.org_user_id, device: claims.device_id, bearer }
  }
  /** org_token, or a business token with scope task.launch signed by the orchestrator (a sandbox launching a task). */
  async function launchAuth(req: FastifyRequest): Promise<Caller> {
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const b = Buffer.from(bearer)
    if (b.length === serviceToken.length && timingSafeEqual(b, serviceToken)) throw new HttpError(403, 'forbidden', 'the service token is not a caller of the public API')
    const biz = bizKey ? bizClaims(bizKey, bearer) : null
    if (biz) {
      if (biz.scope !== 'task.launch') throw new HttpError(403, 'forbidden', `business token scope ${biz.scope} does not cover task.launch`)
      if (biz.org_id !== cfg.orgId || !ID_RE.test(biz.sub ?? '')) throw new HttpError(401, 'unauthorized', 'business token is for another organization')
      if (biz.sub === ORG_BOT) throw new HttpError(403, 'forbidden', 'the org bot only observes; it cannot launch tasks')
      await stillMember(biz.sub)
      return { user: biz.sub }
    }
    return deviceAuth(req)
  }
  /**
   * A business token outlives the sandbox it was issued to by up to an hour; it must not act for a member who has
   * left meanwhile (devices are refused by their revoked state, tokens have no such state).
   */
  async function stillMember(user: string) {
    if ((await db.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NOT NULL', [user])).rowCount) throw new HttpError(403, 'forbidden', 'the member left the organization')
  }
  async function ownTask(req: FastifyRequest, a: Caller): Promise<TaskRow> {
    const taskId = params(req).id
    const r = ID_RE.test(taskId) ? await db.query('SELECT task_id, org_user_id, workspace_id, return_to, spec, run, snapshot_id FROM tasks WHERE task_id = $1', [taskId]) : { rows: [] }
    const t = r.rows[0] as TaskRow | undefined
    if (!t || t.org_user_id !== a.user) throw new HttpError(404, 'not_found', 'task not found')
    return t
  }
  /** Gives a task's lease back to the device after a failed launch or resume; quiet if it already went back. */
  async function giveBack(user: string, ws: string, taskToken: string | undefined, to: Holder) {
    if (!taskToken) return
    await syncAs(user, 'POST', `${leasePath(ws)}/transfer`, { lease_token: taskToken, to }).catch(() => {})
  }
  /**
   * Runs a lease check-then-take under a per-workspace lock (shared by all bothost replicas through Postgres), so two
   * overlapping dispatches or resumes cannot both see the device as holder and then both take the lease.
   */
  async function handover<T>(user: string, ws: string, fn: () => Promise<T>): Promise<T> {
    const c = await db.connect()
    try {
      await c.query('SELECT pg_advisory_lock($1, hashtext($2))', [HANDOVER_LOCK, `${user}|${ws}`])
      try { return await fn() } finally { await c.query('SELECT pg_advisory_unlock($1, hashtext($2))', [HANDOVER_LOCK, `${user}|${ws}`]).catch(() => {}) }
    } finally { c.release() }
  }
  const getLease = (user: string, ws: string) => syncAs(user, 'GET', leasePath(ws)).catch(e => { if (e instanceof HttpError && e.status === 404) return undefined; throw e })
  /** Takes the lease for a task from the caller's own device (no lease_token given): a reclaim made as that device. */
  async function takeFromDevice(a: Caller, ws: string, taskId: string, reason: string) {
    return upstream(cfg.syncUrl, 'POST', `${leasePath(ws)}/reclaim`, { bearer: a.bearer, body: { to: { kind: 'task', id: taskId }, reason } })
  }

  // ---------- tasks ----------
  app.post('/v1/tasks', async (req, reply) => {
    const a = await launchAuth(req)
    const b = body(req, 'api#/$defs/task_request')
    // ADR 0008 决定 5: issue_id makes the cloud task a project task of that Issue (device-dispatched file/code work).
    // It runs like a cloud-executed project task: in the project's workspace from its current head, with no device
    // lease to move, and its deliveries go to the Issue.
    if (b.cloud_environment) {
      const { model_source, device_channel } = b.cloud_environment
      if ((model_source === 'device') !== Boolean(device_channel) || (model_source === 'device' && !a.device))
        throw new HttpError(400, 'invalid_request', '个人模型需要由发起设备建立专用通道')
    }
    if (b.cloud_environment && b.issue_id !== undefined) throw new HttpError(400, 'invalid_request', '云会话配置只适用于普通工作区任务')
    if (b.issue_id !== undefined) return reply.code(201).send(await projectDispatch(a, b))
    const ws = b.workspace_id as string
    // The device must have synced the revision it hands over.
    await syncAs(a.user, 'GET', `/v1/sync/workspaces/${encodeURIComponent(ws)}/revisions/${b.revision}`).catch(e => {
      if (e instanceof HttpError && e.status === 404) throw new HttpError(409, 'revision_conflict', `revision ${b.revision} of ${ws} is not synced`)
      throw e
    })
    const taskId = id('task')
    const { current, lease } = await handover(a.user, ws, async () => {
      const current = await getLease(a.user, ws)
      if (b.lease_token) return { current, lease: await syncAs(a.user, 'POST', `${leasePath(ws)}/transfer`, { lease_token: b.lease_token, to: { kind: 'task', id: taskId } }) }
      const mine = a.device && current?.state === 'held' && current.holder.kind === 'device' && current.holder.id === a.device
      if (!mine) throw new HttpError(409, 'lease_conflict', 'hold the workspace lease (or pass its lease_token) before dispatching', current ? { current } : {})
      return { current, lease: await takeFromDevice(a, ws, taskId, `dispatch to ${taskId}`) }
    })
    // The device that held the lease gets it back on pause and end, also when a sandbox launched the task.
    const returnTo: Holder | undefined = current?.holder?.kind === 'device' ? current.holder : a.device ? { kind: 'device', id: a.device } : undefined
    const spec = {
      task_id: taskId, ...(b.ticket_id ? { ticket_id: b.ticket_id } : {}), org_id: cfg.orgId, org_user_id: a.user, workspace_id: ws,
      ...(b.cloud_environment ? { cloud_environment: b.cloud_environment } : {}),
      lease_token: lease.lease_token, executor: { kind: 'cloud', tier: b.tier }, profile: 'worker', dsh_version: cfg.dshVersion,
      workspace_source: { kind: 'sync', workspace_id: ws, revision: b.revision }, ...(b.session_id ? { session_id: b.session_id } : {}),
      prompt: b.prompt, attachments: b.attachments ?? [], mandate_ref: b.mandate_ref, env_policy: 'strip_secrets',
      tokens: { gateway_key_ref: `orchestrator:${taskId}`, business_tokens: (b.business_scopes ?? []).map((s: string) => ({ scope: s, ttl_s: cfg.businessTokenTtlS })) },
      limits: b.limits ?? {}, data_class: b.data_class, created_at: new Date().toISOString()
    }
    const r = contracts.validate('task-spec', spec)
    if (!r.ok) { if (returnTo) await giveBack(a.user, ws, lease.lease_token, returnTo); throw new HttpError(400, 'invalid_request', `task-spec: ${r.errors.join('; ')}`) }
    let state
    try {
      state = await orch('POST', '/internal/v1/tasks', { spec, return_to: returnTo ?? null })
    } catch (e) {
      if (returnTo) await giveBack(a.user, ws, lease.lease_token, returnTo)
      throw e
    }
    await leftCheck(a.user, taskId)
    await audit(db, { origin: 'orchestrator', actor: a.user, action: 'task.create', resource: `task:${taskId}`, workspace_id: ws, reason: `revision ${b.revision}, tier ${b.tier}, data_class ${b.data_class}` })
    return reply.code(201).send(state)
  })
  /** A departure that committed while the task was being created scanned for the member's tasks before this one
   *  existed; one that commits after this check finds it. Either way no task of a departed member keeps running. */
  async function leftCheck(user: string, taskId: string) {
    if ((await db.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NOT NULL', [user])).rowCount) {
      await orch('POST', `/internal/v1/tasks/${taskId}/cancel`).catch(() => {})
      throw new HttpError(403, 'forbidden', 'the member left the organization')
    }
  }
  /** The Issue a device-dispatched project task may run for: the caller is its current assignee and a member of
   *  its project, the Issue has started (the start gate: no sandbox runs while it waits in 待确认) and is not
   *  settled, and the task's Ticket is the Issue's. */
  async function currentIssue(q: Queryable, user: string, issueId: string, ticketId: unknown) {
    const issue = (await q.query(`SELECT i.*, m.user_id AS member FROM issues i
      LEFT JOIN project_members m ON m.project_id = i.project_id AND m.user_id = i.assignee
      WHERE i.id = $1 FOR SHARE OF i`, [issueId])).rows[0]
    if (!issue) throw new HttpError(404, 'not_found', 'issue not found')
    if (issue.assignee !== user) throw new HttpError(403, 'forbidden', 'only the assignee may dispatch for this issue')
    if (['closed', 'completed'].includes(issue.state)) throw new HttpError(409, 'conflict', 'issue is settled')
    if (!['running', 'waiting', 'blocked', 'review'].includes(issue.state)) throw new HttpError(409, 'conflict', 'issue not started')
    if (!issue.member) throw new HttpError(403, 'forbidden', 'the assignee is not a member of the project')
    if (issue.ticket_id && issue.ticket_id !== ticketId) throw new HttpError(409, 'conflict', 'the issue is on another ticket')
    return issue
  }
  async function projectDispatch(a: Caller, b: any) {
    if (typeof b.issue_id !== 'string') throw new HttpError(400, 'invalid_request', 'issue_id must be an id')
    const found = await currentIssue(db, a.user, b.issue_id, b.ticket_id)
    if (typeof b.ticket_id !== 'string') throw new HttpError(400, 'invalid_request', 'a project task needs the ticket_id it works for')
    if (b.workspace_id !== found.project_id)
      throw new HttpError(400, 'invalid_request', 'a project task works in its project workspace: workspace_id must be the project id')
    if (b.lease_token) throw new HttpError(400, 'invalid_request', 'a project task takes no workspace lease')
    const taskId = id('task')
    // Under the Issue lock that project commands take: a withdrawal or reassignment either committed before (and the
    // Issue no longer matches) or finds this task recorded and ends it with the rest of the Issue's tasks.
    const { issue, spec } = await tx(db, async q => {
      await lockIssue(q, found.project_id, found.id)
      const issue = await currentIssue(q, a.user, b.issue_id, b.ticket_id)
      const dispatch = (await q.query(`SELECT 1 FROM bot_project_dispatches WHERE trigger_id = $1 AND project_id = $2
        AND issue_id = $3 AND generation = $4 AND org_user_id = $5 AND terminal_event_id IS NULL`,
      [issue.trigger_id, issue.project_id, issue.id, issue.generation, a.user])).rowCount
      if (!issue.trigger_id || !dispatch) throw new HttpError(409, 'conflict', 'the issue has no live dispatch to the caller')
      // The engine's id for this work is the Ticket's current assignment: repository access and file deliveries
      // match it, so the Ticket must be the one this dispatch created and its latest assignment is the task's.
      const ticket = await replicatedTicket(q, a.user, b.ticket_id)
      const assignment = ticket?.origin?.triggerId === issue.trigger_id && Array.isArray(ticket.assignments)
        ? ticket.assignments.at(-1)?.id : undefined
      if (typeof assignment !== 'string' || !assignment)
        throw new HttpError(409, 'conflict', 'the ticket is not the current assignment of this issue')
      const spec = {
        task_id: taskId, ticket_id: b.ticket_id, org_id: cfg.orgId, org_user_id: a.user, workspace_id: issue.project_id,
        project: { project_id: issue.project_id, issue_id: issue.id, generation: issue.generation,
          assignment_id: assignment, kind: issue.kind, ...(issue.repo ? { repo: issue.repo } : {}) },
        lease_token: '', executor: { kind: 'cloud', tier: b.tier }, profile: 'worker', dsh_version: cfg.dshVersion,
        // Revision 0: the orchestrator starts a project task from the project's current head.
        workspace_source: { kind: 'sync', workspace_id: issue.project_id, revision: 0 }, ...(b.session_id ? { session_id: b.session_id } : {}),
        prompt: b.prompt, attachments: b.attachments ?? [], mandate_ref: b.mandate_ref, env_policy: 'strip_secrets',
        tokens: { gateway_key_ref: `orchestrator:${taskId}`, business_tokens: (b.business_scopes ?? []).map((s: string) => ({ scope: s, ttl_s: cfg.businessTokenTtlS })) },
        limits: b.limits ?? {}, data_class: b.data_class, created_at: new Date().toISOString()
      }
      const r = contracts.validate('task-spec', spec)
      if (!r.ok) throw new HttpError(400, 'invalid_request', `task-spec: ${r.errors.join('; ')}`)
      await q.query(`INSERT INTO bot_device_project_tasks(task_id, org_user_id, trigger_id, project_id, issue_id, generation, ticket_id, assignment_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [taskId, a.user, issue.trigger_id, issue.project_id, issue.id, issue.generation, b.ticket_id, assignment])
      return { issue, spec }
    })
    let state
    try {
      state = await orch('POST', '/internal/v1/tasks', { spec, return_to: null })
    } catch (e) {
      // The task may exist even though the answer was lost: the cancel sweep ends it (or finds it never started).
      await db.query('UPDATE bot_device_project_tasks SET cancel_requested = true WHERE task_id = $1', [taskId])
      throw e
    }
    const ended = await tx(db, async q => {
      await lockIssue(q, issue.project_id, issue.id)
      // A cancel sweep that ran while the creation was slow may have taken the orchestrator's 404 as "never
      // started" and marked the record cancelled. The task exists now, so a requested cancel is due again.
      return (await q.query(`UPDATE bot_device_project_tasks SET launched = true,
          cancelled = cancelled AND NOT cancel_requested,
          cancel_retry_at = CASE WHEN cancel_requested THEN now() ELSE cancel_retry_at END
        WHERE task_id = $1 RETURNING cancel_requested`, [taskId])).rows[0].cancel_requested as boolean
    })
    if (ended) {
      await project.cancelPending(a.user).catch(() => {})
      throw new HttpError(409, 'conflict', 'the issue was withdrawn or reassigned while the task was created')
    }
    await leftCheck(a.user, taskId)
    await audit(db, { origin: 'orchestrator', actor: a.user, action: 'task.create', resource: `task:${taskId}`, workspace_id: issue.project_id,
      reason: `issue ${issue.id} generation ${issue.generation}, tier ${b.tier}, data_class ${b.data_class}` })
    return state
  }

  app.get('/v1/tasks/:id', async req => {
    const t = await ownTask(req, await deviceAuth(req))
    return orch('GET', `/internal/v1/tasks/${t.task_id}`)
  })
  app.get('/v1/tasks/:id/events', async req => {
    const t = await ownTask(req, await deviceAuth(req))
    const after = String((req.query as Record<string, string | undefined>).after ?? '0')
    if (!/^\d+$/.test(after)) throw new HttpError(400, 'invalid_request', 'after must be a non-negative integer')
    return orch('GET', `/internal/v1/tasks/${t.task_id}/events?after=${after}`)
  })
  app.post('/v1/tasks/:id/pause', async req => {
    const t = await ownTask(req, await deviceAuth(req))
    return orch('POST', `/internal/v1/tasks/${t.task_id}/pause`)
  })
  app.post('/v1/tasks/:id/resume', async req => {
    const a = await deviceAuth(req)
    const t = await ownTask(req, a)
    const b = body<TaskResume>(req, 'api#/$defs/task_resume')
    const project = t.spec.project
    if (project) {
      if (t.workspace_id !== project.project_id || t.spec.org_id !== cfg.orgId)
        throw new HttpError(404, 'not_found', 'task not found')
      return tx(db, async q => {
        // A project task dispatched from the member's device (POST /v1/tasks with issue_id) has no cloud
        // dispatch: it resumes while its Issue is still the caller's, started and on the task's Ticket.
        // A project task dispatched from the member's device (POST /v1/tasks with issue_id) has no cloud worker
        // launch: it resumes while nothing ended it and its Issue is still the caller's, started, on its dispatch.
        const device = (await q.query('SELECT * FROM bot_device_project_tasks WHERE task_id = $1 FOR SHARE', [t.task_id])).rows[0]
        let trigger: string
        if (device) {
          if (device.cancel_requested || device.org_user_id !== a.user) throw new HttpError(404, 'not_found', 'task not found')
          const current = (await q.query(`SELECT 1 FROM issues i
            JOIN project_members m ON m.project_id=i.project_id AND m.user_id=i.assignee
            JOIN users u ON u.org_user_id=i.assignee
            JOIN bot_project_dispatches d ON d.trigger_id=i.trigger_id AND d.project_id=i.project_id AND d.issue_id=i.id
              AND d.generation=i.generation AND d.org_user_id=i.assignee AND d.terminal_event_id IS NULL
            WHERE i.project_id=$1 AND i.id=$2 AND i.assignee=$3 AND i.generation=$4 AND i.kind=$5 AND i.trigger_id=$7
              AND i.state IN ('running','waiting','blocked','review') AND (i.ticket_id IS NULL OR i.ticket_id=$6)
              AND u.left_at IS NULL FOR SHARE OF i, m, u, d`,
          [project.project_id, project.issue_id, a.user, project.generation, project.kind, t.spec.ticket_id, device.trigger_id])).rowCount
          if (!current) throw new HttpError(404, 'not_found', 'task not found')
          trigger = device.trigger_id
        } else {
        // Keep the dispatch and membership valid while Go resumes the recorded run.
        const current = (await q.query(`SELECT i.trigger_id FROM issues i
          JOIN project_assignment_offers offer ON offer.issue_id=i.id AND offer.generation=i.generation
            AND offer.assignee=i.assignee AND offer.mode='cloud' AND offer.status IN ('accepted','running')
          JOIN project_members m ON m.project_id=i.project_id AND m.user_id=i.assignee
          JOIN users u ON u.org_user_id=m.user_id
          JOIN bot_change_heads h ON h.org_user_id=i.assignee
          JOIN bot_project_dispatches d ON d.trigger_id=i.trigger_id AND d.project_id=i.project_id
            AND d.issue_id=i.id AND d.generation=i.generation AND d.org_user_id=i.assignee AND d.ticket_id=i.ticket_id
          JOIN bot_project_tasks p ON p.trigger_id=d.trigger_id AND p.ticket_id=d.ticket_id AND p.org_user_id=d.org_user_id
          WHERE i.project_id=$1 AND i.id=$2 AND i.assignee=$3 AND i.generation=$4
            AND i.ticket_id=$5 AND i.kind=$6 AND i.state IN ('assigned','running','waiting','blocked','review')
            AND p.task_id=$7 AND p.assignment_id=$8 AND p.launched AND NOT p.cancel_requested AND NOT p.cancelled
            AND d.terminal_event_id IS NULL AND u.left_at IS NULL FOR SHARE OF i, m, u, d, p, h`,
        [project.project_id, project.issue_id, a.user, project.generation, t.spec.ticket_id, project.kind,
          t.task_id, project.assignment_id])).rows[0]
        if (!current) throw new HttpError(404, 'not_found', 'task not found')
        trigger = current.trigger_id
        }
        // The Ticket is still this dispatch's, and the task's assignment is still its latest one.
        const ticket = await replicatedTicket(q, a.user, t.spec.ticket_id!)
        if (ticket?.origin?.triggerId !== trigger ||
            !Array.isArray(ticket.assignments) || ticket.assignments.at(-1)?.id !== project.assignment_id)
          throw new HttpError(404, 'not_found', 'task not found')
        if (b.snapshot_id && b.snapshot_id !== t.snapshot_id) {
          const snapshot = await q.query('SELECT 1 FROM task_snapshots WHERE snapshot_id=$1 AND task_id=$2 AND org_user_id=$3',
            [b.snapshot_id, t.task_id, a.user])
          if (!snapshot.rowCount) throw new HttpError(404, 'not_found', 'snapshot not found for this task')
          throw new HttpError(409, 'snapshot_changed', 'this is no longer the current project task snapshot')
        }
        if (b.tier && b.tier !== t.spec.executor.tier)
          throw new HttpError(400, 'invalid_request', 'project tasks resume at their assigned tier')
        // The project endpoint chooses and authenticates the current snapshot under the run lock.
        return orch('POST', `/internal/v1/tasks/${encodeURIComponent(t.task_id)}/project/resume`, {
          project_id: project.project_id, issue_id: project.issue_id, assignment_id: project.assignment_id, expected_run: t.run,
        })
      })
    }
    // The lease must be with the device the task returns to (or nobody); the resume takes it from there.
    const back = t.return_to ?? { kind: 'device', id: a.device! }
    const lease = await handover(a.user, t.workspace_id, async () => {
      const current = await getLease(a.user, t.workspace_id)
      if (current?.state === 'held' && !(current.holder.kind === back.kind && current.holder.id === back.id))
        throw new HttpError(409, 'lease_conflict', 'the workspace lease is held elsewhere', { current })
      return takeFromDevice(a, t.workspace_id, t.task_id, `resume ${t.task_id}`)
    })
    try {
      return await orch('POST', `/internal/v1/tasks/${t.task_id}/resume`, { ...(b.snapshot_id ? { snapshot_id: b.snapshot_id } : {}), ...(b.tier ? { tier: b.tier } : {}), lease_token: lease.lease_token })
    } catch (e) {
      await giveBack(a.user, t.workspace_id, lease.lease_token, back)
      throw e
    }
  })
  app.post('/v1/tasks/:id/cancel', async req => {
    const t = await ownTask(req, await deviceAuth(req))
    return orch('POST', `/internal/v1/tasks/${t.task_id}/cancel`)
  })
  // Approvals and answers go to the runner in the sandbox as one JSON line on its stdin.
  app.post('/v1/tasks/:id/approve', async req => {
    const t = await ownTask(req, await deviceAuth(req))
    const b = body(req, 'api#/$defs/task_approve')
    await orch('POST', `/internal/v1/tasks/${t.task_id}/input`, { type: 'approval', approval_id: b.approval_id, decision: b.decision, ...(b.note ? { note: b.note } : {}) })
    return orch('GET', `/internal/v1/tasks/${t.task_id}`)
  })
  app.post('/v1/tasks/:id/answer', async req => {
    const t = await ownTask(req, await deviceAuth(req))
    const b = body(req, 'api#/$defs/task_answer')
    await orch('POST', `/internal/v1/tasks/${t.task_id}/input`, { type: 'answer', question_id: b.question_id, answer: b.answer })
    return orch('GET', `/internal/v1/tasks/${t.task_id}`)
  })
  app.get('/v1/snapshots/:id', async req => {
    const a = await deviceAuth(req)
    const snapId = params(req).id
    const r = ID_RE.test(snapId) ? await db.query('SELECT org_user_id FROM task_snapshots WHERE snapshot_id = $1', [snapId]) : { rows: [] }
    if (r.rows[0]?.org_user_id !== a.user) throw new HttpError(404, 'not_found', 'snapshot not found')
    return orch('GET', `/internal/v1/snapshots/${snapId}`)
  })

  /** A sandbox (or org-tools) calling with an orchestrator business token whose scope starts with scopePrefix. */
  async function bizAuth(req: FastifyRequest, scopePrefix: string) {
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const c = bizKey ? bizClaims(bizKey, bearer) : null
    if (!c || c.org_id !== cfg.orgId || !ID_RE.test(c.sub ?? '')) throw new HttpError(401, 'unauthorized', 'missing, invalid or expired business token')
    if (!c.scope?.startsWith(scopePrefix)) throw new HttpError(403, 'forbidden', `business token scope ${c.scope} does not cover ${scopePrefix}`)
    await stillMember(c.sub)
    return { user: c.sub, scope: c.scope }
  }
  // Set by main once the daily host runs: it hands the cloud engine's changes over before the bot leaves the cloud.
  const hooks: { beforeCloudLeaves?: (user: string) => Promise<void> } = {}
  const bot = registerBot(app, {
    cfg, db, events, HttpError, body, deviceAuth, bizAuth, syncAs,
    beforeCloudLeaves: user => hooks.beforeCloudLeaves?.(user) ?? Promise.resolve(),
    syncAsDevice: (a, method, path, b) => upstream(cfg.syncUrl, method, path, { bearer: a.bearer, body: b }),
    // The bot moved to a device: end the cloud daily runner (best effort; the engine also stops getting triggers).
    onCloudLeft: user => { orch('DELETE', `/internal/v1/daily/${encodeURIComponent(user)}`).catch(e => app.log.warn(`stop daily runner of ${user}: ${(e as Error).message}`)) }
  })

  const project = registerProject(app, { cfg, db, bot, orch, syncAs, body, serviceAuth, deviceAuth, validateTask: spec => contracts.validate('task-spec', spec) })

  // ---------- watchdog (internal: service token) ----------
  // The watchdog paused one of the user's cloud tasks (task_id), or found one of their bot's tickets going nowhere
  // (ticket_id without task_id: nothing was stopped). Their Router hears it as a `watchdog` Trigger, and the person is
  // told directly (client, and WeCom as a push): it must not depend on a model turn to be noticed.
  app.post('/internal/v1/bot/watchdog', async (req, reply) => {
    serviceAuth(req)
    const b = (req.body ?? {}) as Record<string, any>
    const task = typeof b.task_id === 'string' && b.task_id !== ''
    for (const k of ['org_user_id', 'rule', 'detail', ...(task ? ['task_id'] : ['ticket_id', 'spell'])]) if (typeof b[k] !== 'string' || !b[k]) throw new HttpError(400, 'invalid_request', `${k} is required`)
    if (!ID_RE.test(b.org_user_id) || (task && !ID_RE.test(b.task_id))) throw new HttpError(400, 'invalid_request', 'org_user_id and task_id must be ids')
    const key = sha256(task ? `${b.task_id}|${b.run ?? 0}` : `ticket|${b.ticket_id}|${b.spell}`).slice(0, 32)
    const at = new Date().toISOString()
    const channel = { source: 'client', thread: 'main', address: {} }
    const trigger = {
      id: `trg_watchdog_${key}`, source: 'watchdog', threads: [{ source: 'watchdog', id: b.ticket_id ?? b.task_id }], actor: { source: 'watchdog', id: 'watchdog', name: 'watchdog' },
      human: false, at, channel,
      text: task ? `watchdog 暂停了云端任务 ${b.task_id}：${b.detail}。已经告诉用户；任务可以恢复或取消。`
        : `watchdog 发现事项 ${b.ticket_id} ${b.detail}。已经告诉用户，没有停下它的工作；看看它卡在哪里，需要的话问用户是否停下。`,
      meta: { ...(task ? { task_id: b.task_id } : {}), ...(b.ticket_id ? { ticket_id: b.ticket_id } : {}), rule: b.rule, detail: b.detail, ...(b.snapshot_id ? { snapshot_id: b.snapshot_id } : {}), notified: true }
    }
    const v = contracts.validate('trigger', trigger)
    if (!v.ok) throw new HttpError(400, 'invalid_request', `trigger: ${v.errors.join('; ')}`)
    const fresh = await tx(db, async c => {
      if (!(await bot.route(c, b.org_user_id, trigger))) return false
      await bot.fanOut(c, b.org_user_id, [task ? {
        id: `out_watchdog_${key}`, channel, kind: 'notice', at, text: `有一个云端任务看起来卡住了，已先暂停：${b.detail}。\n可以在 Alcove 里查看，再决定继续还是取消。`,
        actions: [{ id: 'open_task', kind: 'deeplink', label: '查看任务', url: `alcove://task/${b.task_id}` }]
      } : {
        id: `out_watchdog_${key}`, channel, kind: 'notice', at, text: `助手手上的一件事看起来没有进展：${b.detail}。\n它还在做，没有被停下；可以问问助手进展，或让它停下。`
      }])
      return true
    })
    return reply.code(202).send({ accepted: fresh ? 1 : 0 })
  })

  // ---------- WeCom: the channel; for a self-built app also its callback (the app's "接收消息" URL; signed and
  // encrypted by WeCom, no token). A smart bot needs no route: its messages come over the long connection.
  let wecom: WecomChannel | undefined
  if (cfg.wecom) {
    const ch = wecom = new WecomChannel({ cfg, db, log: m => app.log.info(m), onText: bot.wecomText, onAction: bot.wecomAction,
      onDeliver: bot.wecomDeliver,
      onGroupText: async m => { await bot.wecomGroupText(m, { perMin: cfg.wecom!.groupPerMin, botName: cfg.wecom!.botName }) } })
    bot.attachWecom(ch)
  }
  if (wecom?.mode === 'app') {
    const ch = wecom
    for (const type of ['text/xml', 'application/xml']) app.addContentTypeParser(type, { parseAs: 'string', bodyLimit: 1 << 20 }, (_req, payload, done) => done(null, payload))
    app.get('/v1/wecom/callback', async (req, reply) => {
      const echo = ch.verifyUrl(req.query as Record<string, string>)
      if (echo === null) throw new HttpError(401, 'unauthorized', 'bad callback signature')
      return reply.type('text/plain').send(echo)
    })
    app.post('/v1/wecom/callback', async (req, reply) => {
      if (typeof req.body !== 'string') throw new HttpError(400, 'invalid_request', 'the callback body is XML')
      // WeCom repeats a callback that is not answered within five seconds; handling is idempotent by message id.
      if (!(await ch.receive(req.query as Record<string, string>, req.body))) throw new HttpError(401, 'unauthorized', 'bad callback signature')
      return reply.type('text/plain').send('success')
    })
  }

  app.get('/v1/health', async () => { await db.query('SELECT 1'); return { status: 'ok', version: API_VERSION } })
  return { app, bot, orch, wecom, syncAs, projectAs, hooks, project }
}

/** Claims of an orchestrator business token (EdDSA JWT), or null when the signature or expiry does not check out. */
function bizClaims(key: KeyObject, tok: string): { sub: string; org_id: string; scope: string; task_id?: string } | null {
  const [h, b, s] = tok.split('.')
  if (!h || !b || !s) return null
  try {
    if (!verify(null, Buffer.from(`${h}.${b}`), key, Buffer.from(s, 'base64url'))) return null
    const c = JSON.parse(Buffer.from(b, 'base64url').toString())
    if (c.iss !== 'cloister-orchestrator' || typeof c.exp !== 'number' || c.exp * 1000 <= Date.now()) return null
    return c
  } catch { return null }
}
