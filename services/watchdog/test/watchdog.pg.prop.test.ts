// Postgres-backed property tests for the watchdog's actions (watchdog.ts Watchdog.tasks and .tickets), on a
// throwaway database built from the services' own migrations; skipped without DATABASE_URL
// (services/access/test/pg-harness.ts). The orchestrator and the bot host are one in-test HTTP stub: the
// orchestrator's pause follows its contract (internal/api: an optional expected_run; a task no longer running in that
// run is refused with 409) and can fail before pausing or pause and lose its answer; the bot host's watchdog endpoint
// can fail or be slow. Ticks are driven directly; a test moves an action's backoff into the past instead of waiting.
// Fixes covered (docs/property-tests.md):
//   B57 the pause did not name the run it was for, so a task resumed after a finding was stopped in its new run
//   B58 a failed step started the action over, and a pause whose answer was lost was not recognised as made (the
//       retry's 409 skipped it): never audited, the owner never told
//   B67 (watchdog part) a failed attempt's backoff was counted from when its transaction began
//   B92 a quiet-ticket notice the bot host could not take at once went out later even when the ticket had moved on
//   B93 the ticket projection took a member's stream head from before its lock and set the cursor to it whatever it
//       read: a stream purged meanwhile (a member who left and joined again starts over at seq 1) had its new rows
//       skipped up to the old head. The purge is sync's own DELETE /v1/sync/bot (its buildApp, through inject).
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

let t: TestDb, server: Server, wd: any, sync: any, blobDir: string
const SYNC_TOKEN = 'svc-sync-for-tests'
type PausePlan = 'ok' | 'fail' | 'lost'
type TellPlan = 'ok' | 'fail' | number
/** Per task (or ticket): what the next calls do, and what was asked. */
const plans = new Map<string, { pause: PausePlan[]; tell: TellPlan[] }>()
const pauses: { task: string; expected?: number }[] = []
const told: any[] = []

function stub() {
  return createServer(async (req, res) => {
    let raw = ''; for await (const ch of req) raw += ch
    const body = raw ? JSON.parse(raw) : undefined
    const send = (code: number, b: unknown = {}) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)) }
    let m
    if ((m = /^\/internal\/v1\/tasks\/([^/]+)\/pause$/.exec(req.url ?? ''))) {
      const task = decodeURIComponent(m[1])
      pauses.push({ task, expected: body?.expected_run })
      const plan = plans.get(task)?.pause.shift() ?? 'ok'
      if (plan === 'fail') return send(503, { message: 'busy' })
      const snap = `snap_${task}`
      const r = await t.db.query("UPDATE tasks SET state = 'paused', snapshot_id = $3 WHERE task_id = $1 AND state = 'running' AND ($2::int IS NULL OR $2 = 0 OR run = $2) RETURNING run",
        [task, body?.expected_run ?? null, snap])
      if (!r.rowCount) return send(409, { message: 'task is not running in that run' })
      return plan === 'lost' ? send(504, { message: 'gateway timeout' }) : send(200, { snapshot_id: snap })
    }
    if (req.url === '/internal/v1/bot/watchdog') {
      const plan = plans.get(body.task_id ?? body.ticket_id)?.tell.shift() ?? 'ok'
      if (typeof plan === 'number') { await new Promise(r => setTimeout(r, plan)); return send(504, { message: 'slow' }) }
      if (plan === 'fail') return send(503, { message: 'away' })
      told.push(body)
      return send(200, { ok: true })
    }
    send(404)
  })
}

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'watchdog'])
  server = stub()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { Watchdog } = await import('../src/watchdog.ts')
  wd = new Watchdog({ databaseUrl: t.url, serviceToken: 'k', orchestratorUrl: base, bothostUrl: base, tickMs: 1000, repeatN: 5, stallS: 60,
    ticketSilentS: 60, ticketTurnsN: 8, presenceWindowS: 60, healthMs: 1000, healthFails: 3, targets: {} } as any, t.db, () => {})
  blobDir = mkdtempSync(join(tmpdir(), 'wd-prop-'))
  const { buildApp } = await import('../../sync/src/app.ts')
  const { BlobStore } = await import('../../sync/src/blobs.ts')
  const { EventHub } = await import('@precinct/cloister-access/events')
  sync = buildApp({ cfg: { port: 0, host: '127.0.0.1', databaseUrl: t.url, orgId: 'org1', tokenKeyPem: orgSigner().publicPem, blobDir, blobMaxBytes: 1 << 20, leaseTtlS: 600, serviceToken: SYNC_TOKEN } as any,
    db: t.db, events: new EventHub(t.db, t.url), blobs: new BlobStore(blobDir) })
  await sync.ready()
})
after(async () => { if (skipWithoutPg) return; server?.close(); await sync?.close(); await t?.drop(); if (blobDir) rmSync(blobDir, { recursive: true, force: true }) })

