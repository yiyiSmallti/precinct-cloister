// Cloud daily runner, host side (SPEC 3.3 wake and delivery; Dovetail daily-tools host interface v1).
//
// The engine (`dsh --profile daily` in the orchestrator's daily-tier sandbox) connects to this host: the sandbox's
// DAILY_TOOLS_HOST socket is piped by the orchestrator to the TCP port served here. Frames are JSON-RPC 2.0, one per
// line, both ways. host.hello carries the token the orchestrator gave the runner (signed with the service token),
// which names the user; one engine connection per user.
//
// While the cloud instance is active:
//   - wake: routing a trigger notifies cloister_bot_wake (bot.ts). The replica holding the user's engine delivers
//     the pending triggers with source.deliver (a trigger is done once the engine has stored it); when no replica
//     holds one, one replica (wake_at claim) asks the orchestrator to start the runner, and delivery follows
//     host.hello. A periodic rescan covers lost notifications and runners that never connected.
//   - outbox: channel.send fans the message out like a device outbox (idempotent by id). Unsent messages are the
//     engine's to resend after the next handshake (the host does not read the engine's SQLite).
//   - idle: after dailyIdleS without traffic and with nothing pending the host sends engine.idle; the engine
//     answers and exits, the sandbox goes away.
// Schedules (schedule.sync/set/cancel) are kept by the host and fired here whether or not an engine runs: notify
// reminders go straight to the user's devices, trigger schedules become a `schedule` Trigger. Each occurrence fires
// once (bot_schedule_fired); the engine hears schedule.fired now or after its next handshake.
// The main Session's conversation follows the bot like its rows: replica.log.pull reads the bot's conversation log in
// sync as the member, replica.log.push extends it with the cloud's bot lease; a push the log does not take (not at its
// length, or the lease is elsewhere) is answered {ok: false}, and the engine pushes no more until it starts again.
// Local tasks (task.local, declared when cfg.localTasks is on and one of the user's devices is online at hello): task.launch
// becomes a local_task request on the user's devices and is answered once a device accepts or declines it, or after
// localTaskAnswerS (expired). The accepting device runs the worker; its events (POST .../updates) are replayed to the
// engine as task.update until answered. task.input and task.stop go to that device.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import pg from 'pg'
import { loadContracts } from '@precinct/cloister-contracts'
import { sha256 } from '@precinct/cloister-access/crypto'
import { audit } from '@precinct/cloister-access/audit'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import { snapshot } from '@precinct/cloister-access/policy'
import { ORG_BOT, type BotApi } from './bot.ts'
import type { Config } from './config.ts'
import { latestDue, nextAfter, validate, type Sched } from './rrule.ts'

type ProjectApi = ReturnType<typeof import('./project.ts').registerProject>

export const PROTOCOL = 'daily-tools-host/1'
const HOST = { name: 'cloister-bothost', version: '0.1.0' }
const E = { parse: -32700, invalid: -32600, method: -32601, params: -32602, attached: -32010, protocol: -32011, unauthorized: -32012, notReady: -32013, retry: -32020, unsupported: -32021 }
const WAKE_THROTTLE_S = 20
// How long a switch away from the cloud waits for an engine to start and hear the reminders fired here (handOver).
const HAND_OVER_START_MS = 30000
/** The cloud instance of a member's bot (bot.ts), the origin of what its cloud engine changes. */
const cloudId = (user: string) => `bi_cloud_${user}`
const HEARTBEAT_MS = 5000
const RESCAN_MS = 10000
const MAX_LINE = 4 << 20

// The engine knows the source kinds chat, wecom, org and schedule, and refuses others. Cloister's client and delivery
// triggers (and any other source) reach it as `org`, the original source kept in meta.cloisterSource and in the
// channel address; the engine answers on that channel and fromEngine gives it its source back. Bot host admits every
// trigger before routing it, so the engine is told to trust these sources' senders (trustedSources in host.hello).
const ENGINE_SOURCES = new Set(['wecom', 'schedule'])
export const TRUSTED_SOURCES = ['org', 'wecom', 'schedule']
// The org bot's side of the same question. What reaches it is said in WeCom groups by people the bot host only checked
// to be members: nobody there is on the engine's own list, and its admission would ignore every one of them before
// anything looked at the message. Naming the source as observed tells the engine to assess what anyone says there as an
// inferred candidate (and under accept mode observe, to record that it would have accepted) and never to take it as a
// request (observedSources in host.hello).
export const OBSERVED_SOURCES = ['org']
/** ADR 0008: machine-made sources the org bot trusts (their Triggers carry human:false). */
export const ORG_TRUSTED_SOURCES = ['project', 'schedule']
// Where bot host can ask the member a yes or no for the engine and bring the answer back: the member's own
// conversations, on their devices (`org` to the engine) and on WeCom. A message there with settlement "report" is
// shown with its buttons, and the click comes back to the engine as action.settled; the engine may propose a change of
// its settings only where that works (confirmSources in host.hello). Not the org bot: nobody may talk it into one.
export const CONFIRM_SOURCES = ['org', 'wecom']
export function toEngine(t: any): any {
  const keep = ENGINE_SOURCES.has(t.source)
  const src = t.source
  const ch = t.channel ?? { source: src, thread: t.threads?.[0]?.id ?? 'main', address: {} }
  // The channel is mapped on its own: a schedule trigger keeps its source but answers on the (client) channel of the
  // conversation that asked for it.
  const channel = ENGINE_SOURCES.has(ch.source) ? ch : { ...ch, source: 'org', address: { ...(ch.address ?? {}), cloisterSource: ch.source } }
  if (keep) return { ...t, threads: (t.threads ?? []).map((th: any) => ENGINE_SOURCES.has(th.source) ? th : { ...th, source: 'org' }), channel }
  return {
    ...t, source: 'org', threads: (t.threads ?? []).map((th: any) => ({ ...th, source: 'org' })), meta: { ...(t.meta ?? {}), cloisterSource: src }, channel
  }
}
export function fromEngine(ch: any): any {
  if (ch?.source !== 'org' || typeof ch.address?.cloisterSource !== 'string') return ch
  const { cloisterSource, ...address } = ch.address
  return { ...ch, source: cloisterSource, address }
}

interface Schedule extends Sched {
  id: string
  action: { kind: 'notify'; text: string; channel?: any } | { kind: 'trigger'; text: string }
  createdBy: { source: string; id: string; name?: string }
  note?: string
}
class RpcError extends Error {
  code: number; data?: unknown
  constructor(code: number, message: string, data?: unknown) { super(message); this.code = code; this.data = data }
}

/** Checks DAILY_TOOLS_HOST_TOKEN (orchestrator internal/daily HostToken). */
export function verifyHostToken(key: string, token: string): { u: string; r: string; o: string } | null {
  const [p, mac] = String(token).split('.')
  if (!p || !mac) return null
  const want = createHmac('sha256', key).update(`daily-host/1|${p}`).digest()
  const got = Buffer.from(mac, 'base64url')
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null
  try { const c = JSON.parse(Buffer.from(p, 'base64url').toString()); return typeof c.u === 'string' && typeof c.r === 'string' ? c : null } catch { return null }
}

