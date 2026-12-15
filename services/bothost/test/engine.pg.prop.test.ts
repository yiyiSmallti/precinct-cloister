// Postgres-backed property tests for the bot host's side of the cloud engine connection (daily.ts DailyHost: hello and
// its claim in bot_daily_runners, delivery, and what the engine asks of the host), with two bot host replicas sharing a throwaway database built from the services' own
// migrations. Skipped without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B35 an engine could attach on a second replica while another replica held a live attachment for the same member:
//       across replicas the attachment is claimed, so at most one engine per member is attached at a time
//   B45 two hellos on the same replica could both attach: the slot is reserved before the claim is awaited (same property)
//   B38 an engine that hung up while its claim was running left the claim behind (attached, fresh), so no replica
//       would take the member's next engine until the claim went stale
//   B41 a trigger the engine acknowledged was marked done even when a switch to a device had meanwhile handed it to a
//       device turn, so the device never got it: the acknowledgement must be fenced against device turns
//   B37 a reply the cloud engine sent after the member switched the bot to a device still went out
//   B53 a local task a device accepted and finished within one poll was not reported to the engine as accepted
//   B54 whether the engine may launch local tasks (task.local) was decided after delivery had been scheduled, so with a
//       slow device lookup the host's first requests went out before the hello result
//   B76 after the member left, writes the engine had queued (schedules, local tasks) were still stored
//   B80 the org bot's hello carried no observedSources, so a real engine ignored every group message
//   B82 a button click the engine asked to hear of went to a cloud engine that no longer ran the bot
//   B88 a hand-over to a device did not wait for an engine to hear the reminders fired while none was attached, so the
//       device found them still due and sent them again
//   B135 a queued project plan.update reached the cloud engine with the control's own params (expectedTicketId, ...)
//        where the engine's plan.update takes { id, change }: the start/return of an assignee never applied
//   B113 (1) a project task update was taken as delivered when the engine had stored it but not yet replicated it, and
//        (2) the rows the change stream refused from the cloud engine (a device runs the bot) were only logged: the
//        engine was not told to restore them from the stream's version
//   B87 when the bot came back to the cloud while its engine stayed attached, the replay never ended the catch-up, so
//       reminders were held back for good
//   B96 a local task running as a cloud task was recorded as ended even when cancelling the cloud task failed
//   B139 a member's cloud engine was not told its primary form is the cloud (primary: cloud), so project Issues skipped
//       the start gate
// The engines are stand-in sockets speaking the daily-tools host wire format (one JSON-RPC message per line), the
// same stand-in as engine-wire.prop.test.ts; the host's other dependencies are stand-ins that do nothing.
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, skipWithoutPg, waitForLockWaiters, type TestDb } from '../../access/test/pg-harness.ts'

const KEY = 'service-token-for-tests'
const hostToken = (u: string, r: string) => {
  const p = Buffer.from(JSON.stringify({ u, r, o: 'org1' })).toString('base64url')
  return `${p}.${createHmac('sha256', KEY).update(`daily-host/1|${p}`).digest('base64url')}`
}
class FakeSocket extends EventEmitter {
  out: any[] = []
  /** Every frame the host wrote, in wire order (requests to the engine included). */
  wire: any[] = []
  private buf = ''
  closed = false
  /** Answers the host's own requests to the engine (replica.apply, source.deliver, ...). */
  onRequest?: (method: string, params: any) => Promise<unknown>
  setNoDelay() { return this }
  write(s: string) {
    this.buf += s
    for (let i; (i = this.buf.indexOf('\n')) >= 0;) {
      const m = JSON.parse(this.buf.slice(0, i)); this.buf = this.buf.slice(i + 1)
      this.wire.push(m)
      if (m.method && m.id !== undefined && this.onRequest) {
        // An answer `{ rpcError: { code, message } }` goes back as a JSON-RPC error.
        void this.onRequest(m.method, m.params).then((result: any) => this.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: m.id,
          ...(result?.rpcError ? { error: result.rpcError } : { result }) }) + '\n')))
      } else this.out.push(m)
    }
    return true
  }
  destroy() { if (!this.closed) { this.closed = true; setImmediate(() => this.emit('close')) } return this }
  end() { return this.destroy() }
}

