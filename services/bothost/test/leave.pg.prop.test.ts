// Postgres-backed property tests for the departure cleanup (leave.ts LeaveWorker), against a throwaway database built
// from the services' own migrations. Skipped without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B60 destroying a departed member's data left the copies of their bot's messages in the device event log; only the
//       revocation and the wipe may stay, and nobody else's events go
//   B67 a failed attempt's backoff was counted from when its transaction began (now()), so a step that ran into its
//       timeout left the job due again at once; it is counted from the failure (clock_timestamp())
//   B89 a conversation event holding a NUL character cannot go into the jsonb export, so the job failed on every try
//       and the data was never destroyed; the export must keep every event as it was and the job must finish
// The worker runs as the service runs it (one job per call of its own job loop). Sync, the orchestrator and the daily
// host are stand-ins: sync serves the bot change stream and conversation log of the case, the orchestrator's export
// endpoint is an in-test HTTP server that has no bot workspace (404).
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const BOT_LOCK = 727006
let t: TestDb, orchUrl: string, server: Server, LeaveWorker: any
let conversation: unknown[] = []

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  ;({ LeaveWorker } = await import('../src/leave.ts'))
  server = createServer((_req, res) => { res.statusCode = 404; res.end() })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  orchUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(async () => { if (skipWithoutPg) return; server?.close(); await t?.drop() })

function worker(orch: (method: string, path: string) => Promise<unknown> = async () => ({})) {
  const bot = { lockUser: (c: any, u: string) => c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [BOT_LOCK, u]) }
  const syncAs = async (_u: string, method: string, path: string) => {
    if (method !== 'GET') return {}
    if (path.startsWith('/v1/sync/bot/changes')) return { changes: [], last_seq: 0 }
    const q = new URL(path, 'http://x').searchParams
    const off = Number(q.get('offset')), lim = Number(q.get('limit'))
    return { events: conversation.slice(off, off + lim), length: conversation.length }
  }
  return new LeaveWorker({ cfg: { orgId: 'org1', orchestratorUrl: orchUrl, serviceToken: 'k', databaseUrl: t.url } as any,
    db: t.db, bot: bot as any, daily: { kick() {} } as any, orch, syncAs, log: () => {} })
}

let n = 0
async function member(devices: number) {
  const user = `u${++n}`
  await t.db.query("INSERT INTO users(org_user_id, display_name, left_at) VALUES ($1, $1, now())", [user])
  const ids: string[] = []
  for (let i = 0; i < devices; i++) {
    const d = `${user}-d${i}`; ids.push(d)
    await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'n', 'macos', 'revoked')", [d, user])
  }
  return { user, ids }
}
async function job(user: string, mode: string) {
  const id = `j${++n}`
  await t.db.query("INSERT INTO leave_jobs(job_id, org_user_id, mode, requested_by, created_at) VALUES ($1, $2, $3, 'admin', now() - interval '1 hour')", [id, user, mode])
  return id
}
const EVENT_TYPES = ['bot.message', 'bot.turn', 'task.event', 'bot.lease', 'wipe', 'device.state', undefined] as const
const KEPT = new Set(['wipe', 'device.state'])

