#!/usr/bin/env node
// Load benchmark of the hot API paths against the real services (access, sync, bot host, watchdog code) on a throwaway
// Postgres database, with the stand-in orchestrator (no containerd). Not a CI check: a repeatable measurement.
//
//   DATABASE_URL=postgres://... node e2e/bench.ts [--quick] [--only name,name] [--json out.json]
//
// Each scenario runs a fixed number of requests at a fixed concurrency and prints mean / p50 / p95 latency and
// throughput. Scenarios that grow with data (big pushes, many devices, many running tasks) say their size in the name.
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import pg from 'pg'
import { call, sha, startCloud } from './cloud-env.ts'

const args = process.argv.slice(2)
const quick = args.includes('--quick')
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : undefined
const jsonOut = args.includes('--json') ? args[args.indexOf('--json') + 1] : undefined
const scale = quick ? 0.25 : 1
// --serial: one request at a time (latency without queueing); otherwise the concurrency each scenario names.
const serial = args.includes('--serial')
const N = (n: number) => Math.max(8, Math.round(n * scale))

const USERS = 8
const env = await startCloud('bench', { bothost: true, sandbox: false, fakeOrch: true,
  members: Array.from({ length: USERS }, (_, u) => ({ userid: `bench${u}`, name: `Bench ${u}`, department: [1] })) })
const db = new pg.Pool({ connectionString: env.databaseUrl, max: 4 })
const results: Record<string, { n: number; conc: number; mean: number; p50: number; p95: number; rps: number }> = {}