let t: TestDb, hosts: any[] = []
/** What the bot host sent out for members (fanOut), the devices online for the hello, and the orchestrator stand-in. */
const sent: string[] = []
let online: string[] = []
/** How long the device presence lookup takes (the bot API's onlineDevices). */
let onlineDelayMs = 0
let orch: (method: string, path: string) => Promise<any> = async () => ({})
/** The sync service stand-in (the host's syncAs) and the cloud lease the bot API holds (renew: taken again). */
const syncDefault = async (): Promise<any> => ({ changes: [], last_seq: 0, events: [], length: 0 })
let sync: (user: string, method: string, path: string, body?: any) => Promise<any> = syncDefault
let lease: (user: string, renew: boolean) => Promise<string | undefined> = async () => undefined
const logs: string[] = []
const projectDraftCalls: { method: string; path: string; body: unknown }[] = []
before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  const { DailyHost } = await import('../src/daily.ts')
  const { ensureEdition } = await import('@precinct/cloister-access/policy')
  await ensureEdition(t.db)
  const bot = {
    lockUser: (c: any, u: string) => c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [727006, u]),
    onlineDevices: async () => { if (onlineDelayMs) await new Promise(r => setTimeout(r, onlineDelayMs)); return online }, fanOut: async (_c: any, user: string, msgs: any[]) => { for (const m of msgs) sent.push(`${user}|${m.id}`) },
    route: async () => false, toUser: async () => {}, toDevice: async () => {}, cloudLease: (u: string, renew = false) => lease(u, renew)
  }
  // A third replica that also runs the member bots' project bridge (project.ts registerProject, on its own Fastify app).
  const { default: Fastify } = await import('fastify')
  const { registerProject } = await import('../src/project.ts')
  const project = registerProject(Fastify(), { cfg: {} as any, db: t.db, bot: bot as any, orch: (m: string, path: string) => orch(m, path), body: (() => { throw new Error('unused') }) as any,
    deviceAuth: (() => { throw new Error('unused') }) as any, serviceAuth: () => {}, validateTask: () => ({ ok: true }) } as any)
  const mk = (extra: object = {}) => new DailyHost({ ...extra, cfg: { serviceToken: KEY, orgId: 'org1', localTasks: 'off', presenceWindowS: 90, dailyIdleS: 600, localTaskAnswerS: 600, databaseUrl: t.url } as any,
    db: t.db, bot: bot as any, orch: (m: string, path: string) => orch(m, path), syncAs: (u: string, m: string, path: string, b?: unknown) => sync(u, m, path, b), log: m => logs.push(m) } as any)
  hosts = [mk(), mk(), mk({ project }), mk({ projectAs: async (method: string, path: string, body: unknown) => {
    projectDraftCalls.push({ method, path, body })
    return { id: 'proposal-1', project_id: 'p1', state: 'proposed', created: true }
  } })]
})
after(async () => { if (!skipWithoutPg) await t?.drop() })

let n = 0
async function member() {
  const u = `u${++n}`
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1)', [u])
  return u
}
/** An engine dials replica `h` and says hello; resolves with the socket and the hello's answer. */
function engine(h: number, user: string, waitMs = 5000) {
  const sock = new FakeSocket()
  ;(hosts[h] as any).accept(sock)
  const id = `hello-${++n}`
  sock.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'host.hello', params: { protocol: 'daily-tools-host/1', token: hostToken(user, `run_${n}`) } }) + '\n'))
  const answer = (async () => {
    for (const end = Date.now() + waitMs; Date.now() < end; await new Promise(r => setTimeout(r, 2))) {
      const a = sock.out.find(o => o.id === id); if (a) return a
    }
    return undefined // a connection that closed gets no answer
  })()
  return { sock, answer }
}
const ok = (a: any) => !!a?.result?.host
async function hangUpAll(socks: FakeSocket[]) {
  for (const s of socks) s.destroy()
  await new Promise(r => setTimeout(r, 30))
}

test('at most one engine per member is attached across replicas, however their hellos interleave (B35)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.nat(1), { minLength: 2, maxLength: 4 }), async replicas => {
    const u = await member()
    const engines = replicas.map(h => engine(h, u))
    const answers = await Promise.all(engines.map(e => e.answer))
    try {
      assert.equal(answers.filter(ok).length, 1, `hellos on replicas ${JSON.stringify(replicas)}: ${JSON.stringify(answers.map(a => a?.error?.code ?? (a ? 'ok' : 'none')))}`)
    } finally { await hangUpAll(engines.map(e => e.sock)) }
  }), { numRuns: 30 })
})

test('an engine that hangs up while its claim runs leaves no claim behind: the next engine attaches on any replica (B38)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.nat(1), fc.nat(1), fc.boolean(), async (first, next, existing) => {
    const u = await member()
    // A row from an earlier runner (not attached), or none: the claim then inserts it.
    if (existing) await t.db.query("INSERT INTO bot_daily_runners(org_user_id, runner_id, attached, replica, seen_at) VALUES ($1, 'run_old', false, 'gone', now())", [u])
    // Hold the claim from another connection so the engine can hang up while it waits.
    const holder = await t.db.connect()
    await holder.query('BEGIN')
    await holder.query('LOCK TABLE bot_daily_runners IN SHARE ROW EXCLUSIVE MODE')
    const e1 = engine(first, u, 300)
    try {
      await waitForLockWaiters(t.db, 1)
      e1.sock.destroy()
      await new Promise(r => setTimeout(r, 20))
    } finally { await holder.query('COMMIT'); holder.release() }
    // Its hello finishes (unanswered: the connection is gone) once the claim has run.
    assert.equal(ok(await e1.answer), false, 'the engine that hung up is not attached')
    const e2 = engine(next, u)
    const a2 = await e2.answer
    try {
      assert.equal(ok(a2), true, `the next engine on replica ${next} attaches: ${JSON.stringify(a2?.error ?? null)}`)
    } finally { await hangUpAll([e2.sock]) }
  }), { numRuns: 30 })
})

