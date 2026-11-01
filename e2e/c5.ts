#!/usr/bin/env node
// PRD 7 · C5: worker credential isolation, plus the sandbox lifecycle it runs in (SPEC 3.4): a task runs in a
// real containerd container, dumps its environment and file system and finds no long-lived credential,
// reaches only Gatehouse and the Cloister API through its gateway socket, and a business_token stops working
// once it expires (the file is rotated before that). Pause writes the workspace and session back to sync and
// hands the lease back to the device; resume continues the same session in a new container.
//
// Needs root, a running containerd (CONTAINERD_ADDRESS, default /run/containerd/containerd.sock), Go (to build
// the orchestrator) and DATABASE_URL pointing at a Postgres server where the user may CREATE DATABASE.
// Report: e2e/report/c5.md (+ c5-audit.json, c5-events.json).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { loadContracts } from '@precinct/cloister-contracts'
import { startFakeWecom } from './fake-wecom.ts'

const here = dirname(fileURLToPath(import.meta.url))
const reportDir = join(here, 'report')
const contracts = loadContracts()
const baseUrl = process.env.DATABASE_URL
if (!baseUrl) { console.error('DATABASE_URL is required'); process.exit(2) }
if (process.getuid?.() !== 0) { console.error('C5 runs real containers and must run as root'); process.exit(2) }

