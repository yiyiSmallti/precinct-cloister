// Postgres-backed property tests for the sync service (app.ts), against a throwaway database built from the services'
// own migrations. Skipped without DATABASE_URL (see services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B25 two concurrent first-time acquires of the same lease could both succeed (no row to lock yet)
//   B26 a writer without the bot lease could update or delete records of the bot workspace (sync side)
//   B27 workspace ids and stream paths longer than the router's 100-character parameter limit got 404
//   B90 purging a bot workspace left the watchdog's cursor on the old stream, so it skipped the new stream of a member
//       who joined again (and kept the departed bot's tickets)
//   B50 two concurrent registrations of one workspace could both see no row, and the later could lower its class
//   B69 a bot-change push authenticated before the member left could put records back after the purge
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, orgSigner, skipWithoutPg, waitForLockWaiters, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop'
const SERVICE = 'svc-token-for-tests'
const DEVICES = ['d1', 'd2', 'd3', 'd4', 'd5']
let t: TestDb, app: any, keys: ReturnType<typeof orgSigner>, blobDir: string

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'watchdog'])
  keys = orgSigner()
  blobDir = mkdtempSync(join(tmpdir(), 'sync-prop-'))
  const { buildApp } = await import('../src/app.ts')
  const { BlobStore } = await import('../src/blobs.ts')
  const { EventHub } = await import('@precinct/cloister-access/events')
  app = buildApp({
    cfg: { port: 0, host: '127.0.0.1', databaseUrl: t.url, orgId: ORG, tokenKeyPem: keys.publicPem, blobDir, blobMaxBytes: 1 << 20, leaseTtlS: 600, serviceToken: SERVICE },
    db: t.db, events: new EventHub(t.db, t.url), blobs: new BlobStore(blobDir)
  })
  await app.ready()
})
after(async () => {
  if (skipWithoutPg) return
  await app?.close(); await t?.drop(); if (blobDir) rmSync(blobDir, { recursive: true, force: true })
})

let userNo = 0
/** A new member with approved devices d1..d5 (device ids are prefixed per member). */
async function member() {
  const u = `u${++userNo}`
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1)', [u])
  for (const d of DEVICES) await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'p', 'linux', 'approved')", [`${u}-${d}`, u])
  return { u, dev: (d: string) => `${u}-${d}`, auth: (d: string) => ({ authorization: `Bearer ${keys.token(ORG, u, `${u}-${d}`)}` }) }
}
const json = (r: any) => JSON.parse(r.body)

test('of concurrent first acquires of one lease, exactly one wins, at generation 1 (B25)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 5 }), fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,20}$/), async (n, ws) => {
    const m = await member()
    const rs = await Promise.all(DEVICES.slice(0, n).map(d => app.inject({
      method: 'POST', url: `/v1/leases/${encodeURIComponent(`workspace:${ws}`)}/acquire`, headers: m.auth(d),
      payload: { holder: { kind: 'device', id: m.dev(d) } } })))
    const won = rs.filter((r: any) => r.statusCode === 200)
    assert.equal(won.length, 1, `statuses ${rs.map((r: any) => r.statusCode)}`)
    assert.equal(json(won[0]).generation, 1)
    for (const r of rs) if (r.statusCode !== 200) assert.equal(r.statusCode, 409)
    const row = (await t.db.query('SELECT generation, holder FROM leases WHERE org_user_id = $1', [m.u])).rows
    assert.deepEqual(row, [{ generation: 1, holder: json(won[0]).holder }], 'the stored lease is the winner\'s')
  }), { numRuns: 25 })
})

const change = fc.record({
  table: fc.constantFrom('memory', 'trigger', 'decision', 'effect', 'outbox', 'ticket'),
  pk: fc.stringMatching(/^[a-z0-9]{1,6}$/),
  op: fc.constantFrom('insert', 'update', 'delete')
}).map(c => ({ ...c, ...(c.op === 'delete' ? {} : { row: { id: c.pk } }), origin_instance: 'bi_1', at: new Date().toISOString() }))