test('a trigger the cloud engine acknowledges after a switch handed it to a device turn stays with that turn (B41)', { skip: skipWithoutPg }, async () => {
  // count triggers are waiting; the switch to a device happens while the engine is storing trigger `at` (or never).
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }).chain(count => fc.tuple(fc.constant(count), fc.option(fc.nat(count - 1), { nil: undefined }))), fc.nat(1),
    async ([count, at], replica) => {
      const u = await member()
      await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
      const ids = Array.from({ length: count }, (_, i) => `trg_${u}_${i}`)
      for (const id of ids) await t.db.query('INSERT INTO bot_triggers(org_user_id, trigger_id, trigger) VALUES ($1, $2, $3)',
        [u, id, { id, source: 'client', text: id, channel: { source: 'client', thread: 'main', address: {} } }])
      const delivered: string[] = []
      let handed: string[] = []
      const e = engine(replica, u)
      e.sock.onRequest = async (method, params) => {
        if (method === 'replica.apply') return { applied: 0 }
        if (method !== 'source.deliver') return {}
        const id = params.trigger.id
        delivered.push(id)
        if (at !== undefined && id === ids[at]) {
          // The member switches the bot to a device while the engine stores this trigger: the device instance becomes
          // active and the pending triggers go to its turn, as activation does under the member's lock.
          await t.db.query("UPDATE bot_instances SET state = 'standby' WHERE org_user_id = $1", [u])
          await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state) VALUES ($1, $2, 'device', $3, 'active')", [`bi_dev_${u}`, u, `dev_${u}`])
          handed = (await t.db.query("UPDATE bot_triggers SET turn_id = 'turn_dev' WHERE org_user_id = $1 AND NOT done RETURNING trigger_id", [u])).rows.map(r => r.trigger_id)
        }
        return { stored: true }
      }
      const a = await e.answer
      try {
        assert.ok(a?.result?.host, 'the engine attached')
        const host = hosts.find(h => (h as any).conns.get(u) !== undefined)
        for (const end = Date.now() + 5000; Date.now() < end && !(host as any).flushing.has(u);) await new Promise(r => setTimeout(r, 2))
        while ((host as any).flushing.has(u)) await (host as any).flushing.get(u)
        const done = new Set((await t.db.query('SELECT trigger_id FROM bot_triggers WHERE org_user_id = $1 AND done', [u])).rows.map(r => r.trigger_id))
        for (const id of ids) {
          const expected = !handed.includes(id) && delivered.includes(id)
          assert.equal(done.has(id), expected, `${id}: handed to the device turn ${handed.includes(id)}, delivered ${delivered.includes(id)}`)
        }
        if (at === undefined) assert.deepEqual(delivered, ids, 'without a switch every trigger is delivered, in order')
        else assert.deepEqual(delivered, ids.slice(0, at + 1), 'nothing is delivered to the cloud after the switch')
      } finally { await hangUpAll([e.sock]) }
    }), { numRuns: 40 })
})

/** The engine asks the host something and waits for the answer. */
async function call(e: { sock: FakeSocket }, method: string, params: unknown) {
  const id = `req-${++n}`
  e.sock.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'))
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise(r => setTimeout(r, 2))) {
    const a = e.sock.out.find(o => o.id === id); if (a) return a
  }
  throw new Error(`no answer to ${method}`)
}
/** A member whose cloud engine is attached on replica h and has replayed (its first flush done). */
async function attached(h = 0, onRequest?: (method: string, params: any) => Promise<unknown>) {
  const u = await member()
  await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
  const e = engine(h, u)
  e.sock.onRequest = onRequest ?? (async m => m === 'replica.apply' ? { applied: 0 } : {})
  assert.ok(ok(await e.answer), 'attached')
  await settle(h, u)
  return { u, e, host: hosts[h] }
}
async function settle(h: number, u: string) {
  const host = hosts[h] as any
  for (const end = Date.now() + 200; Date.now() < end && !host.flushing.has(u);) await new Promise(r => setTimeout(r, 2))
  while (host.flushing.has(u)) await host.flushing.get(u)
}
async function toDevice(u: string) {
  await t.db.query("UPDATE bot_instances SET state = 'standby' WHERE org_user_id = $1", [u])
  await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state) VALUES ($1, $2, 'device', $3, 'active')", [`bi_dev_${u}`, u, `dev_${u}`])
}
const schedule = (id: string, user: string) => ({ id, at: new Date(Date.now() + 3600_000).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'notify', text: id }, createdBy: { id: user } })

