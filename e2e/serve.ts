#!/usr/bin/env node
// Keeps the e2e cloud up for a driver that lives in another repository: precinct-dovetail's cloister plugin runs its
// own end-to-end tests (plugins/alcove/cloister/internal/core/real*_test.go: join, approval, policy, turns, org
// workspaces, local tasks, leaving) against real access, sync and bothost. The orchestrator is the stand-in, so this
// needs neither containerd nor root.
//
// Usage: node serve.ts <env-file>     Needs DATABASE_URL.
// Once every service is healthy it writes the variables those tests read to <env-file> as `export NAME='value'`
// lines (written to a temporary name and renamed, so a driver waiting for the file never reads half of it), then
// waits for SIGTERM or SIGINT, stops the services and drops its database.
import { renameSync, writeFileSync } from 'node:fs'
import { startCloud } from './cloud-env.ts'

const file = process.argv[2]
if (!file) { console.error('usage: node serve.ts <env-file>'); process.exit(2) }
const USER = 'zhangsan'
const env = await startCloud('serve', {
  bothost: true, sandbox: false, fakeOrch: true, fastPresence: true,
  members: [{ userid: USER, name: '张三', department: [2] }]
})
// The fake WeCom signs in this member for every authorize round trip the driver makes.
env.wecom.setLogin(USER)
const vars: Record<string, string> = {
  CLOISTER_E2E_ACCESS: env.access, CLOISTER_E2E_BOT: env.bothost!, CLOISTER_E2E_SYNC: env.sync, CLOISTER_E2E_ADMIN: env.adminToken,
  CLOISTER_E2E_USER: USER, CLOISTER_E2E_GATEWAY_SECRET: env.gatewaySecret, CLOISTER_E2E_DAILY_HOST: env.dailyHost,
  CLOISTER_E2E_SERVICE_TOKEN: env.serviceToken, CLOISTER_E2E_ORG: 'org_e2e'
}
const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`
writeFileSync(file + '.tmp', Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}\n`).join(''), { mode: 0o600 })
renameSync(file + '.tmp', file)
console.log(`cloud up: access ${env.access}, bothost ${env.bothost}, sync ${env.sync}; variables in ${file}`)

let stopping = false
const stop = async (code: number) => {
  if (stopping) return
  stopping = true
  await env.stop().catch(e => { console.error(e); code = 1 })
  process.exit(code)
}
process.on('SIGTERM', () => void stop(0))
process.on('SIGINT', () => void stop(0))
// A service that dies takes the run with it: the driver would otherwise wait on a dead endpoint.
for (const r of env.procs) void r.exited.then(() => { if (!stopping) { console.error(`${r.name} exited:\n${r.log.slice(-4000)}`); void stop(1) } })
