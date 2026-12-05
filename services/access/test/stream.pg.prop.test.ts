// Postgres-backed property tests for the device event stream (events.ts EventHub over app.ts GET /v1/access/stream),
// through the app's own listen() on an ephemeral port and a real SSE client (fetch + stream reader). Skipped without
// DATABASE_URL (see pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B08 a revoked device's stream was ended before the wipe frame reached it
//   B12 open SSE responses held the HTTP shutdown (SIGTERM) forever: main.ts must end them first
//   B16 a stream whose client left during the replay stayed registered
//   B18 replay and live events interleaved: a reconnecting client could get events twice or out of order
//   B21 after the LISTEN connection dropped and came back, streams were not caught up on what was published meanwhile
//   B23 a stream whose replay read failed hung in its loading state instead of closing (so the client could reconnect)
//   B31 closing one of a device's streams dropped its presence while another replica still held a stream
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { freshDb, skipWithoutPg, waitForLockWaiters, type TestDb } from './pg-harness.ts'

const ORG = 'org_prop'
const ADMIN = 'admin-token-for-tests'
const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const kek = randomBytes(32)
let t: TestDb
let signer: any, mk: (db: any, opts?: { pool?: any }) => Promise<{ app: any; events: any; base: string; close(): Promise<void> }>
const servers: { close(): Promise<void> }[] = []

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb([])
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('../src/events.ts')
  const { ensureEdition } = await import('../src/policy.ts')
  const { TokenSigner } = await import('../src/crypto.ts')
  await ensureEdition(t.db)
  signer = new TokenSigner(signingKeyPem)
  // One "replica": its own hub (LISTEN connection) and app, listening on an ephemeral port.
  mk = async (db = t.db) => {
    const events = new EventHub(db, t.url)
    await events.start()
    const app = buildApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: ORG, signingKeyPem, kek, adminToken: ADMIN,
      clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db, events })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const s = { app, events, base: `http://127.0.0.1:${app.server.address().port}`, async close() { await events.stop(); await app.close() } }
    servers.push(s)
    return s
  }
})
after(async () => {
  if (skipWithoutPg) return
  for (const s of servers) await s.close().catch(() => {})
  await t?.drop()
})

let n = 0
async function device() {
  const u = `m${++n}`, d = `dev_${u}`
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1)', [u])
  await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [d, u])
  const now = Math.floor(Date.now() / 1000)
  const token = signer.sign({ iss: 'cloister', sub: u, org_id: ORG, device_id: d, policy_version: 1, iat: now, exp: now + 900, jti: randomBytes(6).toString('hex') })
  return { u, d, token }
}

/** A real SSE client: frames as they arrive, and whether the server ended the stream. With shuttingDown, a 503 (the
 * server refusing a stream because it is stopping) counts as the stream ended. */
function open(base: string, token: string, lastEventId = 0, shuttingDown = false) {
  const ac = new AbortController()
  const frames: { id: number; type: string }[] = []
  let ended = false
  const connected = fetch(`${base}/v1/access/stream`, { headers: { authorization: `Bearer ${token}`, ...(lastEventId ? { 'last-event-id': String(lastEventId) } : {}) }, signal: ac.signal })
  const done = (async () => {
    const r = await connected
    if (shuttingDown && r.status === 503) { ended = true; return }
    assert.equal(r.status, 200)
    const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) { ended = true; return }
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2)
        const data = block.split('\n').find(l => l.startsWith('data: '))
        if (data) { const ev = JSON.parse(data.slice(6)); frames.push({ id: Number(ev.id), type: ev.type }) }
      }
    }
  })().catch(e => {
    if (e.name === 'AbortError') return
    if (e.message === 'terminated') { ended = true; return } // the server process went away mid-stream
    throw e
  })
  return { frames, done, get ended() { return ended }, abort: () => ac.abort() }
}
const until = async (cond: () => boolean | Promise<boolean>, ms = 4000, what = 'condition') => {
  const end = Date.now() + ms
  while (!(await cond())) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 5)) }
}
const ids = async (d: string, after = 0) => (await t.db.query('SELECT id FROM device_events WHERE device_id = $1 AND id > $2 ORDER BY id', [d, after])).rows.map(r => Number(r.id))