test('a reply the cloud engine sends goes out only while the cloud runs the bot (B37)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }), async switches => {
    const { u, e } = await attached()
    try {
      let onDevice = false
      for (const [k, sw] of switches.entries()) {
        if (sw && !onDevice) { await toDevice(u); onDevice = true }
        const id = `out_${u}_${k}`
        const a = await call(e, 'channel.send', { message: { id, channel: { source: 'client', thread: 'main', address: {} }, kind: 'reply', text: 'hi', at: new Date().toISOString() } })
        assert.equal(sent.includes(`${u}|${id}`), !onDevice, `reply ${k} (bot on ${onDevice ? 'a device' : 'the cloud'}): ${JSON.stringify(a.result ?? a.error)}`)
        assert.equal(a.result?.status, onDevice ? 'dropped' : 'sent')
      }
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 20 })
})

test('once a member has left, nothing the engine asks to store for them is stored, however it was queued (B76)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 3 }), async (beforeN, afterN) => {
    const { u, e } = await attached()
    try {
      for (let i = 0; i < beforeN; i++) assert.ok((await call(e, 'schedule.set', { schedule: schedule(`b${i}`, u) })).result?.ok)
      // The departure commits from elsewhere (access, the leave worker on another replica): the socket stays open here.
      await t.db.query('UPDATE users SET left_at = now() WHERE org_user_id = $1', [u])
      for (let i = 0; i < afterN; i++) {
        const a = await call(e, i % 2 ? 'schedule.sync' : 'schedule.set', i % 2 ? { schedules: [schedule(`a${i}`, u)] } : { schedule: schedule(`a${i}`, u) })
        assert.ok(a.error, `a write after leaving is refused: ${JSON.stringify(a.result)}`)
      }
      const ids = (await t.db.query('SELECT schedule_id FROM bot_schedules WHERE org_user_id = $1 ORDER BY schedule_id', [u])).rows.map(r => r.schedule_id)
      assert.deepEqual(ids, Array.from({ length: beforeN }, (_, i) => `b${i}`), 'only what was stored before the departure')
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 20 })
})

test('the hello tells an engine what it is: the org bot observes group sources; a member\'s engine is the cloud primary (B80, B139)', { skip: skipWithoutPg }, async () => {
  const { DailyHost: _d, OBSERVED_SOURCES } = await import('../src/daily.ts')
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.nat(1), async (orgBot, h) => {
    const u = orgBot ? 'org:bot' : await member()
    if (orgBot) await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('org:bot', 'org bot') ON CONFLICT DO NOTHING")
    const e = engine(h, u)
    e.sock.onRequest = async m => m === 'replica.apply' ? { applied: 0 } : {}
    const a = await e.answer
    try {
      assert.ok(ok(a), JSON.stringify(a?.error))
      if (orgBot) assert.deepEqual(a.result.observedSources, OBSERVED_SOURCES, 'the org bot is told which sources it observes')
      else assert.equal(a.result.primary, 'cloud', 'a member\'s cloud engine is told it is the primary form')
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 12 })
})

test('a click the engine asked to hear of reaches the engine only while the cloud runs the bot, and waits until then (B82)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), async cloudNow => {
    const settled: string[] = []
    const { u, e } = await attached(0, async (m, p) => { if (m === 'action.settled') settled.push(p.messageId); return m === 'replica.apply' ? { applied: 0 } : {} })
    try {
      if (!cloudNow) await toDevice(u)
      await t.db.query('INSERT INTO bot_outbox(org_user_id, message_id, message) VALUES ($1, $2, $3)', [u, `m_${u}`, { id: `m_${u}`, kind: 'proposal', text: 'ok?' }])
      await t.db.query("INSERT INTO bot_actions(org_user_id, message_id, action_id, kind, report) VALUES ($1, $2, 'yes', 'confirm', true)", [u, `m_${u}`])
      hosts[0].flush(u); await settle(0, u)
      const acked = (await t.db.query('SELECT acked FROM bot_actions WHERE org_user_id = $1', [u])).rows[0].acked
      assert.deepEqual([settled, acked], cloudNow ? [[`m_${u}`], true] : [[], false])
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 12 })
})

test('when the bot comes back to the cloud while its engine stays attached, the replay ends the catch-up (B87)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async backs => {
    const { u, e } = await attached()
    try {
      for (let i = 0; i < backs; i++) {
        // bot.ts on the switch back: catch_up is set while the engine that replayed long ago is still attached.
        await t.db.query('UPDATE bot_daily_runners SET catch_up = true WHERE org_user_id = $1', [u])
        hosts[0].flush(u); await settle(0, u)
        const r = (await t.db.query('SELECT catch_up FROM bot_daily_runners WHERE org_user_id = $1', [u])).rows[0]
        assert.equal(r.catch_up, false, `after switch back ${i + 1}`)
      }
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 10 })
})

