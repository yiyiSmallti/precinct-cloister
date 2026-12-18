#!/usr/bin/env node
// PRD 7 · C1: join organization → device approval → policy snapshot arrives → audit is queryable.
// Runs the real access service (child process) against Postgres and the fake WeCom.
// Needs DATABASE_URL pointing at a Postgres server where the user may CREATE DATABASE;
// a throwaway database is created per run and dropped afterwards.
// Every response body is validated against contracts v1. Report: e2e/report/c1.md.
import { spawn, type ChildProcess } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { loadContracts } from '@precinct/cloister-contracts'
import { startFakeWecom } from './fake-wecom.ts'
import { freePorts } from './ports.ts'

const here = dirname(fileURLToPath(import.meta.url))
const reportDir = join(here, 'report')
const contracts = loadContracts()
const baseUrl = process.env.DATABASE_URL
if (!baseUrl) { console.error('DATABASE_URL is required (e.g. postgres://postgres@127.0.0.1:5432/postgres)'); process.exit(2) }

type Step = { name: string; ok: boolean; ms: number; detail?: string }
const steps: Step[] = []
const artifacts: Record<string, unknown> = {}
let t0 = Date.now()
const step = (name: string, ok: boolean, detail?: unknown) => {
  const ms = Date.now() - t0; t0 = Date.now()
  steps.push({ name, ok, ms, detail: ok ? undefined : JSON.stringify(detail)?.slice(0, 600) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)?.slice(0, 600)}`)
}
const conforms = (ref: string, data: unknown) => {
  const r = contracts.validate(ref, data)
  if (!r.ok) step(`response conforms to ${ref}`, false, r.errors)
  return r.ok
}

// ---------- environment ----------
const dbName = `cloister_e2e_${randomBytes(4).toString('hex')}`
const admin = new pg.Client({ connectionString: baseUrl })
await admin.connect()
await admin.query(`CREATE DATABASE ${dbName}`)
const dbUrl = new URL(baseUrl); dbUrl.pathname = `/${dbName}`

const wecom = await startFakeWecom()
const { privateKey } = generateKeyPairSync('ed25519')
const port = await freePorts(2)
const base = `http://127.0.0.1:${port}`
const adminToken = randomBytes(24).toString('hex')
const env = {
  ...process.env, PORT: String(port), HOST: '127.0.0.1', CLOISTER_PUBLIC_URL: base, DATABASE_URL: dbUrl.toString(),
  CLOISTER_ORG_ID: 'org_e2e', CLOISTER_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  CLOISTER_KEK: randomBytes(32).toString('base64'), CLOISTER_ADMIN_TOKEN: adminToken,
  WECOM_CORP_ID: wecom.corpId, WECOM_AGENT_ID: '1000002', WECOM_SECRET: wecom.secret,
  WECOM_API_BASE: wecom.url, WECOM_OPEN_BASE: wecom.url, WECOM_LOGIN_BASE: wecom.url
}
const access: ChildProcess = spawn(process.execPath, [join(here, '../services/access/src/main.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
const accessExited = new Promise(r => access.once('exit', r))
let accessLog = ''
access.stdout!.on('data', d => { accessLog += d }); access.stderr!.on('data', d => { accessLog += d })

async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const r = await fetch(path.startsWith('http') ? path : base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, redirect: 'manual' })
  const text = await r.text()
  let json: any; try { json = text ? JSON.parse(text) : undefined } catch { json = text }
  return { status: r.status, json, headers: r.headers }
}

let failed = false
try {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/v1/health`)).ok) break } catch {}
    if (access.exitCode !== null) throw new Error(`access exited: ${accessLog}`)
    await new Promise(r => setTimeout(r, 100))
  }
  t0 = Date.now()
  step('access service healthy (migrations applied, edition policy seeded)', (await call('GET', '/v1/health')).status === 200)

  // ---------- F1: scan → callback → device registered → policy at the client ----------
  const joinStart = Date.now()
  const a1 = await call('GET', `/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/callback')}&state=client-s1&mode=qr`)
  const toWecom = a1.headers.get('location') ?? ''
  step('authorize redirects to WeCom QR login with the app callback', a1.status === 302 && toWecom.startsWith(`${wecom.url}/wwlogin/sso/login`) && toWecom.includes(encodeURIComponent(`${base}/v1/access/wecom/callback`)), toWecom)
  const a2 = await call('GET', toWecom)
  const a3 = await call('GET', a2.headers.get('location')!)
  const clientCb = new URL(a3.headers.get('location') ?? 'http://x/')
  const code = clientCb.searchParams.get('code')
  step('callback forwards the code to the client loopback with its own state', a3.status === 302 && clientCb.port === '53682' && !!code && clientCb.searchParams.get('state') === 'client-s1', a3.headers.get('location'))
  const evil = await call('GET', `/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('https://evil.example/cb')}`)
  step('non-loopback client redirect is refused (no open redirect for WeCom codes)', evil.status === 400 && conforms('api#/$defs/error', evil.json), evil.json)

  const join1 = await call('POST', '/v1/access/join', { body: { code, device: { name: '张三的笔记本', platform: 'windows', client_version: '0.1.0' } } })
  step('join registers the device as pending (policy requires admin approval)', join1.status === 200 && conforms('api#/$defs/token_grant', join1.json) && join1.json.device_state === 'pending' && !join1.json.org_token && join1.json.org_user_id === 'zhangsan' && join1.json.department === '2', join1.json)
  const deviceId = join1.json.device_id
  const reuse = await call('POST', '/v1/access/join', { body: { code, device: { name: 'x', platform: 'windows' } } })
  step('a WeCom code is single use', reuse.status === 401 && reuse.json.error === 'unauthorized', reuse.json)
  const pend = await call('POST', '/v1/access/refresh', { body: { refresh_token: join1.json.refresh_token } })
  step('refresh while pending → 403 device_pending', pend.status === 403 && pend.json.error === 'device_pending' && conforms('api#/$defs/error', pend.json), pend.json)

  const list = await call('GET', '/v1/admin/devices?state=pending', { token: adminToken })
  step('console lists the pending device', list.status === 200 && list.json.some((d: any) => d.device_id === deviceId) && list.json.every((d: any) => conforms('api#/$defs/device', d)), list.json)
  const noAdmin = await call('GET', '/v1/admin/devices', { token: 'wrong' })
  step('console endpoints require the admin token', noAdmin.status === 401, noAdmin.json)
  const approve = await call('POST', `/v1/admin/devices/${deviceId}/approve`, { token: adminToken })
  step('admin approves the device', approve.status === 200 && approve.json.state === 'approved' && conforms('api#/$defs/device', approve.json), approve.json)

  const grant = await call('POST', '/v1/access/refresh', { body: { refresh_token: join1.json.refresh_token } })
  const org = grant.json?.org_token
  step('refresh after approval returns org_token (15 min) and the workspace key', grant.status === 200 && conforms('api#/$defs/token_grant', grant.json) && !!org && grant.json.workspace_keys?.[0]?.key_version === 1 && Buffer.from(grant.json.workspace_keys[0].key_b64, 'base64').length === 32, grant.json)
  const claims = JSON.parse(Buffer.from(org.split('.')[1], 'base64url').toString())
  step('org_token is an EdDSA JWT with org_id, org_user_id, device_id, policy_version', claims.org_id === 'org_e2e' && claims.sub === 'zhangsan' && claims.device_id === deviceId && claims.policy_version >= 1 && claims.exp - claims.iat === 900, claims)
  const replay = await call('POST', '/v1/access/refresh', { body: { refresh_token: join1.json.refresh_token } })
  step('refresh tokens rotate: the used one is rejected', replay.status === 401, replay.json)
  const race = await Promise.all([0, 1, 2].map(() => call('POST', '/v1/access/refresh', { body: { refresh_token: grant.json.refresh_token } })))
  step('concurrent refreshes with one token: exactly one succeeds', race.filter(r => r.status === 200).length === 1 && race.filter(r => r.status === 401).length === 2, race.map(r => r.status))

  const pol = await call('GET', '/v1/access/policy', { token: org })
  const joinMs = Date.now() - joinStart
  step('policy snapshot arrives at the client', pol.status === 200 && conforms('policy', pol.json) && pol.json.org_user_id === 'zhangsan', pol.json)
  artifacts.policy_snapshot = pol.json
  step(`F1: scan to policy snapshot in ${joinMs} ms (≤ 60 s, excluding the human approval wait)`, joinMs < 60_000)
  const notMod = await call('GET', '/v1/access/policy', { token: org, headers: { 'if-none-match': pol.headers.get('etag')! } })
  step('policy polling with If-None-Match → 304', notMod.status === 304)
  const self = await call('GET', '/v1/access/devices/self', { token: org })
  step('device can read its own registration', self.status === 200 && conforms('api#/$defs/device', self.json) && self.json.state === 'approved', self.json)

  // ---------- policy push over SSE ----------
  const ac = new AbortController()
  const sse = await fetch(`${base}/v1/access/stream`, { headers: { authorization: `Bearer ${org}` }, signal: ac.signal })
  const reader = sse.body!.getReader()
  const read = async (want: string, ms = 3000) => {
    let buf = ''; const end = Date.now() + ms
    while (!buf.includes(want) && Date.now() < end) {
      const r = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>(res => setTimeout(() => res({ done: true, value: undefined }), Math.max(0, end - Date.now())))])
      if (r.done) break
      buf += new TextDecoder().decode(r.value)
    }
    return buf
  }
  const replayed = await read('event: device.state', 2000)
  step('stream replays the earlier device.state event', replayed.includes('event: device.state'), replayed.slice(-300))
  // Also turns on member bots taking org code Issues (Charter ADR 0012 design 8): the switch must reach the device as set.
  const newRules = { ...pol.json.rules, devices: { require_admin_approval: true, max_devices_per_user: 2 }, alcove_bots: { ...pol.json.rules.alcove_bots, member_bots_take_code_issues: true } }
  const put = await call('PUT', '/v1/admin/policy/layers/edition/default', { token: adminToken, body: { rules: newRules } })
  step('admin updates the edition policy; version increases', put.status === 200 && put.json.policy_version > pol.json.policy_version, put.json)
  const pushed = await read('event: policy.updated')
  const evLine = pushed.split('\n').find(l => l.startsWith('data:') && l.includes('policy.updated'))
  step('policy.updated is pushed on the device stream', !!evLine && conforms('api#/$defs/server_event', JSON.parse(evLine.slice(5))) && JSON.parse(evLine.slice(5)).policy_version === put.json.policy_version, pushed.slice(-300))
  const pol2 = await call('GET', '/v1/access/policy', { token: org, headers: { 'if-none-match': pol.headers.get('etag')! } })
  step('client pulls the new snapshot', pol2.status === 200 && pol2.json.policy_version === put.json.policy_version && pol2.json.rules.devices.max_devices_per_user === 2 && pol2.json.rules.alcove_bots?.member_bots_take_code_issues === true, pol2.json)
  const badPolicy = await call('PUT', '/v1/admin/policy/layers/edition/default', { token: adminToken, body: { rules: { redaction: { categories: { passport: 'mask' } } } } })
  step('a policy that does not conform to contracts is rejected', badPolicy.status === 400, badPolicy.json)
  const badSwitch = await call('PUT', '/v1/admin/policy/layers/edition/default', { token: adminToken, body: { rules: { ...newRules, alcove_bots: { member_bots_take_code_issues: 'yes' } } } })
  step('alcove_bots.member_bots_take_code_issues must be a boolean', badSwitch.status === 400, badSwitch.json)

  // ---------- outsiders ----------
  wecom.setLogin('outsider')
  const oCode = await (async () => {
    const r1 = await call('GET', `/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/callback')}`)
    const r2 = await call('GET', r1.headers.get('location')!)
    const r3 = await call('GET', r2.headers.get('location')!)
    return new URL(r3.headers.get('location')!).searchParams.get('code')
  })()
  const outsider = await call('POST', '/v1/access/join', { body: { code: oCode, device: { name: 'x', platform: 'linux' } } })
  step('a WeCom login that is not an org member cannot join', outsider.status === 401, outsider.json)
  const wrongEdition = await call('PUT', '/v1/admin/policy/layers/edition/enterprise', { token: adminToken, body: { rules: newRules } })
  step('only the served edition layer can be changed', wrongEdition.status === 400, wrongEdition.json)

  // ---------- device limit (policy max_devices_per_user = 2 from the update above) ----------
  wecom.setLogin('zhangsan')
  const freshCode = async () => {
    const r1 = await call('GET', `/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/callback')}`)
    const r2 = await call('GET', r1.headers.get('location')!)
    const r3 = await call('GET', r2.headers.get('location')!)
    return new URL(r3.headers.get('location')!).searchParams.get('code')
  }
  const second = await call('POST', '/v1/access/join', { body: { code: await freshCode(), device: { name: '张三的台式机', platform: 'windows' } } })
  const third = await call('POST', '/v1/access/join', { body: { code: await freshCode(), device: { name: '第三台', platform: 'windows' } } })
  step('device limit: second device joins, third is refused', second.status === 200 && third.status === 403 && third.json.error === 'forbidden', [second.status, third.json])

  // ---------- audit ----------
  const aud = await call('GET', '/v1/admin/audit?limit=100', { token: adminToken })
  const actions = aud.json.map((r: any) => r.action)
  step('audit records conform to contracts', aud.status === 200 && aud.json.every((r: any) => conforms('audit-record', r)))
  step('audit shows register, approval and policy change', ['device.register', 'device.approve', 'policy.update'].every(a => actions.includes(a)), actions)
  step('a refused registration stays on the audit record', aud.json.some((r: any) => r.action === 'device.register' && r.result === 'denied'), aud.json.slice(0, 3))
  const byUser = await call('GET', '/v1/admin/audit?actor=zhangsan', { token: adminToken })
  step('audit can be filtered by actor', byUser.json.length >= 1 && byUser.json.every((r: any) => r.actor === 'zhangsan'), byUser.json)

  // ---------- revoke (F7 slice) ----------
  const rev = await call('POST', `/v1/admin/devices/${deviceId}/revoke`, { token: adminToken })
  const wiped = await read('event: wipe')
  step('revoke pushes wipe on the open stream before closing it', wiped.includes('event: wipe'), wiped.slice(-300))
  const after = await call('GET', '/v1/access/policy', { token: org })
  step('revoked device: org_token rejected with revoked + wipe', rev.status === 200 && after.status === 401 && after.json.error === 'revoked' && after.json.wipe === true, after.json)
  const r2 = await call('POST', '/v1/access/refresh', { body: { refresh_token: grant.json.refresh_token } })
  step('revoked device: refresh rejected with wipe', r2.status === 401 && r2.json.wipe === true, r2.json)
  ac.abort()
  artifacts.audit = (await call('GET', '/v1/admin/audit?limit=1000', { token: adminToken })).json
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  if (access.exitCode === null) access.kill('SIGTERM')
  await accessExited
  await wecom.close()
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
  await admin.end()
}

