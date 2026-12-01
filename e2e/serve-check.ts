#!/usr/bin/env node
// serve.ts has no scenario of its own here: its users are in other repositories (precinct-dovetail runs the cloister
// plugin against it). This checks the part they depend on: it comes up, writes every variable they read, the
// endpoints in the file answer, devices are told the gateway address the driver asked for, and SIGTERM stops the
// services and leaves no database behind.
//
// Needs DATABASE_URL.
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { call, sleep } from './cloud-env.ts'

const here = dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'cloister-serve-check-'))
const file = join(dir, 'env')
let failed = false
const step = (name: string, ok: boolean, detail?: unknown) => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)}`) }
const databases = async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect()
  const r = await c.query("SELECT datname FROM pg_database WHERE datname LIKE 'cloister_e2e_%' ORDER BY datname"); await c.end()
  return r.rows.map(x => x.datname as string)
}

const before = await databases()
// A driver that brings its own Gatehouse says where it will listen before the cloud starts.
const GATEWAY = 'http://127.0.0.1:9/gatehouse-of-the-driver'
const p = spawn(process.execPath, [join(here, 'serve.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CLOISTER_E2E_GATEWAY_URL: GATEWAY } })
let log = ''; p.stdout.on('data', d => { log += d }); p.stderr.on('data', d => { log += d })
const exited = new Promise<number | null>(r => p.once('exit', r))
try {
  for (let i = 0; i < 300 && !existsSync(file) && p.exitCode === null; i++) await sleep(100)
  step('the variables file appears once the services are up', existsSync(file), log.slice(-2000))
  const vars = Object.fromEntries([...readFileSync(file, 'utf8').matchAll(/^export (\w+)='(.*)'$/gm)].map(m => [m[1], m[2]]))
  const want = ['CLOISTER_E2E_PROJECT', 'CLOISTER_E2E_ACCESS', 'CLOISTER_E2E_BOT', 'CLOISTER_E2E_SYNC', 'CLOISTER_E2E_ADMIN', 'CLOISTER_E2E_USER', 'CLOISTER_E2E_GATEWAY_SECRET',
    'CLOISTER_E2E_DAILY_HOST', 'CLOISTER_E2E_SERVICE_TOKEN', 'CLOISTER_E2E_ORG']
  step('it has every variable the drivers read, none empty', want.every(k => vars[k]), Object.keys(vars))
  const health = await Promise.all(['ACCESS', 'BOT', 'SYNC', 'PROJECT'].map(async k => (await fetch(`${vars[`CLOISTER_E2E_${k}`]}/v1/health`).catch(() => undefined))?.status))
  step('access, bothost, sync and project answer at the addresses in it', health.every(s => s === 200), health)
  const devices = await fetch(`${vars.CLOISTER_E2E_ACCESS}/v1/admin/devices`, { headers: { authorization: `Bearer ${vars.CLOISTER_E2E_ADMIN}` } })
  step('the admin token in it is accepted', devices.status === 200, devices.status)
  // What a device is told when it asks for a gateway token: join, get approved, register a workspace, ask.
  const A = vars.CLOISTER_E2E_ACCESS
  let hop = await call('GET', `${A}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
  for (let i = 0; i < 2; i++) hop = await call('GET', hop.headers.get('location')!)
  const scan = new URL(hop.headers.get('location')!).searchParams.get('code')
  const joined = await call('POST', `${A}/v1/access/join`, { body: { code: scan, device: { name: 'serve-check', platform: 'macos' } } })
  await call('POST', `${A}/v1/admin/devices/${joined.json.device_id}/approve`, { token: vars.CLOISTER_E2E_ADMIN })
  const grant = await call('POST', `${A}/v1/access/refresh`, { body: { refresh_token: joined.json.refresh_token } })
  await call('PUT', `${vars.CLOISTER_E2E_SYNC}/v1/sync/workspaces/ws_check`, { token: grant.json.org_token, body: { name: 'check', data_class: 'internal' } })
  const gw = await call('POST', `${A}/v1/access/gateway-token`, { token: grant.json.org_token, body: { workspace_id: 'ws_check' } })
  step('a device is told the gateway address given in CLOISTER_E2E_GATEWAY_URL', gw.status === 200 && gw.json.gateway_url === GATEWAY, { status: gw.status, gateway_url: gw.json?.gateway_url })
  const during = (await databases()).filter(d => !before.includes(d))
  p.kill('SIGTERM')
  const code = await exited
  const after = (await databases()).filter(d => !before.includes(d))
  step('SIGTERM stops it with exit 0 and its database is dropped', code === 0 && during.length === 1 && after.length === 0, { code, during, after, log: log.slice(-1000) })
  const gone = await fetch(`${vars.CLOISTER_E2E_ACCESS}/v1/health`).then(() => false, () => true)
  step('the services are gone', gone)
} finally {
  if (p.exitCode === null) { p.kill('SIGKILL'); await exited }
  rmSync(dir, { recursive: true, force: true })
}
// A driver that gives up early (its own timeout, an interrupt) stops the launcher while the services are still coming
// up. That must not leave behind the database it already created or the services it already started.
{
  const dir2 = mkdtempSync(join(tmpdir(), 'cloister-serve-check-'))
  const file2 = join(dir2, 'env')
  // Its own process group: after it exits, anything still in the group is a service it left running.
  const q = spawn(process.execPath, [join(here, 'serve.ts'), file2], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let log2 = ''; q.stdout.on('data', d => { log2 += d }); q.stderr.on('data', d => { log2 += d })
  const done = new Promise<number | null>(r => q.once('exit', r))
  // Mid-startup: the database exists, not every service is up, the variables file is not written yet.
  let created: string[] = []
  for (let i = 0; i < 200 && !created.length && q.exitCode === null; i++) { await sleep(50); created = (await databases()).filter(d => !before.includes(d)) }
  const early = created.length === 1 && !existsSync(file2)
  q.kill('SIGTERM')
  const code = await Promise.race([done, sleep(60000).then(() => 'still running' as const)])
  await sleep(300)
  let groupAlive = true
  try { process.kill(-q.pid!, 0) } catch { groupAlive = false }
  const left = (await databases()).filter(d => !before.includes(d))
  step('SIGTERM while it is still starting: it exits 0 without writing the variables file, and leaves no database and no service process behind',
    early && code === 0 && !existsSync(file2) && left.length === 0 && !groupAlive, { early, code, wroteFile: existsSync(file2), left, groupAlive, log: log2.slice(-800) })
  if (groupAlive) { try { process.kill(-q.pid!, 'SIGKILL') } catch {} }
  rmSync(dir2, { recursive: true, force: true })
}
// The variables file cannot be written (a folder that is not there): by then everything is up, and all of it has to
// go again before the launcher reports the failure.
{
  const q = spawn(process.execPath, [join(here, 'serve.ts'), join(tmpdir(), `no-such-folder-${process.pid}`, 'env')], { stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let log3 = ''; q.stdout.on('data', d => { log3 += d }); q.stderr.on('data', d => { log3 += d })
  const code = await Promise.race([new Promise<number | null>(r => q.once('exit', r)), sleep(90000).then(() => 'still running' as const)])
  await sleep(300)
  let groupAlive = true
  try { process.kill(-q.pid!, 0) } catch { groupAlive = false }
  const left = (await databases()).filter(d => !before.includes(d))
  step('a variables file that cannot be written: it exits with an error, saying why, and leaves no database and no service process behind',
    typeof code === 'number' && code !== 0 && /ENOENT|no such file/i.test(log3) && left.length === 0 && !groupAlive, { code, left, groupAlive, log: log3.slice(-600) })
  if (groupAlive) { try { process.kill(-q.pid!, 'SIGKILL') } catch {} }
}
if (failed) process.exit(1)
console.log('\nserve-check: all steps passed')
