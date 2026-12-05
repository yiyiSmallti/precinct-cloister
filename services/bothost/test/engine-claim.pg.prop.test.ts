// Postgres-backed property tests for attaching a cloud engine to the bot host (daily.ts DailyHost hello and its claim
// in bot_daily_runners), with two bot host replicas sharing a throwaway database built from the services' own
// migrations. Skipped without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B35 an engine could attach on a second replica while another replica held a live attachment for the same member:
//       across replicas the attachment is claimed, so at most one engine per member is attached at a time
//   B38 an engine that hung up while its claim was running left the claim behind (attached, fresh), so no replica
//       would take the member's next engine until the claim went stale
//   B41 a trigger the engine acknowledged was marked done even when a switch to a device had meanwhile handed it to a
//       device turn, so the device never got it: the acknowledgement must be fenced against device turns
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
  private buf = ''
  closed = false
  /** Answers the host's own requests to the engine (replica.apply, source.deliver, ...). */
  onRequest?: (method: string, params: any) => Promise<unknown>
  setNoDelay() { return this }
  write(s: string) {
    this.buf += s
    for (let i; (i = this.buf.indexOf('\n')) >= 0;) {
      const m = JSON.parse(this.buf.slice(0, i)); this.buf = this.buf.slice(i + 1)
      if (m.method && m.id !== undefined && this.onRequest) {
        void this.onRequest(m.method, m.params).then(result => this.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n')))
      } else this.out.push(m)
    }
    return true
  }
  destroy() { if (!this.closed) { this.closed = true; setImmediate(() => this.emit('close')) } return this }
  end() { return this.destroy() }
}

let t: TestDb, hosts: any[] = []
const logs: string[] = []
before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  const { DailyHost } = await import('../src/daily.ts')
  const { ensureEdition } = await import('@precinct/cloister-access/policy')
  await ensureEdition(t.db)
  const bot = {
    lockUser: (c: any, u: string) => c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [727006, u]),
    onlineDevices: async () => [], fanOut: async () => {}, route: async () => false
  }
  const mk = () => new DailyHost({ cfg: { serviceToken: KEY, orgId: 'org1', localTasks: 'off', presenceWindowS: 90, dailyIdleS: 600, databaseUrl: t.url } as any,
    db: t.db, bot: bot as any, orch: async () => ({}), syncAs: async () => ({ changes: [], last_seq: 0, events: [], length: 0 }), log: m => logs.push(m) })
  hosts = [mk(), mk()]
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