let n = 0
/** A cloud task running in `run` that has been silent for an hour: a stall finding. */
async function stalled(run: number, plan: { pause?: PausePlan[]; tell?: TellPlan[] } = {}) {
  const task = `task_${++n}`
  plans.set(task, { pause: [...(plan.pause ?? [])], tell: [...(plan.tell ?? [])] })
  await t.db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run, updated_at) VALUES ($1, 'u1', 'ws1', '{}', 'running', 's', $2, now() - interval '1 hour')", [task, run])
  return task
}
/** One watchdog tick, with every open action's backoff already over. */
async function tick() {
  await t.db.query("UPDATE watchdog_actions SET updated_at = updated_at - interval '1 hour' WHERE state IN ('claimed', 'paused')")
  await wd.tasks()
}
const action = async (task: string) => (await t.db.query('SELECT * FROM watchdog_actions WHERE task_id = $1', [task])).rows[0]
const taskRow = async (task: string) => (await t.db.query('SELECT state, run FROM tasks WHERE task_id = $1', [task])).rows[0]
async function settle(task: string) {
  for (let i = 0; i < 10; i++) {
    const a = await action(task)
    if (a && !['claimed', 'paused'].includes(a.state)) return
    await tick()
  }
}
/** Ends the task so later ticks leave it alone. */
const finish = (task: string) => t.db.query("UPDATE tasks SET state = 'finished' WHERE task_id = $1", [task])

test('the watchdog pauses only the run its finding was about: a task resumed meanwhile runs on (B57)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 2 }), fc.boolean(), async (run, failsFirst, resume) => {
    const task = await stalled(run, { pause: Array(failsFirst).fill('fail') })
    try {
      await wd.tasks()
      assert.equal((await action(task)).state, 'claimed', 'the pause failed: still to be made')
      // The member resumes the task before the pause goes through: a new run, fresh progress.
      if (resume) {
        await t.db.query("UPDATE tasks SET run = run + 1, updated_at = now() WHERE task_id = $1", [task])
        await t.db.query('INSERT INTO task_events(task_id, seq, event) VALUES ($1, 1, $2)', [task, { type: 'resumed', ts: new Date().toISOString() }])
      }
      await settle(task)
      const [a, tk] = [await action(task), await taskRow(task)]
      if (resume) {
        assert.deepEqual([tk.state, tk.run, a.state], ['running', run + 1, 'skipped'], 'the new run is not stopped for what the earlier one did')
        assert.equal(told.filter(x => x.task_id === task).length, 0)
      } else assert.deepEqual([tk.state, tk.run, a.state], ['paused', run, 'done'])
    } finally { await finish(task) }
  }), { numRuns: 25 })
})