test('stopping a local task that runs as a cloud task ends it only once the cloud task is cancelled (B96)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(200, 409, 500, 502), { minLength: 1, maxLength: 3 }), async answers => {
    const { u, e } = await attached()
    try {
      await t.db.query("INSERT INTO bot_local_tasks(org_user_id, task_id, ticket_id, launch, expires_at, state, cloud_task_id, device_id) VALUES ($1, 'lt1', 'tk1', '{}', now() + interval '1 hour', 'accepted', $3, $2)", [u, `dev_${u}`, `task_c_${u}`])
      let ended = false
      for (const status of answers) {
        orch = async (_m, path) => { if (path.endsWith('/cancel') && status !== 200) throw Object.assign(new Error(`HTTP ${status}`), { status }); return {} }
        const a = await call(e, 'task.stop', { taskId: 'lt1', reason: 'enough' })
        const state = (await t.db.query("SELECT state FROM bot_local_tasks WHERE org_user_id = $1 AND task_id = 'lt1'", [u])).rows[0].state
        const cancelled = status === 200 || status === 409
        if (cancelled) ended = true
        assert.equal(state, ended ? 'ended' : 'accepted', `cancel answered ${status}`)
        assert.equal(!!a.error, !ended, 'the engine is told to retry while the task is still open')
        if (ended) break
      }
    } finally { orch = async () => ({}); await hangUpAll([e.sock]) }
  }), { numRuns: 20 })
})

test('a local task a device accepted is reported accepted, also when it ended before the next poll (B53)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('accepted', 'ended-ran', 'ended-stopped', 'declined'), async outcome => {
    const cfg = (hosts[0] as any).d.cfg
    cfg.localTasks = 'online'; online = ['dev_x']
    const { u, e } = await attached()
    try {
      const answer = call(e, 'task.launch', { taskId: 'lt1', ticketId: 'tk1', prompt: 'p', title: 't' })
      for (const end = Date.now() + 3000; Date.now() < end && !(await t.db.query('SELECT 1 FROM bot_local_tasks WHERE org_user_id = $1', [u])).rowCount;) await new Promise(r => setTimeout(r, 5))
      // The device answers (and may finish) between two polls of the host.
      const upd = { accepted: ["accepted", 'dev_x', null], 'ended-ran': ['ended', 'dev_x', null], 'ended-stopped': ['ended', null, 'stopped'], declined: ['declined', null, 'busy'] }[outcome]!
      await t.db.query("UPDATE bot_local_tasks SET state = $2, device_id = $3, reason = $4 WHERE org_user_id = $1 AND task_id = 'lt1'", [u, ...upd])
      const a = await Promise.race([answer, new Promise<any>(r => setTimeout(() => r({ timeout: true }), 3500))])
      assert.ok(!a.timeout, `the launch was answered after the device's ${outcome}`)
      assert.equal(a.result?.accepted, outcome === 'accepted' || outcome === 'ended-ran', JSON.stringify(a.result))
    } finally { cfg.localTasks = 'off'; online = []; await hangUpAll([e.sock]) }
  }), { numRuns: 8 })
})

test('the hello result goes out before any request of the host, and offers task.local exactly when a device is online (B54)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 40 }), fc.boolean(), fc.boolean(), async (delay, localOnline, deviceOnline) => {
    const cfg = (hosts[0] as any).d.cfg
    cfg.localTasks = localOnline ? 'online' : 'off'; online = deviceOnline ? ['dev_x'] : []; onlineDelayMs = delay
    const u = await member()
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
    const e = engine(0, u)
    e.sock.onRequest = async m => m === 'replica.apply' ? { applied: 0 } : {}
    try {
      const a = await e.answer
      assert.ok(ok(a), JSON.stringify(a?.error))
      await settle(0, u)
      const helloAt = e.sock.wire.findIndex(f => f.id === a.id && f.result)
      const firstRequest = e.sock.wire.findIndex(f => f.method)
      assert.ok(firstRequest < 0 || helloAt < firstRequest, `wire order: ${JSON.stringify(e.sock.wire.map(f => f.method ?? 'hello result'))}`)
      assert.equal(a.result.capabilities.includes('task.local'), localOnline && deviceOnline)
    } finally { cfg.localTasks = 'off'; online = []; onlineDelayMs = 0; await hangUpAll([e.sock]) }
  }), { numRuns: 20 })
})

