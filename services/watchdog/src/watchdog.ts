// Watchdog (SPEC 3.5; architecture 5.2): an independent process that never runs a model.
//
// Tasks: every tick it looks at the events of each running cloud task since its current run started.
//   repeat — the last repeatN events are progress with the same tool call (event.tool name + args_hash), or, when the
//            runner reports no tool or no digest of its arguments, the same summary: the task is going in circles.
//   stall  — nothing for stallS while the task is not waiting for a person (waiting, approval_request, question, blocked).
// A finding is claimed once per task run (watchdog_actions; replicas and later ticks see the claim), then that run is
// paused through the orchestrator (snapshot, lease back to the device), audited, and the owner's bot host is told:
// it routes a `watchdog` Trigger to the owner's Router and sends the owner a notice. Each step is retried until done,
// from where the action got to.
//
// Member bots' tickets: the bot-workspace change stream (sync's bot_changes) is read incrementally into a projection of
// the open tickets whose latest assignment runs and is not waiting for a person (watchdog_bot_tickets). Two rules:
//   silent — the running assignment has not reported for ticketSilentS (counted on the watchdog's clock, and only while
//            the bot runs within reach: in the cloud, or on a device whose event stream is up);
//   turns  — ticketTurnsN of its worker's turns ended (idleAt moved) without a new report.
// A finding is claimed once per quiet spell (assignment and latest report), and the owner's bot host is told: a
// `watchdog` Trigger for the Router and a notice for the person. Nothing is stopped: the engine has no way to pause one
// ticket, and a ticket's cloud task (if any) is already watched by the task rules above.
//
// Health: probes the configured services, keeps the latest result per target in watchdog_health (the console's health
// panel) and audits a target going down or coming back.
import { createHash } from 'node:crypto'
import { audit } from '@precinct/cloister-access/audit'
import type { Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'

const WAITING = new Set(['waiting', 'approval_request', 'question', 'blocked'])
const RUN_START = new Set(['started', 'resumed'])
/** Events the orchestrator writes when a run ends; nothing of that run follows them. */
const RUN_END = new Set(['paused', 'finished', 'failed', 'dropped'])

export interface Finding { rule: 'repeat' | 'stall'; detail: string }

/** What the events of a run say, newest first (already cut at the run's started / resumed event). */
export function judge(events: any[], repeatN: number, stallS: number, runStartedAt: number, now = Date.now()): Finding | undefined {
  const head = events.slice(0, repeatN)
  // The same call needs the same arguments: without a digest of them a tool name alone says nothing (five reads of
  // five files), so then the summaries are compared.
  const key = (e: any) => e.tool?.name && e.tool.args_hash ? `tool ${e.tool.name}#${e.tool.args_hash}` : `summary ${e.tool?.name ?? ''} ${e.summary}`
  if (head.length === repeatN && head.every(e => e.type === 'progress' && key(e) === key(head[0]))) {
    const t = head[0].tool?.args_hash ? head[0].tool.name : undefined
    return { rule: 'repeat', detail: t ? `连续 ${repeatN} 次用同样的参数调用工具 ${t}` : `连续 ${repeatN} 次报告同样的进展：${String(head[0].summary).slice(0, 80)}` }
  }
  const last = events[0]
  const lastAt = last ? new Date(last.ts).getTime() : runStartedAt
  const waiting = WAITING.has(last?.type) ||
    (last?.type === 'report' && ['waiting', 'blocked', 'ready'].includes(last.report?.state))
  if (!waiting && now - lastAt >= stallS * 1000) return { rule: 'stall', detail: `已经 ${Math.round((now - lastAt) / 60000) || 1} 分钟没有任何进展` }
  return undefined
}

/** Report states after which the worker is not expected to report again by itself: someone else moves next. */
const SETTLED = new Set(['waiting', 'ready', 'blocked', 'failed', 'dropped'])
export interface TicketView { assignment_id: string; mark: string; idle_at: string; watched: boolean }
/**
 * What the watchdog keeps of a ticket (daily-tools' Ticket, the `value` of its row): its latest assignment, that
 * assignment's latest report time and end of its latest turn, and whether it is one to watch: open, running, and not
 * waiting for a person (a question, a failed delivery, or a report that hands the next move to someone). None: a ticket
 * with no assignment yet.
 */
export function ticketView(t: any): TicketView | undefined {
  const a = t?.assignments?.at?.(-1)
  if (!a?.id) return undefined
  const watched = !t.ended && a.state === 'running' && !t.attention && !t.delivery && !SETTLED.has(a.report?.state)
  return { assignment_id: a.id, mark: a.report?.at ?? '', idle_at: a.idleAt ?? '', watched }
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
    every('tickets', this.cfg.tickMs, () => this.tickets())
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
    // Each running task with its latest events (newest first), in one query.
    const running = (await db.query(`SELECT t.task_id, t.org_user_id, t.run, t.updated_at,
        (SELECT COALESCE(json_agg(e.event ORDER BY e.seq DESC), '[]') FROM (SELECT seq, event FROM task_events WHERE task_id = t.task_id ORDER BY seq DESC LIMIT $1) e) AS events
      FROM tasks t WHERE t.state = 'running'`, [Math.max(cfg.repeatN, 1) + 1])).rows
    for (const t of running) {
      let rows = t.events as any[]
      // A run that is starting: the orchestrator writes the task row (running, the new run) before the run's started /
      // resumed event, so for a while the newest event is still the one that ended the run before. Nothing in the
      // events is this run's yet, and what is there must not be judged as if it were.
      if (rows[0] && RUN_END.has(rows[0].type)) continue
      // Events that name their run (project tasks): only the current run's count, and none yet is the same window.
      const other = rows.findIndex(e => e.run !== undefined && e.run !== null && Number(e.run) !== Number(t.run))
      if (other === 0) continue
      if (other > 0) rows = rows.slice(0, other)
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
        // `at` is how far the action got; a failure keeps that, so a pause that was made is never forgotten or repeated.
        let at = a
        try {
          if (at.state === 'claimed') at = await this.pause(at)
          if (at.state === 'paused') { await this.auditPause(at); await this.tell(at); at = { ...at, state: 'done' } }
          await c.query('UPDATE watchdog_actions SET state = $3, snapshot_id = $4, updated_at = now() WHERE task_id = $1 AND run = $2', [a.task_id, a.run, at.state, at.snapshot_id ?? null])
        } catch (e) {
          this.log(`watchdog: task ${a.task_id}: ${(e as Error).message}`)
          // clock_timestamp(): the backoff starts when the attempt failed. now() is when this transaction began, which a
          // request that ran into its timeout leaves so far behind that the action would be due again at once.
          await c.query('UPDATE watchdog_actions SET state = $3, snapshot_id = $4, attempts = attempts + 1, updated_at = clock_timestamp() WHERE task_id = $1 AND run = $2',
            [a.task_id, a.run, at.state, at.snapshot_id ?? null])
        }
        await c.query('COMMIT')
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
    }
  }
  /**
   * Pauses the run the finding is about (the orchestrator checks the run with the pause, so a run that followed a
   * resume is never stopped for what the earlier one did). Refused: if the task is paused in that same run, the pause
   * was made — by an earlier attempt whose answer was lost, or by someone else at that moment — and the owner is
   * still told; if the run ended or moved on, the action is skipped.
   */
  private async pause(a: any) {
    const r = await this.call(this.cfg.orchestratorUrl, 'POST', `/internal/v1/tasks/${encodeURIComponent(a.task_id)}/pause`, { expected_run: a.run })
    if (r.status === 404 || r.status === 409) {
      const t = (await this.db.query('SELECT state, run, snapshot_id FROM tasks WHERE task_id = $1', [a.task_id])).rows[0]
      if (t?.state === 'paused' && t.run === a.run) return { ...a, state: 'paused', snapshot_id: t.snapshot_id ?? undefined }
      return { ...a, state: 'skipped' }
    }
    if (r.status >= 400) throw new Error(`pause: ${r.status} ${r.json?.message ?? ''}`)
    this.log(`watchdog: paused ${a.task_id} (run ${a.run}) of ${a.org_user_id}: ${a.rule}: ${a.detail}`)
    return { ...a, state: 'paused', snapshot_id: r.json?.snapshot_id as string | undefined }
  }
  /** The audit record of a pause; its id is fixed by task and run, so repeating the step writes it once. */
  private async auditPause(a: any) {
    const t = (await this.db.query('SELECT workspace_id FROM tasks WHERE task_id = $1', [a.task_id])).rows[0]
    await audit(this.db, {
      id: `aud_watchdog_${createHash('sha256').update(`${a.task_id}|${a.run}`).digest('hex').slice(0, 32)}`,
      origin: 'watchdog', actor: 'watchdog', action: 'watchdog.pause', resource: `task:${a.task_id}`, on_behalf_of: a.org_user_id, task_id: a.task_id,
      workspace_id: t?.workspace_id, reason: `${a.rule}: ${a.detail}`
    })
  }
  /** Tells the owner's bot host: a Trigger for the Router and a notice for the person (idempotent there by task and run). */
  private async tell(a: any) {
    const ticket = (await this.db.query("SELECT spec->>'ticket_id' AS ticket_id FROM tasks WHERE task_id = $1", [a.task_id])).rows[0]?.ticket_id
    const r = await this.call(this.cfg.bothostUrl, 'POST', '/internal/v1/bot/watchdog', {
      org_user_id: a.org_user_id, task_id: a.task_id, run: a.run, rule: a.rule, detail: a.detail,
      ...(ticket ? { ticket_id: ticket } : {}), ...(a.snapshot_id ? { snapshot_id: a.snapshot_id } : {})
    })
    if (r.status >= 400) throw new Error(`tell bot host: ${r.status} ${r.json?.message ?? ''}`)
  }

  // ---------- member bots' tickets ----------
  async tickets() {
    const { db, cfg } = this
    // Read on from each member's cursor, up to the head seen now, under a lock per member (one replica at a time).
    const behind = (await db.query(`SELECT h.org_user_id, h.last_seq AS head, COALESCE(c.last_seq, 0) AS cur FROM bot_change_heads h
      LEFT JOIN watchdog_bot_cursor c USING (org_user_id) WHERE h.last_seq > COALESCE(c.last_seq, 0)`)).rows
    for (const b of behind) await this.project(b.org_user_id)
    // Out of reach (a device whose stream is down, or no active instance): the quiet spell is not the worker's doing.
    await db.query(`UPDATE watchdog_bot_tickets t SET quiet_since = now() WHERE watched AND NOT EXISTS (
      SELECT 1 FROM bot_instances i LEFT JOIN device_presence p ON p.device_id = i.device_id
      WHERE i.org_user_id = t.org_user_id AND i.state = 'active' AND (i.kind = 'cloud' OR p.seen_at > now() - make_interval(secs => $1)))`, [cfg.presenceWindowS])
    const found = (await db.query(`SELECT org_user_id, ticket_id, assignment_id, mark, turns, extract(epoch FROM now() - quiet_since) AS quiet FROM watchdog_bot_tickets
      WHERE watched AND (quiet_since <= now() - make_interval(secs => $1) OR turns >= $2)`, [cfg.ticketSilentS, cfg.ticketTurnsN])).rows
    for (const f of found) {
      const turns = f.turns >= cfg.ticketTurnsN
      const detail = turns ? `连续 ${f.turns} 个回合没有报告进展` : `已经 ${Math.round(Number(f.quiet) / 60) || 1} 分钟没有报告进展`
      await db.query(`INSERT INTO watchdog_ticket_actions(org_user_id, ticket_id, assignment_id, mark, rule, detail, state) VALUES ($1, $2, $3, $4, $5, $6, 'claimed') ON CONFLICT DO NOTHING`,
        [f.org_user_id, f.ticket_id, f.assignment_id, f.mark, turns ? 'turns' : 'silent', detail])
    }
    for (;;) {
      const c = await db.connect()
      try {
        await c.query('BEGIN')
        const a = (await c.query(`SELECT * FROM watchdog_ticket_actions WHERE state = 'claimed' AND updated_at <= now() - make_interval(secs => LEAST(attempts, 6) * 5)
          ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]
        if (!a) { await c.query('COMMIT'); break }
        const key = [a.org_user_id, a.ticket_id, a.assignment_id, a.mark]
        // Told late (the bot host was away): only while the same spell goes on. A report since, a new assignment, or a
        // ticket that ended, waits for someone or is gone ends it, and a notice now would say a moving ticket is stuck.
        const goesOn = (await c.query(`SELECT 1 FROM watchdog_bot_tickets WHERE org_user_id = $1 AND ticket_id = $2 AND assignment_id = $3 AND mark = $4 AND watched`, key)).rowCount
        if (!goesOn) {
          await c.query("UPDATE watchdog_ticket_actions SET state = 'dropped', updated_at = now() WHERE org_user_id = $1 AND ticket_id = $2 AND assignment_id = $3 AND mark = $4", key)
          await c.query('COMMIT')
          this.log(`watchdog: ticket ${a.ticket_id} of ${a.org_user_id}: the quiet spell ended before the bot host could be told; not sent`)
          continue
        }
        try {
          await this.tellTicket(a)
          await c.query("UPDATE watchdog_ticket_actions SET state = 'done', updated_at = now() WHERE org_user_id = $1 AND ticket_id = $2 AND assignment_id = $3 AND mark = $4", key)
        } catch (e) {
          this.log(`watchdog: ticket ${a.ticket_id} of ${a.org_user_id}: ${(e as Error).message}`)
          await c.query('UPDATE watchdog_ticket_actions SET attempts = attempts + 1, updated_at = clock_timestamp() WHERE org_user_id = $1 AND ticket_id = $2 AND assignment_id = $3 AND mark = $4', key)
        }
        await c.query('COMMIT')
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
    }
  }
  /**
   * Brings one member's projection up to their stream's head: their ticket rows, in stream order. The head is read under
   * the lock a purge of the stream takes too (sync, DELETE /v1/sync/bot), and the cursor keeps only what was read: a
   * stream purged meanwhile leaves no cursor at its old head for the next one, which starts at seq 1, to be skipped up to.
   */
  private async project(user: string) {
    const c = await this.db.connect()
    try {
      await c.query('BEGIN')
      if (!(await c.query('SELECT pg_try_advisory_xact_lock(727400, hashtext($1)) AS ok', [user])).rows[0].ok) { await c.query('ROLLBACK'); return }
      const head = Number((await c.query('SELECT last_seq FROM bot_change_heads WHERE org_user_id = $1', [user])).rows[0]?.last_seq ?? 0)
      const from = Number((await c.query('SELECT last_seq FROM watchdog_bot_cursor WHERE org_user_id = $1', [user])).rows[0]?.last_seq ?? 0)
      let cur = from
      while (cur < head) {
        const page = (await c.query(`SELECT seq, change FROM bot_changes WHERE org_user_id = $1 AND seq > $2 AND seq <= $3 ORDER BY seq LIMIT 500`, [user, cur, head])).rows
        if (!page.length) break
        for (const { change } of page) if (change.table === 'ticket') await this.applyTicket(c, user, change)
        cur = Number(page.at(-1).seq)
      }
      if (cur > from) await c.query(`INSERT INTO watchdog_bot_cursor(org_user_id, last_seq) VALUES ($1, $2) ON CONFLICT (org_user_id) DO UPDATE SET last_seq = EXCLUDED.last_seq`, [user, cur])
      await c.query('COMMIT')
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
  }
  private async applyTicket(c: any, user: string, change: any) {
    const id = typeof change.pk === 'string' ? change.pk : change.pk?.id
    if (typeof id !== 'string') return
    let value = change.row?.value
    // The engine sends `value` as text; older engines sent it as the object.
    if (typeof value === 'string') try { value = JSON.parse(value) } catch { value = undefined }
    const v = change.op === 'delete' ? undefined : ticketView(value)
    if (!v || !v.watched) { await c.query('DELETE FROM watchdog_bot_tickets WHERE org_user_id = $1 AND ticket_id = $2', [user, id]); return }
    // The same quiet spell goes on (turns count up as idleAt moves); a new assignment or report starts another.
    await c.query(`INSERT INTO watchdog_bot_tickets AS t (org_user_id, ticket_id, assignment_id, mark, idle_at, turns, watched) VALUES ($1, $2, $3, $4, $5, 0, true)
      ON CONFLICT (org_user_id, ticket_id) DO UPDATE SET
        turns = CASE WHEN t.assignment_id = EXCLUDED.assignment_id AND t.mark = EXCLUDED.mark
          THEN t.turns + CASE WHEN EXCLUDED.idle_at > t.idle_at AND EXCLUDED.idle_at > t.mark THEN 1 ELSE 0 END ELSE 0 END,
        quiet_since = CASE WHEN t.assignment_id = EXCLUDED.assignment_id AND t.mark = EXCLUDED.mark THEN t.quiet_since ELSE now() END,
        assignment_id = EXCLUDED.assignment_id, mark = EXCLUDED.mark, idle_at = EXCLUDED.idle_at, watched = true`,
    [user, id, v.assignment_id, v.mark, v.idle_at])
  }
  /** Tells the owner's bot host about a quiet ticket (idempotent there by ticket and spell), and audits it once. */
  private async tellTicket(a: any) {
    const spell = createHash('sha256').update(`${a.ticket_id}|${a.assignment_id}|${a.mark}`).digest('hex').slice(0, 32)
    const r = await this.call(this.cfg.bothostUrl, 'POST', '/internal/v1/bot/watchdog', { org_user_id: a.org_user_id, ticket_id: a.ticket_id, spell, rule: a.rule, detail: a.detail })
    if (r.status >= 400) throw new Error(`tell bot host: ${r.status} ${r.json?.message ?? ''}`)
    await audit(this.db, {
      id: `aud_watchdog_${createHash('sha256').update(`${a.org_user_id}|${spell}`).digest('hex').slice(0, 32)}`,
      origin: 'watchdog', actor: 'watchdog', action: 'watchdog.ticket', resource: `ticket:${a.ticket_id}`, on_behalf_of: a.org_user_id, reason: `${a.rule}: ${a.detail}`
    })
    this.log(`watchdog: ticket ${a.ticket_id} of ${a.org_user_id}: ${a.rule}: ${a.detail}`)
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