failed = steps.some(s => !s.ok)
mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, 'c1-audit.json'), JSON.stringify(artifacts.audit ?? [], null, 2))
writeFileSync(join(reportDir, 'c1-policy-snapshot.json'), JSON.stringify(artifacts.policy_snapshot ?? null, null, 2))
writeFileSync(join(reportDir, 'c1.md'), [
  '# C1 加入组织 → 设备审批 → 策略快照到达 → 审计可查', '',
  `运行于 ${new Date().toISOString()} · 结果：${failed ? '**失败**' : '**通过**'} · ${steps.filter(s => s.ok).length}/${steps.length} 步`, '',
  '| # | 步骤 | 结果 | 耗时 ms |', '| --- | --- | --- | --- |',
  ...steps.map((s, i) => `| ${i + 1} | ${s.name} | ${s.ok ? '通过' : '失败：' + (s.detail ?? '').replace(/\|/g, '\\|')} | ${s.ms} |`), '',
  '工件：`c1-audit.json`（审计导出）、`c1-policy-snapshot.json`（到达客户端的策略快照）。', ''
].join('\n'))
if (failed) console.error(`\naccess log:\n${accessLog.slice(-4000)}`)
console.log(`\n${failed ? 'C1 FAILED' : 'C1 passed'} — report: e2e/report/c1.md`)
process.exit(failed ? 1 : 0)