test('a pause is made once and its owner told once it is made, however pauses and notices fail, a lost answer included (B58)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.nat(2), fc.boolean(), fc.nat(2), async (pauseFails, lost, tellFails) => {
    const task = await stalled(1, { pause: [...Array(pauseFails).fill('fail'), ...(lost ? ['lost' as const] : [])], tell: Array(tellFails).fill('fail') })
    try {
      await settle(task)
      const a = await action(task)
      assert.equal(a.state, 'done', `action ${a.state} after ${a.attempts} failed attempts`)
      assert.equal((await taskRow(task)).state, 'paused')
      assert.equal(pauses.filter(p => p.task === task).length, 1 + pauseFails + (lost ? 1 : 0), 'a pause is not asked for again once it is made')
      const audits = (await t.db.query("SELECT count(*)::int AS n FROM audit WHERE action = 'watchdog.pause' AND record->>'resource' = $1", [`task:${task}`])).rows[0].n
      assert.equal(audits, 1, 'audited once')
      const tells = told.filter(x => x.task_id === task)
      assert.deepEqual(tells.map(x => [x.run, x.snapshot_id]), [[1, `snap_${task}`]], 'the owner is told once, with the snapshot')
    } finally { await finish(task) }
  }), { numRuns: 30 })
})

test('a watchdog step that fails backs off from when it failed, not from when its transaction began (B67)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 150, max: 400 }), async slowMs => {
    const task = await stalled(1, { tell: [slowMs] })
    try {
      const before = Date.now()
      await wd.tasks()
      const a = await action(task)
      assert.deepEqual([a.state, a.attempts], ['paused', 1], 'paused, the notice still to go')
      assert.ok(a.updated_at.getTime() >= before + slowMs - 25, `backoff counted from ${a.updated_at.getTime() - before} ms into an attempt that failed after ${slowMs} ms`)
    } finally { await finish(task) }
  }), { numRuns: 10 })
})

// ---------- quiet tickets ----------
const ticket = (assignment: string, reportAt: string, ended = false) => ({ id: 'x', ended, assignments: [{ id: assignment, state: 'running', report: { at: reportAt, state: 'working' }, idleAt: '' }] })
async function change(user: string, id: string, value: unknown, op = 'upsert') {
  const seq = Number((await t.db.query('INSERT INTO bot_change_heads(org_user_id, last_seq) VALUES ($1, 1) ON CONFLICT (org_user_id) DO UPDATE SET last_seq = bot_change_heads.last_seq + 1 RETURNING last_seq', [user])).rows[0].last_seq)
  await t.db.query('INSERT INTO bot_changes(org_user_id, seq, change) VALUES ($1, $2, $3)', [user, seq, { table: 'ticket', op, pk: id, row: { value: JSON.stringify(value) } }])
}

