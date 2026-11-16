// What happens to a member's cloud data when they leave or are removed (PRD F7; policy memory.on_leave).
//
// Access revokes the devices and leaves a job (leave_jobs). This worker carries it out, in this order, each step safe
// to repeat: stop what still runs for the member (their engine connection, daily runner and cloud tasks); when policy
// says export_then_destroy, write the export (leave_exports: the bot records as JSON, the bot workspace as a tar);
// then destroy: the member's rows in the bot host's tables, the copies of their bot's messages in the device event
// log, the bot workspace change stream in sync, and the bot workspace on the orchestrator. Organization workspaces stay: they belong to the organization, and the member's
// devices can no longer read their copies because the workspace key is not issued any more.
import pg from 'pg'
import { audit } from '@precinct/cloister-access/audit'
import { tx, type Db } from '@precinct/cloister-access/db'
import type { BotApi } from './bot.ts'
import type { Config } from './config.ts'
import type { DailyHost } from './daily.ts'

/**
 * Tables of the bot host that hold a member's bot state, all keyed by org_user_id. `bot_wecom_out` comes before the
 * WeCom prompts and answers, the order the sender takes those two locks in (wecom.ts), so cleanup and a send in
 * flight queue behind one another instead of waiting on each other.
 */
const BOT_TABLES = ['bot_local_task_updates', 'bot_local_tasks', 'bot_schedule_fired', 'bot_schedules', 'bot_daily_runners', 'bot_actions', 'bot_outbox', 'bot_turns',
  'bot_triggers', 'bot_cloud_leases', 'bot_instances', 'bot_wecom_out', 'bot_wecom_prompts', 'bot_wecom_answers']

export interface LeaveDeps {
  cfg: Config; db: Db; bot: BotApi; daily: DailyHost
  orch: (method: string, path: string, body?: unknown) => Promise<any>
  syncAs: (user: string, method: string, path: string, body?: unknown) => Promise<any>
  log?: (m: string) => void
}

export class LeaveWorker {
  private d: LeaveDeps
  private log: (m: string) => void
  private listener?: pg.Client
  private timer?: NodeJS.Timeout
  private running?: Promise<void>
  private again = false
  private stopped = false
  constructor(d: LeaveDeps) { this.d = d; this.log = d.log ?? (m => console.log(m)) }

  async start() {
    await this.listen()
    this.timer = setInterval(() => this.run(), 10000); this.timer.unref()
    this.run()
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    const l = this.listener; this.listener = undefined
    if (l) { l.removeAllListeners('end'); await l.end().catch(() => {}) }
    await this.running?.catch(() => {})
  }
  private async listen() {
    const client = new pg.Client({ connectionString: this.d.cfg.databaseUrl })
    const relisten = () => {
      if (this.stopped || this.listener !== client) return
      this.listener = undefined
      client.removeAllListeners('end'); client.end().catch(() => {})
      const retry = () => { if (!this.stopped) this.listen().catch(() => setTimeout(retry, 1000)) }
      retry()
    }
    client.on('error', relisten); client.on('end', relisten)
    client.on('notification', () => this.run())
    await client.connect()
    await client.query('LISTEN cloister_leave')
    this.listener = client
  }

