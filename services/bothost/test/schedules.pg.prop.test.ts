// Postgres-backed property tests for the bot host's schedule tick (daily.ts DailyHost.tick), against a throwaway
// database built from the services' own migrations. Skipped without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B48 a timed trigger task was answered in the client's main thread, not in the conversation that asked for it (the
//       action's channel, in the engine's form)
//   B44 a schedule that cannot be computed (a broken recurrence) was retried on every tick and stopped the queue; it
//       must be parked (next_at NULL) while the others still fire
//   B77 the tick locked the schedule row before its owner: a held owner lock stalled the whole tick (and with a
//       concurrent schedule.set the two waited on each other); an owner someone else holds must be skipped for the pass
// The bot (Outbox fan-out and routing) is a stand-in that records what it was asked to deliver; it takes the owner's
// lock the way bot.ts does (pg_advisory_xact_lock(727006, hashtext(user))).
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const BOT_LOCK = 727006
let t: TestDb, makeHost: () => any
const delivered: string[] = []
const routed: { user: string; tr: any }[] = []

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  const { DailyHost } = await import('../src/daily.ts')
  const bot = {
    lockUser: (c: any, u: string) => c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [BOT_LOCK, u]),
    tryLockUser: async (c: any, u: string) => !!(await c.query('SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS ok', [BOT_LOCK, u])).rows[0].ok,
    fanOut: async (_c: any, user: string, msgs: any[]) => { for (const m of msgs) delivered.push(`${user}|${m.text}`) },
    route: async (_c: any, user: string, tr: any) => { delivered.push(`${user}|${tr.text}`); routed.push({ user, tr }) }
  }
  // A new host per run, so a tick left waiting by one run cannot hold up the next one's.
  makeHost = () => new DailyHost({ cfg: { serviceToken: 'k', orgId: 'org1', presenceWindowS: 90, scheduleLateS: 600, dailyIdleS: 600, databaseUrl: t.url } as any,
    db: t.db, bot: bot as any, orch: async () => ({}), syncAs: async () => ({}), log: () => {} })
})
after(async () => { if (!skipWithoutPg) await t?.drop() })

let n = 0
async function due(user: string, broken: boolean) {
  const id = `s${++n}`
  const s = { id, at: new Date(Date.now() - 60_000).toISOString(), timezone: 'Asia/Shanghai', ...(broken ? { recurrence: 'FREQ=SOMETIMES' } : {}),
    action: { kind: 'notify', text: id }, createdBy: { id: user } }
  await t.db.query("INSERT INTO bot_schedules(org_user_id, schedule_id, schedule, next_at) VALUES ($1, $2, $3, now() - interval '1 minute')", [user, id, s])
  return { user, id, broken }
}
const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${what} did not finish within ${ms} ms`)), ms))])

test('a broken schedule is parked and the others still fire, each once (B44)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async brokenFlags => {
    await t.db.query('DELETE FROM bot_schedules'); delivered.length = 0
    const host = makeHost()
    const user = `u${++n}`
    const scheds = []; for (const b of brokenFlags) scheds.push(await due(user, b))
    await within(host.tick(), 5000, 'tick')
    await within(host.tick(), 5000, 'a second tick')
    for (const s of scheds) {
      const row = (await t.db.query('SELECT next_at FROM bot_schedules WHERE schedule_id = $1', [s.id])).rows[0]
      assert.equal(row.next_at, null, `${s.id} is done or parked`)
      assert.equal(delivered.filter(d => d === `${user}|${s.id}`).length, s.broken ? 0 : 1, `${s.id} (broken: ${s.broken}) delivered ${s.broken ? 'never' : 'once'}`)
    }
  }), { numRuns: 30 })
})

test('an owner whose bot lock someone holds is skipped for the pass; everyone else\'s reminders fire (B77)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ held: fc.boolean(), count: fc.integer({ min: 1, max: 3 }) }), { minLength: 1, maxLength: 4 }), async owners => {
    await t.db.query('DELETE FROM bot_schedules'); delivered.length = 0
    const host = makeHost()
    const plan = owners.map(o => ({ ...o, user: `u${++n}`, ids: [] as string[] }))
    for (const o of plan) for (let i = 0; i < o.count; i++) o.ids.push((await due(o.user, false)).id)
    // Someone else (another replica, a schedule.set, the departure cleanup) is working on some owners.
    const holder = await t.db.connect()
    await holder.query('BEGIN')
    for (const o of plan.filter(o => o.held)) await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [BOT_LOCK, o.user])
    try {
      await within(host.tick(), 3000, 'tick with owners locked elsewhere')
      for (const o of plan) for (const id of o.ids)
        assert.equal(delivered.includes(`${o.user}|${id}`), !o.held, `${id} of ${o.user} (held: ${o.held})`)
    } finally { await holder.query('COMMIT'); holder.release() }
    await within(host.tick(), 3000, 'tick after the locks went')
    for (const o of plan) for (const id of o.ids) assert.equal(delivered.filter(d => d === `${o.user}|${id}`).length, 1)
  }), { numRuns: 20 })
})

test('a timed trigger task is answered in the conversation that asked for it, else in the client main thread (B48)', { skip: skipWithoutPg }, async () => {
  const channel = fc.oneof(
    fc.constant(undefined),
    fc.record({ source: fc.constant('org'), thread: fc.stringMatching(/^[a-z0-9]{1,6}$/), address: fc.record({ cloisterSource: fc.constantFrom('client', 'delivery') }) }),
    fc.record({ source: fc.constant('wecom'), thread: fc.stringMatching(/^[a-z0-9]{1,6}$/), address: fc.record({ to: fc.constantFrom('zhangsan', 'lisi') }) }))
  await fc.assert(fc.asyncProperty(channel, async ch => {
    await t.db.query('DELETE FROM bot_schedules'); routed.length = 0
    const user = `u${++n}`, id = `s${n}`
    const s = { id, at: new Date(Date.now() - 60_000).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'trigger', text: id, ...(ch ? { channel: ch } : {}) }, createdBy: { id: user } }
    await t.db.query("INSERT INTO bot_schedules(org_user_id, schedule_id, schedule, next_at) VALUES ($1, $2, $3, now() - interval '1 minute')", [user, id, s])
    await within(makeHost().tick(), 5000, 'tick')
    const mine = routed.filter(r => r.user === user)
    assert.equal(mine.length, 1, 'fired once')
    // The engine names a Cloister channel as org + address.cloisterSource; the trigger carries it in Cloister form.
    const want = !ch ? { source: 'client', thread: 'main', address: {} }
      : ch.source === 'org' ? { source: (ch.address as any).cloisterSource, thread: ch.thread, address: {} } : JSON.parse(JSON.stringify(ch))
    assert.deepEqual(mine[0].tr.channel, want)
    assert.deepEqual(mine[0].tr.threads[0], { source: want.source, id: want.thread }, 'its primary thread is that conversation')
    assert.deepEqual(mine[0].tr.threads[1], { source: 'schedule', id })
  }), { numRuns: 30 })
})