test('a stream sends every event after Last-Event-ID once, in id order, also while events are published during the replay (B18)', { skip: skipWithoutPg }, async () => {
  const r = await mk(t.db)
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 12 }), fc.integer({ min: 0, max: 12 }), fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 12 }),
    async (backlog, resumeAt, live) => {
      const { d, token } = await device()
      for (let i = 0; i < backlog; i++) await r.events.publish(d, { type: 'test', n: i })
      const all0 = await ids(d)
      const last = all0[Math.min(resumeAt, all0.length) - 1] ?? 0
      const s = open(r.base, token, last)
      // Live publishes race the replay.
      await Promise.all(live.map(async (ms, i) => { await new Promise(res => setTimeout(res, ms)); await r.events.publish(d, { type: 'live', n: i }) }))
      const want = await ids(d, last)
      await until(() => s.frames.length >= want.length, 4000, `${want.length} frames`)
      await new Promise(res => setTimeout(res, 20))
      s.abort(); await s.done
      assert.deepEqual(s.frames.map(f => f.id), want)
    }), { numRuns: 40 })
})

test('revoking a device delivers its wipe as the last frame, then ends the stream (B08)', { skip: skipWithoutPg }, async () => {
  const r = await mk(t.db)
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 5 }), async (before, during) => {
    const { d, token } = await device()
    for (let i = 0; i < before; i++) await r.events.publish(d, { type: 'test', n: i })
    const s = open(r.base, token)
    await until(async () => s.frames.length >= before && (await t.db.query('SELECT 1 FROM device_presence WHERE device_id = $1', [d])).rowCount === 1, 4000, 'the stream to go live')
    await Promise.all([
      ...Array.from({ length: during }, (_, i) => r.events.publish(d, { type: 'live', n: i })),
      r.app.inject({ method: 'POST', url: `/v1/admin/devices/${d}/revoke`, headers: { authorization: `Bearer ${ADMIN}` } }).then((x: any) => assert.equal(x.statusCode, 200, x.body))
    ])
    await Promise.race([s.done, new Promise((_, rej) => setTimeout(() => rej(new Error('stream did not end after revoke')), 4000))])
    assert.ok(s.ended, 'the server ended the stream')
    assert.equal(s.frames.at(-1)?.type, 'wipe', `frames: ${s.frames.map(f => f.type)}`)
    // Everything committed before the wipe reached the device; what a racing publish committed after it never will.
    const wipeId = s.frames.at(-1)!.id
    assert.deepEqual(s.frames.map(f => f.id), (await ids(d)).filter(id => id <= wipeId), 'every event up to the wipe reached the device')
  }), { numRuns: 25 })
})

test('a client that leaves during the replay is not kept registered (B16)', { skip: skipWithoutPg }, async () => {
  const r = await mk(t.db)
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 1, max: 3 }), async (backlog, clients) => {
    const { d, token } = await device()
    for (let i = 0; i < backlog; i++) await r.events.publish(d, { type: 'test', n: i })
    // Hold the replay: another session locks the event table, so each stream waits in its first read.
    const lock = await t.db.connect()
    await lock.query('BEGIN'); await lock.query('LOCK TABLE device_events IN ACCESS EXCLUSIVE MODE')
    const ss = Array.from({ length: clients }, () => open(r.base, token))
    try {
      await waitForLockWaiters(t.db, clients)
      for (const s of ss) s.abort()
      await Promise.all(ss.map(s => s.done))
      await new Promise(res => setTimeout(res, 50))
    } finally { await lock.query('COMMIT'); lock.release() }
    await until(() => !((r.events as any).streams.get(d)?.size), 2000, 'the left streams to be dropped')
  }), { numRuns: 15 })
})

test('when the hub\'s LISTEN connection drops, its streams still get what was published meanwhile (B21)', { skip: skipWithoutPg }, async () => {
  const r = await mk(t.db)
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 1, max: 4 }), async (before, meanwhile) => {
    const { d, token } = await device()
    for (let i = 0; i < before; i++) await r.events.publish(d, { type: 'test', n: i })
    const s = open(r.base, token)
    await until(async () => s.frames.length >= before && (await t.db.query('SELECT 1 FROM device_presence WHERE device_id = $1', [d])).rowCount === 1, 4000, 'live stream')
    // The events commit (and notify) just as the hub's LISTEN connection is cut, so their notifications are lost.
    const c = await t.db.connect()
    try {
      await c.query('BEGIN')
      for (let i = 0; i < meanwhile; i++) await r.events.publish(d, { type: 'meanwhile', n: i }, c)
      await t.db.query('SELECT pg_terminate_backend($1)', [(r.events as any).listener.processID])
      await c.query('COMMIT')
    } finally { c.release() }
    const want = await ids(d)
    await until(() => s.frames.length >= want.length, 4000, `all ${want.length} events after the reconnect`)
    s.abort(); await s.done
    assert.deepEqual(s.frames.map(f => f.id), want)
  }), { numRuns: 10 })
})

