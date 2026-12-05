// Pushes task events to the user's devices as task.event on the access event stream.
//
// The orchestrator notifies cloister_task_events (payload: task id) when it commits an event. A notification is
// only a hint: for each one the pusher sends everything after the task's cursor (task_event_push) and moves the
// cursor in the same transaction as the device_events rows, so an event is pushed once, in order, and nothing is
// lost while the pusher is down (start and reconnect rescan every task that is behind).
import pg from 'pg'
import { tx, type Db } from '@precinct/cloister-access/db'
import type { EventHub } from '@precinct/cloister-access/events'
import { relayCloud } from './cloudtask.ts'
import { queueProjectUpdates } from './project.ts'

const RECONNECT_MS = 1000
const PAGE = 500
/** A push that failed (e.g. a dropped pool connection) is retried by this periodic rescan; cursors make it idempotent. */
const RESCAN_MS = 30000

export class TaskEventPusher {
  private listener?: pg.Client
  private stopped = false
  private queue: Promise<void> = Promise.resolve()
  private timer?: NodeJS.Timeout
  private db: Db
  private url: string
  private events: EventHub
  constructor(db: Db, url: string, events: EventHub) { this.db = db; this.url = url; this.events = events }

  async start() {
    this.stopped = false
    await this.listen()
    this.enqueue(() => this.rescan())
    this.timer = setInterval(() => this.enqueue(() => this.rescan()), RESCAN_MS)
    this.timer.unref()
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    const l = this.listener; this.listener = undefined
    if (l) { l.removeAllListeners('end'); await l.end().catch(() => {}) }
    await this.queue
  }
  /** Resolves once everything queued so far has been pushed (tests). */
  idle() { return this.queue }

  private async listen() {
    const client = new pg.Client({ connectionString: this.url })
    client.on('error', err => { console.error('task event listener connection error:', err.message); void this.relisten(client) })
    client.on('end', () => { void this.relisten(client) })
    client.on('notification', msg => { const id = msg.payload ?? ''; this.enqueue(() => this.push(id)) })
    await client.connect()
    await client.query('LISTEN cloister_task_events')
    this.listener = client
  }
  private async relisten(dead: pg.Client) {
    if (this.stopped || this.listener !== dead) return
    this.listener = undefined
    dead.removeAllListeners('end'); dead.end().catch(() => {})
    while (!this.stopped) {
      try { await this.listen(); break } catch (e) {
        console.error('task event listener reconnect failed:', (e as Error).message)
        await new Promise(r => setTimeout(r, RECONNECT_MS))
      }
    }
    if (!this.stopped) this.enqueue(() => this.rescan())
  }
  private enqueue(fn: () => Promise<void>) {
    this.queue = this.queue.then(fn).catch(e => console.error('task event push failed:', (e as Error).message))
  }

  /** Every task whose events are ahead of its cursor. The tasks table belongs to the orchestrator. */
  private async rescan() {
    if (!(await this.db.query("SELECT to_regclass('tasks') AS t")).rows[0].t) return
    const r = await this.db.query(`SELECT t.task_id FROM tasks t LEFT JOIN task_event_push p ON p.task_id = t.task_id
      WHERE t.last_event_seq > COALESCE(p.pushed_seq, 0)`)
    for (const row of r.rows) await this.push(row.task_id)
  }

  async push(taskId: string) {
    for (;;) {
      const more = await tx(this.db, async c => {
        await c.query('INSERT INTO task_event_push(task_id) VALUES ($1) ON CONFLICT DO NOTHING', [taskId])
        const cur = (await c.query('SELECT pushed_seq FROM task_event_push WHERE task_id = $1 FOR UPDATE', [taskId])).rows[0].pushed_seq as number
        const task = (await c.query('SELECT org_user_id FROM tasks WHERE task_id = $1', [taskId])).rows[0]
        if (!task) return false
        const evs = (await c.query('SELECT seq, event FROM task_events WHERE task_id = $1 AND seq > $2 ORDER BY seq LIMIT $3', [taskId, cur, PAGE])).rows
        if (!evs.length) return false
        const devs = (await c.query("SELECT device_id FROM devices WHERE org_user_id = $1 AND state = 'approved' ORDER BY device_id", [task.org_user_id])).rows
        await this.events.publishMany(evs.flatMap(e => devs.map(d => ({ deviceId: d.device_id as string, ev: { type: 'task.event', event: e.event } }))), c)
        // A task the user dispatched for one of the bot's local task cards also reports to the engine (cloudtask.ts).
        const link = (await c.query('SELECT task_id FROM bot_local_tasks WHERE org_user_id = $1 AND cloud_task_id = $2', [task.org_user_id, taskId])).rows[0]
        const events = evs.map(e => e.event)
        if (link) await relayCloud(c, task.org_user_id, link.task_id, events)
        await queueProjectUpdates(c, taskId, events)
        await c.query('UPDATE task_event_push SET pushed_seq = $2 WHERE task_id = $1', [taskId, evs[evs.length - 1].seq])
        return evs.length === PAGE
      })
      if (!more) return
    }
  }
}