class EngineConn {
  user = ''; runner = ''
  hello = false; closed = false
  lastActivity = Date.now()
  idleAsked = false; retryAt = 0
  /** task.launch requests waiting for the user's answer. */
  launching = 0
  /** The member left: whatever is still queued on this connection is refused. */
  departed = false
  /** Replication (a member's bot): the stream position the engine replayed, and whether its first replay is done. */
  replicating = false; applied = 0; caughtUp = false
  private buf = ''
  inbound: Promise<unknown> = Promise.resolve()
  // A multibyte character can be split across chunks.
  private dec = new StringDecoder('utf8')
  private nextId = 1
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  sock: net.Socket
  constructor(sock: net.Socket) { this.sock = sock }
  get busy() { return this.waiting.size > 0 }
  write(frame: unknown) { if (!this.closed) this.sock.write(JSON.stringify(frame) + '\n') }
  request(method: string, params: unknown, timeoutMs = 60000): Promise<any> {
    if (this.closed) return Promise.reject(new Error('engine disconnected'))
    const id = this.nextId++
    this.lastActivity = Date.now()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method}: no answer in ${timeoutMs} ms`)) }, timeoutMs)
      this.waiting.set(id, { resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }
  answer(id: number, frame: any) {
    const w = this.waiting.get(id)
    if (!w) return
    this.waiting.delete(id); clearTimeout(w.timer)
    if (frame.error) w.reject(new RpcError(frame.error.code, frame.error.message, frame.error.data)); else w.resolve(frame.result)
  }
  /** Splits incoming bytes into frames. */
  feed(chunk: Buffer, onFrame: (line: string) => void) {
    this.buf += this.dec.write(chunk)
    if (this.buf.length > MAX_LINE && !this.buf.includes('\n')) { this.sock.destroy(); return }
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1)
      if (line) onFrame(line)
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(new Error('engine disconnected')) }
    this.waiting.clear()
    this.sock.destroy()
  }
}

export interface DailyDeps {
  cfg: Config
  db: Db
  bot: BotApi
  project?: ProjectApi
  orch: (method: string, path: string, body?: unknown) => Promise<any>
  /** Sync, acting for a member with the service token: the bot-workspace change stream. */
  syncAs: (user: string, method: string, path: string, b?: unknown) => Promise<any>
  /** Project service, acting for the org bot (ADR 0008): project.read views and issue.propose. */
  projectAs?: (method: string, path: string, b?: unknown) => Promise<any>
  log?: (msg: string) => void
}

export class DailyHost {
  readonly replica = randomBytes(6).toString('hex')
  private conns = new Map<string, EngineConn>()
  private flushing = new Map<string, Promise<void>>()
  private again = new Set<string>()
  private server?: net.Server
  private listener?: pg.Client
  private timers: NodeJS.Timeout[] = []
  private ticking = false
  private stopped = false
  private contracts = loadContracts()
  private d: DailyDeps
  private log: (msg: string) => void
  constructor(d: DailyDeps) { this.d = d; this.log = d.log ?? (m => console.log(m)) }

  get port() { return (this.server?.address() as net.AddressInfo | null)?.port }

  async start() {
    const { cfg } = this.d
    this.server = net.createServer(sock => this.accept(sock))
    await new Promise<void>((res, rej) => { this.server!.once('error', rej); this.server!.listen(cfg.dailyHostPort, cfg.host, () => res()) })
    await this.listen()
    const every = (ms: number, fn: () => Promise<void>) => { const t = setInterval(() => { fn().catch(e => this.log(`daily: ${(e as Error).message}`)) }, ms); t.unref(); this.timers.push(t) }
    every(1000, () => this.idleCheck())
    every(HEARTBEAT_MS, () => this.heartbeat())
    every(RESCAN_MS, () => this.rescan())
    every(cfg.scheduleTickMs, () => this.tick())
    void this.rescan()
  }
  async stop() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    for (const c of this.conns.values()) c.close()
    await new Promise<void>(r => this.server ? this.server.close(() => r()) : r())
    const l = this.listener; this.listener = undefined
    if (l) { l.removeAllListeners('end'); await l.end().catch(() => {}) }
    await Promise.allSettled([...this.flushing.values()])
  }

  /**
   * Drops the user's engine connection, if this replica holds it (the member left). Closing the socket is not a
   * fence on its own: frames already read are queued in EngineConn.inbound and would still run, and another replica
   * may hold the connection. `departed` stops the queued ones here; `member` below stops the rest, in the database.
   */
  kick(user: string) {
    const c = this.conns.get(user)
    if (!c) return
    c.departed = true
    c.close()
  }
  /**
   * Refuses anything an engine asks for a member who left. Called under the same per-user lock the departure's
   * cleanup takes, inside the writing transaction, so a request that slipped past the socket cannot recreate the
   * member's records after the cleanup deleted them.
   */
  private async member(q: Queryable, user: string) {
    if ((await q.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NOT NULL', [user])).rowCount)
      throw new RpcError(E.unauthorized, 'the member left the organization')
  }

  // ---------- wake ----------
  private async listen() {
    const client = new pg.Client({ connectionString: this.d.cfg.databaseUrl })
    const relisten = () => {
      if (this.stopped || this.listener !== client) return
      this.listener = undefined
      client.removeAllListeners('end'); client.end().catch(() => {})
      const retry = () => { if (!this.stopped) this.listen().then(() => this.rescan()).catch(() => setTimeout(retry, 1000)) }
      retry()
    }
    client.on('error', relisten); client.on('end', relisten)
    client.on('notification', msg => { if (msg.payload) this.wake(msg.payload) })
    await client.connect()
    await client.query('LISTEN cloister_bot_wake')
    this.listener = client
  }
  /** Something is pending for the user: deliver it if the engine is attached here, otherwise start a runner. */
  wake(user: string) {
    if (this.conns.get(user)?.hello) this.flush(user)
    else void this.maybeStart(user).catch(e => this.log(`daily: start runner for ${user}: ${(e as Error).message}`))
  }
  private async cloudActive(user: string) {
    return (await this.d.db.query("SELECT 1 FROM bot_instances WHERE org_user_id = $1 AND state = 'active' AND kind = 'cloud'", [user])).rowCount! > 0
  }
  private async maybeStart(user: string, needed = false) {
    const { db, cfg } = this.d
    if (!(await this.cloudActive(user))) return
    if (!needed && !(await this.pending(user))) return
    // One replica asks, and not again while an engine is attached (fresh heartbeat) or a start is under way.
    const claim = await db.query(`INSERT INTO bot_daily_runners(org_user_id, wake_at) VALUES ($1, now())
      ON CONFLICT (org_user_id) DO UPDATE SET wake_at = now()
      WHERE NOT (bot_daily_runners.attached AND bot_daily_runners.seen_at > now() - make_interval(secs => $2))
        AND (bot_daily_runners.wake_at IS NULL OR bot_daily_runners.wake_at < now() - make_interval(secs => $3))
      RETURNING 1`, [user, (HEARTBEAT_MS * 3) / 1000, WAKE_THROTTLE_S])
    if (!claim.rowCount) return
    const lease = (await db.query('SELECT lease_token FROM bot_cloud_leases WHERE org_user_id = $1', [user])).rows[0]?.lease_token
    const r = await this.d.orch('POST', `/internal/v1/daily/${encodeURIComponent(user)}`, { org_id: cfg.orgId, dsh_version: cfg.dshVersion, ...(lease ? { lease_token: lease } : {}) })
    this.log(`daily: runner ${r?.runner_id} for ${user} ${r?.started ? 'started' : 'already running'}`)
  }
  /** Whether the user's engine has work waiting: a trigger, a local task event or a click it asked to hear of and has not taken. */
  private async pending(user: string) {
    return (await this.d.db.query(`SELECT EXISTS (SELECT 1 FROM bot_triggers WHERE org_user_id = $1 AND NOT done)
      OR EXISTS (SELECT 1 FROM bot_local_task_updates WHERE org_user_id = $1 AND NOT acked)
      OR EXISTS (SELECT 1 FROM bot_actions WHERE org_user_id = $1 AND report AND NOT acked)
      OR EXISTS (SELECT 1 FROM bot_project_task_updates_pending WHERE org_user_id = $1)
      OR EXISTS (SELECT 1 FROM bot_daily_runners WHERE org_user_id = $1 AND catch_up) AS p`, [user])).rows[0].p as boolean
  }
  /** Users with pending work on the cloud instance that no engine here is taking. */
  private async rescan() {
    await this.expireLocalTasks()
    await this.d.project?.cancelPending()
    const r = await this.d.db.query(`SELECT DISTINCT p.org_user_id FROM (
        SELECT org_user_id FROM bot_triggers WHERE NOT done UNION SELECT org_user_id FROM bot_local_task_updates WHERE NOT acked
        UNION SELECT org_user_id FROM bot_project_task_updates_pending
        UNION SELECT org_user_id FROM bot_actions WHERE report AND NOT acked UNION SELECT org_user_id FROM bot_daily_runners WHERE catch_up) p
      JOIN bot_instances i ON i.org_user_id = p.org_user_id AND i.state = 'active' AND i.kind = 'cloud'`)
    for (const row of r.rows) this.wake(row.org_user_id)
  }
  private async heartbeat() {
    const users = [...this.conns.values()].filter(c => c.hello).map(c => c.user)
    if (users.length) await this.d.db.query('UPDATE bot_daily_runners SET seen_at = now() WHERE org_user_id = ANY($1) AND replica = $2', [users, this.replica])
  }

  // ---------- delivery ----------
  /** Replays unacknowledged schedule.fired, then delivers pending triggers in order. One flush per user at a time. */
  flush(user: string) {
    if (this.flushing.has(user)) { this.again.add(user); return }
    const p = (async () => {
      do {
        this.again.delete(user)
        await this.flushOnce(user).catch(e => this.log(`daily: deliver to ${user}: ${(e as Error).message}`))
      } while (this.again.has(user) && this.conns.get(user)?.hello)
    })().finally(() => this.flushing.delete(user))
    this.flushing.set(user, p)
  }
  private async flushOnce(user: string) {
    const { db } = this.d
    // A member's engine replays what happened elsewhere before it gets anything; after that, before each delivery.
    if (!(await this.replicate(user))) return
    const fired = (await db.query('SELECT schedule_id, at FROM bot_schedule_fired WHERE org_user_id = $1 AND NOT acked ORDER BY at', [user])).rows
    for (const f of fired) {
      const conn = this.live(user); if (!conn) return
      await conn.request('schedule.fired', { id: f.schedule_id, at: new Date(f.at).toISOString() })
      await db.query('UPDATE bot_schedule_fired SET acked = true WHERE org_user_id = $1 AND schedule_id = $2 AND at = $3', [user, f.schedule_id, f.at])
    }
    localUpdates: for (;;) {
      const updates = (await db.query(`SELECT u.seq, u.task_id, u.event, u.require_replica, t.ticket_id FROM bot_local_task_updates u
        JOIN bot_local_tasks t USING (org_user_id, task_id) WHERE u.org_user_id = $1 AND NOT u.acked ORDER BY u.seq LIMIT 50`, [user])).rows
      if (!updates.length) break
      for (const u of updates) {
        const conn = this.live(user); if (!conn) return
        const params = { taskId: u.task_id, ticketId: u.ticket_id, event: u.event }
        if (!u.require_replica) {
          await conn.request('task.update', params)
        } else {
          // A project task's report (with its deliverable) must survive a hand-over: as for the project updates
          // below, it stays queued, and the ones after it with it, until the engine says it replicated it.
          let result
          try {
            result = await conn.request('task.update', { ...params, requireReplica: true })
          } catch (e) {
            if (!(e instanceof RpcError) || e.code !== E.retry) throw e
            this.log(`daily: ${user} local project task update remains queued: ${e.message}`)
            break localUpdates
          }
          if (result?.ok !== true) throw new Error('task.update was not acknowledged by the engine')
          if (result.replicated !== true) {
            this.log(`daily: ${user} engine has not confirmed replication; the local project task update remains queued`)
            break localUpdates
          }
        }
        await db.query('UPDATE bot_local_task_updates SET acked = true WHERE seq = $1', [u.seq])
      }
    }
    const project = this.d.project
    projectUpdates: if (project) for (;;) {
      if (!this.live(user) || !(await this.cloudActive(user))) return
      const updates = await project.updates(user)
      if (!updates.length) break
      for (const { seq, ...update } of updates) {
        const conn = this.live(user); if (!conn || !(await this.cloudActive(user))) return
        let result
        try {
          result = await conn.request('task.update', { ...update, requireReplica: true })
        } catch (e) {
          if (!(e instanceof RpcError) || e.code !== E.retry) throw e
          this.log(`daily: ${user} project task update remains queued: ${e.message}`)
          break projectUpdates
        }
        if (result?.ok !== true) throw new Error('task.update was not acknowledged by the project engine')
        if (result.replicated !== true) {
          this.log(`daily: ${user} project engine has not confirmed replication; the task update remains queued`)
          break projectUpdates
        }
        await tx(db, async q => {
          await this.d.bot.lockUser(q, user)
          const active = (await q.query("SELECT kind FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [user])).rows[0]
          if (active?.kind === 'cloud' && this.live(user) === conn) await project.ackUpdate(q, user, seq)
        })
      }
    }
    // Clicks the engine asked to hear of. Its answer is what settles a proposal, so a click stays until answered: an
    // engine that left first leaves it for the next one, which is told the same thing (it answers by message).
    const clicks = (await db.query(`SELECT a.message_id, a.action_id, a.kind, a.settled_at, o.message
      FROM bot_actions a JOIN bot_outbox o ON o.org_user_id = a.org_user_id AND o.message_id = a.message_id
      WHERE a.org_user_id = $1 AND a.report AND NOT a.acked ORDER BY a.settled_at`, [user])).rows
    for (const k of clicks) {
      // Only to the engine that runs the bot. One that is still attached after the member moved the bot to a device
      // (its runner is stopped best effort, and that takes a moment) must not apply a change to a bot it no longer
      // runs: the click waits here until the cloud instance is the active one again.
      if (!(await this.cloudActive(user))) return
      const conn = this.live(user); if (!conn) return
      // HOST-INTERFACE 9.5: the start card carries the Ticket in its message meta (`plan`). Its clicks are
      // the assignee's answer to the start gate — confirm starts, reject returns — and route to plan.update;
      // every other card keeps the settings path. `later` only settles the card: the engine re-sends daily.
      const planTicket = k.message?.meta?.plan
      if (typeof planTicket === 'string' && (k.kind === 'confirm' || k.kind === 'reject')) {
        const change = k.kind === 'confirm' ? { kind: 'start' } : { kind: 'return' }
        const res = await conn.request('plan.update', { id: planTicket, change })
        if (res?.applied === false) this.log(`daily: ${user} start-card plan.update not applied: ${res.reason ?? ''}`)
      } else if (typeof planTicket !== 'string') {
        await conn.request('action.settled', { messageId: k.message_id, actionId: k.action_id, kind: k.kind, at: new Date(k.settled_at).toISOString() })
      }
      await db.query('UPDATE bot_actions SET acked = true WHERE org_user_id = $1 AND message_id = $2', [user, k.message_id])
    }
    for (;;) {
      if (!this.live(user) || !(await this.cloudActive(user))) return
      const pending = (await db.query('SELECT trigger_id, trigger, project_control FROM bot_triggers WHERE org_user_id = $1 AND NOT done ORDER BY seq LIMIT 50', [user])).rows
      if (!pending.length) return
      for (const p of pending) {
        const conn = this.live(user); if (!conn || !(await this.cloudActive(user))) return
        if (p.project_control) {
          const control = p.project_control
          // The engine's plan.update takes { id, change }; the queued control names the ticket expectedTicketId.
          const settled = await conn.request(control.method, control.method === 'plan.update'
            ? { id: control.params.expectedTicketId, change: control.params.change } : control.params)
          if (control.method === 'plan.update') {
            // ADR 0008 start gate: the engine answers { applied, reason? }; a refusal is still an answer.
            if (typeof settled?.applied !== 'boolean') throw new Error('plan.update did not acknowledge')
            if (!settled.applied) this.log(`daily: ${user} plan.update not applied: ${settled.reason ?? ''}`)
          } else {
            if (!Array.isArray(settled?.ended)) throw new Error(control.method + ' did not acknowledge the lifecycle command')
            await this.d.project?.cancelPending(user)
          }
          await db.query('UPDATE bot_triggers SET done = true WHERE org_user_id = $1 AND trigger_id = $2 AND turn_id IS NULL', [user, p.trigger_id])
          if (control.method === 'thread.closed') this.again.add(user)
          continue
        }
        // The answer means the engine stored it (accepted or refused by its Source rules); either way it is done here.
        const res = await conn.request('source.deliver', { trigger: toEngine(p.trigger) })
        // Unless a switch meanwhile handed it to a device turn: then that turn (or its requeue) owns it.
        await db.query('UPDATE bot_triggers SET done = true WHERE org_user_id = $1 AND trigger_id = $2 AND turn_id IS NULL', [user, p.trigger_id])
        if (res?.accepted === false) this.log(`daily: ${user} engine refused ${p.trigger_id}: ${res.reason ?? ''}`)
      }
    }
  }
  /**
   * Replays to the user's engine the bot-workspace changes it has not seen (Dovetail daily-tools host interface 4.3): the
   * first time after its hello, all of them, ending with done; later, whatever arrived since. False when the engine is
   * gone or going.
   */
  private async replicate(user: string): Promise<boolean> {
    const c = this.live(user)
    if (!c) return false
    if (!c.replicating) return true
    // The bot came back to the cloud (bot.ts): set even while this engine stayed attached and replayed long ago, so it is
    // cleared once the replay below reaches the end of the stream, not only after a hello.
    const back = (await this.d.db.query('SELECT 1 FROM bot_daily_runners WHERE org_user_id = $1 AND catch_up', [user])).rowCount! > 0
    const PAGE = 500
    for (;;) {
      const page = await this.d.syncAs(user, 'GET', `/v1/sync/bot/changes?after=${c.applied}&limit=${PAGE}`)
      const changes = (page?.changes ?? []).map((ch: any) => ({ seq: ch.seq, table: ch.table, pk: ch.pk, op: ch.op,
        ...(ch.row ? { row: ch.row } : {}), origin_instance: ch.origin_instance }))
      const last = changes.length < PAGE
      if (!changes.length && c.caughtUp) break
      const conn = this.live(user); if (!conn) return false
      let res: any
      try { res = await conn.request('replica.apply', { changes, ...(last && !c.caughtUp ? { done: true } : {}) }) } catch (e) {
        // An engine from before replication: it runs on what it has, as it did.
        if (!(e instanceof RpcError) || (e.code !== E.method && e.code !== E.unsupported)) throw e
        this.log(`daily: ${user} engine does not replicate (${e.message})`)
        c.replicating = false
        await this.d.db.query('UPDATE bot_daily_runners SET catch_up = false WHERE org_user_id = $1', [user])
        return true
      }
      c.applied = Math.max(c.applied, Number(res?.applied) || 0)
      if (last) break
    }
    if (!c.caughtUp || back) {
      c.caughtUp = true
      await this.d.db.query('UPDATE bot_daily_runners SET catch_up = false WHERE org_user_id = $1', [user])
      this.log(`daily: ${user} engine caught up at ${c.applied}`)
    }
    return true
  }
  /**
   * Hands the cloud engine's changes to the change stream, with the cloud's lease while the cloud runs the bot. A lease
   * that ran out between runners is taken again once; without one (a device runs the bot) the stream keeps what a
   * non-holder may add and hands back the rest. The engine restores those rows from the stream's version.
   */
  private async push(user: string, changes: any[]) {
    const origin = cloudId(user)
    const wire = changes.map(ch => ({ table: ch.table, pk: ch.pk, op: ch.op, ...(ch.op !== 'delete' && ch.row ? { row: ch.row } : {}), origin_instance: origin, at: ch.at }))
    const post = async (token: string | undefined, list: unknown[]) => {
      const res = await this.d.syncAs(user, 'POST', '/v1/sync/bot/changes', { lease_token: token ?? 'none', changes: list })
      const conflicts: { table: string; pk: unknown; current: unknown }[] = res?.conflicts ?? []
      if (!Array.isArray(res?.changes) || !Array.isArray(conflicts) || res.changes.length + conflicts.length !== list.length)
        throw new RpcError(E.retry, 'sync did not account for every bot workspace change')
      return conflicts
    }
    let token = await this.d.bot.cloudLease(user)
    let conflicts = await post(token, wire)
    if (conflicts.length && token && (token = await this.d.bot.cloudLease(user, true)))
      conflicts = await post(token, conflicts.map(({ current, ...ch }) => ch))
    if (!conflicts.length) return { ok: true }
    this.log(`daily: ${user} ${conflicts.length} bot workspace change(s) not taken: the bot runs elsewhere`)
    return { ok: true, restore: conflicts.map(({ table, pk, current }) => ({ table, pk, current })) }
  }
  /**
   * Appends the cloud engine's conversation events to the bot's log (Dovetail daily-tools host interface 4.3, `replica.log.push`)
   * with the cloud's lease, taken again once when it ran out between runners, as for the change stream. The log refusing
   * them is an answer, not a failure: it moved on elsewhere (`offset_conflict`), or a device runs the bot. The engine then
   * stops pushing and takes the log as it is at its next start.
   */
  private async pushLog(user: string, offset: number, events: unknown[]) {
    const post = (token: string | undefined) => this.d.syncAs(user, 'POST', '/v1/sync/bot/log', { lease_token: token ?? 'none', offset, events })
    const refused = (e: unknown, code: string) => (e as any)?.status === 409 && (e as any)?.code === code
    let token = await this.d.bot.cloudLease(user)
    for (let renewed = false; ; renewed = true) {
      try {
        const res = await post(token)
        return { ok: true, length: Number(res?.length) }
      } catch (e) {
        if (refused(e, 'offset_conflict')) {
          const length = (e as any).extra?.current?.length
          this.log(`daily: ${user} conversation log not taken at ${offset}: it is ${length} events long`)
          return { ok: false, ...Number.isInteger(length) ? { length } : {} }
        }
        if (!refused(e, 'lease_conflict')) throw e
        if (renewed || !token || !(token = await this.d.bot.cloudLease(user, true))) {
          this.log(`daily: ${user} conversation log not taken: the bot runs elsewhere`)
          return { ok: false }
        }
      }
    }
  }
  /**
   * The bot is about to leave the cloud: its engine, if attached here, pushes what it changed and exits (engine.idle),
   * while the cloud still holds the lease. Best effort, bounded: a turn in progress keeps it from going idle.
   *
   * Reminders this host fired without an engine (a notify does not start one) are not in the stream until an engine hears
   * schedule.fired: the device would find them still due and send them again. So when one is unheard, an engine is
   * started for it first, and the hand-over waits until it replayed and heard them.
   */
  async handOver(user: string) {
    const { db } = this.d
    const unheard = async () => (await db.query('SELECT 1 FROM bot_schedule_fired WHERE org_user_id = $1 AND NOT acked LIMIT 1', [user])).rowCount! > 0
    if (await unheard()) {
      const until = Date.now() + HAND_OVER_START_MS
      if (!this.conns.get(user)?.hello) {
        // A wake within the throttle may already have asked for one; either way the wait below sees it attach.
        await this.maybeStart(user, true).catch(e => this.log(`daily: ${user} hand-over: start runner: ${(e as Error).message}`))
      }
      for (;;) {
        const c = this.conns.get(user)
        if (c?.hello && !c.closed && (!c.replicating || c.caughtUp) && !this.flushing.has(user) && !(await unheard())) break
        if (Date.now() >= until) { this.log(`daily: ${user} hand-over: fired reminders not handed to an engine in time`); break }
        if (c?.hello && !this.flushing.has(user)) this.flush(user)
        await new Promise(resolve => setTimeout(resolve, 250))
      }
    }
    const c = this.conns.get(user)
    if (!c?.hello || c.closed || !c.replicating) return
    c.idleAsked = true
    const res = await c.request('engine.idle', {}, 20000).catch(e => { this.log(`daily: ${user} hand-over: ${(e as Error).message}`); return undefined })
    if (!res?.quiescent) c.idleAsked = false
  }
  /** The user's engine connection, if it is attached and not being asked to go idle. */
  private live(user: string) {
    const c = this.conns.get(user)
    return c && c.hello && !c.closed && !c.idleAsked ? c : undefined
  }

  private async idleCheck() {
    const idleMs = this.d.cfg.dailyIdleS * 1000
    for (const c of this.conns.values()) {
      if (!c.hello || c.closed || c.idleAsked || c.busy || c.launching || this.flushing.has(c.user)) continue
      if (Date.now() - c.lastActivity < idleMs || Date.now() < c.retryAt) continue
      if (await this.pending(c.user)) continue
      c.idleAsked = true
      c.request('engine.idle', {}, 120000).then(res => {
        if (res?.quiescent) this.log(`daily: ${c.user} engine idle, exiting (pending outbox ${res.pendingOutbox ?? 0})`)
        else { c.idleAsked = false; c.retryAt = Date.now() + Math.max(1000, Number(res?.retryAfterMs) || 5000); c.lastActivity = Date.now() }
      }, () => { c.idleAsked = false })
    }
  }

  // ---------- connection ----------
  private accept(sock: net.Socket) {
    const c = new EngineConn(sock)
    sock.setNoDelay(true)
    sock.on('data', (chunk: Buffer) => c.feed(chunk, line => this.frame(c, line)))
    sock.on('error', () => {})
    sock.on('close', () => this.detach(c))
    // An engine that does not say hello is dropped.
    setTimeout(() => { if (!c.hello) c.close() }, 30000).unref()
  }
  private async detach(c: EngineConn) {
    c.close()
    if (!c.user || this.conns.get(c.user) !== c) return
    this.conns.delete(c.user)
    this.log(`daily: ${c.user} engine ${c.runner} disconnected`)
    await this.d.db.query('UPDATE bot_daily_runners SET attached = false, seen_at = now() WHERE org_user_id = $1 AND runner_id = $2', [c.user, c.runner]).catch(() => {})
    // Whatever arrived while it was leaving starts the next runner.
    if (!this.stopped) this.wake(c.user)
  }

  /** Answers to our requests settle at once; the engine's own requests and notifications run one at a time, in wire order. */
  private frame(c: EngineConn, line: string) {
    c.lastActivity = Date.now()
    let f: any
    try { f = JSON.parse(line) } catch { return c.write({ jsonrpc: '2.0', id: null, error: { code: E.parse, message: 'parse error' } }) }
    if (f && typeof f === 'object' && !f.method && f.id !== undefined) return c.answer(f.id, f)
    // A launch waits for the user (minutes); it must not hold up the engine's other requests.
    if (f?.method === 'task.launch') { void this.handle(c, f); return }
    c.inbound = c.inbound.then(() => this.handle(c, f), () => this.handle(c, f))
  }
  private async handle(c: EngineConn, f: any) {
    if (!f || typeof f.method !== 'string') return c.write({ jsonrpc: '2.0', id: f?.id ?? null, error: { code: E.invalid, message: 'invalid request' } })
    const reply = (result: unknown) => { if (f.id !== undefined) c.write({ jsonrpc: '2.0', id: f.id, result }) }
    const fail = (e: RpcError) => { if (f.id !== undefined) c.write({ jsonrpc: '2.0', id: f.id, error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) } }) }
    try {
      if (f.method === 'host.hello') return reply(await this.hello(c, f.params ?? {}))
      if (!c.hello) throw new RpcError(E.notReady, 'host.hello first')
      if (c.departed) throw new RpcError(E.unauthorized, 'the member left the organization')
      reply(await this.method(c, f.method, f.params ?? {}))
    } catch (e) {
      if (e instanceof RpcError) fail(e)
      else { this.log(`daily: ${c.user} ${f.method}: ${(e as Error).message}`); fail(new RpcError(E.retry, 'temporary failure, retry later')) }
      if (e instanceof RpcError && (e.code === E.unauthorized || e.code === E.protocol || e.code === E.attached)) setTimeout(() => c.close(), 50)
    }
  }

  private async hello(c: EngineConn, p: any) {
    if (c.hello) throw new RpcError(E.invalid, 'already said hello')
    const major = /^daily-tools-host\/(\d+)$/.exec(String(p.protocol ?? ''))?.[1]
    if (major !== '1') throw new RpcError(E.protocol, `protocol ${p.protocol} is not supported`, { supported: [PROTOCOL] })
    const tok = verifyHostToken(this.d.cfg.serviceToken, p.token)
    if (!tok || tok.o !== this.d.cfg.orgId) throw new RpcError(E.unauthorized, 'unknown host token')
    if ((await this.d.db.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NOT NULL', [tok.u])).rowCount) throw new RpcError(E.unauthorized, 'the member left the organization')
    const prev = this.conns.get(tok.u)
    if (prev && !prev.closed) throw new RpcError(E.attached, `an engine is already attached for ${tok.u}`)
    // Reserve the slot here before awaiting, so a concurrent hello on this replica is refused; hello stays false until claimed.
    c.user = tok.u; c.runner = tok.r
    this.conns.set(tok.u, c)
    const release = () => { if (this.conns.get(tok.u) === c) this.conns.delete(tok.u) }
    // Across replicas: claim the attachment unless another replica holds a live one (fresh heartbeat).
    const claim = await this.d.db.query(`INSERT INTO bot_daily_runners(org_user_id, runner_id, attached, replica, seen_at) VALUES ($1, $2, true, $3, now())
      ON CONFLICT (org_user_id) DO UPDATE SET runner_id = EXCLUDED.runner_id, attached = true, replica = EXCLUDED.replica, seen_at = now()
      WHERE NOT (bot_daily_runners.attached AND bot_daily_runners.replica <> EXCLUDED.replica AND bot_daily_runners.seen_at > now() - make_interval(secs => $4))
      RETURNING 1`, [tok.u, tok.r, this.replica, (HEARTBEAT_MS * 3) / 1000])
    if (!claim.rowCount) { release(); throw new RpcError(E.attached, `an engine is already attached for ${tok.u} on another host`) }
    if (c.closed) {
      release()
      // It hung up while the claim ran: give the attachment back instead of registering a dead connection.
      await this.d.db.query('UPDATE bot_daily_runners SET attached = false WHERE org_user_id = $1 AND runner_id = $2 AND replica = $3', [tok.u, tok.r, this.replica])
      throw new RpcError(E.invalid, 'connection closed during hello')
    }
    // Fixed for this engine run: a ticket started while a device is online runs there (the user confirms), otherwise in
    // the runner. Asked before delivery is scheduled, so the hello result is sent before any flushed request.
    const local = this.d.cfg.localTasks === 'online' && (await this.d.bot.onlineDevices(this.d.db, c.user)).length > 0
    // The accept mode the engine may use at most: the org bot only ever observes; a member's bot follows policy.
    const org = c.user === ORG_BOT
    let acceptMode = 'observe'
    if (!org) {
      const dept = (await this.d.db.query('SELECT department FROM users WHERE org_user_id = $1', [c.user])).rows[0]?.department ?? ''
      acceptMode = (await snapshot(this.d.db, this.d.cfg.orgId, { org_user_id: c.user, department: dept })).rules?.daily_bot?.accept_mode ?? 'observe'
    }
    c.hello = true
    // A member's bot workspace follows where the bot runs: this engine's changes are the cloud instance's, and it replays from
    // where it says it is.
    if (!org) { c.replicating = true; c.applied = Math.max(0, Number(p.replica?.applied) || 0) }
    this.log(`daily: ${c.user} engine ${c.runner} attached (${p.engine?.version ?? '?'})`)
    // Delivery starts after the hello result is on the wire.
    setImmediate(() => this.flush(c.user))
    // The org bot: group content is untrusted (no trusted sources) but is what it is there to look at (observed), it has
    // no schedules or local tasks, and it reports its Decisions (capability `decisions`) for the console.
    if (org) {
      // ADR 0008 决定 1: the org bot's reach is the policy's org_caps (default all on). Its primary form
      // is the cloud — start-gate cards go to the Outbox. `project` and `schedule` triggers are machine-made
      // (human:false) and trusted; group content stays observed.
      const caps = (await snapshot(this.d.db, this.d.cfg.orgId, {})).rules?.daily_bot?.org_caps ?? {}
      const capabilities = ['decisions', 'tickets',
        ...(caps.project_read !== false && this.d.projectAs ? ['project.read'] : []),
        ...(caps.knowledge_write !== false ? ['knowledge.write'] : []),
        ...(caps.notify !== false ? ['notify'] : []),
        ...(caps.issues_propose !== false && this.d.projectAs ? ['issues.propose'] : [])]
      return { host: HOST, mode: 'org', capabilities, trustedSources: ORG_TRUSTED_SOURCES, observedSources: OBSERVED_SOURCES, acceptMode, primary: 'cloud', now: new Date().toISOString() }
    }
    // A member's engine here is the bot's cloud instance: its primary form is the cloud, so the engine holds every project
    // dispatch at the start gate and sends the start card to the Outbox (ADR 0008 决定 3).
    return { host: HOST, mode: 'org', capabilities: ['schedule', ...(this.d.project ? ['task.project'] : []), ...(local ? ['task.local'] : []), ...(this.d.projectAs ? ['issues.propose', 'issues.draft', 'cloister.capabilities'] : [])], trustedSources: TRUSTED_SOURCES, confirmSources: CONFIRM_SOURCES, acceptMode, primary: 'cloud', now: new Date().toISOString(),
      replica: { origin: cloudId(c.user) } }
  }

  private async method(c: EngineConn, method: string, p: any) {
    if (c.user === ORG_BOT) return this.orgMethod(method, p)
    switch (method) {
      case 'channel.send': {
        const m = p.message && { ...p.message, channel: fromEngine(p.message.channel) }
        const v = this.contracts.validate('outbox-message', m ?? {})
        if (!v.ok) throw new RpcError(E.params, `message: ${v.errors.join('; ')}`)
        // Fenced by the switch: once a device is active (same lock as activation), a late cloud reply never goes out.
        return tx(this.d.db, async q => {
          await this.d.bot.lockUser(q, c.user)
          const active = (await q.query("SELECT kind FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [c.user])).rows[0]
          if (active?.kind !== 'cloud') return { status: 'dropped', reason: 'the bot moved to a device' }
          await this.d.bot.fanOut(q, c.user, [m])
          return { status: 'sent' }
        })
      }
      case 'schedule.sync': await this.replaceSchedules(c.user, Array.isArray(p.schedules) ? p.schedules : []); return null
      case 'schedule.set': await this.upsertSchedules(c.user, [p.schedule]); return { ok: true }
      case 'schedule.cancel':
        if (typeof p.id !== 'string') throw new RpcError(E.params, 'id is required')
        await this.d.db.query('DELETE FROM bot_schedules WHERE org_user_id = $1 AND schedule_id = $2', [c.user, p.id])
        return { ok: true }
      case 'replica.push':
        if (!c.replicating) throw new RpcError(E.unsupported, 'replication is off for this engine')
        if (!Array.isArray(p.changes)) throw new RpcError(E.params, 'replica.push needs changes')
        return this.push(c.user, p.changes)
      case 'replica.log.push':
        if (!c.replicating) throw new RpcError(E.unsupported, 'replication is off for this engine')
        if (!Number.isInteger(p.offset) || p.offset < 0 || !Array.isArray(p.events)) throw new RpcError(E.params, 'replica.log.push needs offset and events')
        return this.pushLog(c.user, p.offset, p.events)
      case 'replica.log.pull': {
        if (!c.replicating) throw new RpcError(E.unsupported, 'replication is off for this engine')
        if (!Number.isInteger(p.offset) || p.offset < 0) throw new RpcError(E.params, 'replica.log.pull needs offset')
        const limit = Number.isInteger(p.limit) && p.limit > 0 ? Math.min(p.limit, 1000) : 200
        const page = await this.d.syncAs(c.user, 'GET', `/v1/sync/bot/log?offset=${p.offset}&limit=${limit}`)
        // A page without its length is no answer: an empty log would have the engine drop what it has.
        if (!Array.isArray(page?.events) || !Number.isInteger(page?.length)) throw new RpcError(E.retry, 'sync gave no conversation log page')
        return { events: page.events, length: page.length }
      }
      case 'task.launch': {
        if (!this.d.project || (p.origin !== 'project' && !p.triggerId)) return this.launch(c, p)
        const validated = this.contracts.validate('api#/$defs/project_task_launch', p)
        if (!validated.ok) throw new RpcError(E.params, validated.errors.join(' | '))
        try { return await this.d.project.launch(c.user, p) } catch (e) {
          if ([400, 403, 404].includes((e as any)?.status)) throw new RpcError(E.params, (e as Error).message)
          throw e
        }
      }
      case 'task.input': {
        if (this.d.project && await this.d.project.findTask(c.user, p.taskId)) {
          const validated = this.contracts.validate('api#/$defs/project_task_input', p)
          if (!validated.ok) throw new RpcError(E.params, validated.errors.join(' | '))
          return this.d.project.input(c.user, p)
        }
        return this.taskInput(c.user, p)
      }
      case 'task.stop': {
        if (this.d.project && await this.d.project.findTask(c.user, p.taskId)) return this.d.project.stop(c.user, p)
        return this.taskStop(c.user, p)
      }
      case 'project.capability':
      case 'issue.draft': {
        if (!this.d.projectAs || c.user === ORG_BOT) throw new RpcError(E.unsupported, 'Index drafts are unavailable')
        const post = this.d.projectAs
        return tx(this.d.db, async q => {
          await this.d.bot.lockUser(q, c.user)
          const active = (await q.query(
            "SELECT kind FROM bot_instances WHERE org_user_id=$1 AND state='active'", [c.user])).rows[0]
          if (active?.kind !== 'cloud' || c.closed || this.conns.get(c.user) !== c)
            throw new RpcError(E.retry, 'the member Index is not primary on this host')
          const { trigger_id, project, title, body, assignee, kind, repo } = p ?? {}
          if (typeof trigger_id !== 'string' || trigger_id.length > 128)
            throw new RpcError(E.params, 'a direct Alcove message is required')
          const origin = (await q.query(
            `SELECT 1 FROM bot_triggers WHERE org_user_id=$1 AND trigger_id=$2 AND trigger @> $3::jsonb`,
            [c.user, trigger_id, JSON.stringify({ source: 'client', actor: { source: 'client', id: c.user }, human: true, addressed: 'direct' })])).rowCount
          if (!origin) throw new RpcError(E.params, 'a direct Alcove message is required')
          if (method === 'project.capability')
            return post('POST', '/internal/v1/project/index-capabilities',
              { operation:p?.operation, arguments:p?.arguments, trigger_id, org_user_id:c.user })
          return post('POST', '/internal/v1/project/index-drafts',
            { trigger_id, project, title, body, assignee, kind, repo, org_user_id: c.user })
        })
      }
      case 'issue.propose': {
        // ADR 0008 设计第 7 节: a member's engine escalates a sub-task into a proposed Issue;
        // proposed_by records whose engine it came from, the confirming member becomes the creator.
        if (!this.d.projectAs) throw new RpcError(E.unsupported, 'issue proposals are off on this host')
        if (typeof p.ticketId !== 'string' || typeof p.title !== 'string' || typeof p.body !== 'string') throw new RpcError(E.params, 'ticketId, title and body are required')
        const r = await this.d.projectAs('POST', '/internal/v1/project/propose', {
          ticket_id: p.ticketId, title: p.title, body: p.body, ...(typeof p.assignee === 'string' ? { assignee: p.assignee } : {}),
          proposed_by: 'bot:' + c.user, org_user_id: c.user
        })
        if (!r || typeof r.proposalId !== 'string') throw new RpcError(E.retry, 'the project did not accept the proposal')
        return { proposalId: r.proposalId }
      }
      case 'executors.changed': case 'ticket.changed': return null
      default: throw new RpcError(E.method, `method ${method} not found`)
    }
  }

  // ---------- org bot ----------
  /** What the org bot's engine may ask of the host: record a Decision. Whatever would act is refused or dropped. */
  private async orgMethod(method: string, p: any) {
    switch (method) {
      case 'decision.recorded': {
        const dcs = p.decision
        if (!dcs || typeof dcs.id !== 'string' || typeof dcs.triggerId !== 'string' || typeof dcs.kind !== 'string') throw new RpcError(E.params, 'decision needs id, triggerId and kind')
        const at = typeof dcs.at === 'string' && !Number.isNaN(Date.parse(dcs.at)) ? new Date(dcs.at) : new Date()
        const would = dcs.wouldAccept === true
        await tx(this.d.db, async q => {
          const ins = await q.query(`INSERT INTO org_bot_decisions(decision_id, trigger_id, kind, would_accept, reason, decision, at) VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (decision_id) DO NOTHING`, [dcs.id, dcs.triggerId, dcs.kind, would, typeof dcs.reason === 'string' ? dcs.reason : null, dcs, at])
          if (!ins.rowCount || !(would || dcs.kind === 'accept')) return
          const chat = (await q.query("SELECT trigger->'meta'->>'chat_id' AS chat FROM bot_triggers WHERE org_user_id = $1 AND trigger_id = $2", [ORG_BOT, dcs.triggerId])).rows[0]?.chat
          // An accept means the engine is not in observe mode; the host still lets nothing out, and says so.
          await audit(q, would
            ? { origin: 'bothost', actor: ORG_BOT, action: 'orgbot.would_accept', resource: `chat:${chat ?? 'unknown'}`, reason: `trigger ${dcs.triggerId}` }
            : { origin: 'bothost', actor: ORG_BOT, action: 'orgbot.accept', resource: `chat:${chat ?? 'unknown'}`, result: 'denied', reason: `trigger ${dcs.triggerId}: the org bot only observes` })
        })
        return { ok: true }
      }
      case 'channel.send': {
        // ADR 0008 决定 1 notify: with the capability, a notice addressed to a member reaches their Outbox.
        const caps = await this.orgCaps()
        const m = p.message
        const member = caps.notify && m?.channel?.address?.member
        if (!member || typeof member !== 'string' || m?.kind !== 'notice') return { status: 'dropped', reason: 'the org bot only observes' }
        const related = (await this.d.db.query('SELECT 1 FROM users WHERE org_user_id = $1 AND left_at IS NULL', [member])).rowCount
        if (!related) return { status: 'dropped', reason: 'addressed member is not in the organization' }
        await tx(this.d.db, async q => {
          await this.d.bot.fanOut(q, member, [{
            id: typeof m.id === 'string' ? 'out_orgbot_' + sha256(m.id).slice(0, 32) : 'out_orgbot_' + sha256(JSON.stringify(m)).slice(0, 32),
            channel: { source: 'client', thread: 'main', address: {} }, kind: 'notice', purpose: 'attention',
            at: typeof m.at === 'string' ? m.at : new Date().toISOString(),
            text: String(m.text ?? '').slice(0, 4096), actions: []
          }])
          await audit(q, { origin: 'bothost', actor: ORG_BOT, action: 'orgbot.notify', resource: `member:${member}` })
        })
        return { status: 'sent' }
      }
      case 'issue.suggest': {
        const caps = await this.orgCaps()
        if (!caps.project_read || !caps.issues_propose || !this.d.projectAs)
          throw new RpcError(E.unsupported, 'the org bot may not suggest issue plans')
        return this.d.projectAs('POST', '/internal/v1/project/advice', {
          issue_id: p.issue_id, project_id: p.project_id, generation: p.generation, event_id: p.event_id, text: p.text
        })
      }
      case 'project.read': {
        // ADR 0008: read-only board views, forwarded to services/project. Content is untrusted external data.
        if (!(await this.orgCaps()).project_read || !this.d.projectAs) throw new RpcError(E.unsupported, 'the org bot may not read the project')
        const view = typeof p.view === 'string' && ['issues', 'deliveries', 'reviews', 'ci', 'signals'].includes(p.view) ? p.view : undefined
        if (!view) throw new RpcError(E.params, 'project.read needs a view')
        const qs = new URLSearchParams()
        if (typeof p.project === 'string') qs.set('project', p.project)
        if (typeof p.cursor === 'string') qs.set('cursor', p.cursor)
        if (Number.isInteger(p.limit)) qs.set('limit', String(p.limit))
        return this.d.projectAs('GET', '/internal/v1/project/views/' + view + (qs.size ? '?' + qs : ''))
      }
      case 'knowledge.write': {
        // ADR 0008: always a pending revision; members with knowledge.review approve it. No write skips review.
        if (!(await this.orgCaps()).knowledge_write) throw new RpcError(E.unsupported, 'the org bot may not write knowledge')
        for (const k of ['id', 'target', 'content', 'reason']) if (typeof p[k] !== 'string') throw new RpcError(E.params, `${k} is required`)
        // ADR 0013 第 8 节: the session ranges it drew from; sync checks them and copies their excerpts.
        if (p.sources !== undefined && !Array.isArray(p.sources)) throw new RpcError(E.params, 'sources is a list of session ranges')
        const r = await this.d.syncAs(ORG_BOT, 'POST', '/v1/sync/knowledge/revisions', { id: p.id, target: p.target, content: p.content, reason: p.reason,
          ...(Array.isArray(p.sources) ? { sources: p.sources } : {}) }).catch((e: any) => {
          if (e?.status === 400 || e?.status === 403) throw new RpcError(E.params, e.message)
          throw e
        })
        if (!r || typeof r.revision !== 'string') throw new RpcError(E.retry, 'sync did not accept the knowledge revision')
        return { revision: r.revision }
      }
      case 'issue.propose': {
        // ADR 0008 决定 3/9.7: the Router escalates a sub-task into a proposed Issue, confirmed by a member on the board.
        if (!(await this.orgCaps()).issues_propose || !this.d.projectAs) throw new RpcError(E.unsupported, 'the org bot may not propose issues')
        if (typeof p.ticketId !== 'string' || typeof p.title !== 'string' || typeof p.body !== 'string') throw new RpcError(E.params, 'ticketId, title and body are required')
        const r = await this.d.projectAs('POST', '/internal/v1/project/propose', {
          ticket_id: p.ticketId, title: p.title, body: p.body, ...(typeof p.assignee === 'string' ? { assignee: p.assignee } : {}), proposed_by: ORG_BOT
        })
        if (!r || typeof r.proposalId !== 'string') throw new RpcError(E.retry, 'the project did not accept the proposal')
        return { proposalId: r.proposalId }
      }
      case 'schedule.sync': await this.replaceSchedules(ORG_BOT, Array.isArray(p.schedules) ? p.schedules : []); return null
      case 'schedule.set': await this.upsertSchedules(ORG_BOT, [p.schedule]); return { ok: true }
      case 'schedule.cancel':
        if (typeof p.id !== 'string') throw new RpcError(E.params, 'id is required')
        await this.d.db.query('DELETE FROM bot_schedules WHERE org_user_id = $1 AND schedule_id = $2', [ORG_BOT, p.id])
        return { ok: true }
      case 'executors.changed': return { ok: true }
      case 'ticket.changed': {
        // The org bot's panel projection (ADR 0008): kept for the console, unread by the start gate — the
        // member-side projection is the replicated ticket rows in services/project.
        if (!p.ticket || typeof p.ticket.id !== 'string') return null
        await this.d.db.query(`INSERT INTO bot_ticket_states(org_user_id, ticket_id, state, parent, executor, payload)
          VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (org_user_id, ticket_id) DO UPDATE SET state=excluded.state, payload=excluded.payload, at=now()`,
          [ORG_BOT, p.ticket.id, typeof p.ticket.state === 'string' ? p.ticket.state : 'unknown',
           typeof p.ticket.parent === 'string' ? p.ticket.parent : null, typeof p.ticket.executor === 'string' ? p.ticket.executor : null, p.ticket])
        return null
      }
      case 'task.launch': case 'task.input': case 'task.stop':
      case 'thread.stop': case 'thread.closed':
        // ADR 0008 决定 1: every dispatch/execute/state-change attempt is audited before it is refused.
        await tx(this.d.db, q => audit(q, { origin: 'bothost', actor: ORG_BOT, action: 'orgbot.forbidden', resource: method, result: 'denied', reason: `org bot attempted ${method}` }))
        throw new RpcError(E.unsupported, 'the org bot only observes')
      default: throw new RpcError(E.method, `method ${method} not found`)
    }
  }

  /** The org bot's capability switches (policy daily_bot.org_caps, default all on). */
  private orgCapsCache?: { at: number; caps: Record<string, boolean> }
  private async orgCaps(): Promise<Record<string, boolean>> {
    if (this.orgCapsCache && Date.now() - this.orgCapsCache.at < 10_000) return this.orgCapsCache.caps
    const raw = (await snapshot(this.d.db, this.d.cfg.orgId, {})).rules?.daily_bot?.org_caps ?? {}
    const caps = { project_read: raw.project_read !== false, knowledge_write: raw.knowledge_write !== false, notify: raw.notify !== false, issues_propose: raw.issues_propose !== false }
    this.orgCapsCache = { at: Date.now(), caps }
    return caps
  }

  // ---------- local tasks ----------
  /**
   * Asks the user's devices to run the task and answers once one of them did, or the request expired. Idempotent by
   * taskId: a repeat after a reconnect waits for (or returns) the same request's answer.
   */
  private async launch(c: EngineConn, p: any) {
    if (this.d.cfg.localTasks !== 'online') throw new RpcError(E.unsupported, 'local tasks are off on this host')
    for (const k of ['taskId', 'ticketId', 'prompt', 'title']) if (typeof p[k] !== 'string' || !p[k]) throw new RpcError(E.params, `${k} is required`)
    const user = c.user
    const opened = await tx(this.d.db, async q => {
      await this.d.bot.lockUser(q, user)
      await this.member(q, user)
      const row = (await q.query('SELECT state FROM bot_local_tasks WHERE org_user_id = $1 AND task_id = $2', [user, p.taskId])).rows[0]
      if (row) return true
      if (!(await this.d.bot.onlineDevices(q, user)).length) return false
      const expires = new Date(Date.now() + this.d.cfg.localTaskAnswerS * 1000)
      const launch = { title: p.title, prompt: p.prompt, ticketId: p.ticketId, assignmentId: p.assignmentId ?? p.taskId, ...(p.workspace ? { workspace: p.workspace } : {}) }
      await q.query('INSERT INTO bot_local_tasks(org_user_id, task_id, ticket_id, launch, expires_at) VALUES ($1, $2, $3, $4, $5)',
        [user, p.taskId, p.ticketId, launch, expires])
      await this.d.bot.toUser(q, user, { type: 'local_task', local_task: { task_id: p.taskId, op: 'launch', title: p.title, ticket_id: p.ticketId, prompt: p.prompt, expires_at: expires.toISOString() } })
      return true
    })
    if (!opened) return { accepted: false, reason: '用户的设备都不在线，本机任务没有发出' }
    c.launching++
    try {
      for (;;) {
        const row = (await this.d.db.query('SELECT state, reason, device_id FROM bot_local_tasks WHERE org_user_id = $1 AND task_id = $2', [user, p.taskId])).rows[0]
        if (!row) return { accepted: false, reason: 'the request is gone' }
        if (row.state === 'accepted') return { accepted: true }
        if (row.state === 'declined') return { accepted: false, reason: row.reason ? `用户拒绝了本机任务：${row.reason}` : '用户拒绝了本机任务' }
        if (row.state === 'expired') return { accepted: false, reason: '没有设备在时限内确认本机任务' }
        // A device that accepted and finished (or was stopped) within one poll interval still ran the task.
        if (row.state === 'ended') return row.device_id ? { accepted: true } : { accepted: false, reason: row.reason ?? 'the task was stopped' }
        if (c.closed) throw new Error('engine disconnected')
        await new Promise(r => setTimeout(r, 1000))
        await this.expireLocalTasks(user)
      }
    } finally { c.launching-- }
  }
  /** Requests nobody answered in time count as declined; the devices drop their cards. */
  async expireLocalTasks(user?: string) {
    const due = (await this.d.db.query(`SELECT org_user_id, task_id FROM bot_local_tasks WHERE state = 'requested' AND expires_at <= now()
      ${user ? 'AND org_user_id = $1' : ''} LIMIT 100`, user ? [user] : [])).rows
    for (const t of due) {
      await tx(this.d.db, async q => {
        await this.d.bot.lockUser(q, t.org_user_id)
        const r = await q.query(`UPDATE bot_local_tasks SET state = 'expired', answered_at = now() WHERE org_user_id = $1 AND task_id = $2 AND state = 'requested'`,
          [t.org_user_id, t.task_id])
        if (r.rowCount) await this.d.bot.toUser(q, t.org_user_id, { type: 'local_task', local_task: { task_id: t.task_id, op: 'settled', state: 'expired' } })
      })
    }
  }
  private async taskInput(user: string, p: any) {
    if (typeof p.taskId !== 'string' || typeof p.inputId !== 'string' || typeof p.text !== 'string') throw new RpcError(E.params, 'taskId, inputId and text are required')
    return tx(this.d.db, async q => {
      await this.d.bot.lockUser(q, user)
      const row = (await q.query('SELECT state, device_id, cloud_task_id FROM bot_local_tasks WHERE org_user_id = $1 AND task_id = $2', [user, p.taskId])).rows[0]
      // A cloud task takes approvals and answers to its own questions (its card on the device), not free text.
      if (row?.state !== 'accepted' || row.cloud_task_id) return { delivered: false }
      // Kept on the device's event stream, so it arrives when the device reconnects.
      await this.d.bot.toDevice(q, user, row.device_id, { type: 'local_task', local_task: { task_id: p.taskId, op: 'input', input_id: p.inputId, text: p.text } })
      return { delivered: true }
    })
  }
  private async taskStop(user: string, p: any) {
    if (typeof p.taskId !== 'string') throw new RpcError(E.params, 'taskId is required')
    const reason = typeof p.reason === 'string' ? p.reason : ''
    const end = (q: Queryable) => q.query("UPDATE bot_local_tasks SET state = 'ended', reason = $3 WHERE org_user_id = $1 AND task_id = $2 AND state IN ('requested', 'accepted')",
      [user, p.taskId, reason || 'stopped'])
    const cloud = await tx(this.d.db, async q => {
      await this.d.bot.lockUser(q, user)
      const row = (await q.query('SELECT state, device_id, cloud_task_id FROM bot_local_tasks WHERE org_user_id = $1 AND task_id = $2', [user, p.taskId])).rows[0]
      if (!row || (row.state !== 'requested' && row.state !== 'accepted')) return undefined
      // In the cloud the task stays open until the orchestrator has cancelled it, so a failed cancel can be retried.
      if (row.cloud_task_id) return row.cloud_task_id as string
      await end(q)
      const ev = { type: 'local_task', local_task: { task_id: p.taskId, op: 'stop', reason } }
      // Not answered yet: every device drops the card. Running: the device stops the worker.
      if (row.state === 'requested') await this.d.bot.toUser(q, user, ev)
      else await this.d.bot.toDevice(q, user, row.device_id, ev)
      return undefined
    })
    if (cloud) {
      // Cancelling gives the workspace lease back to the device, as the card's own cancel does. A 409 is a task that
      // already ended (it is neither running nor paused): nothing is left to stop.
      try {
        await this.d.orch('POST', `/internal/v1/tasks/${encodeURIComponent(cloud)}/cancel`)
      } catch (e) {
        if ((e as any)?.status !== 409) throw new RpcError(E.retry, `could not cancel cloud task ${cloud}: ${(e as Error).message}`)
      }
      await tx(this.d.db, async q => { await this.d.bot.lockUser(q, user); await end(q) })
    }
    return { ok: true }
  }

  // ---------- schedules ----------
  private check(s: any): Schedule {
    const ok = s && typeof s.id === 'string' && s.id && typeof s.at === 'string' && typeof s.timezone === 'string' && s.action &&
      (s.action.kind === 'notify' || s.action.kind === 'trigger') && typeof s.action.text === 'string' && s.createdBy && typeof s.createdBy.id === 'string'
    if (!ok) throw new RpcError(E.params, 'schedule needs id, at, timezone, action {kind notify|trigger, text} and createdBy')
    try { validate(s) } catch (e) { throw new RpcError(E.params, (e as Error).message) }
    return s
  }
  async upsertSchedules(user: string, list: unknown[], replace = false) {
    const scheds = list.map(s => this.check(s))
    await tx(this.d.db, async q => {
      await this.d.bot.lockUser(q, user)
      await this.member(q, user)
      if (replace) await q.query('DELETE FROM bot_schedules WHERE org_user_id = $1 AND NOT (schedule_id = ANY($2))', [user, scheds.map(s => s.id)])
      for (const s of scheds) {
        // Resume after the last occurrence handled, so an echo of a fired schedule does not fire again.
        const r = (await q.query(`SELECT GREATEST((SELECT last_at FROM bot_schedules WHERE org_user_id = $1 AND schedule_id = $2),
          (SELECT max(at) FROM bot_schedule_fired WHERE org_user_id = $1 AND schedule_id = $2)) AS last`, [user, s.id])).rows[0]
        const last = r.last ? new Date(r.last).getTime() : null
        const next = nextAfter(s, last)
        await q.query(`INSERT INTO bot_schedules(org_user_id, schedule_id, schedule, next_at, last_at) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (org_user_id, schedule_id) DO UPDATE SET schedule = EXCLUDED.schedule, next_at = EXCLUDED.next_at, last_at = EXCLUDED.last_at, updated_at = now()`,
        [user, s.id, s, next === null ? null : new Date(next), last === null ? null : new Date(last)])
      }
    })
  }
  replaceSchedules(user: string, list: unknown[]) { return this.upsertSchedules(user, list, true) }

  /**
   * Fires due occurrences, one schedule per transaction. Several replicas share the work: each takes the schedule's
   * owner first and skips an owner someone else is working on.
   *
   * The user lock comes before the schedule row, the order every other writer of these tables uses (schedule writes
   * from the engine, the departure cleanup). Locking the row first would let this transaction and a `schedule.set`
   * wait on each other, and Postgres would abort one of them.
   */
  async tick() {
    if (this.ticking) return
    this.ticking = true
    const busy: string[] = []
    try {
      for (let i = 0; i < 100; i++) {
        const fired = await tx(this.d.db, async q => {
          // Not while a device that is online runs the member's bot: it fires its own, from the same schedules (the bot
          // workspace followed it). An offline one cannot, so the cloud stands in, as before replication. And not before the
          // cloud's engine caught up with the device: this copy is from before it, and may hold what was done or
          // cancelled there.
          const due = (await q.query(`SELECT s.org_user_id, s.schedule_id FROM bot_schedules s WHERE s.next_at <= now() AND NOT (s.org_user_id = ANY($1))
              AND NOT EXISTS (SELECT 1 FROM bot_instances i JOIN device_presence p ON p.device_id = i.device_id
                WHERE i.org_user_id = s.org_user_id AND i.state = 'active' AND i.kind = 'device' AND p.seen_at > now() - make_interval(secs => $2))
              AND NOT EXISTS (SELECT 1 FROM bot_daily_runners r WHERE r.org_user_id = s.org_user_id AND r.catch_up)
            ORDER BY s.next_at LIMIT 1`, [busy, this.d.cfg.presenceWindowS])).rows[0]
          if (!due) return undefined
          // Another replica (or a write of the same user) holds the lock: leave this owner to it and look further.
          if (!(await this.d.bot.tryLockUser(q, due.org_user_id))) { busy.push(due.org_user_id); return { user: undefined } }
          const row = (await q.query(`SELECT org_user_id, schedule_id, schedule, last_at FROM bot_schedules
            WHERE org_user_id = $1 AND schedule_id = $2 AND next_at <= now() FOR UPDATE`, [due.org_user_id, due.schedule_id])).rows[0]
          // Gone or no longer due while we were taking the lock.
          if (!row) return { user: undefined }
          const s = row.schedule as Schedule
          const now = Date.now()
          const last = row.last_at ? new Date(row.last_at).getTime() : null
          let occ: number | null, next0: number | null
          try { occ = latestDue(s, last, now); next0 = nextAfter(s, occ ?? last ?? now) } catch (e) {
            // One schedule that cannot be computed must not block the queue: park it.
            this.log(`daily: schedule ${s.id} of ${row.org_user_id} parked: ${(e as Error).message}`)
            await q.query('UPDATE bot_schedules SET next_at = NULL WHERE org_user_id = $1 AND schedule_id = $2', [row.org_user_id, s.id])
            return { user: undefined }
          }
          let user: string | undefined
          if (occ !== null) {
            const ins = await q.query('INSERT INTO bot_schedule_fired(org_user_id, schedule_id, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [row.org_user_id, s.id, new Date(occ)])
            if (ins.rowCount) { await this.fire(q, row.org_user_id, s, occ, now); user = row.org_user_id }
          }
          const handled = occ ?? last
          const next = next0
          await q.query('UPDATE bot_schedules SET last_at = $3, next_at = $4 WHERE org_user_id = $1 AND schedule_id = $2',
            [row.org_user_id, s.id, handled === null ? null : new Date(handled), next === null ? null : new Date(next)])
          return { user }
        })
        if (!fired) break
        // The engine hears schedule.fired from whichever replica holds it.
        if (fired.user) await this.d.db.query("SELECT pg_notify('cloister_bot_wake', $1)", [fired.user])
      }
    } finally { this.ticking = false }
  }
  private async fire(q: pg.PoolClient, user: string, s: Schedule, occ: number, now: number) {
    const at = new Date(occ).toISOString()
    const key = sha256(`${user}|${s.id}|${at}`).slice(0, 32)
    const late = now - occ > this.d.cfg.scheduleLateS * 1000
    await this.d.bot.lockUser(q, user)
    if (s.action.kind === 'notify') {
      const when = new Intl.DateTimeFormat('zh-CN', { timeZone: s.timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(occ)
      await this.d.bot.fanOut(q, user, [{
        id: `out_sched_${key}`, channel: fromEngine(s.action.channel) ?? { source: 'client', thread: 'main', address: {} }, kind: 'notice', purpose: 'attention',
        at: new Date(now).toISOString(), text: late ? `（原定 ${when}）${s.action.text}` : s.action.text
      }])
    } else {
      const ch = fromEngine(s.action.channel) ?? { source: 'client', thread: 'main', address: {} }
      // ADR 0008 决定 1: the org bot's patrol schedules are machine-made — human:false with a system actor,
      // so they pass its trustedSources as non-human input. A member's own reminders stay human.
      const machine = user === ORG_BOT
      await this.d.bot.route(q, user, {
        // Answered in the conversation that asked for it (the action's channel, host interface v1), else the client main thread.
        id: `trg_sched_${key}`, source: 'schedule', threads: [{ source: ch.source, id: ch.thread }, { source: 'schedule', id: s.id }],
        actor: machine ? { source: 'schedule', id: 'system' } : s.createdBy, human: !machine, at,
        text: s.action.text, channel: ch, meta: { schedule_id: s.id, occurrence: at, ...(late ? { late: true } : {}) }
      })
    }
  }
}