test('without the bot lease only history inserts are taken; the stream numbers every taken change 1, 2, 3, ... (B26)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ holder: fc.boolean(), changes: fc.array(change, { minLength: 1, maxLength: 4 }) }), { minLength: 1, maxLength: 5 }), async pushes => {
    const m = await member()
    const lease = json(await app.inject({ method: 'POST', url: `/v1/leases/${encodeURIComponent(`bot:${m.u}`)}/acquire`, headers: m.auth('d1'), payload: { holder: { kind: 'device', id: m.dev('d1') } } }))
    let seq = 0
    for (const p of pushes) {
      const r = await app.inject({ method: 'POST', url: '/v1/sync/bot/changes', headers: m.auth(p.holder ? 'd1' : 'd2'),
        payload: { lease_token: p.holder ? lease.lease_token : 'lt_not_the_holder', changes: p.changes } })
      assert.equal(r.statusCode, 200, r.body)
      const out = json(r)
      const takes = p.changes.filter(c => p.holder || (['trigger', 'decision', 'memory'].includes(c.table) && c.op === 'insert'))
      assert.deepEqual(out.changes.map((c: any) => [c.table, c.pk, c.op]), takes.map(c => [c.table, c.pk, c.op]))
      assert.equal((out.conflicts ?? []).length, p.changes.length - takes.length)
      for (const c of out.changes) { assert.equal(c.seq, ++seq); assert.equal(c.bot_user_id, m.u) }
      assert.equal(out.last_seq, seq)
    }
    const stored = (await t.db.query('SELECT seq FROM bot_changes WHERE org_user_id = $1 ORDER BY seq', [m.u])).rows.map(r => Number(r.seq))
    assert.deepEqual(stored, stored.map((_, i) => i + 1))
  }), { numRuns: 40 })
})

/** A valid id of length min..max (any length is equally likely, so long ones come up). */
const idOf = (min: number, max: number, chars = 'aZ09._:@-') => fc.tuple(fc.integer({ min, max }), fc.constantFrom('a', 'Q', '7'), fc.array(fc.constantFrom(...chars), { minLength: max, maxLength: max }))
  .map(([n, first, rest]) => (first + rest.join('')).slice(0, n))

test('a lease or stream route takes any valid id, up to 128 characters, and a stream path up to 512 (B27)', { skip: skipWithoutPg }, async () => {
  const m = await member()
  await fc.assert(fc.asyncProperty(idOf(1, 128), idOf(1, 512, 'abcz09_-./'), async (ws, stream) => {
    const lease = await app.inject({ method: 'GET', url: `/v1/leases/${encodeURIComponent(`workspace:${ws}`)}`, headers: m.auth('d1') })
    assert.equal(lease.statusCode, 404); assert.equal(json(lease).message, 'no lease', 'reached the handler, not the router\'s 404')
    const s = await app.inject({ method: 'GET', url: `/v1/sync/workspaces/${encodeURIComponent(ws)}/streams/${encodeURIComponent(stream)}`, headers: m.auth('d1') })
    assert.notEqual(json(s).message?.startsWith('no route'), true, `stream route for ${ws.length}/${stream.length} chars: ${s.body}`)
  }), { numRuns: 200 })
})

test('once a member left and the bot workspace was purged, no push authenticated before can put records back (B69)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(change.filter(c => c.op === 'insert' && ['trigger', 'decision', 'memory'].includes(c.table)), { minLength: 1, maxLength: 3 }),
    fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 2 }),
    async (changes, latePushes, earlyRows) => {
      const m = await member()
      for (let i = 0; i < earlyRows; i++)
        assert.equal((await app.inject({ method: 'POST', url: '/v1/sync/bot/changes', headers: m.auth('d2'), payload: { lease_token: 'x', changes } })).statusCode, 200)
      // The departure: a transaction holds the bot workspace's resource lock while it marks the member left and the
      // devices revoked. Meanwhile the purge, then pushes that authenticated before the departure committed, queue on it.
      const leave = await t.db.connect()
      await leave.query('BEGIN')
      await leave.query('SELECT pg_advisory_xact_lock(727004, hashtext($1))', [`${m.u}|bot:${m.u}`])
      await leave.query('UPDATE users SET left_at = now() WHERE org_user_id = $1', [m.u])
      await leave.query("UPDATE devices SET state = 'revoked' WHERE org_user_id = $1", [m.u])
      const purge = app.inject({ method: 'DELETE', url: '/v1/sync/bot', headers: { authorization: `Bearer ${SERVICE}`, 'x-cloister-on-behalf-of': m.u } })
      await waitForLockWaiters(t.db, 1)
      const pushes = []
      for (let i = 0; i < latePushes; i++) {
        pushes.push(app.inject({ method: 'POST', url: '/v1/sync/bot/changes', headers: m.auth(DEVICES[i]), payload: { lease_token: 'x', changes } }))
        await waitForLockWaiters(t.db, 2 + i)
      }
      await leave.query('COMMIT'); leave.release()
      assert.equal((await purge).statusCode, 200)
      for (const r of await Promise.all(pushes)) assert.equal(r.statusCode, 401, r.body)
      const left = (await t.db.query('SELECT count(*)::int AS n FROM bot_changes WHERE org_user_id = $1', [m.u])).rows[0].n
      assert.equal(left, 0, 'the purged bot workspace stays empty')
    }), { numRuns: 15 })
})

