// A stand-in orchestrator for scenarios that run without containerd: it keeps tasks and their events in the
// orchestrator's own tables (same migrations) and serves the part of the internal API the watchdog and the bot host
// use (health, task state, events, pause, and creating a task from its spec). The scenario plays the runner:
// addTask() starts a task, emit() reports.
// With `forward` (a real orchestrator's URL) it stands in for the daily runners only, so that a scenario can run its
// own daily engine next to real task sandboxes: every other request goes to the real one, which owns the tables.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate, tx, type Queryable } from '@precinct/cloister-access/db'

const here = dirname(fileURLToPath(import.meta.url))

export async function startFakeOrch(databaseUrl: string, port: number, serviceToken: string, forward?: string) {
  const db = connect(databaseUrl)
  if (!forward) await migrate(db, join(here, '../services/orchestrator/migrations'))
  /** Faults for the next pause requests: refuse them (503) before doing anything, or make the pause and drop the answer. */
  const faults = { refusePauses: 0, loseAnswers: 0 }
  /** Pause requests received: the task, the run the caller expected (0: any) and the answer (0: the answer was lost). */
  const pauses: { task: string; expected_run: number; status: number }[] = []
  /** Users the bot host asked a daily runner for (the stand-in starts none). */
  const dailyAsked: string[] = []
  /** Daily runners the bot host stopped; purge is the request to delete the bot workspace too. */
  const dailyStopped: { user: string; purge: boolean }[] = []
  const cancelled: string[] = []
  /** Tasks created through the API (POST /internal/v1/tasks). */
  const created: string[] = []
  /** Messages the scenario's replacement worker received through the task API. */
  const inputs: { task: string; run: number; input_id: string; text: string }[] = []
  /** Bot workspaces "on the orchestrator's disk" (gzipped tar bytes), for the export on leave. */
  const workspaces = new Map<string, Buffer>()
  const now = () => new Date().toISOString()
  /** Appends an event; the seq comes from the task row, whose lock also orders events against a pause. */
  async function append(q: Queryable, taskId: string, e: Record<string, unknown>) {
    const r = await q.query("UPDATE tasks SET last_event_seq = last_event_seq + 1, updated_at = now() WHERE task_id = $1 RETURNING last_event_seq, spec->>'ticket_id' AS ticket_id", [taskId])
    const ev = { task_id: taskId, ...(r.rows[0].ticket_id ? { ticket_id: r.rows[0].ticket_id } : {}), seq: r.rows[0].last_event_seq, ts: now(), summary: e.type, ...e }
    await q.query('INSERT INTO task_events(task_id, seq, event) VALUES ($1, $2, $3)', [taskId, ev.seq, ev])
    await q.query("SELECT pg_notify('cloister_task_events', $1)", [taskId])
    return ev
  }
  const view = async (taskId: string) => {
    const t = (await db.query('SELECT task_id, org_user_id, workspace_id, state, session_id, run, snapshot_id, last_event_seq FROM tasks WHERE task_id = $1', [taskId])).rows[0]
    return t && { task_id: t.task_id, org_user_id: t.org_user_id, workspace_id: t.workspace_id, state: t.state, session_id: t.session_id, run: t.run, ...(t.snapshot_id ? { snapshot_id: t.snapshot_id } : {}), last_event_seq: t.last_event_seq }
  }

  async function readJson(req: IncomingMessage) {
    let raw = ''
    for await (const chunk of req) raw += chunk
    return JSON.parse(raw)
  }

  const token = Buffer.from(serviceToken)
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    try {
      if (u.pathname === '/internal/v1/health') return json(200, { status: 'ok' })
      const bearer = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /, ''))
      if (bearer.length !== token.length || !timingSafeEqual(bearer, token)) return json(401, { error: 'unauthorized', message: 'service token required' })
      if (forward && !u.pathname.startsWith('/internal/v1/daily/')) {
        const chunks: Buffer[] = []
        for await (const ch of req) chunks.push(ch as Buffer)
        const r = await fetch(forward + (req.url ?? '/'), { method: req.method, headers: { authorization: String(req.headers.authorization ?? ''), 'content-type': 'application/json' },
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })
        res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' })
        return res.end(Buffer.from(await r.arrayBuffer()))
      }
      if (u.pathname === '/internal/v1/tasks' && req.method === 'POST') {
        // A dispatch: the task runs at once (run 1) and reports started; the scenario plays the rest.
        let raw = ''; for await (const ch of req) raw += ch
        const { spec } = JSON.parse(raw)
        await db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run) VALUES ($1, $2, $3, $4, 'running', $5, 1)",
          [spec.task_id, spec.org_user_id, spec.workspace_id, spec, spec.session_id ?? `sess_${spec.task_id}`])
        await append(db, spec.task_id, { type: 'started' })
        created.push(spec.task_id)
        return json(201, { ...(await view(spec.task_id)), tier: spec.executor?.tier })
      }
      const dm = /^\/internal\/v1\/daily\/([^/]+)$/.exec(u.pathname)
      if (dm && req.method === 'POST') { dailyAsked.push(decodeURIComponent(dm[1])); return json(200, { runner_id: `dr_${randomBytes(4).toString('hex')}`, started: true }) }
      if (dm && req.method === 'DELETE') { dailyStopped.push({ user: decodeURIComponent(dm[1]), purge: u.searchParams.get('purge') === '1' }); res.writeHead(204); return res.end() }
      const em = /^\/internal\/v1\/daily\/([^/]+)\/export$/.exec(u.pathname)
      if (em && req.method === 'GET') {
        const ws = workspaces.get(decodeURIComponent(em[1]))
        if (!ws) return json(404, { error: 'not_found', message: 'no bot workspace' })
        res.writeHead(200, { 'content-type': 'application/gzip' }); return res.end(ws)
      }
      const cm = /^\/internal\/v1\/tasks\/([^/]+)\/cancel$/.exec(u.pathname)
      if (cm && req.method === 'POST') {
        const r = await db.query("UPDATE tasks SET state = 'cancelled' WHERE task_id = $1 AND state IN ('pending', 'running', 'paused') RETURNING task_id", [cm[1]])
        if (!r.rowCount) return json(409, { error: 'invalid_state', message: 'task is not running' })
        cancelled.push(cm[1])
        return json(200, await view(cm[1]))
      }
      const project = /^\/internal\/v1\/tasks\/([^/]+)\/project\/(propose|rebase)$/.exec(u.pathname)
      if (project && req.method === 'POST') {
        const [ , id, op ] = project
        const command = await readJson(req)
        const out = await tx(db, async q => {
          const task = (await q.query('SELECT * FROM tasks WHERE task_id = $1 FOR UPDATE', [id])).rows[0]
          const context = task?.spec?.project
          if (context?.kind !== 'file' || command.project_id !== context.project_id ||
              command.issue_id !== context.issue_id || command.assignment_id !== context.assignment_id) {
            return { status: 404, body: { error: 'not_found', message: 'project task does not match checkpoint' } }
          }
          const active = ['running', 'finished', 'paused'].includes(task.state)
          const scoped = { ticket_id: task.spec.ticket_id, project: context }
          if (op === 'rebase' && active && task.run === command.expected_run + 1 && task.project_rebase_from === command.expected_run) {
            return { status: 200, body: { ...scoped, run: task.run, base_revision: task.base_revision } }
          }
          if (task.run !== command.expected_run || !active) {
            return { status: 409, body: { error: 'run_changed', message: 'project task is no longer in the expected run' } }
          }
          if (op === 'propose') {
            // The harness uploads bytes and the manifest through real Sync when its Worker reaches this checkpoint.
            const proposal = (await q.query(`SELECT proposal_id, project_id, workspace_id, issue_id, task_id,
                assignment_id, run, round, parent, state, revision FROM project_revision_proposals
              WHERE project_id = $1 AND issue_id = $2 AND assignment_id = $3 AND task_id = $4 AND run = $5 AND round = $6`,
            [context.project_id, context.issue_id, context.assignment_id, id, task.run, command.round])).rows[0]
            return proposal
              ? { status: 200, body: proposal }
              : { status: 409, body: { error: 'proposal_not_ready', message: 'waiting for the stand-in Worker checkpoint' } }
          }
          const base = Number((await q.query(`SELECT coalesce(max(revision), 0) AS revision FROM revisions
            WHERE org_user_id = $1 AND workspace_id = $2`, ['project:' + context.project_id, task.workspace_id])).rows[0].revision)
          const run = task.run + 1
          await q.query(`UPDATE tasks SET base_revision = $2, run = $3, project_rebase_from = $4,
            state = 'running', snapshot_id = NULL, project_archive = NULL,
            spec = jsonb_set(spec, '{workspace_source,revision}', to_jsonb($2::integer)) WHERE task_id = $1`, [id, base, run, task.run])
          await append(q, id, { type: 'resumed', summary: 'project task rebased' })
          return { status: 200, body: { ...scoped, run, base_revision: base } }
        })
        if (op === 'rebase' && out.status === 200) return json(200, { ...(await view(id)), ...out.body })
        return json(out.status, out.body)
      }
      const m = /^\/internal\/v1\/tasks\/([^/]+)(\/events|\/pause|\/input)?$/.exec(u.pathname)
      if (!m) return json(404, { error: 'not_found', message: 'not served by the stand-in orchestrator' })
      const t = await view(m[1])
      if (!t) return json(404, { error: 'not_found', message: 'task not found' })
      if (!m[2] && req.method === 'GET') return json(200, t)
      if (m[2] === '/events' && req.method === 'GET') return json(200, (await db.query('SELECT event FROM task_events WHERE task_id = $1 ORDER BY seq', [m[1]])).rows.map(r => r.event))
      if (m[2] === '/input' && req.method === 'POST') {
        if (t.state !== 'running') return json(409, { error: 'invalid_state', message: 'task is not running' })
        const msg = await readJson(req)
        if (msg.type !== 'message' || typeof msg.input_id !== 'string' || typeof msg.text !== 'string')
          return json(400, { error: 'invalid_request', message: 'expected a task message with input_id and text' })
        inputs.push({ task: t.task_id, run: t.run, input_id: msg.input_id, text: msg.text })
        res.writeHead(204)
        return res.end()
      }
      if (m[2] === '/pause' && req.method === 'POST') {
        let raw = ''; for await (const ch of req) raw += ch
        const expectedRun = raw ? Number(JSON.parse(raw).expected_run ?? 0) : 0
        if (faults.refusePauses > 0) { faults.refusePauses--; pauses.push({ task: t.task_id, expected_run: expectedRun, status: 503 }); return json(503, { error: 'unavailable', message: 'orchestrator is restarting' }) }
        // State, snapshot and the paused event change together, as a reader of the real orchestrator sees them.
        const out = await tx(db, async c => {
          const cur = (await c.query('SELECT state, run FROM tasks WHERE task_id = $1 FOR UPDATE', [t.task_id])).rows[0]
          if (expectedRun && cur.run !== expectedRun) return { status: 409, body: { error: 'run_changed', message: `task is in run ${cur.run}, not ${expectedRun}` } }
          if (cur.state !== 'running') return { status: 409, body: { error: 'invalid_state', message: `task is ${cur.state}` } }
          const snapshotId = `snap_${randomBytes(8).toString('hex')}`
          const snap = { snapshot_id: snapshotId, task_id: t.task_id, workspace_id: t.workspace_id, session_id: t.session_id, created_at: now() }
          await c.query("UPDATE tasks SET state = 'paused', snapshot_id = $2 WHERE task_id = $1", [t.task_id, snapshotId])
          await c.query('INSERT INTO task_snapshots(snapshot_id, task_id, org_user_id, snapshot) VALUES ($1, $2, $3, $4)', [snapshotId, t.task_id, t.org_user_id, snap])
          await append(c, t.task_id, { type: 'paused', snapshot_id: snapshotId })
          return { status: 200, body: snap }
        })
        // The pause was made but its answer never reaches the caller.
        if (out.status === 200 && faults.loseAnswers > 0) { faults.loseAnswers--; pauses.push({ task: t.task_id, expected_run: expectedRun, status: 0 }); return req.socket.destroy() }
        pauses.push({ task: t.task_id, expected_run: expectedRun, status: out.status })
        return json(out.status, out.body)
      }
      json(405, { error: 'invalid_request', message: 'method not allowed' })
    } catch (e) { json(500, { error: 'internal', message: String(e) }) }
  })
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r))

  return {
    pauses, faults, dailyAsked, dailyStopped, cancelled, created, inputs, workspaces,
    /** A running task of the user (run 1), with its started event. */
    async addTask(user: string, workspace: string, ticket?: string) {
      const taskId = `task_${randomBytes(10).toString('hex')}`
      const spec = { task_id: taskId, ...(ticket ? { ticket_id: ticket } : {}), org_user_id: user, workspace_id: workspace }
      await db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run) VALUES ($1, $2, $3, $4, 'running', $5, 1)", [taskId, user, workspace, spec, `sess_${taskId}`])
      await append(db, taskId, { type: 'started' })
      return taskId
    },
    /** What the runner in the sandbox would report; nothing once the run is over (a stopped sandbox reports nothing). */
    emit: (taskId: string, e: Record<string, unknown>) => tx(db, async c => {
      const cur = (await c.query('SELECT state FROM tasks WHERE task_id = $1 FOR UPDATE', [taskId])).rows[0]
      return cur?.state === 'running' ? append(c, taskId, e) : undefined
    }),
    /** The user resumes a paused task: a new run. */
    resume: (taskId: string) => tx(db, async c => {
      await c.query("UPDATE tasks SET state = 'running', run = run + 1 WHERE task_id = $1 AND state = 'paused'", [taskId])
      await append(c, taskId, { type: 'resumed' })
    }),
    finish: (taskId: string) => tx(db, async c => { await c.query("UPDATE tasks SET state = 'finished' WHERE task_id = $1", [taskId]); await append(c, taskId, { type: 'finished' }) }),
    async close() { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await db.end() }
  }
}