test('a hand-over to a device first has an engine hear every reminder fired without one, starting one if none is attached (B88)', { skip: skipWithoutPg }, async () => {
  // fired: reminders the host fired while no engine heard them; attachedFirst: the engine is already attached (and has
  // replayed) when they are fired, else none is and the orchestrator starts one startDelay ms after it is asked.
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.boolean(), fc.integer({ min: 0, max: 300 }), async (fired, attachedFirst, startDelay) => {
    const heard: string[] = []
    let idleAt = -1
    const onRequest = async (m: string, p: any) => {
      if (m === 'schedule.fired') heard.push(`${p.id}@${p.at}`)
      if (m === 'engine.idle') { idleAt = heard.length; return { quiescent: true } }
      return m === 'replica.apply' ? { applied: 0 } : {}
    }
    const socks: FakeSocket[] = []
    let u: string
    let started = 0
    if (attachedFirst) {
      const a = await attached(0, onRequest)
      u = a.u; socks.push(a.e.sock)
    } else {
      u = await member()
      await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
    }
    orch = async (m, path) => {
      if (m === 'POST' && path === `/internal/v1/daily/${u}`) {
        started++
        setTimeout(() => { const e = engine(0, u); e.sock.onRequest = onRequest; socks.push(e.sock) }, startDelay)
        return { runner_id: `run_${u}`, started: true }
      }
      return {}
    }
    const want: string[] = []
    for (let i = 0; i < fired; i++) {
      const at = new Date(Date.UTC(2026, 0, 1, 8, i))
      await t.db.query('INSERT INTO bot_schedule_fired(org_user_id, schedule_id, at) VALUES ($1, $2, $3)', [u, `sch_${i}`, at])
      want.push(`sch_${i}@${at.toISOString()}`)
    }
    try {
      await hosts[0].handOver(u)
      assert.deepEqual(heard, want, `attached first ${attachedFirst}, runners started ${started}: the engine heard every fired reminder, in order, before the hand-over ended`)
      assert.equal((await t.db.query('SELECT 1 FROM bot_schedule_fired WHERE org_user_id = $1 AND NOT acked', [u])).rowCount, 0)
      assert.equal(started, attachedFirst ? 0 : 1, 'a runner is started only when no engine is attached')
      assert.equal(idleAt, want.length, 'the engine is asked to go idle only after hearing them')
    } finally { orch = async () => ({}); await hangUpAll(socks) }
  }), { numRuns: 15 })
})

test('a project task update is taken as delivered only once the engine says it replicated it; the rest stay queued, in order (B113)', { skip: skipWithoutPg }, async () => {
  // How the engine answers each queued update: stored and replicated, stored but not yet replicated, or retry later.
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('replicated', 'unreplicated', 'retry'), { minLength: 1, maxLength: 4 }), async plan => {
    const u = await member()
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
    await t.db.query("INSERT INTO bot_project_dispatches(project_id, issue_id, generation, org_user_id, trigger_id, after_seq, assignment) VALUES ('p1', $1, 1, $2, $3, 0, '{}')", [`iss_${u}`, u, `trg_${u}`])
    await t.db.query("INSERT INTO bot_project_tasks(org_user_id, assignment_id, ticket_id, trigger_id, task_id, spec) VALUES ($1, 'asg_1', $2, $3, $4, '{}')", [u, `tkt_${u}`, `trg_${u}`, `task_${u}`])
    const ids = plan.map((_, i) => `task_${u}:${i + 1}`)
    for (const id of ids) await t.db.query('INSERT INTO bot_project_task_updates(org_user_id, task_id, event_id, event) VALUES ($1, $2, $3, $4)',
      [u, `task_${u}`, id, { id, kind: 'report', state: 'working', final: false, text: id }])
    const heard: any[] = []
    const e = engine(2, u)
    e.sock.onRequest = async (m, p) => {
      if (m === 'replica.apply') return { applied: 0 }
      if (m !== 'task.update') return {}
      heard.push(p)
      const answer = plan[heard.length - 1] ?? 'retry'
      if (answer === 'retry') return { rpcError: { code: -32020, message: 'replication is not up yet' } }
      return { ok: true, replicated: answer === 'replicated' }
    }
    try {
      assert.ok(ok(await e.answer), 'attached')
      await settle(2, u)
      const acked = (await t.db.query('SELECT event_id FROM bot_project_task_updates WHERE org_user_id = $1 AND acked ORDER BY seq', [u])).rows.map(r => r.event_id)
      const firstNot = plan.findIndex(a => a !== 'replicated'), through = firstNot < 0 ? plan.length : firstNot
      assert.deepEqual(acked, ids.slice(0, through), `answers ${JSON.stringify(plan)}: only updates the engine replicated are taken, up to the first it did not`)
      assert.ok(heard.length >= Math.min(plan.length, through + 1), 'the first update not replicated was sent')
      assert.deepEqual(heard.slice(0, through + 1).map(h => h.event?.id), ids.slice(0, through + 1), 'sent in queue order')
      assert.ok(heard.every(h => h.requireReplica === true), 'every update asks the engine to replicate it first')
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 25 })
})