async function bench(name: string, n: number, conc: number, fn: (i: number, w: number) => Promise<unknown>) {
  if (only && !only.has(name)) return
  // Serial runs keep each worker's own state (refresh chains, leases) by cycling w over the members.
  if (serial && conc > 1) { const inner = fn; let k = 0; fn = (i) => inner(i, k++ % conc); conc = 1; n = Math.max(8, Math.round(n / 4)) }
  // Warm-up, outside the measurement: JIT, connection pools, plan caches.
  for (let i = 0; i < Math.min(conc, 4); i++) await fn(-1 - i, i % conc)
  const lat: number[] = []
  let next = 0
  const t0 = performance.now()
  await Promise.all(Array.from({ length: conc }, async (_, w) => {
    for (let i = next++; i < n; i = next++) {
      const s = performance.now()
      await fn(i, w)
      lat.push(performance.now() - s)
    }
  }))
  const wall = performance.now() - t0
  lat.sort((a, b) => a - b)
  const r = { n, conc, mean: lat.reduce((a, b) => a + b, 0) / lat.length, p50: lat[Math.floor(lat.length * 0.5)], p95: lat[Math.floor(lat.length * 0.95)], rps: n / (wall / 1000) }
  results[name] = r
  console.log(`${name.padEnd(34)} n=${String(n).padStart(5)} c=${String(conc).padStart(2)}  mean ${r.mean.toFixed(2).padStart(8)} ms  p50 ${r.p50.toFixed(2).padStart(8)} ms  p95 ${r.p95.toFixed(2).padStart(8)} ms  ${r.rps.toFixed(0).padStart(6)} req/s`)
}
const ok = (r: Awaited<ReturnType<typeof call>>, what: string, want = [200, 201, 202, 204]) => {
  if (!want.includes(r.status)) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.json)?.slice(0, 300)}`)
  return r
}

try {
  // ---------- members: each with three approved devices (a laptop, a desktop, a phone) ----------
  const users: { id: string; devs: Awaited<ReturnType<typeof env.enroll>>[] }[] = []
  for (let u = 0; u < USERS; u++) {
    const id = `bench${u}`
    const devs = []
    for (let d = 0; d < 3; d++) devs.push(await env.enroll(id, `${id}-dev${d}`))
    users.push({ id, devs })
  }
  const main = (w: number) => users[w % USERS].devs[0]

  // ---------- access ----------
  const chains = users.map(u => u.devs[1].refresh)
  await bench('access.refresh', N(800), USERS, async (_i, w) => {
    const r = ok(await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: chains[w] } }), 'refresh')
    chains[w] = r.json.refresh_token
  })
  await bench('access.policy', N(2000), 16, async (_i, w) => ok(await call('GET', `${env.access}/v1/access/policy`, { token: main(w).token }), 'policy'))
  for (const u of users) ok(await call('PUT', `${env.sync}/v1/sync/workspaces/ws_main`, { token: u.devs[0].token, body: { name: 'main', data_class: 'internal' } }), 'register ws')
  await bench('access.gateway-token', N(1000), 16, async (_i, w) => ok(await call('POST', `${env.access}/v1/access/gateway-token`, { token: main(w).token, body: { workspace_id: 'ws_main' } }), 'gwt'))

  // ---------- sync: bot workspace change stream ----------
  const botLease: string[] = []
  for (const u of users) {
    const r = ok(await call('POST', `${env.sync}/v1/leases/${encodeURIComponent(`bot:${u.id}`)}/acquire`, { token: u.devs[0].token, body: { holder: { kind: 'device', id: u.devs[0].device }, ttl_s: 3600 } }), 'bot lease')
    botLease.push(r.json.lease_token)
  }
  const changes = (n: number, w: number, i: number, table = 'ticket', op = 'update') => Array.from({ length: n }, (_, k) => ({
    table, pk: { id: `t_${w}_${k % 50}` }, op, origin_instance: 'bi_bench', at: new Date().toISOString(),
    row: { id: `t_${w}_${k % 50}`, value: JSON.stringify({ title: `ticket ${k}`, n: i, pad: 'x'.repeat(200) }) }
  }))
  await bench('sync.bot.push(1)', N(2000), USERS, async (i, w) =>
    ok(await call('POST', `${env.sync}/v1/sync/bot/changes`, { token: main(w).token, body: { lease_token: botLease[w], changes: changes(1, w, i) } }), 'push1'))
  await bench('sync.bot.push(200)', N(300), USERS, async (i, w) =>
    ok(await call('POST', `${env.sync}/v1/sync/bot/changes`, { token: main(w).token, body: { lease_token: botLease[w], changes: changes(200, w, i) } }), 'push200'))
  // A device the bot was taken from pushes what it changed meanwhile: every change comes back as a conflict.
  await bench('sync.bot.push.conflicts(200)', N(200), USERS, async (i, w) => {
    const r = ok(await call('POST', `${env.sync}/v1/sync/bot/changes`, { token: users[w % USERS].devs[1].token, body: { lease_token: 'stale', changes: changes(200, w, i) } }), 'conflicts')
    if (r.json.conflicts?.length !== 200) throw new Error('expected 200 conflicts')
  })
  await bench('sync.bot.pull(500)', N(1000), 16, async (_i, w) =>
    ok(await call('GET', `${env.sync}/v1/sync/bot/changes?after=0&limit=500`, { token: main(w).token }), 'pull'))
  await bench('sync.bot.log.push(20)', N(1000), USERS, async (_i, w) => {
    const len = (await call('GET', `${env.sync}/v1/sync/bot/log?offset=999999999&limit=1`, { token: main(w).token })).json.length
    ok(await call('POST', `${env.sync}/v1/sync/bot/log`, { token: main(w).token, body: { lease_token: botLease[w], offset: len, events: Array.from({ length: 20 }, (_, k) => ({ seq: len + k, type: 'message', text: 'hello '.repeat(20) })) } }), 'log push')
  })
  await bench('sync.bot.log.pull(200)', N(1000), 16, async (_i, w) => ok(await call('GET', `${env.sync}/v1/sync/bot/log?offset=0&limit=200`, { token: main(w).token }), 'log pull'))

  // ---------- sync: workspace revisions ----------
  const wsLease: string[] = []
  const blobsOf: { path: string; sha256: string; size: number }[][] = []
  for (const [w, u] of users.entries()) {
    ok(await call('PUT', `${env.sync}/v1/sync/workspaces/ws_rev`, { token: u.devs[0].token, body: { name: 'rev', data_class: 'internal' } }), 'ws')
    const r = ok(await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('workspace:ws_rev')}/acquire`, { token: u.devs[0].token, body: { holder: { kind: 'device', id: u.devs[0].device }, ttl_s: 3600 } }), 'ws lease')
    wsLease.push(r.json.lease_token)
    const files = []
    for (let k = 0; k < 500; k++) {
      const data = Buffer.from(`file ${w} ${k} ${randomBytes(8).toString('hex')}`)
      const h = sha(data)
      if (k < 20) ok(await call('PUT', `${env.sync}/v1/sync/blobs/${h}`, { token: u.devs[0].token, raw: data }), 'blob')
      files.push({ path: `src/dir${k % 20}/file${k}.ts`, sha256: h, size: data.length })
    }
    // The rest straight into the tables (the upload path is not what is measured here).
    await db.query('INSERT INTO blobs(sha256, size) SELECT unnest($1::text[]), 10 ON CONFLICT DO NOTHING', [files.map(f => f.sha256)])
    await db.query('INSERT INTO blob_refs(org_user_id, sha256) SELECT $2, unnest($1::text[]) ON CONFLICT DO NOTHING', [files.map(f => f.sha256), u.id])
    blobsOf.push(files)
  }
  const parent = users.map(() => 0)
  await bench('sync.revision.commit(500)', N(400), USERS, async (_i, w) => {
    const r = ok(await call('POST', `${env.sync}/v1/sync/workspaces/ws_rev/revisions`, { token: main(w).token, body: { lease_token: wsLease[w], parent: parent[w], entries: blobsOf[w] } }), 'commit')
    parent[w] = r.json.revision
  })
  await bench('sync.revision.latest(500)', N(1000), 16, async (_i, w) => ok(await call('GET', `${env.sync}/v1/sync/workspaces/ws_rev/revisions/latest`, { token: main(w).token }), 'latest'))
  await bench('sync.workspaces.list', N(2000), 16, async (_i, w) => ok(await call('GET', `${env.sync}/v1/sync/workspaces`, { token: main(w).token }), 'list'))
  await bench('sync.blobs.missing(500)', N(1000), 16, async (_i, w) => ok(await call('POST', `${env.sync}/v1/sync/blobs/missing`, { token: main(w).token, body: { sha256: blobsOf[w % USERS].map(f => f.sha256) } }), 'missing'))
  await bench('sync.lease.renew', N(2000), USERS, async (_i, w) =>
    ok(await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('workspace:ws_rev')}/renew`, { token: main(w).token, body: { lease_token: wsLease[w] } }), 'renew'))
  // Hand the workspace to another device and back: a new generation, lease.changed to each of the three devices.
  await bench('sync.lease.transfer(3 devices)', N(600), USERS, async (_i, w) => {
    const u = users[w % USERS]
    const there = ok(await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('workspace:ws_rev')}/transfer`, { token: u.devs[0].token, body: { lease_token: wsLease[w], to: { kind: 'device', id: u.devs[1].device } } }), 'transfer')
    const back = ok(await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('workspace:ws_rev')}/transfer`, { token: u.devs[1].token, body: { lease_token: there.json.lease_token, to: { kind: 'device', id: u.devs[0].device } } }), 'transfer back')
    wsLease[w] = back.json.lease_token
  })

  // ---------- orchestrator: a task's workspace pulled from sync and written back (Go benchmarks, real sync) ----------
  const goBench = ['orchestrator.materialize(500 files)', 'orchestrator.archive(200 files)']
  if (!only || goBench.some(n => only.has(n))) {
    const u = users[0], FILES = 500
    ok(await call('PUT', `${env.sync}/v1/sync/workspaces/ws_files`, { token: u.devs[0].token, body: { name: 'files', data_class: 'internal' } }), 'ws')
    const lease = ok(await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('workspace:ws_files')}/acquire`, { token: u.devs[0].token, body: { holder: { kind: 'device', id: u.devs[0].device }, ttl_s: 3600 } }), 'ws lease')
    const files = []
    for (let k = 0; k < FILES; k++) {
      const data = randomBytes(4096), h = sha(data)
      ok(await call('PUT', `${env.sync}/v1/sync/blobs/${h}`, { token: u.devs[0].token, raw: data }), 'blob')
      files.push({ path: `src/dir${k % 20}/file${k}.bin`, sha256: h, size: data.length })
    }
    const rev = ok(await call('POST', `${env.sync}/v1/sync/workspaces/ws_files/revisions`, { token: u.devs[0].token, body: { lease_token: lease.json.lease_token, parent: 0, entries: files } }), 'commit').json.revision
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync('go', ['test', './internal/workspace/', '-run', '^$', '-bench', 'Sync$', '-benchtime', quick ? '5x' : '20x'], {
      cwd: new URL('../services/orchestrator', import.meta.url).pathname, encoding: 'utf8',
      env: { ...process.env, CLOISTER_BENCH_SYNC_URL: env.sync, CLOISTER_BENCH_SERVICE_TOKEN: env.serviceToken, CLOISTER_BENCH_USER: u.id, CLOISTER_BENCH_WS: 'ws_files', CLOISTER_BENCH_REV: String(rev), CLOISTER_BENCH_FILES: '200' } })
    for (const [re, name] of [[/BenchmarkMaterializeSync\S*\s+(\d+)\s+(\d+) ns\/op/, goBench[0]], [/BenchmarkArchiveSync\S*\s+(\d+)\s+(\d+) ns\/op/, goBench[1]]] as const) {
      const m = out.match(re)
      if (!m) throw new Error(`go benchmark output: ${out}`)
      const ms = Number(m[2]) / 1e6
      results[name] = { n: Number(m[1]), conc: 1, mean: ms, p50: ms, p95: ms, rps: 1000 / ms }
      console.log(`${name.padEnd(34)} n=${m[1].padStart(5)} c= 1  mean ${ms.toFixed(2).padStart(8)} ms`)
    }
  }

  // ---------- bot host: a message wakes the bot on the member's device, which answers through the outbox ----------
  for (const u of users) {
    const reg = ok(await call('POST', `${env.bothost}/v1/bot/instances`, { token: u.devs[0].token, body: { device_id: u.devs[0].device } }), 'register')
    if (reg.json.state !== 'active') ok(await call('POST', `${env.bothost}/v1/bot/instances/${reg.json.instance_id}/activate`, { token: u.devs[0].token, body: {} }), 'activate')
  }
  // The devices are online (their event streams up): what the presence pings would keep fresh, set once for the run.
  await db.query("INSERT INTO device_presence(device_id, seen_at) SELECT device_id, now() + interval '1 day' FROM devices ON CONFLICT (device_id) DO UPDATE SET seen_at = EXCLUDED.seen_at")
  await bench('bot.message+outbox(3 devices)', N(800), USERS, async (i, w) => {
    const u = users[w % USERS]
    ok(await call('POST', `${env.bothost}/v1/bot/messages`, { token: u.devs[0].token, body: { client_msg_id: `cm_${i}_${w}_${randomBytes(4).toString('hex')}`, text: 'remind me at ten' } }), 'message')
    const turn = (await db.query("SELECT turn_id FROM bot_turns WHERE org_user_id = $1 AND state = 'open'", [u.id])).rows[0]?.turn_id
    if (!turn) throw new Error('no open turn')
    ok(await call('POST', `${env.bothost}/v1/bot/outbox`, { token: u.devs[0].token, body: { turn_id: turn, messages: [
      { id: `out_${randomBytes(6).toString('hex')}`, channel: { source: 'client', thread: 'main', address: {} }, text: 'ok, at ten', kind: 'reply', at: new Date().toISOString() }
    ] } }), 'outbox')
  })
  await bench('bot.delivery', N(1500), 16, async (_i, w) => {
    const from = users[(w + 1) % USERS].id, to = users[w % USERS].id
    ok(await call('POST', `${env.bothost}/v1/deliveries`, { token: env.bizToken(from, `inbox.post:${to}`), body: { to_org_user_id: to, text: 'for you' } }), 'delivery')
  })

  // ---------- watchdog: one tick over many running cloud tasks ----------
  if (!only || only.has('watchdog.tasks-tick(500 running)')) {
    const { Watchdog } = await import('../services/watchdog/src/watchdog.ts')
    const { migrate } = await import('@precinct/cloister-access/db')
    await migrate(db, new URL('../services/watchdog/migrations', import.meta.url).pathname)
    const TASKS = 500
    await db.query(`INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run)
      SELECT 'tk_done_' || g, 'bench0', 'ws_rev', '{}', 'finished', 's', 1 FROM generate_series(1, 5000) g`)
    await db.query(`INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run)
      SELECT 'tk_run_' || g, 'bench' || (g % 8), 'ws_rev', '{}', 'running', 's', 1 FROM generate_series(1, $1::int) g`, [TASKS])
    await db.query(`INSERT INTO task_events(task_id, seq, event)
      SELECT 'tk_run_' || g, s, jsonb_build_object('type', CASE WHEN s = 1 THEN 'started' ELSE 'progress' END, 'ts', now(), 'summary', 'step ' || s)
      FROM generate_series(1, $1::int) g, generate_series(1, 40) s`, [TASKS])
    await db.query('ANALYZE tasks; ANALYZE task_events')
    const wd = new Watchdog({ repeatN: 5, stallS: 3600, tickMs: 1e9, healthMs: 1e9, targets: {}, serviceToken: env.serviceToken, orchestratorUrl: env.orch, bothostUrl: env.bothost!, ticketSilentS: 3600, ticketTurnsN: 99, presenceWindowS: 60, healthFails: 2 } as any, db as any, () => {})
    await bench(`watchdog.tasks-tick(${TASKS} running)`, N(60), 1, () => wd.tasks())
  }
} finally {
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2))
  await db.end()
  await env.stop()
}