test('a stream whose replay read fails is closed, and the client resumes from its cursor without a gap (B23)', { skip: skipWithoutPg }, async () => {
  // This replica's reads give up after 300 ms (statement_timeout), so a held table lock makes them fail.
  const pool = new pg.Pool({ connectionString: t.url, max: 10, options: '-c statement_timeout=300' })
  pool.on('error', () => {})
  const r = await mk(pool)
  try {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 0, max: 4 }), async (backlog, more) => {
      const { d, token } = await device()
      for (let i = 0; i < backlog; i++) await r.events.publish(d, { type: 'test', n: i })
      const lock = await t.db.connect()
      await lock.query('BEGIN'); await lock.query('LOCK TABLE device_events IN ACCESS EXCLUSIVE MODE')
      const s = open(r.base, token)
      try {
        await Promise.race([s.done, new Promise((_, rej) => setTimeout(() => rej(new Error('the stream stayed open after its replay failed')), 3000))])
        assert.ok(s.ended)
      } finally { await lock.query('COMMIT'); lock.release() }
      for (let i = 0; i < more; i++) await r.events.publish(d, { type: 'live', n: i })
      const s2 = open(r.base, token, s.frames.at(-1)?.id ?? 0)
      const want = await ids(d)
      await until(() => s.frames.length + s2.frames.length >= want.length, 4000, 'the resumed stream')
      s2.abort(); await s2.done
      assert.deepEqual([...s.frames, ...s2.frames].map(f => f.id), want)
    }), { numRuns: 10 })
  } finally { await r.close(); await pool.end() }
})

test('closing one replica\'s stream leaves the device present while another replica still streams to it (B31)', { skip: skipWithoutPg }, async () => {
  const a = await mk(t.db), b = await mk(t.db)
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 3 }), async (closeA, extra) => {
    const { d, token } = await device()
    const sa = open(a.base, token), sb = Array.from({ length: extra }, () => open(b.base, token))
    const present = async () => (await t.db.query("SELECT 1 FROM device_presence WHERE device_id = $1 AND seen_at > now() - interval '50 seconds'", [d])).rowCount === 1
    await until(present, 3000, 'presence')
    await new Promise(res => setTimeout(res, 30))
    const gone = closeA ? [sa] : sb
    for (const s of gone) s.abort()
    await Promise.all(gone.map(s => s.done))
    await new Promise(res => setTimeout(res, 100))
    assert.ok(await present(), 'still present: another stream is open')
    for (const s of [sa, ...sb]) s.abort()
  }), { numRuns: 10 })
})

const main = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.ts')
/** Starts access (src/main.ts) as its own process, opens `streams` device streams, sends SIGTERM: live streams when
 * connectingMs is 0, else connectingMs - 1 ms after the streams were requested. */
async function sigterm(streams: number, connectingMs: number) {
    const port = 20000 + Math.floor(Math.random() * 20000)
    const child = spawn(process.execPath, [main], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: t.url, CLOISTER_ORG_ID: ORG,
      CLOISTER_SIGNING_KEY: signingKeyPem, CLOISTER_KEK: kek.toString('base64'), CLOISTER_ADMIN_TOKEN: ADMIN }, stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''; child.stderr.on('data', b => { err += b })
    const exited = new Promise<number | null>(res => child.on('exit', code => res(code)))
    try {
      await new Promise<void>((res, rej) => { child.stdout.on('data', b => { if (String(b).includes('listening')) res() }); exited.then(() => rej(new Error('access exited early'))) })
      const ss = [], devs: string[] = []
      for (let i = 0; i < streams; i++) { const { d, token } = await device(); devs.push(d); ss.push(open(`http://127.0.0.1:${port}`, token, 0, true)) }
      // Wait until each stream is live (past its replay: the hub records presence then); see the test below for
      // a SIGTERM that comes while a stream is still connecting.
      if (!connectingMs) await until(async () => (await t.db.query('SELECT count(*)::int AS n FROM device_presence WHERE device_id = ANY($1)', [devs])).rows[0].n === streams, 4000, 'streams to open')
      else await new Promise(res => setTimeout(res, connectingMs - 1))
      child.kill('SIGTERM')
      const code = await Promise.race([exited, new Promise<'hung'>(res => setTimeout(() => res('hung'), 4000))])
      assert.equal(code, 0, `the process exits on SIGTERM within 4 s (got ${code}; stderr: ${err.slice(-300)})`)
      for (const s of ss) { s.abort(); await s.done }
    } finally { if (child.exitCode === null) child.kill('SIGKILL') }
}

test('SIGTERM ends a running access process promptly, open device streams and all (B12)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), streams => sigterm(streams, 0)), { numRuns: 3 })
})

// Found by this test: a stream request still being authenticated when SIGTERM arrived attached after events.stop()
// had ended the open streams, so app.close() waited on it forever (counterexample [1,1]).
test('SIGTERM while a device stream is still connecting ends the process too', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 30 }), (streams, ms) => sigterm(streams, ms)), { numRuns: 5 })
})