test('a quiet-ticket notice the bot host could not take goes out later only while the same quiet spell goes on (B92)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('nothing', 'report', 'reassigned', 'ended', 'deleted'), fc.integer({ min: 1, max: 2 }), async (since, away) => {
    const user = `m${++n}`, tk = `tk_${n}`
    plans.set(tk, { pause: [], tell: Array(away).fill('fail') })
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_${user}`, user])
    await change(user, tk, ticket('as1', '2026-01-01T00:00:00Z'))
    await wd.tickets()
    await t.db.query("UPDATE watchdog_bot_tickets SET quiet_since = now() - interval '1 hour' WHERE org_user_id = $1", [user])
    for (let i = 0; i < away; i++) {
      await t.db.query("UPDATE watchdog_ticket_actions SET updated_at = updated_at - interval '1 hour' WHERE org_user_id = $1", [user])
      await wd.tickets()
    }
    assert.equal(told.filter(x => x.ticket_id === tk).length, 0, 'the bot host was away')
    // Meanwhile the ticket moves on, or does not.
    if (since === 'report') await change(user, tk, ticket('as1', '2026-01-01T01:00:00Z'))
    if (since === 'reassigned') await change(user, tk, ticket('as2', '2026-01-01T00:00:00Z'))
    if (since === 'ended') await change(user, tk, ticket('as1', '2026-01-01T00:00:00Z', true))
    if (since === 'deleted') await change(user, tk, null, 'delete')
    await t.db.query("UPDATE watchdog_ticket_actions SET updated_at = updated_at - interval '1 hour' WHERE org_user_id = $1", [user])
    await wd.tickets()
    const notices = told.filter(x => x.ticket_id === tk)
    assert.equal(notices.length, since === 'nothing' ? 1 : 0, `ticket ${since} while the bot host was away: ${JSON.stringify(notices)}`)
    const states = (await t.db.query('SELECT state FROM watchdog_ticket_actions WHERE org_user_id = $1', [user])).rows.map(r => r.state)
    assert.deepEqual(states, [since === 'nothing' ? 'done' : 'dropped'])
  }), { numRuns: 25 })
})

test('a member\'s stream purged while the watchdog projects others is projected from its new start: no new row is skipped (B93)', { skip: skipWithoutPg }, async () => {
  // old: the changes each member's stream had before the purge; fresh: the changes of the victim's new stream written
  // before its projection runs; later: the ones written after it.
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 0, max: 3 }), async (old, fresh, later) => {
    const users = [`p${++n}`, `p${++n}`]
    for (const u of users) await change(u, `${u}_t0`, ticket('as1', '2026-01-01T00:00:00Z'))
    await wd.tickets()
    for (const u of users) {
      await change(u, `${u}_t0`, ticket('as1', '2026-01-01T01:00:00Z'))
      for (let i = 1; i < old; i++) await change(u, `${u}_t${i}`, ticket('as1', '2026-01-01T00:00:00Z'))
    }
    // The watchdog projects the members in the order its own query lists them: the first one is held up on its ticket
    // row, the second is purged and starts a new stream meanwhile.
    const order = (await t.db.query(`SELECT h.org_user_id FROM bot_change_heads h LEFT JOIN watchdog_bot_cursor c USING (org_user_id)
      WHERE h.last_seq > COALESCE(c.last_seq, 0)`)).rows.map(r => r.org_user_id).filter(u => users.includes(u))
    assert.equal(order.length, 2)
    const [held, victim] = order
    const holder = await t.db.connect()
    let tick: Promise<void> | undefined
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM watchdog_bot_tickets WHERE org_user_id = $1 AND ticket_id = $2 FOR UPDATE', [held, `${held}_t0`])
      tick = wd.tickets()
      for (const end = Date.now() + 5000; ; await new Promise(r => setTimeout(r, 5))) {
        const w = (await t.db.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%watchdog_bot_tickets%' AND pid <> pg_backend_pid()")).rowCount
        if (w) break
        assert.ok(Date.now() < end, 'the projection of the first member waits on its ticket row')
      }
      const r = await sync.inject({ method: 'DELETE', url: '/v1/sync/bot', headers: { authorization: `Bearer ${SYNC_TOKEN}`, 'x-cloister-on-behalf-of': victim } })
      assert.equal(r.statusCode, 200, r.body)
      for (let i = 0; i < fresh; i++) await change(victim, `${victim}_n${i}`, ticket('as1', '2026-01-01T00:00:00Z'))
    } finally { await holder.query('COMMIT'); holder.release() }
    await tick
    for (let i = fresh; i < fresh + later; i++) await change(victim, `${victim}_n${i}`, ticket('as1', '2026-01-01T00:00:00Z'))
    await wd.tickets(); await wd.tickets()
    const projected = (await t.db.query('SELECT ticket_id FROM watchdog_bot_tickets WHERE org_user_id = $1 ORDER BY ticket_id', [victim])).rows.map(r => r.ticket_id)
    const want = Array.from({ length: fresh + later }, (_, i) => `${victim}_n${i}`).sort()
    assert.deepEqual(projected, want, `old ${old}, fresh ${fresh}, later ${later}: every ticket of the new stream is projected`)
    const cursor = (await t.db.query('SELECT last_seq FROM watchdog_bot_cursor WHERE org_user_id = $1', [victim])).rows[0]?.last_seq
    assert.equal(Number(cursor), fresh + later, 'the cursor is where the new stream ends')
  }), { numRuns: 25 })
})