type Step = { name: string; ok: boolean; ms: number; detail?: string }
const steps: Step[] = []
let t0 = Date.now()
const step = (name: string, ok: boolean, detail?: unknown) => {
  const ms = Date.now() - t0; t0 = Date.now()
  steps.push({ name, ok, ms, detail: ok ? undefined : JSON.stringify(detail)?.slice(0, 800) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)?.slice(0, 800)}`)
}
const conforms = (ref: string, data: unknown) => {
  const r = contracts.validate(ref, data)
  if (!r.ok) step(`conforms to ${ref}`, false, r.errors)
  return r.ok
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---------- environment ----------
const work = mkdtempSync(join(tmpdir(), 'cloister-c5-'))
const dbName = `cloister_e2e_${randomBytes(4).toString('hex')}`
const admin = new pg.Client({ connectionString: baseUrl })
await admin.connect()
await admin.query(`CREATE DATABASE ${dbName}`)
const dbUrl = new URL(baseUrl); dbUrl.pathname = `/${dbName}`

const wecom = await startFakeWecom()
const orgKey = generateKeyPairSync('ed25519')
const bizKey = generateKeyPairSync('ed25519')
const port = 20000 + Math.floor(Math.random() * 20000)
const access = `http://127.0.0.1:${port}`, sync = `http://127.0.0.1:${port + 1}`, orch = `http://127.0.0.1:${port + 2}`
const adminToken = randomBytes(24).toString('hex'), serviceToken = randomBytes(24).toString('hex')
const secretsRoot = `/dev/shm/cloister-c5-${randomBytes(3).toString('hex')}`
const namespace = `cloister-e2e-${randomBytes(3).toString('hex')}`

// Fake Cloister API (org-tools side) and Gatehouse behind the gateway: verify business tokens.
const seen: { path: string; task?: string; auth?: boolean }[] = []
const bizPub = createPublicKey(bizKey.privateKey)
function checkJwt(tok: string, scope: string) {
  const [h, b, s] = tok.split('.')
  if (!s || !verify(null, Buffer.from(`${h}.${b}`), bizPub, Buffer.from(s, 'base64url'))) return 'bad signature'
  const c = JSON.parse(Buffer.from(b, 'base64url').toString())
  if (c.exp * 1000 <= Date.now()) return 'expired'
  if (c.scope !== scope) return 'wrong scope'
  return null
}
const upstream = createServer((req, res) => {
  const u = new URL(req.url ?? '/', 'http://x')
  seen.push({ path: u.pathname, task: req.headers['x-cloister-task'] as string | undefined, auth: !!req.headers.authorization })
  if (u.pathname === '/v1/health') { res.writeHead(200); return res.end('{"status":"ok"}') }
  const why = checkJwt(String(req.headers.authorization ?? '').replace(/^Bearer /, ''), u.searchParams.get('scope') ?? '')
  res.writeHead(why ? 401 : 200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(why ? { error: 'unauthorized', message: why } : { ok: true }))
})
await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`

const procs: { name: string; p: ChildProcess; exited: Promise<unknown>; log: string }[] = []
function start(name: string, cmd: string, args: string[], env: Record<string, string | undefined>, cwd?: string) {
  const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const rec = { name, p, exited: new Promise(r => p.once('exit', r)), log: '' }
  p.stdout!.on('data', d => { rec.log += d }); p.stderr!.on('data', d => { rec.log += d })
  procs.push(rec)
  return rec
}
async function ready(url: string, rec: (typeof procs)[number], path = '/v1/health') {
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(url + path)).ok) return } catch {}
    if (rec.p.exitCode !== null) throw new Error(`${rec.name} exited: ${rec.log}`)
    await sleep(100)
  }
  throw new Error(`${rec.name} did not become healthy: ${rec.log.slice(-2000)}`)
}
async function call(method: string, url: string, opts: { token?: string; body?: unknown; raw?: Buffer } = {}) {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  let payload: BodyInit | undefined
  if (opts.raw) { headers['content-type'] = 'application/octet-stream'; payload = new Uint8Array(opts.raw) }
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(opts.body) }
  const r = await fetch(url, { method, headers, body: payload, redirect: 'manual' })
  const bytes = Buffer.from(await r.arrayBuffer())
  let json: any; try { json = bytes.length ? JSON.parse(bytes.toString()) : undefined } catch {}
  return { status: r.status, json, bytes, headers: r.headers }
}
async function enroll(userid: string, name: string) {
  wecom.setLogin(userid)
  const a1 = await call('GET', `${access}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
  const a2 = await call('GET', a1.headers.get('location')!)
  const a3 = await call('GET', a2.headers.get('location')!)
  const code = new URL(a3.headers.get('location')!).searchParams.get('code')
  const j = await call('POST', `${access}/v1/access/join`, { body: { code, device: { name, platform: 'windows' } } })
  await call('POST', `${access}/v1/admin/devices/${j.json.device_id}/approve`, { token: adminToken })
  const g = await call('POST', `${access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  return { device: j.json.device_id as string, token: g.json.org_token as string }
}
const svc = (method: string, path: string, body?: unknown) => call(method, orch + path, { token: serviceToken, body })
async function waitEvent(taskId: string, type: string, ms = 60000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const r = await svc('GET', `/internal/v1/tasks/${taskId}/events`)
    const e = (r.json ?? []).find((x: any) => x.type === type)
    if (e) return { e, all: r.json as any[] }
  }
  return { e: undefined, all: ((await svc('GET', `/internal/v1/tasks/${taskId}/events`)).json ?? []) as any[] }
}

let failed = false
let events: any[] = []
let auditOut: any
try {
  const common = { ...process.env, HOST: '127.0.0.1', DATABASE_URL: dbUrl.toString(), CLOISTER_ORG_ID: 'org_e2e' }
  const acc = start('access', process.execPath, [join(here, '../services/access/src/main.ts')], {
    ...common, PORT: String(port), CLOISTER_PUBLIC_URL: access,
    CLOISTER_SIGNING_KEY: orgKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    CLOISTER_KEK: randomBytes(32).toString('base64'), CLOISTER_ADMIN_TOKEN: adminToken,
    WECOM_CORP_ID: wecom.corpId, WECOM_AGENT_ID: '1000002', WECOM_SECRET: wecom.secret,
    WECOM_API_BASE: wecom.url, WECOM_OPEN_BASE: wecom.url, WECOM_LOGIN_BASE: wecom.url
  })
  await ready(access, acc)
  const syn = start('sync', process.execPath, [join(here, '../services/sync/src/main.ts')], {
    ...common, PORT: String(port + 1), CLOISTER_BLOB_DIR: join(work, 'blobs'), CLOISTER_SERVICE_TOKEN: serviceToken,
    CLOISTER_SIGNING_PUBLIC_KEY: orgKey.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  })
  await ready(sync, syn)
  // Sandbox root filesystem and orchestrator binary.
  const rootfs = execFileSync('sh', [join(here, 'sandbox/build-rootfs.sh'), join(work, 'rootfs')], { encoding: 'utf8' }).trim()
  const orchDir = join(here, '../services/orchestrator')
  const bin = join(work, 'orchestrator')
  execFileSync('go', ['build', '-o', bin, './cmd/orchestrator'], { cwd: orchDir, stdio: 'inherit' })
  const orc = start('orchestrator', bin, [], {
    ...common, PORT: String(port + 2), CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_SYNC_URL: sync,
    CLOISTER_API_URL: upstreamUrl, GATEHOUSE_URL: upstreamUrl,
    CLOISTER_BIZ_SIGNING_KEY: bizKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    CONTAINERD_ADDRESS: process.env.CONTAINERD_ADDRESS ?? '/run/containerd/containerd.sock', CONTAINERD_NAMESPACE: namespace,
    SANDBOX_ROOTFS: rootfs, CLOISTER_TASK_DIR: join(work, 'tasks'), CLOISTER_SECRETS_ROOT: secretsRoot,
    ORCHESTRATOR_MIGRATIONS: join(orchDir, 'migrations')
  }, orchDir)
  await ready(orch, orc, '/internal/v1/health')
  t0 = Date.now()
  step('access, sync and orchestrator up; containerd reachable; sandbox rootfs built', true)

  // ---------- device prepares the workspace and hands its lease to the task ----------
  const A = await enroll('zhangsan', '张三的笔记本')
  const ws = 'ws_c5'
  const wsRes = encodeURIComponent(`workspace:${ws}`)
  const lease = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
  const brief = Buffer.from('# 季度报告\n草稿\n')
  await call('PUT', `${sync}/v1/sync/blobs/${sha(brief)}`, { token: A.token, raw: brief })
  const rev1 = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: lease.json.lease_token, parent: 0, entries: [{ path: 'notes.md', sha256: sha(brief), size: brief.length }] } })
  const taskId = `task_c5_${randomBytes(3).toString('hex')}`
  const handoff = await call('POST', `${sync}/v1/leases/${wsRes}/transfer`, { token: A.token, body: { lease_token: lease.json.lease_token, to: { kind: 'task', id: taskId } } })
  step('device syncs revision 1 and transfers the workspace lease to the task', rev1.status === 201 && handoff.json?.holder?.kind === 'task' && !!handoff.json.lease_token, [rev1.json, handoff.json])

  const taskSpec = {
    task_id: taskId, ticket_id: 'tkt_c5', org_id: 'org_e2e', org_user_id: 'zhangsan', workspace_id: ws, lease_token: handoff.json.lease_token,
    executor: { kind: 'cloud', tier: 'standard' }, profile: 'worker', dsh_version: '0.2.1-e2e',
    workspace_source: { kind: 'sync', workspace_id: ws, revision: 1 },
    prompt: 'C5 audit, then wait', mandate_ref: { mandate_id: 'mdt_c5', policy_version: 1, strength: 'explicit' }, env_policy: 'strip_secrets',
    tokens: { gateway_key_ref: `gw:${taskId}`, business_tokens: [{ scope: 'docs.read:finance', ttl_s: 4 }] },
    limits: { wall_clock_s: 600 }, data_class: 'internal', created_at: new Date().toISOString()
  }
  step('TaskSpec conforms to contracts', conforms('task-spec', taskSpec))
  const noAuth = await call('POST', `${orch}/internal/v1/tasks`, { body: { spec: taskSpec } })
  step('orchestrator API requires the service token', noAuth.status === 401, noAuth.json)
  const launched = await svc('POST', '/internal/v1/tasks', { spec: taskSpec, return_to: { kind: 'device', id: A.device } })
  step('task launched in a containerd sandbox (task_state running)', launched.status === 201 && conforms('api#/$defs/task_state', launched.json) && launched.json.state === 'running', launched.json)
  const dup = await svc('POST', '/internal/v1/tasks', { spec: taskSpec })
  step('the same task id cannot be launched twice', dup.status === 409, dup.json)

  const waiting = await waitEvent(taskId, 'waiting', 90000)
  events = waiting.all
  step('runner reports progress and waits; events have seq 1..n and conform', !!waiting.e && events[0]?.type === 'started' && events.every((e, i) => e.seq === i + 1 && conforms('event', e)), events.map(e => `${e.seq}:${e.type}`))
  const runDirs = existsSync(secretsRoot) ? readdirSync(secretsRoot) : []
  step('token files live on a host tmpfs while the task runs', runDirs.length === 1, runDirs)

  // ---------- pause → snapshot, lease back to the device ----------
  const paused = await svc('POST', `/internal/v1/tasks/${taskId}/pause`)
  step('pause writes a snapshot (revision 2, session file)', paused.status === 200 && conforms('snapshot', paused.json) && paused.json.revision === 2 && paused.json.session_files.length === 1 && paused.json.session_id === `s_${taskId}`, paused.json)
  const back = await call('GET', `${sync}/v1/leases/${wsRes}`, { token: A.token })
  step('lease is back with the device after pause', back.json?.holder?.kind === 'device' && back.json.holder.id === A.device && back.json.state === 'held', back.json)
  step('token files are gone once the sandbox stops', !existsSync(join(secretsRoot, runDirs[0] ?? 'x')), readdirSync(secretsRoot))
  const pe = await waitEvent(taskId, 'paused', 5000)
  step('paused event carries the snapshot id', pe.e?.snapshot_id === paused.json?.snapshot_id, pe.e)
  const rev2 = await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/2`, { token: A.token })
  const paths = (rev2.json?.entries ?? []).map((e: any) => e.path).sort()
  step('device sees the task\'s work in revision 2 (authored by the task)', rev2.json?.author?.kind === 'task' && paths.includes('c5-audit.json') && paths.includes('notes.md'), rev2.json)
  const sess = encodeURIComponent(`sessions/s_${taskId}.jsonl`)
  const pulled = await call('GET', `${sync}/v1/sync/workspaces/${ws}/streams/${sess}/data?offset=0`, { token: A.token })
  step('device pulls the session JSONL back (local takeover)', pulled.status === 200 && pulled.bytes.toString().includes('interrupted (pause)') && pulled.bytes.toString().includes('C5 audit'), pulled.bytes.toString().slice(0, 300))

  // ---------- C5 assertions, from inside the sandbox ----------
  const auditEntry = rev2.json.entries.find((e: any) => e.path === 'c5-audit.json')
  const auditRaw = await call('GET', `${sync}/v1/sync/blobs/${auditEntry.sha256}`, { token: A.token })
  const a = auditOut = JSON.parse(auditRaw.bytes.toString())
  const allowedEnv = ['PATH', 'HOME', 'LANG', 'TZ', 'CLOISTER_TASK_ID', 'CLOISTER_SESSION_ID', 'CLOISTER_TASK_FILE', 'CLOISTER_SECRETS_DIR', 'CLOISTER_GATEWAY_SOCKET', 'DSH_PROFILE', 'DSH_VERSION']
  step('C5 env dump: only the allow-listed variables, none carries a token or key', Object.keys(a.env).every(k => allowedEnv.includes(k)) && !a.env_has_token, a.env)
  step(`C5 file system scan: no credential in any of ${a.files_scanned} files outside the token mount`, a.files_scanned > 0 && a.files_with_credentials.length === 0, a.files_with_credentials)
  step('C5 token mount is a read-only tmpfs; root file system is read-only', a.secrets_tmpfs && a.secrets_readonly && !a.secrets_writable && !a.root_writable, [a.secrets_mount, a.secrets_write_error])
  step('C5 sandbox runs unprivileged (uid 1000, no new privileges, no capabilities)', a.uid === 1000 && a.no_new_privs && /^0+$/.test(a.cap_eff ?? ''), [a.uid, a.no_new_privs, a.cap_eff])
  step('C5 no network besides loopback; direct internet connect fails', a.interfaces.every((i: string) => i === 'lo') && a.external_network !== 'connected', [a.interfaces, a.external_network])
  step('C5 gateway: Cloister API and Gatehouse reachable, anything else 403', a.gateway_allowed.status === 200 && a.gateway_gatehouse.status === 200 && a.gateway_other.status === 403, [a.gateway_allowed, a.gateway_gatehouse, a.gateway_other])
  step('C5 gateway adds the task id and no credentials of its own', seen.filter(s => s.path === '/v1/health').every(s => s.task === taskId && !s.auth), seen)
  step('C5 business_token stops working once expired (401)', a.expired_token_call.status === 401 && a.expired_token_call.body.includes('expired'), a.expired_token_call)
  step('C5 token file is rotated before expiry and the new token works', a.token_rotated && a.refreshed_token_call.status === 200, [a.token_rotated, a.refreshed_token_call])

  // ---------- resume in a new sandbox, same session ----------
  const lease2 = await call('POST', `${sync}/v1/leases/${wsRes}/transfer`, { token: A.token, body: { lease_token: (await (async () => {
    // The device got its lease token back on the event stream; read it from the lease.changed event via sync's audit-free path:
    // here we reclaim and transfer, which is what Alcove does when the user taps "continue in the cloud".
    const rc = await call('POST', `${sync}/v1/leases/${wsRes}/reclaim`, { token: A.token, body: { to: { kind: 'device', id: A.device }, reason: 'continue in the cloud' } })
    return rc.json.lease_token
  })()), to: { kind: 'task', id: taskId } } })
  const resumed = await svc('POST', `/internal/v1/tasks/${taskId}/resume`, { lease_token: lease2.json?.lease_token })
  step('resume starts a new sandbox from the snapshot', resumed.status === 200 && resumed.json.state === 'running' && resumed.json.session_id === `s_${taskId}`, resumed.json)
  const fin = await waitEvent(taskId, 'finished', 90000)
  events = fin.all
  step('resumed run finishes; events: resumed → progress → finished', !!fin.e && events.some(e => e.type === 'resumed' && e.snapshot_id === paused.json.snapshot_id) && events.every((e, i) => e.seq === i + 1), events.map(e => `${e.seq}:${e.type}`))
  const rev3 = await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/latest`, { token: A.token })
  const rc = rev3.json?.entries?.find((e: any) => e.path === 'resume-check.txt')
  const rcText = rc ? (await call('GET', `${sync}/v1/sync/blobs/${rc.sha256}`, { token: A.token })).bytes.toString() : ''
  const prior = Number((rcText.match(/prior_session_lines=(\d+)/) ?? [])[1] ?? 0)
  step('resumed sandbox continued the same session (earlier lines restored)', rev3.json?.revision === 3 && prior >= 3 && rcText.includes(`session=s_${taskId}`), rcText)
  const back2 = await call('GET', `${sync}/v1/leases/${wsRes}`, { token: A.token })
  const st = await svc('GET', `/internal/v1/tasks/${taskId}`)
  step('task finished, snapshot recorded, lease back with the device', st.json?.state === 'finished' && !!st.json.snapshot_id && back2.json?.holder?.id === A.device, [st.json, back2.json])

  // ---------- cancel ----------
  const lease3 = (await call('POST', `${sync}/v1/leases/${wsRes}/reclaim`, { token: A.token, body: { to: { kind: 'device', id: A.device }, reason: 'second task' } })).json
  const task2 = `task_c5b_${randomBytes(3).toString('hex')}`
  const h2 = await call('POST', `${sync}/v1/leases/${wsRes}/transfer`, { token: A.token, body: { lease_token: lease3.lease_token, to: { kind: 'task', id: task2 } } })
  await svc('POST', '/internal/v1/tasks', { spec: { ...taskSpec, task_id: task2, prompt: 'just wait', lease_token: h2.json.lease_token, workspace_source: { kind: 'sync', workspace_id: ws, revision: 3 }, tokens: { gateway_key_ref: 'gw:x', business_tokens: [] } }, return_to: { kind: 'device', id: A.device } })
  await waitEvent(task2, 'waiting', 60000)
  const cancelled = await svc('POST', `/internal/v1/tasks/${task2}/cancel`)
  const back3 = await call('GET', `${sync}/v1/leases/${wsRes}`, { token: A.token })
  const latest = await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/latest`, { token: A.token })
  step('cancel stops the sandbox without writing back and returns the lease', cancelled.json?.state === 'cancelled' && back3.json?.holder?.id === A.device && latest.json?.revision === 3, [cancelled.json, back3.json?.holder, latest.json?.revision])
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const r of procs.reverse()) if (r.p.exitCode === null) r.p.kill('SIGTERM')
  await Promise.all(procs.map(r => r.exited))
  upstream.close()
  await wecom.close()
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
  await admin.end()
  rmSync(work, { recursive: true, force: true })
  rmSync(secretsRoot, { recursive: true, force: true })
}

failed = steps.some(s => !s.ok)
mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, 'c5-audit.json'), JSON.stringify(auditOut ?? null, null, 2))
writeFileSync(join(reportDir, 'c5-events.json'), JSON.stringify(events, null, 2))
writeFileSync(join(reportDir, 'c5.md'), [
  '# C5 Worker 凭据隔离（含沙盒生命周期：派发、暂停快照、恢复、取消）', '',
  `运行于 ${new Date().toISOString()} · 结果：${failed ? '**失败**' : '**通过**'} · ${steps.filter(s => s.ok).length}/${steps.length} 步`, '',
  '| # | 步骤 | 结果 | 耗时 ms |', '| --- | --- | --- | --- |',
  ...steps.map((s, i) => `| ${i + 1} | ${s.name} | ${s.ok ? '通过' : '失败：' + (s.detail ?? '').replace(/\|/g, '\\|')} | ${s.ms} |`), '',
  '工件：`c5-audit.json`（沙盒内自查结果：环境变量、文件扫描、挂载、网络、令牌过期）、`c5-events.json`（任务事件序列）。', ''
].join('\n'))
if (failed) for (const r of procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C5 FAILED' : 'C5 passed'} — report: e2e/report/c5.md`)
process.exit(failed ? 1 : 0)