test('destroying a departed member removes their bot copies from the device event log, keeps revocation and wipe, and touches no one else (B60)', { skip: skipWithoutPg }, async () => {
  const ev = fc.record({ device: fc.nat(2), type: fc.constantFrom(...EVENT_TYPES), text: fc.string({ maxLength: 8 }) })
  await fc.assert(fc.asyncProperty(fc.array(ev, { maxLength: 12 }), fc.array(ev, { maxLength: 6 }), fc.constantFrom('destroy', 'export_then_destroy'),
    async (mine, others, mode) => {
      conversation = []
      const leaver = await member(3), stays = await member(3)
      const put = async (ids: string[], e: { device: number; type?: string; text: string }) =>
        (await t.db.query('INSERT INTO device_events(device_id, event) VALUES ($1, $2) RETURNING id', [ids[e.device], { ...(e.type ? { type: e.type } : {}), text: e.text }])).rows[0].id as string
      const mineIds = []; for (const e of mine) mineIds.push({ id: await put(leaver.ids, e), keep: KEPT.has(e.type ?? '') })
      const otherIds = []; for (const e of others) otherIds.push(await put(stays.ids, e))
      const j = await job(leaver.user, mode)
      assert.equal(await worker().one(), true, 'a job was taken')
      assert.equal((await t.db.query('SELECT state FROM leave_jobs WHERE job_id = $1', [j])).rows[0].state, 'done')
      const left = new Set((await t.db.query('SELECT id FROM device_events WHERE device_id = ANY($1)', [leaver.ids])).rows.map(r => String(r.id)))
      assert.deepEqual([...left].sort(), mineIds.filter(m => m.keep).map(m => String(m.id)).sort(), 'only the revocation and wipe events of the member stay')
      const otherLeft = (await t.db.query('SELECT id FROM device_events WHERE device_id = ANY($1)', [stays.ids])).rows.map(r => String(r.id))
      assert.deepEqual(otherLeft.sort(), otherIds.map(String).sort(), 'another member\'s events are untouched')
    }), { numRuns: 40 })
})

test('the leave export keeps every conversation event as it was, NUL characters included, and the job finishes (B89)', { skip: skipWithoutPg }, async () => {
  const text = fc.string({ unit: fc.constantFrom('a', 'é', '"', '\\', '\n', '\u0000', '\u0001', '😀'), maxLength: 12 })
  const event = fc.oneof(
    fc.record({ type: fc.constantFrom('user', 'assistant', 'tool'), text, n: fc.integer() }).map(o => ({ ...o })),
    fc.json({ maxDepth: 2 }).map(s => JSON.parse(s)))
  await fc.assert(fc.asyncProperty(fc.array(event, { maxLength: 8 }), async events => {
    conversation = events
    const { user } = await member(1)
    const j = await job(user, 'export_then_destroy')
    assert.equal(await worker().one(), true, 'a job was taken')
    const st = (await t.db.query('SELECT state, last_error FROM leave_jobs WHERE job_id = $1', [j])).rows[0]
    assert.equal(st.state, 'done', `the job finished (last error: ${st.last_error})`)
    const exp = (await t.db.query('SELECT export FROM leave_exports WHERE org_user_id = $1', [user])).rows[0]?.export
    assert.ok(exp, 'the export was written')
    // Each event is kept as its JSON text (the form the export documents); the check is on what comes back.
    assert.equal(exp.bot_conversation.length, events.length)
    events.forEach((e, i) => {
      const kept = exp.bot_conversation[i]
      assert.deepEqual(typeof kept === 'string' && kept === JSON.stringify(e) ? JSON.parse(kept) : kept, e, `event ${i} comes back as it was`)
    })
  }), { numRuns: 60 })
})

test('a leave job whose attempt fails backs off from when it failed, not from when its transaction began (B67)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 150, max: 400 }), fc.nat(3), fc.constantFrom('destroy', 'export_then_destroy'), async (slowMs, attempts, mode) => {
    const { user } = await member(1)
    const j = await job(user, mode)
    await t.db.query('UPDATE leave_jobs SET attempts = $2 WHERE job_id = $1', [j, attempts])
    // The orchestrator takes its time and then fails (a request that ran into its timeout).
    const slow = async () => { await new Promise(r => setTimeout(r, slowMs)); throw Object.assign(new Error('HTTP 504'), { status: 504 }) }
    const before = Date.now()
    assert.equal(await worker(slow).one(), true, 'a job was taken')
    const r = (await t.db.query('SELECT state, attempts, created_at FROM leave_jobs WHERE job_id = $1', [j])).rows[0]
    assert.deepEqual([r.state, r.attempts], ['pending', attempts + 1])
    assert.ok(r.created_at.getTime() >= before + slowMs - 25, `backoff counted from ${r.created_at.getTime() - before} ms into an attempt that failed after ${slowMs} ms`)
  }), { numRuns: 12 })
})
