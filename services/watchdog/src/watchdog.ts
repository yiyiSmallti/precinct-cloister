// Watchdog (SPEC 3.5; architecture 5.2): an independent process that never runs a model.
//
// Tasks: every tick it looks at the events of each running cloud task since its current run started.
//   repeat — the last repeatN events are progress with the same tool call (event.tool name + args_hash), or, when the
//            runner reports no tool, the same summary: the task is going in circles.
//   stall  — nothing for stallS while the task is not waiting for a person (waiting, approval_request, question, blocked).
// A finding is claimed once per task run (watchdog_actions; replicas and later ticks see the claim), then the task is
// paused through the orchestrator (snapshot, lease back to the device), audited, and the owner's bot host is told:
// it routes a `watchdog` Trigger to the owner's Router and sends the owner a notice. Each step is retried until done.
//
// Health: probes the configured services, keeps the latest result per target in watchdog_health (the console's health
// panel) and audits a target going down or coming back.
import { audit } from '@precinct/cloister-access/audit'
import type { Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'

const WAITING = new Set(['waiting', 'approval_request', 'question', 'blocked'])
const RUN_START = new Set(['started', 'resumed'])

export interface Finding { rule: 'repeat' | 'stall'; detail: string }

/** What the events of a run say, newest first (already cut at the run's started / resumed event). */
export function judge(events: any[], repeatN: number, stallS: number, runStartedAt: number, now = Date.now()): Finding | undefined {
  const head = events.slice(0, repeatN)
  const key = (e: any) => e.tool?.name ? `tool ${e.tool.name}#${e.tool.args_hash ?? ''}` : `summary ${e.summary}`
  if (head.length === repeatN && head.every(e => e.type === 'progress' && key(e) === key(head[0]))) {
    const t = head[0].tool?.name
    return { rule: 'repeat', detail: t ? `连续 ${repeatN} 次用同样的参数调用工具 ${t}` : `连续 ${repeatN} 次报告同样的进展：${String(head[0].summary).slice(0, 80)}` }
  }
  const last = events[0]
  const lastAt = last ? new Date(last.ts).getTime() : runStartedAt
  if (!(last && WAITING.has(last.type)) && now - lastAt >= stallS * 1000) return { rule: 'stall', detail: `已经 ${Math.round((now - lastAt) / 60000) || 1} 分钟没有任何进展` }
  return undefined
}

export class Watchdog {
  private cfg: Config
  private db: Db
  private log: (m: string) => void
  private timers: NodeJS.Timeout[] = []
  private busy = new Set<string>()
  private fails = new Map<string, number>()
  constructor(cfg: Config, db: Db, log: (m: string) => void = m => console.log(m)) { this.cfg = cfg; this.db = db; this.log = log }

  start() {
    const every = (name: string, ms: number, fn: () => Promise<void>) => {
      const run = () => {
        if (this.busy.has(name)) return
        this.busy.add(name)
        fn().catch(e => this.log(`watchdog: ${name}: ${(e as Error).message}`)).finally(() => this.busy.delete(name))
      }
      this.timers.push(setInterval(run, ms)); run()
    }
    every('tasks', this.cfg.tickMs, () => this.tasks())
    every('health', this.cfg.healthMs, () => this.health())
  }
  stop() { for (const t of this.timers) clearInterval(t) }

  private async call(base: string, method: string, path: string, body?: unknown) {
    const r = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${this.cfg.serviceToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000)
    })
    const text = await r.text()
    let json: any; try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
    return { status: r.status, json }
  }

  // ---------- tasks ----------
  async tasks() {
    const { db, cfg } = this
    const running = (await db.query("SELECT task_id, org_user_id, run, updated_at FROM tasks WHERE state = 'running'")).rows
    for (const t of running) {
      const rows = (await db.query('SELECT event FROM task_events WHERE task_id = $1 ORDER BY seq DESC LIMIT $2', [t.task_id, Math.max(cfg.repeatN, 1) + 1])).rows.map(r => r.event)
      const cut = rows.findIndex(e => RUN_START.has(e.type))
      const startedAt = cut >= 0 ? new Date(rows[cut].ts).getTime() : new Date(t.updated_at).getTime()
      const f = judge(cut >= 0 ? rows.slice(0, cut) : rows, cfg.repeatN, cfg.stallS, startedAt)
      if (!f) continue
      await db.query(`INSERT INTO watchdog_actions(task_id, run, org_user_id, rule, detail, state) VALUES ($1, $2, $3, $4, $5, 'claimed') ON CONFLICT DO NOTHING`,
        [t.task_id, t.run, t.org_user_id, f.rule, f.detail])
    }
    // Open actions, this tick's and earlier ones a step of which failed. FOR UPDATE SKIP LOCKED: one replica per action.
    for (;;) {
      const c = await db.connect()
      try {
        await c.query('BEGIN')
        const a = (await c.query(`SELECT * FROM watchdog_actions WHERE state IN ('claimed', 'paused') AND updated_at <= now() - make_interval(secs => LEAST(attempts, 6) * 5)
          ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]
        if (!a) { await c.query('COMMIT'); break }
        try {
          const next = a.state === 'claimed' ? await this.pause(a) : a
          if (next.state === 'paused') await this.tell(next)
          await c.query('UPDATE watchdog_actions SET state = $3, snapshot_id = $4, updated_at = now() WHERE task_id = $1 AND run = $2',
            [a.task_id, a.run, next.state === 'paused' ? 'done' : next.state, next.snapshot_id ?? null])
        } catch (e) {
          this.log(`watchdog: task ${a.task_id}: ${(e as Error).message}`)
          // Keep what was reached (a pause that succeeded is not repeated) and try the rest later.
          await c.query('UPDATE watchdog_actions SET state = $3, snapshot_id = $4, attempts = attempts + 1, updated_at = now() WHERE task_id = $1 AND run = $2',
            [a.task_id, a.run, (e as any).reached?.state ?? a.state, (e as any).reached?.snapshot_id ?? a.snapshot_id])
        }
        await c.query('COMMIT')
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
    }
  }
  /** Pauses the task. A run that is no longer running (it ended, or someone paused it) is skipped. */
  private async pause(a: any) {
    const r = await this.call(this.cfg.orchestratorUrl, 'POST', `/internal/v1/tasks/${encodeURIComponent(a.task_id)}/pause`)
    if (r.status === 404 || r.status === 409) return { ...a, state: 'skipped' }
    if (r.status >= 400) throw new Error(`pause: ${r.status} ${r.json?.message ?? ''}`)
    const snapshotId = r.json?.snapshot_id as string | undefined
    const t = (await this.db.query("SELECT workspace_id, spec->>'ticket_id' AS ticket_id FROM tasks WHERE task_id = $1", [a.task_id])).rows[0]
    await audit(this.db, {
      origin: 'watchdog', actor: 'watchdog', action: 'watchdog.pause', resource: `task:${a.task_id}`, on_behalf_of: a.org_user_id, task_id: a.task_id,
      workspace_id: t?.workspace_id, reason: `${a.rule}: ${a.detail}`
    })
    this.log(`watchdog: paused ${a.task_id} (run ${a.run}) of ${a.org_user_id}: ${a.rule}: ${a.detail}`)
    return { ...a, state: 'paused', snapshot_id: snapshotId, ticket_id: t?.ticket_id }
  }
  /** Tells the owner's bot host: a Trigger for the Router and a notice for the person. */
  private async tell(a: any) {
    const ticket = a.ticket_id ?? (await this.db.query("SELECT spec->>'ticket_id' AS ticket_id FROM tasks WHERE task_id = $1", [a.task_id])).rows[0]?.ticket_id
    const r = await this.call(this.cfg.bothostUrl, 'POST', '/internal/v1/bot/watchdog', {
      org_user_id: a.org_user_id, task_id: a.task_id, run: a.run, rule: a.rule, detail: a.detail,
      ...(ticket ? { ticket_id: ticket } : {}), ...(a.snapshot_id ? { snapshot_id: a.snapshot_id } : {})
    }).catch(e => { throw Object.assign(new Error(`tell bot host: ${(e as Error).message}`), { reached: a }) })
    if (r.status >= 400) throw Object.assign(new Error(`tell bot host: ${r.status} ${r.json?.message ?? ''}`), { reached: a })
  }

  // ---------- health ----------
  async health() {
    const probe = async (url: string) => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(5000) })
        return r.ok ? { ok: true, detail: `HTTP ${r.status}` } : { ok: false, detail: `HTTP ${r.status}` }
      } catch (e) { return { ok: false, detail: (e as Error).message } }
    }
    for (const [target, url] of Object.entries(this.cfg.targets)) {
      const p = await probe(url)
      const n = p.ok ? 0 : (this.fails.get(target) ?? 0) + 1
      this.fails.set(target, n)
      // A target is down only after healthFails misses in a row; one good probe brings it back.
      if (!p.ok && n < this.cfg.healthFails) { await this.db.query('UPDATE watchdog_health SET checked_at = now() WHERE target = $1', [target]); continue }
      await this.record(target, p.ok, p.detail)
    }
    await this.record('watchdog', true, `tick ${this.cfg.tickMs} ms`)
  }
  /** Stores the probe; a change of state is audited once (by the replica whose update changed the row). */
  private async record(target: string, ok: boolean, detail: string) {
    const r = await this.db.query(`INSERT INTO watchdog_health AS h (target, ok, detail) VALUES ($1, $2, $3)
      ON CONFLICT (target) DO UPDATE SET ok = EXCLUDED.ok, detail = EXCLUDED.detail, checked_at = now(),
        changed_at = CASE WHEN h.ok IS DISTINCT FROM EXCLUDED.ok THEN now() ELSE h.changed_at END
      RETURNING (xmax = 0) AS inserted, changed_at = checked_at AS changed`, [target, ok, detail])
    const row = r.rows[0]
    if (target === 'watchdog' || !(row.changed && !row.inserted) && !(row.inserted && !ok)) return
    await audit(this.db, { origin: 'watchdog', actor: 'watchdog', action: ok ? 'watchdog.health_up' : 'watchdog.health_down', resource: `service:${target}`, result: ok ? 'ok' : 'error', reason: detail })
    this.log(`watchdog: ${target} is ${ok ? 'back' : 'down'} (${detail})`)
  }
}