  /** Works off the pending jobs; replicas share them through row locks. */
  run() {
    if (this.stopped) return
    if (this.running) { this.again = true; return }
    this.running = (async () => {
      do {
        this.again = false
        // eslint-disable-next-line no-await-in-loop
        while (!this.stopped && await this.one().catch(e => { this.log(`leave: ${(e as Error).message}`); return false })) { /* next */ }
      } while (this.again && !this.stopped)
    })().finally(() => { this.running = undefined })
  }
  private async one(): Promise<boolean> {
    const c = await this.d.db.connect()
    try {
      await c.query('BEGIN')
      const job = (await c.query(`SELECT * FROM leave_jobs WHERE state = 'pending' AND created_at <= now() - make_interval(secs => LEAST(attempts, 6) * 10)
        ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]
      if (!job) { await c.query('COMMIT'); return false }
      try {
        await this.carryOut(job)
        await c.query("UPDATE leave_jobs SET state = 'done', done_at = now(), last_error = NULL WHERE job_id = $1", [job.job_id])
      } catch (e) {
        this.log(`leave: ${job.org_user_id}: ${(e as Error).message}`)
        // created_at moves so the retry backs off, counted from now (not from when this transaction began, which a
        // step that timed out leaves far behind); the steps done so far are safe to repeat.
        await c.query('UPDATE leave_jobs SET attempts = attempts + 1, last_error = $2, created_at = clock_timestamp() WHERE job_id = $1', [job.job_id, (e as Error).message])
      }
      await c.query('COMMIT')
      return true
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
  }

  private async carryOut(job: { job_id: string; org_user_id: string; mode: string }) {
    const { db, cfg } = this.d
    const user = job.org_user_id
    const gone = (e: any) => { if (e?.status === 404 || e?.status === 409) return undefined; throw e }
    const path = encodeURIComponent(user)

    // ---------- stop ----------
    this.d.daily.kick(user)
    await this.d.orch('DELETE', `/internal/v1/daily/${path}`).catch(gone)
    if ((await db.query("SELECT to_regclass('tasks') AS t")).rows[0].t) {
      const tasks = (await db.query("SELECT task_id FROM tasks WHERE org_user_id = $1 AND state IN ('pending', 'running', 'paused')", [user])).rows
      for (const t of tasks) await this.d.orch('POST', `/internal/v1/tasks/${t.task_id}/cancel`).catch(gone)
    }

    // ---------- export ----------
    if (job.mode === 'export_then_destroy') {
      const rows = async (sql: string) => (await db.query(sql, [user])).rows
      const u = (await db.query('SELECT display_name, department, left_at FROM users WHERE org_user_id = $1', [user])).rows[0]
      const changes: unknown[] = []
      for (let after = 0; ;) {
        const page = await this.d.syncAs(user, 'GET', `/v1/sync/bot/changes?after=${after}&limit=500`)
        changes.push(...(page.changes ?? []))
        if (!page.changes?.length || page.last_seq === after) break
        after = page.last_seq
      }
      // The bot's main conversation, as the log that follows the bot holds it: each event as its JSON text. The log keeps
      // any event the engine had (NUL characters included); the export is jsonb, which takes no NUL, so an event goes
      // in as a string whose escapes stay escapes, and JSON.parse gives it back as it was.
      const conversation: string[] = []
      for (;;) {
        const page = await this.d.syncAs(user, 'GET', `/v1/sync/bot/log?offset=${conversation.length}&limit=1000`)
        conversation.push(...(page.events ?? []).map((event: unknown) => JSON.stringify(event)))
        if (!page.events?.length || conversation.length >= page.length) break
      }
      const out = {
        org_id: cfg.orgId, org_user_id: user, ...(u?.display_name ? { display_name: u.display_name } : {}), ...(u?.left_at ? { left_at: new Date(u.left_at).toISOString() } : {}),
        exported_at: new Date().toISOString(),
        bot: {
          triggers: (await rows('SELECT trigger FROM bot_triggers WHERE org_user_id = $1 ORDER BY seq')).map(r => r.trigger),
          outbox: (await rows('SELECT message FROM bot_outbox WHERE org_user_id = $1 ORDER BY created_at, message_id')).map(r => r.message),
          actions: await rows('SELECT message_id, action_id, kind, settled_at FROM bot_actions WHERE org_user_id = $1 ORDER BY settled_at'),
          schedules: (await rows('SELECT schedule FROM bot_schedules WHERE org_user_id = $1 ORDER BY schedule_id')).map(r => r.schedule),
          local_tasks: await rows('SELECT task_id, ticket_id, launch, state, workspace_id, cloud_task_id, answered_at FROM bot_local_tasks WHERE org_user_id = $1 ORDER BY task_id')
        },
        bot_workspace_changes: changes, bot_conversation: conversation
      }
      // The bot workspace on the orchestrator (engine SQLite, dsh home), when a cloud runner ever ran for the member.
      const r = await fetch(`${cfg.orchestratorUrl}/internal/v1/daily/${path}/export`, { headers: { authorization: `Bearer ${cfg.serviceToken}` }, signal: AbortSignal.timeout(120_000) })
      if (r.status !== 200 && r.status !== 404) throw new Error(`export bot workspace: HTTP ${r.status}`)
      const workspace = r.status === 200 ? Buffer.from(await r.arrayBuffer()) : null
      await tx(db, async q => {
        // A job repeated after a later step failed finds the records gone: the first export stands.
        const kept = await q.query('SELECT 1 FROM leave_exports WHERE org_user_id = $1 AND job_id = $2', [user, job.job_id])
        if (kept.rowCount) return
        await q.query(`INSERT INTO leave_exports(org_user_id, job_id, export, workspace) VALUES ($1, $2, $3, $4)
          ON CONFLICT (org_user_id) DO UPDATE SET job_id = EXCLUDED.job_id, export = EXCLUDED.export, workspace = EXCLUDED.workspace, created_at = now()`, [user, job.job_id, out, workspace])
        await audit(q, { origin: 'bothost', actor: 'bothost', action: 'memory.export', resource: `user:${user}`, on_behalf_of: user,
          reason: `on leave: ${out.bot.triggers.length} trigger(s), ${out.bot.outbox.length} message(s), ${out.bot.schedules.length} schedule(s), ${changes.length} workspace change(s), ${conversation.length} conversation event(s)${workspace ? `, workspace ${workspace.length} bytes` : ''}` })
      })
    }

    // ---------- destroy ----------
    await tx(db, async q => {
      await this.d.bot.lockUser(q, user)
      let n = 0
      for (const t of BOT_TABLES) n += (await q.query(`DELETE FROM ${t} WHERE org_user_id = $1`, [user])).rowCount ?? 0
      // The device event log holds copies of what went to the member's devices (outbox messages, turns with their
      // triggers, task events, lease tokens). All of it goes; only the revocation and the wipe stay, for a device that
      // has not been online since to still be told.
      n += (await q.query(`DELETE FROM device_events WHERE device_id IN (SELECT device_id FROM devices WHERE org_user_id = $1)
        AND COALESCE(event->>'type', '') NOT IN ('wipe', 'device.state')`, [user])).rowCount ?? 0
      if (n) await audit(q, { origin: 'bothost', actor: 'bothost', action: 'memory.destroy', resource: `user:${user}`, on_behalf_of: user, reason: `on leave (${job.mode}): ${n} bot record(s) removed` })
    })
    await this.d.syncAs(user, 'DELETE', '/v1/sync/bot')
    await this.d.orch('DELETE', `/internal/v1/daily/${path}?purge=1`).catch(gone)
    this.log(`leave: cloud data of ${user} ${job.mode === 'destroy' ? 'destroyed' : 'exported and destroyed'}`)
  }
}