test('a linked project task\'s update reached through its local task card is taken as delivered only once the engine replicated it; plain local updates are not held', { skip: skipWithoutPg }, async () => {
  // Each queued local update: a project task's (its report carries the deliverable) or a plain one, and how the
  // engine answers it: stored and replicated, stored but not yet replicated, or (project only) retry later.
  const item = fc.oneof(
    fc.record({ project: fc.constant(true), answer: fc.constantFrom('replicated', 'unreplicated', 'retry') }),
    fc.record({ project: fc.constant(false), answer: fc.constantFrom('replicated', 'unreplicated') }))
  await fc.assert(fc.asyncProperty(fc.array(item, { minLength: 1, maxLength: 4 }), async plan => {
    const u = await member()
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
    await t.db.query("INSERT INTO bot_local_tasks(org_user_id, task_id, ticket_id, launch, expires_at, state) VALUES ($1, 'lt1', 'tk1', '{}', now() + interval '1 hour', 'accepted')", [u])
    const ids = plan.map((_, i) => `task_${u}:${i + 1}`)
    for (const [i, id] of ids.entries()) await t.db.query(`INSERT INTO bot_local_task_updates(org_user_id, task_id, event_id, event, require_replica)
      VALUES ($1, 'lt1', $2, $3, $4)`, [u, id, { id, kind: 'report', state: 'working', final: false, text: id }, plan[i].project])
    const heard: any[] = []
    const e = engine(2, u)
    e.sock.onRequest = async (m, p) => {
      if (m === 'replica.apply') return { applied: 0 }
      if (m !== 'task.update') return {}
      heard.push(p)
      const answer = plan[heard.length - 1]?.answer ?? 'retry'
      if (answer === 'retry') return { rpcError: { code: -32020, message: 'replication is not up yet' } }
      return { ok: true, replicated: answer === 'replicated' }
    }
    try {
      assert.ok(ok(await e.answer), 'attached')
      await settle(2, u)
      const acked = (await t.db.query('SELECT event_id FROM bot_local_task_updates WHERE org_user_id = $1 AND acked ORDER BY seq', [u])).rows.map(r => r.event_id)
      const firstNot = plan.findIndex(x => x.project && x.answer !== 'replicated'), through = firstNot < 0 ? plan.length : firstNot
      assert.deepEqual(acked, ids.slice(0, through), `plan ${JSON.stringify(plan)}: a project update leaves the queue only once replicated, and holds the ones after it`)
      assert.deepEqual(heard.slice(0, through + 1).map(h => h.event?.id), ids.slice(0, through + 1), 'sent in queue order')
      for (const h of heard) assert.equal(h.requireReplica === true, plan[ids.indexOf(h.event?.id)].project, `${h.event?.id}: only a project update asks the engine to replicate it first`)
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 25 })
})

test('the rows the change stream refused from the cloud engine go back to it with the stream\'s version, after one fresh lease (B113)', { skip: skipWithoutPg }, async () => {
  // n changes; refused: those the stream refuses under the cloud's lease; renewed: a fresh lease could be taken;
  // still: of the refused, those it refuses again under the fresh lease.
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }).chain(n => fc.tuple(fc.constant(n), fc.subarray([...Array(n).keys()]))).chain(([n, refused]) =>
    fc.tuple(fc.constant(n), fc.constant(refused), fc.boolean(), fc.subarray(refused))), async ([n, refused, renewed, still]) => {
    const { u, e } = await attached()
    const changes = Array.from({ length: n }, (_, i) => ({ table: 'note', pk: `k${i}`, op: 'upsert', row: { v: i }, at: '2026-01-01T00:00:00Z' }))
    const posts: string[] = []
    lease = async (_u, renew) => renew ? (renewed ? 'lease2' : undefined) : 'lease1'
    sync = async (_u, _m, path, b) => {
      if (path !== '/v1/sync/bot/changes') return syncDefault()
      posts.push(b.lease_token)
      const no = b.lease_token === 'lease1' ? refused : still
      const keys = b.changes.map((c: any) => Number(c.pk.slice(1)))
      return { changes: keys.filter((k: number) => !no.includes(k)).map((k: number) => ({ seq: k })),
        conflicts: keys.filter((k: number) => no.includes(k)).map((k: number) => ({ table: 'note', pk: `k${k}`, current: { v: `stream${k}` } })) }
    }
    try {
      const a = await call(e, 'replica.push', { changes })
      assert.equal(a.result?.ok, true, JSON.stringify(a))
      const left = !refused.length ? [] : renewed ? still : refused
      const want = left.map(k => ({ table: 'note', pk: `k${k}`, current: { v: `stream${k}` } }))
      assert.deepEqual(a.result.restore ?? [], want, `refused ${JSON.stringify(refused)}, fresh lease ${renewed}, refused again ${JSON.stringify(still)}`)
      assert.deepEqual(posts, refused.length && renewed ? ['lease1', 'lease2'] : ['lease1'])
    } finally { sync = syncDefault; lease = async () => undefined; await hangUpAll([e.sock]) }
  }), { numRuns: 30 })
})