test('a purge starts the bot workspace over: the stream at seq 1 and the watchdog\'s projection of it gone, others untouched (B90)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), async (lastSeq, tickets, actions) => {
    const gone = await member(), stays = await member()
    for (const m of [gone, stays]) {
      await t.db.query('INSERT INTO watchdog_bot_cursor(org_user_id, last_seq) VALUES ($1, $2)', [m.u, lastSeq])
      for (let i = 0; i < tickets; i++) await t.db.query("INSERT INTO watchdog_bot_tickets(org_user_id, ticket_id, assignment_id, mark, watched) VALUES ($1, $2, 'a', '', true)", [m.u, `tk${i}`])
      for (let i = 0; i < actions; i++) await t.db.query("INSERT INTO watchdog_ticket_actions(org_user_id, ticket_id, assignment_id, mark, rule, detail, state) VALUES ($1, $2, 'a', '', 'silent', 'x', 'claimed')", [m.u, `tk${i}`])
    }
    const count = async (u: string) => {
      const n = async (table: string) => Number((await t.db.query(`SELECT count(*) AS n FROM ${table} WHERE org_user_id = $1`, [u])).rows[0].n)
      return [await n('watchdog_bot_cursor'), await n('watchdog_bot_tickets'), await n('watchdog_ticket_actions')]
    }
    const othersBefore = await count(stays.u)
    const r = await app.inject({ method: 'DELETE', url: '/v1/sync/bot', headers: { authorization: `Bearer ${SERVICE}`, 'x-cloister-on-behalf-of': gone.u } })
    assert.equal(r.statusCode, 200, r.body)
    assert.deepEqual(await count(gone.u), [0, 0, 0], 'the watchdog will read the new stream from its start')
    assert.deepEqual(await count(stays.u), othersBefore, 'another member\'s projection is untouched')
    const push = await app.inject({ method: 'POST', url: '/v1/sync/bot/changes', headers: gone.auth('d1'),
      payload: { lease_token: 'x', changes: [{ table: 'memory', pk: 'k', op: 'insert', row: { id: 'k' }, origin_instance: 'bi_1', at: new Date().toISOString() }] } })
    assert.equal(json(push).changes[0].seq, 1, 'the new stream starts at seq 1')
  }), { numRuns: 25 })
})

test('concurrent registrations of one workspace: one creates it, and its class ends at the strictest asked for (B50)', { skip: skipWithoutPg }, async () => {
  const RANK: Record<string, number> = { public: 0, internal: 1, confidential: 2 }
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('public', 'internal', 'confidential'), { minLength: 2, maxLength: 6 }), async classes => {
    const m = await member()
    const ws = `w${userNo}`
    const rs = await Promise.all(classes.map((c, i) => app.inject({ method: 'PUT', url: `/v1/sync/workspaces/${ws}`, headers: m.auth(DEVICES[i % DEVICES.length]),
      payload: { name: `n${i}`, data_class: c } })))
    for (const r of rs) assert.ok([200, 201, 403].includes(r.statusCode), r.body)
    assert.equal(rs.filter((r: any) => r.statusCode === 201).length, 1, `exactly one creates it: ${rs.map((r: any) => r.statusCode)}`)
    const top = classes.reduce((a, b) => RANK[b] > RANK[a] ? b : a)
    const now = (await t.db.query('SELECT data_class FROM org_workspaces WHERE org_user_id = $1 AND workspace_id = $2', [m.u, ws])).rows[0].data_class
    assert.equal(now, top, `classes asked ${classes}`)
  }), { numRuns: 40 })
})
