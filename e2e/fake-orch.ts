// A stand-in orchestrator for scenarios that run without containerd: it keeps tasks and their events in the
// orchestrator's own tables (same migrations) and serves the part of the internal API the watchdog and the bot host
// use (health, task state, events, pause). The scenario plays the runner: addTask() starts a task, emit() reports.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate } from '@precinct/cloister-access/db'

const here = dirname(fileURLToPath(import.meta.url))

export async function startFakeOrch(databaseUrl: string, port: number, serviceToken: string) {
  const db = connect(databaseUrl)
  await migrate(db, join(here, '../services/orchestrator/migrations'))
  const pauses: string[] = []
  /** Users the bot host asked a daily runner for (the stand-in starts none). */
  const dailyAsked: string[] = []
  /** Daily runners the bot host stopped; purge is the request to delete the bot workspace too. */
  const dailyStopped: { user: string; purge: boolean }[] = []
  const cancelled: string[] = []
  /** Bot workspaces "on the orchestrator's disk" (gzipped tar bytes), for the export on leave. */
  const workspaces = new Map<string, Buffer>()
  const now = () => new Date().toISOString()
  async function append(taskId: string, e: Record<string, unknown>) {
    const t = (await db.query("SELECT spec->>'ticket_id' AS ticket_id FROM tasks WHERE task_id = $1", [taskId])).rows[0]
    const r = await db.query('UPDATE tasks SET last_event_seq = last_event_seq + 1, updated_at = now() WHERE task_id = $1 RETURNING last_event_seq', [taskId])
    const ev = { task_id: taskId, ...(t?.ticket_id ? { ticket_id: t.ticket_id } : {}), seq: r.rows[0].last_event_seq, ts: now(), summary: e.type, ...e }
    await db.query('INSERT INTO task_events(task_id, seq, event) VALUES ($1, $2, $3)', [taskId, ev.seq, ev])
    await db.query("SELECT pg_notify('cloister_task_events', $1)", [taskId])
    return ev
  }
  const view = async (taskId: string) => {
    const t = (await db.query('SELECT task_id, org_user_id, workspace_id, state, session_id, run, snapshot_id, last_event_seq FROM tasks WHERE task_id = $1', [taskId])).rows[0]
    return t && { task_id: t.task_id, org_user_id: t.org_user_id, workspace_id: t.workspace_id, state: t.state, session_id: t.session_id, run: t.run, ...(t.snapshot_id ? { snapshot_id: t.snapshot_id } : {}), last_event_seq: t.last_event_seq }
  }

  const token = Buffer.from(serviceToken)
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    try {
      if (u.pathname === '/internal/v1/health') return json(200, { status: 'ok' })
      const bearer = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /, ''))
      if (bearer.length !== token.length || !timingSafeEqual(bearer, token)) return json(401, { error: 'unauthorized', message: 'service token required' })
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
      const m = /^\/internal\/v1\/tasks\/([^/]+)(\/events|\/pause)?$/.exec(u.pathname)
      if (!m) return json(404, { error: 'not_found', message: 'not served by the stand-in orchestrator' })
      const t = await view(m[1])
      if (!t) return json(404, { error: 'not_found', message: 'task not found' })
      if (!m[2] && req.method === 'GET') return json(200, t)
      if (m[2] === '/events' && req.method === 'GET') return json(200, (await db.query('SELECT event FROM task_events WHERE task_id = $1 ORDER BY seq', [m[1]])).rows.map(r => r.event))
      if (m[2] === '/pause' && req.method === 'POST') {
        if (t.state !== 'running') return json(409, { error: 'invalid_state', message: `task is ${t.state}` })
        const snapshotId = `snap_${randomBytes(8).toString('hex')}`
        const snap = { snapshot_id: snapshotId, task_id: t.task_id, workspace_id: t.workspace_id, session_id: t.session_id, created_at: now() }
        await db.query("UPDATE tasks SET state = 'paused', snapshot_id = $2 WHERE task_id = $1", [t.task_id, snapshotId])
        await db.query('INSERT INTO task_snapshots(snapshot_id, task_id, org_user_id, snapshot) VALUES ($1, $2, $3, $4)', [snapshotId, t.task_id, t.org_user_id, snap])
        await append(t.task_id, { type: 'paused', snapshot_id: snapshotId })
        pauses.push(t.task_id)
        return json(200, snap)
      }
      json(405, { error: 'invalid_request', message: 'method not allowed' })
    } catch (e) { json(500, { error: 'internal', message: String(e) }) }
  })
  await new Promise<void>(r => server.listen(port, '127.0.0.1', r))

  return {
    pauses, dailyAsked, dailyStopped, cancelled, workspaces,
    /** A running task of the user (run 1), with its started event. */
    async addTask(user: string, workspace: string, ticket?: string) {
      const taskId = `task_${randomBytes(10).toString('hex')}`
      const spec = { task_id: taskId, ...(ticket ? { ticket_id: ticket } : {}), org_user_id: user, workspace_id: workspace }
      await db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run) VALUES ($1, $2, $3, $4, 'running', $5, 1)", [taskId, user, workspace, spec, `sess_${taskId}`])
      await append(taskId, { type: 'started' })
      return taskId
    },
    /** What the runner in the sandbox would report. */
    emit: (taskId: string, e: Record<string, unknown>) => append(taskId, e),
    async finish(taskId: string) { await db.query("UPDATE tasks SET state = 'finished' WHERE task_id = $1", [taskId]); await append(taskId, { type: 'finished' }) },
    async close() { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await db.end() }
  }
}