test('a queued project plan.update reaches the cloud engine as { id, change } of the dispatch Ticket; lifecycle commands keep their params (B135)', { skip: skipWithoutPg }, async () => {
  const control = fc.record({
    method: fc.constantFrom('plan.update', 'plan.update', 'thread.stop', 'thread.closed'),
    ticket: fc.constantFrom('tkt_a', 'tkt_b'),
    change: fc.oneof(fc.constant({ kind: 'start' }), fc.record({ kind: fc.constant('return'), reason: fc.constantFrom('blocked', 'wrong owner') })),
    applied: fc.boolean()
  })
  await fc.assert(fc.asyncProperty(fc.array(control, { minLength: 1, maxLength: 4 }), async drawn => {
    const controls: any[] = JSON.parse(JSON.stringify(drawn)) // plain objects, as they come back from the database
    const heard: { method: string, params: any }[] = []
    const { u, e } = await attached(0, async (m, p) => {
      if (m === 'replica.apply') return { applied: 0 }
      heard.push({ method: m, params: p })
      if (m === 'plan.update') { const c = controls[heard.length - 1]; return c.applied ? { applied: true } : { applied: false, reason: 'stale' } }
      return { ended: [] }
    })
    try {
      // Queued as the bot host's projectControl stores a project command (one bot_triggers row per command, in order).
      const queued = controls.map((c, i) => ({ event_id: `pe_${u}_${i}`, method: c.method, params: {
        thread: { source: 'org', id: `project:${u}` }, eventId: `pe_${u}_${i}`, expectedTriggerId: `trg_${u}`, expectedTicketId: c.ticket,
        generation: 1, at: '2026-01-01T00:00:00Z', ...(c.method === 'plan.update' ? { change: c.change } : c.method === 'thread.stop' ? { reason: 'stopped' } : { outcome: 'closed' }) } }))
      for (const q of queued) await t.db.query("INSERT INTO bot_triggers(org_user_id, trigger_id, trigger, project_control) VALUES ($1, $2, '{}', $3)", [u, `ctl_${q.event_id}`, q])
      hosts[0].flush(u); await settle(0, u)
      const what = JSON.stringify(controls)
      assert.deepEqual(heard.map(h => h.method), controls.map(c => c.method), `${what}: every control reaches the engine, in order`)
      heard.forEach((h, i) => assert.deepEqual(h.params, controls[i].method === 'plan.update' ? { id: controls[i].ticket, change: controls[i].change } : queued[i].params,
        `${what}: control ${i} (${h.method})`))
      const done = (await t.db.query("SELECT count(*)::int AS n FROM bot_triggers WHERE org_user_id = $1 AND project_control IS NOT NULL AND done", [u])).rows[0].n
      assert.equal(done, controls.length, `${what}: an answer, applied or not, settles the control`)
    } finally { await hangUpAll([e.sock]) }
  }), { numRuns: 25 })
})

test('Index draft RPC forwards only the active cloud member identity and stops after device handover', { skip: skipWithoutPg }, async () => {
  const u = await member()
  const e = engine(3, u)
  try {
    assert.ok((await e.answer)?.result?.capabilities.includes('issues.draft'))
    const draft = { trigger_id: 'chat-1', project: 'p1', title: 'Plan a mock feature', body: 'Plan only.', assignee: 'receiver', kind: 'answer' }
    assert.ok((await call(e, 'issue.draft', draft)).error)
    assert.deepEqual(projectDraftCalls, [])
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`draft_${u}`, u])
    assert.ok((await call(e, 'issue.draft', draft)).error, 'a made-up message ID cannot draft')
    await t.db.query('INSERT INTO bot_triggers(org_user_id,trigger_id,trigger,done) VALUES ($1,$2,$3,true)',
      [u, draft.trigger_id, { source: 'client', actor: { source: 'client', id: u }, human: true, addressed: 'direct' }])
    const wrapped = await call(e, 'issue.draft', { ...draft, org_user_id: 'forged', state: 'running' })
    assert.equal(wrapped.result?.state, 'proposed')
    assert.deepEqual(projectDraftCalls, [{ method: 'POST', path: '/internal/v1/project/index-drafts',
      body: { ...draft, repo: undefined, org_user_id: u } }])
    assert.equal((await call(e, 'project.capability', { operation:'catalog', trigger_id:draft.trigger_id, org_user_id:'forged' })).result?.state,'proposed')
    assert.deepEqual(projectDraftCalls[1], { method:'POST', path:'/internal/v1/project/index-capabilities',
      body:{ operation:'catalog', arguments:undefined, trigger_id:draft.trigger_id, org_user_id:u } })
    await t.db.query("UPDATE bot_instances SET state='standby' WHERE org_user_id=$1", [u])
    assert.ok((await call(e, 'issue.draft', draft)).error)
    assert.ok((await call(e, 'project.capability', { operation:'catalog', trigger_id:draft.trigger_id })).error)
    assert.equal(projectDraftCalls.length, 2)
  } finally { await hangUpAll([e.sock]) }
})
