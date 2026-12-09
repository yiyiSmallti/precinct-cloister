#!/usr/bin/env node
// ADR 0013 S2 · the organization's session repository on the real access and sync services (child processes) against
// Postgres and the fake WeCom: writer lock (a second device of the same member is refused and audited), the append
// protocol (409 with the stored segments, segment_id idempotency, seq that is not the position → 400), who may read
// (member, project member, project owner, sessions.read, the org bot, visibility self, a member who left) with every
// read of someone else's session audited and every refused one audited as denied, retention (30 days: ended 31 days ago
// → stub, 29 days ago → kept; 0 days: nothing), and server-side NER through a stand-in gatehouse.plugin.v1.Detector gRPC
// server (on: the name and a bare phone number are placeholders; off or detector down: ner_state skipped). Also: a page
// of events never skips one that did not fit, an event text with an escaped NUL is stored and searchable, and a purge
// racing an append of identical bytes to another session leaves that session's bytes in place, a burst of refused writes
// (more than the service's connection pool) is answered and audited, and an attachment two members uploaded keeps its
// bytes until both sessions are gone while each member's own reference goes with their session; an append reusing an
// attachment whose reference a purge removes while the append waits is refused until the bytes are uploaded again.
// The project and its Issue are rows put straight into the project service's tables (its migrations applied here): the
// project service itself is not part of what is checked.
// Needs DATABASE_URL pointing at a Postgres server where the user may CREATE DATABASE; a throwaway database and blob
// directory are created per run and removed afterwards. Every JSON response is validated against contracts v1.
// Report: e2e/report/sessions.md.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import pg from 'pg'
import { loadContracts } from '@precinct/cloister-contracts'
import { migrate } from '@precinct/cloister-access/db'
import { startFakeWecom } from './fake-wecom.ts'
import { freePorts } from './ports.ts'

const here = dirname(fileURLToPath(import.meta.url))
const reportDir = join(here, 'report')
const contracts = loadContracts()
const baseUrl = process.env.DATABASE_URL
if (!baseUrl) { console.error('DATABASE_URL is required (e.g. postgres://postgres@127.0.0.1:5432/postgres)'); process.exit(2) }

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
  if (!r.ok) step(`response conforms to ${ref}`, false, r.errors)
  return r.ok
}
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const DAY = 86400e3

// The placeholder as ADR 0013 第 4 节 and Gatehouse define it, written out here from the definition:
// {{KIND_ + first 8 of base32 (abcdefghijklmnopqrstuvwxyz234567, no padding) of HMAC-SHA256(key, kind + "\0" + value) + }}.
function expectedPlaceholder(key: Buffer, kind: string, value: string) {
  const mac = createHmac('sha256', key).update(`${kind}\u0000${value}`).digest()
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  // 8 characters are the first 40 bits: the first 5 bytes, 5 bits at a time.
  let n = 0n
  for (const b of mac.subarray(0, 5)) n = (n << 8n) | BigInt(b)
  let s = ''
  for (let i = 7; i >= 0; i--) s += alphabet[Number((n >> BigInt(i * 5)) & 31n)]
  return `{{${kind}_${s}}}`
}

// ---------- the stand-in detector ----------
// gatehouse.plugin.v1.Detector over gRPC, as Gatehouse's astrlink plugin serves it; it "recognises" a fixed list of
// names and mainland mobile numbers and answers in Unicode code point offsets.
const NAMES = ['王小明', 'Alice Chen']
const PHONE_RE = /1[3-9][0-9]{9}/g
const detectorCalls: string[] = []
async function startDetector(port: number) {
  const def = protoLoader.loadSync(join(here, '..', 'services', 'sync', 'proto', 'gatehousev1', 'detector.proto'), { keepCase: true, longs: Number, enums: String, defaults: true })
  const pkg = grpc.loadPackageDefinition(def) as any
  const server = new grpc.Server()
  server.addService(pkg.gatehouse.plugin.v1.Detector.service, {
    Detect(call: any, cb: (err: Error | null, res?: unknown) => void) {
      const text: string = call.request.text
      detectorCalls.push(text)
      const cps = Array.from(text)
      const findings: unknown[] = []
      for (const name of NAMES) {
        const n = Array.from(name)
        for (let i = 0; i + n.length <= cps.length; i++) if (cps.slice(i, i + n.length).join('') === name) findings.push({ kind: 'PERSON', start: i, end: i + n.length, confidence: 0.97 })
      }
      for (const m of text.matchAll(PHONE_RE)) {
        const start = Array.from(text.slice(0, m.index)).length
        findings.push({ kind: 'PHONE', start, end: start + 11, confidence: 0.99 })
      }
      cb(null, { findings })
    }
  })
  await new Promise<void>((resolve, reject) => server.bindAsync(`127.0.0.1:${port}`, grpc.ServerCredentials.createInsecure(), err => (err ? reject(err) : resolve())))
  return { close: () => new Promise<void>(r => server.tryShutdown(() => r())) }
}

// ---------- environment ----------
const dbName = `cloister_e2e_${randomBytes(4).toString('hex')}`
const admin = new pg.Client({ connectionString: baseUrl })
await admin.connect()
await admin.query(`CREATE DATABASE ${dbName}`)
const dbUrl = new URL(baseUrl); dbUrl.pathname = `/${dbName}`
const blobDir = mkdtempSync(join(tmpdir(), 'cloister-blobs-'))
const db = new pg.Pool({ connectionString: dbUrl.toString(), max: 2 })

const wecom = await startFakeWecom({ members: [
  { userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [2] },
  { userid: 'wangwu', name: '王五', department: [2] }, { userid: 'zhaoliu', name: '赵六', department: [3] },
  { userid: 'qianqi', name: '钱七', department: [4] }
] })
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const accessPort = await freePorts(3)
const syncPort = accessPort + 1
const detectorPort = accessPort + 2
const access = `http://127.0.0.1:${accessPort}`
const sync = `http://127.0.0.1:${syncPort}`
const adminToken = randomBytes(24).toString('hex')
const serviceToken = randomBytes(24).toString('hex')
const common = { ...process.env, HOST: '127.0.0.1', DATABASE_URL: dbUrl.toString(), CLOISTER_ORG_ID: 'org_e2e' }
const procs: { name: string; p: ChildProcess; exited: Promise<unknown>; log: string }[] = []
function start(name: string, file: string, env: Record<string, string | undefined>) {
  const p = spawn(process.execPath, [join(here, file)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const rec = { name, p, exited: new Promise(r => p.once('exit', r)), log: '' }
  p.stdout!.on('data', d => { rec.log += d }); p.stderr!.on('data', d => { rec.log += d })
  procs.push(rec)
  return rec
}
async function ready(url: string, rec: (typeof procs)[number]) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${url}/v1/health`)).ok) return } catch {}
    if (rec.p.exitCode !== null) throw new Error(`${rec.name} exited: ${rec.log}`)
    await sleep(100)
  }
  throw new Error(`${rec.name} did not become healthy`)
}

async function call(method: string, url: string, opts: { token?: string; body?: unknown; ndjson?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  let payload: BodyInit | undefined
  if (opts.ndjson !== undefined) { headers['content-type'] = 'application/x-ndjson'; payload = opts.ndjson }
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(opts.body) }
  const r = await fetch(url, { method, headers, body: payload, redirect: 'manual' })
  const bytes = Buffer.from(await r.arrayBuffer())
  let json: any; try { json = bytes.length ? JSON.parse(bytes.toString()) : undefined } catch { json = undefined }
  return { status: r.status, json }
}
/** The org bot reaches Cloister through bothost with the service token, on behalf of org:bot. */
const asBot = { token: serviceToken, headers: { 'x-cloister-on-behalf-of': 'org:bot' } }

async function enroll(userid: string, name: string) {
  wecom.setLogin(userid)
  const r1 = await fetch(`${access}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`, { redirect: 'manual' })
  const r2 = await fetch(r1.headers.get('location')!, { redirect: 'manual' })
  const r3 = await fetch(r2.headers.get('location')!, { redirect: 'manual' })
  const code = new URL(r3.headers.get('location')!).searchParams.get('code')
  const j = await call('POST', `${access}/v1/access/join`, { body: { code, device: { name, platform: 'macos' } } })
  await call('POST', `${access}/v1/admin/devices/${j.json.device_id}/approve`, { token: adminToken })
  const g = await call('POST', `${access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  if (!g.json?.org_token) throw new Error(`enroll ${userid}: ${JSON.stringify(g.json)}`)
  return { user: userid, device: j.json.device_id as string, token: g.json.org_token as string }
}

const ev = {
  message: (seq: number, role: string, text: string) => ({ seq, type: 'message', at: new Date().toISOString(), role, text }),
  tool: (seq: number, tool: string, args: unknown, result: string) => ({ seq, type: 'tool', at: new Date().toISOString(), tool, args, result, isError: false }),
  compaction: (seq: number, text: string) => ({ seq, type: 'compaction', at: new Date().toISOString(), text })
}
const jsonl = (events: object[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n'
const segId = (id: string, events: { seq: number }[], body: string) => `${id}:${events[0].seq}-${events.at(-1)!.seq}:${sha(body)}`
async function append(dev: { token: string }, id: string, offset: number, events: { seq: number }[], segmentId?: string) {
  const body = jsonl(events)
  const sid = segmentId ?? segId(id, events, body)
  return { sid, ...(await call('POST', `${sync}/v1/sessions/${encodeURIComponent(id)}/events?offset=${offset}&segment_id=${encodeURIComponent(sid)}`, { token: dev.token, ndjson: body })) }
}
const manifest = (over: Record<string, unknown> = {}) => ({
  workspace_id: 'proj_billing', project_id: 'proj_billing', issue_id: 'iss_42', generation: 1, ticket_id: 'tk_42',
  tasks: [`task_${randomBytes(3).toString('hex')}`], agent_sessions: [randomUUID()], kind: 'issue-run', runtime: 'claude-code',
  executor: 'claude-code', mode: 'local', model: 'claude-sonnet', title: '账单导出改分页', started_at: new Date(Date.now() - 3600e3).toISOString(),
  status: 'running', data_class: 'internal', redaction: { version: '2026-12-07', hits: { PHONE: 1 } }, ...over
})
async function auditOf(action: string) {
  const r = await call('GET', `${access}/v1/admin/audit?action=${action}&limit=1000`, { token: adminToken })
  return (r.json ?? []) as any[]
}

let failed = false
let detector: Awaited<ReturnType<typeof startDetector>> | undefined
try {
  detector = await startDetector(detectorPort)
  const acc = start('access', '../services/access/src/main.ts', {
    ...common, PORT: String(accessPort), CLOISTER_PUBLIC_URL: access,
    CLOISTER_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    CLOISTER_KEK: randomBytes(32).toString('base64'), CLOISTER_ADMIN_TOKEN: adminToken,
    WECOM_CORP_ID: wecom.corpId, WECOM_AGENT_ID: '1000002', WECOM_SECRET: wecom.secret,
    WECOM_API_BASE: wecom.url, WECOM_OPEN_BASE: wecom.url, WECOM_LOGIN_BASE: wecom.url
  })
  await ready(access, acc)
  // As deployed: sync has the org public key, the inter-service token and (for DELETE) the admin token; the session
  // redaction key is derived from the service token.
  const syn = start('sync', '../services/sync/src/main.ts', {
    ...common, PORT: String(syncPort), CLOISTER_BLOB_DIR: blobDir,
    CLOISTER_SIGNING_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_ADMIN_TOKEN: adminToken,
    CLOISTER_SESSIONS_NER_ADDR: `127.0.0.1:${detectorPort}`, CLOISTER_SESSIONS_NER_TIMEOUT_MS: '2000'
  })
  await ready(sync, syn)
  // The project service's tables, where its sessions' visibility is decided; filled directly below.
  await migrate(db as any, join(here, '..', 'services', 'project', 'migrations'))
  t0 = Date.now()
  const health = await call('GET', `${sync}/v1/health`)
  const accHealth = await call('GET', `${access}/v1/health`)
  step('sync and access report API version 1.13.0 on /v1/health; sync logs the session repository as on, keyed from the service token, with NER',
    health.json?.version === '1.13.0' && accHealth.json?.version === '1.13.0' && /session repository on \(redaction key srk_[0-9a-f]{16} from CLOISTER_SERVICE_TOKEN; NER via 127\.0\.0\.1:/.test(syn.log), [health.json, accHealth.json, syn.log])

  const A = await enroll('zhangsan', '张三的笔记本')
  const A2 = await enroll('zhangsan', '张三的台式机')
  const L = await enroll('lisi', '李四的笔记本')
  const W = await enroll('wangwu', '王五的笔记本')
  const Z = await enroll('zhaoliu', '赵六的笔记本')
  const Q = await enroll('qianqi', '钱七的笔记本')
  step('members enrolled: 张三 (two devices), 李四, 王五 (project owner), 赵六 (not in the project), 钱七 (auditor)', [A, A2, L, W, Z, Q].every(d => d.token))
  await db.query("INSERT INTO projects(id, name, owner_id) VALUES ('proj_billing', '账单', 'wangwu')")
  await db.query(`INSERT INTO project_members(project_id, user_id, role) VALUES ('proj_billing', 'wangwu', 'owner'), ('proj_billing', 'zhangsan', 'member'), ('proj_billing', 'lisi', 'member')`)
  await db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, state) VALUES ('iss_42', 'proj_billing', 'wangwu', 'zhangsan', '账单导出改分页', '', 'file', false, 'running')`)
  const perm = await call('PUT', `${access}/v1/admin/users/qianqi/permissions`, { token: adminToken, body: { permissions: ['sessions.read'] } })
  step('project 账单 (owner 王五; 张三, 李四 members) with Issue iss_42; 钱七 granted sessions.read by the administrator', perm.status === 200, perm.json)

  // ---------- policy ----------
  const layers = await call('GET', `${access}/v1/admin/policy/layers`, { token: adminToken })
  const edition = (layers.json ?? []).find((l: any) => l.level === 'edition')
  const setSessions = async (sessions: Record<string, unknown>) => {
    const r = await call('PUT', `${access}/v1/admin/policy/layers/edition/${edition.target}`, { token: adminToken, body: { rules: { ...edition.rules, sessions } } })
    if (r.status !== 200) throw new Error(`policy: ${JSON.stringify(r.json)}`)
    return r
  }
  const base = { upload: 'required', ner: 'auto', redaction: { PERSON: 'mask', PHONE: 'mask' }, retention_days: 365, visibility: 'project' }
  await setSessions(base)
  const pol = await call('GET', `${access}/v1/access/policy`, { token: A.token })
  step('the administrator sets rules.sessions (ner auto, PERSON masked); devices get it in their policy snapshot', conforms('policy', pol.json) && pol.json.rules.sessions?.ner === 'auto', pol.json?.rules?.sessions)

  // ---------- config ----------
  const cfgA = await call('GET', `${sync}/v1/sessions/config`, { token: A.token })
  const cfgL = await call('GET', `${sync}/v1/sessions/config`, { token: L.token })
  const cfgBot = await call('GET', `${sync}/v1/sessions/config`, asBot)
  const key = Buffer.from(cfgA.json?.redaction_key ?? '', 'base64')
  step('GET /v1/sessions/config: one 32-byte redaction key and key_id for every device of the organization; not to services',
    cfgA.status === 200 && conforms('api#/$defs/sessions_config', cfgA.json) && key.length === 32 && cfgL.json?.redaction_key === cfgA.json.redaction_key && cfgL.json.key_id === cfgA.json.key_id && cfgBot.status === 403,
    [cfgA.json?.key_id, cfgL.json?.key_id, cfgBot.status])

  // ---------- manifest and writer lock ----------
  const S1 = randomUUID()
  const put1 = await call('PUT', `${sync}/v1/sessions/${S1}`, { token: A.token, body: manifest() })
  const put1b = await call('PUT', `${sync}/v1/sessions/${S1}`, { token: A.token, body: manifest({ title: '账单导出改分页（续）' }) })
  step('张三\'s laptop creates the session (201) and updates its manifest (200); writer = 张三 on that laptop, ner_state done',
    put1.status === 201 && conforms('api#/$defs/session', put1.json) && put1.json.member === 'zhangsan' && put1.json.device === A.device && put1.json.ner_state === 'done' && put1.json.length === 0 &&
    put1b.status === 200 && put1b.json.title === '账单导出改分页（续）', [put1.status, put1.json, put1b.status])
  const badManifest = await call('PUT', `${sync}/v1/sessions/${randomUUID()}`, { token: A.token, body: { ...manifest(), status: 'paused' } })
  step('a manifest that does not conform (unknown status) → 400', badManifest.status === 400 && conforms('api#/$defs/error', badManifest.json), badManifest.json)
  // 1.13.0: idle is a session between turns — kept, listed and filtered as such; it is not an end.
  const SI = randomUUID()
  const idlePut = await call('PUT', `${sync}/v1/sessions/${SI}`, { token: A.token, body: manifest({ status: 'idle' }) })
  const idleList = await call('GET', `${sync}/v1/sessions?status=idle`, { token: A.token })
  const idleEnd = await call('PUT', `${sync}/v1/sessions/${SI}/end`, { token: A.token, body: { ended_at: new Date().toISOString(), status: 'idle' } })
  const runPut = await call('PUT', `${sync}/v1/sessions/${SI}`, { token: A.token, body: manifest({ status: 'running' }) })
  step('a session between turns is idle (1.13.0): its manifest is kept as idle and listed under status=idle; idle is no ending status (end → 400); the next turn makes it running again',
    idlePut.status === 201 && idlePut.json.status === 'idle' && idleList.json?.sessions?.some((x: any) => x.id === SI && x.status === 'idle') &&
    idleEnd.status === 400 && runPut.status === 200 && runPut.json.status === 'running', [idlePut.status, idlePut.json?.status, idleList.status, idleEnd.status, idleEnd.json, runPut.json?.status])

  const e1 = [ev.message(1, 'user', '请王小明确认账单导出的分页方案'), ev.tool(2, 'read_file', { path: 'src/export.ts', note: '王小明写的' }, '…'), ev.message(3, 'assistant', '好的，改成每页 500 行')]
  const second = await call('PUT', `${sync}/v1/sessions/${S1}`, { token: A2.token, body: manifest() })
  const secondEv = await append(A2, S1, 0, e1)
  const secondEnd = await call('PUT', `${sync}/v1/sessions/${S1}/end`, { token: A2.token, body: { ended_at: new Date().toISOString(), status: 'done' } })
  const other = await append(L, S1, 0, e1)
  const svc = await call('PUT', `${sync}/v1/sessions/${S1}`, { token: serviceToken, headers: { 'x-cloister-on-behalf-of': 'zhangsan' }, body: manifest() })
  const denied = (await auditOf('session.write')).filter(r => r.resource === `session:${S1}` && r.result === 'denied')
  step('张三\'s second device cannot write the same session (manifest, events, end: 403 forbidden), nor 李四, nor a service; each refusal is audited session.write denied',
    second.status === 403 && second.json?.error === 'forbidden' && secondEv.status === 403 && secondEnd.status === 403 && other.status === 403 && svc.status === 403 &&
    denied.length >= 4 && denied.some(r => r.actor === 'zhangsan' && r.reason.includes(A2.device)) && denied.some(r => r.actor === 'lisi') && denied.every(r => conforms('audit-record', r)),
    [second.status, secondEv.status, secondEnd.status, other.status, svc.status, denied.length])

  // A burst of refused writes, more than sync's 10 database connections, all waiting on the same session row: each is
  // answered 403 and audited, and the service keeps serving.
  const deniedBefore = (await auditOf('session.write')).filter(r => r.resource === `session:${S1}` && r.result === 'denied').length
  const burst = await Promise.race([
    Promise.all(Array.from({ length: 24 }, (_, i) => i % 2
      ? call('PUT', `${sync}/v1/sessions/${S1}`, { token: A2.token, body: manifest() })
      : call('PUT', `${sync}/v1/sessions/${S1}/end`, { token: A2.token, body: { ended_at: new Date().toISOString(), status: 'done' } }))),
    sleep(30_000).then(() => 'timed out' as const)
  ])
  const afterBurst = await call('GET', `${sync}/v1/sessions/${S1}`, { token: A.token })
  const deniedAfter = (await auditOf('session.write')).filter(r => r.resource === `session:${S1}` && r.result === 'denied').length
  step('24 concurrent manifest and end puts from 张三\'s second device (more than the 10 database connections): all answered 403 within 30 s, each audited session.write denied; the session still reads',
    burst !== 'timed out' && burst.every(r => r.status === 403) && deniedAfter - deniedBefore === 24 && afterBurst.status === 200,
    [burst === 'timed out' ? burst : burst.map(r => r.status).join(), deniedAfter - deniedBefore, afterBurst.status])

  // ---------- append protocol ----------
  const callsBefore = detectorCalls.length
  const ap1 = await append(A, S1, 0, e1)
  const ph = expectedPlaceholder(key, 'PERSON', '王小明')
  const read1 = await call('GET', `${sync}/v1/sessions/${S1}/events?offset=0`, { token: A.token })
  const stored = JSON.stringify(read1.json?.events ?? [])
  step('first segment (seq 1-3, offset 0) is stored: 200 {length 3, segment}; the server asked the detector about each text field (the two messages, the tool\'s two arguments, its result "…" that has no letters) and not about structure (type, role, tool name)',
    ap1.status === 200 && conforms('api#/$defs/session_append', ap1.json) && ap1.json.length === 3 && ap1.json.segment.segment_id === ap1.sid &&
    ap1.json.segment.offset === 0 && ap1.json.segment.first_seq === 1 && ap1.json.segment.last_seq === 3 && ap1.json.segment.request_sha256 === sha(jsonl(e1)) &&
    detectorCalls.length - callsBefore === 5 && detectorCalls.slice(callsBefore).includes('…') && !detectorCalls.slice(callsBefore).some(t => t === 'message' || t === 'user' || t === 'read_file'),
    [ap1.status, ap1.json, detectorCalls.slice(callsBefore)])
  step('NER on: 王小明 is stored as the organization\'s placeholder ({{PERSON_xxxxxxxx}}, HMAC of the session key) in the message and the tool arguments; the stored bytes differ from the request; ner_hits counts them',
    conforms('api#/$defs/session_events_page', read1.json) && !stored.includes('王小明') && read1.json.events[0].text === `请${ph}确认账单导出的分页方案` && read1.json.events[1].args.note === `${ph}写的` &&
    read1.json.events[2].text === '好的，改成每页 500 行' && ap1.json.segment.sha256 !== ap1.json.segment.request_sha256, [ph, read1.json?.events])
  const dup = await append(A, S1, 0, e1)
  step('the same segment again (same segment_id, answer lost) → 200 {length 3, duplicate: true}, nothing written twice',
    dup.status === 200 && conforms('api#/$defs/session_append', dup.json) && dup.json.duplicate === true && dup.json.length === 3, dup.json)
  const e1alt = [ev.message(1, 'user', '另一个版本'), ev.message(2, 'assistant', '…')]
  const conflict = await append(A, S1, 0, e1alt)
  step('another segment at a stale offset (0) → 409 offset_conflict, current {length 3, segments [the stored one, with segment_id, offset, first_seq, last_seq]}',
    conflict.status === 409 && conflict.json?.error === 'offset_conflict' && conforms('api#/$defs/error', conflict.json) && conforms('api#/$defs/session_offset_conflict', conflict.json.current) &&
    conflict.json.current.length === 3 && conflict.json.current.segments.length === 1 &&
    JSON.stringify(conflict.json.current.segments[0]) === JSON.stringify({ segment_id: ap1.sid, offset: 0, first_seq: 1, last_seq: 3 }), conflict.json)
  const ahead = await append(A, S1, 5, [ev.message(6, 'user', 'x')])
  step('an offset past the end (5 of 3) → 409 offset_conflict with length 3 and no segments', ahead.status === 409 && ahead.json?.current?.length === 3 && ahead.json.current.segments.length === 0, ahead.json)
  const gap = await append(A, S1, 3, [ev.message(4, 'user', 'a'), ev.message(6, 'user', 'b')])
  const wrongFirst = await append(A, S1, 3, [ev.message(5, 'user', 'a')])
  const badSid = await append(A, S1, 3, [ev.message(4, 'user', 'a')], `${S1}:4-5:${'0'.repeat(64)}`)
  const noSid = await call('POST', `${sync}/v1/sessions/${S1}/events?offset=3`, { token: A.token, ndjson: jsonl([ev.message(4, 'user', 'a')]) })
  const after = await call('GET', `${sync}/v1/sessions/${S1}`, { token: A.token })
  step('seq with a gap, a first seq that is not offset+1, a segment_id whose seq range is not the body\'s, and no segment_id → 400 each; the session is unchanged',
    [gap, wrongFirst, badSid, noSid].every(r => r.status === 400 && r.json?.error === 'invalid_request') && after.json?.length === 3, [gap.json, wrongFirst.json, badSid.json, noSid.json, after.json?.length])
  const e2 = [ev.tool(4, 'run', { cmd: 'npm test' }, 'ok'), ev.compaction(5, '把账单导出改成每页 500 行，测试已过')]
  const ap2 = await append(A, S1, 3, e2)
  const end1 = await call('PUT', `${sync}/v1/sessions/${S1}/end`, { token: A.token, body: { ended_at: new Date().toISOString(), status: 'done', usage: { input_tokens: 1200, output_tokens: 300 } } })
  step('the next segment (seq 4-5) appends at offset 3; its compaction becomes the summary; the session ends (status done, usage)',
    ap2.status === 200 && ap2.json.length === 5 && ap2.json.segment.offset === 3 && end1.status === 200 && conforms('api#/$defs/session', end1.json) &&
    end1.json.summary === '把账单导出改成每页 500 行，测试已过' && end1.json.status === 'done' && !!end1.json.ended_at && end1.json.usage?.input_tokens === 1200 && end1.json.length === 5 && end1.json.ner_state === 'done' && end1.json.ner_hits?.PERSON === 2,
    [ap2.json, end1.json])
  const ids = (r: any) => new Set((r.json?.sessions ?? []).map((s: any) => s.id))
  const page = await call('GET', `${sync}/v1/sessions/${S1}/events?offset=2&limit=2`, { token: A.token })
  step('events read from an offset, bounded by limit: seq 3, 4 of length 5', page.status === 200 && page.json.events.map((e: any) => e.seq).join() === '3,4' && page.json.length === 5, page.json)

  // A text with no letters at all is still asked about: a bare phone number is masked.
  const SP = randomUUID()
  await call('PUT', `${sync}/v1/sessions/${SP}`, { token: A.token, body: manifest({ title: '回电' }) })
  const apP = await append(A, SP, 0, [ev.message(1, 'user', '13800138000'), ev.tool(2, 'sms', { to: '13900139000' }, '')])
  const readP = await call('GET', `${sync}/v1/sessions/${SP}/events`, { token: A.token })
  const gotP = await call('GET', `${sync}/v1/sessions/${SP}`, { token: A.token })
  step('NER on: a message that is only a phone number (13800138000) and a tool argument that is one are stored as {{PHONE_xxxxxxxx}}; ner_hits PHONE 2',
    apP.status === 200 && readP.json?.events?.[0]?.text === expectedPlaceholder(key, 'PHONE', '13800138000') && readP.json.events[1].args.to === expectedPlaceholder(key, 'PHONE', '13900139000') &&
    !JSON.stringify(readP.json.events).includes('13800138000') && gotP.json?.ner_hits?.PHONE === 2, [apP.json, readP.json?.events, gotP.json?.ner_hits])

  // A page stops at the first event over the byte budget, even when a later segment's event would fit.
  const SB = randomUUID()
  await call('PUT', `${sync}/v1/sessions/${SB}`, { token: A.token, body: manifest({ title: '大事件分页' }) })
  const apB1 = await append(A, SB, 0, [ev.message(1, 'user', '小'), ev.message(2, 'assistant', 'x'.repeat(1_048_576))])
  const apB2 = await append(A, SB, 2, [ev.message(3, 'user', '尾')])
  const pB0 = await call('GET', `${sync}/v1/sessions/${SB}/events?offset=0`, { token: A.token })
  const pB1 = await call('GET', `${sync}/v1/sessions/${SB}/events?offset=1`, { token: A.token })
  const pB2 = await call('GET', `${sync}/v1/sessions/${SB}/events?offset=2`, { token: A.token })
  const seqs = (r: any) => (r.json?.events ?? []).map((e: any) => e.seq).join()
  step('paging over a ~1 MiB event: offset 0 gives seq 1 only (the big one does not fit and seq 3 of the next segment is not taken past it), offset 1 gives seq 2, offset 2 gives seq 3',
    apB1.status === 200 && apB2.status === 200 && seqs(pB0) === '1' && seqs(pB1) === '2' && seqs(pB2) === '3' && conforms('api#/$defs/session_events_page', pB0.json),
    [apB1.status, apB2.status, seqs(pB0), seqs(pB1), seqs(pB2)])

  // An escaped NUL is valid JSON; PostgreSQL text holds none, so the search text and summary drop it.
  const NUL = String.fromCharCode(0)
  const SN = randomUUID()
  await call('PUT', `${sync}/v1/sessions/${SN}`, { token: A.token, body: manifest({ title: '空字符' }) })
  const apN = await append(A, SN, 0, [ev.message(1, 'user', `终端输出${NUL}截断`), ev.compaction(2, `摘要${NUL}含空字符`)])
  const apN2 = await append(A, SN, 2, [ev.message(3, 'user', '之后照常')])
  const readN = await call('GET', `${sync}/v1/sessions/${SN}/events`, { token: A.token })
  const gotN = await call('GET', `${sync}/v1/sessions/${SN}`, { token: A.token })
  const findN = await call('GET', `${sync}/v1/sessions?q=${encodeURIComponent('终端输出截断')}`, { token: A.token })
  step('an event text with an escaped NUL (\\u0000) is stored (200) and read back as sent; the summary and search text drop the NUL; the session takes the next segment',
    apN.status === 200 && apN2.status === 200 && readN.json?.events?.[0]?.text === `终端输出${NUL}截断` && gotN.json?.summary === '摘要含空字符' && gotN.json?.length === 3 && ids(findN).has(SN),
    [apN.status, apN.json, apN2.status, readN.json?.events?.[0], gotN.json?.summary, [...ids(findN)]])

  // ---------- other sessions ----------
  const S2 = randomUUID() // in the project's code workspace, no Issue
  await call('PUT', `${sync}/v1/sessions/${S2}`, { token: A.token, body: manifest({ project_id: undefined, issue_id: undefined, generation: undefined, ticket_id: undefined, kind: 'task', title: '整理导出脚本' }) })
  await append(A, S2, 0, [ev.message(1, 'user', '整理一下导出脚本')])
  const S3 = randomUUID() // an organization workspace outside any project
  await call('PUT', `${sync}/v1/sessions/${S3}`, { token: A.token, body: manifest({ workspace_id: 'ws_notes', project_id: undefined, issue_id: undefined, generation: undefined, ticket_id: undefined, kind: 'task', title: '周报草稿' }) })
  await append(A, S3, 0, [ev.message(1, 'user', '帮我写周报')])
  const S4 = randomUUID() // 李四's, on the Issue
  await call('PUT', `${sync}/v1/sessions/${S4}`, { token: L.token, body: manifest({ title: '李四复核导出' }) })
  await append(L, S4, 0, [ev.message(1, 'user', '复核分页')])

  // ---------- reading ----------
  const audits0 = (await auditOf('session.read')).length
  const lisiGet = await call('GET', `${sync}/v1/sessions/${S1}`, { token: L.token })
  const lisiEv = await call('GET', `${sync}/v1/sessions/${S1}/events`, { token: L.token })
  const reads = (await auditOf('session.read')).filter(r => r.resource === `session:${S1}` && r.actor === 'lisi')
  step('李四 (same project) reads 张三\'s session on the Issue: manifest and events; both reads audited session.read ok, on behalf of 张三',
    lisiGet.status === 200 && lisiEv.status === 200 && lisiEv.json.events.length === 5 && reads.filter(r => r.result === 'ok' && r.on_behalf_of === 'zhangsan').length === 2 && reads.every(r => conforms('audit-record', r)), [lisiGet.status, lisiEv.status, reads])
  const ownRead = await call('GET', `${sync}/v1/sessions/${S1}`, { token: A.token })
  const audits1 = (await auditOf('session.read')).filter(r => r.actor === 'zhangsan' && r.resource === `session:${S1}`)
  step('张三 reading his own session is not audited', ownRead.status === 200 && audits1.length === 0 && (await auditOf('session.read')).length === audits0 + 2, audits1)
  const zGet = await call('GET', `${sync}/v1/sessions/${S1}`, { token: Z.token })
  const zEv = await call('GET', `${sync}/v1/sessions/${S1}/events`, { token: Z.token })
  const zList = await call('GET', `${sync}/v1/sessions`, { token: Z.token })
  const zAud = (await auditOf('session.read')).filter(r => r.actor === 'zhaoliu')
  step('赵六 (not in the project) is refused (403 forbidden, manifest and events), each refusal audited session.read denied; his list is empty',
    zGet.status === 403 && zGet.json?.error === 'forbidden' && zEv.status === 403 && zList.status === 200 && zList.json.sessions.length === 0 &&
    zAud.filter(r => r.result === 'denied' && r.resource === `session:${S1}`).length === 2, [zGet.status, zEv.status, zList.json, zAud])
  const lisiS2 = await call('GET', `${sync}/v1/sessions/${S2}`, { token: L.token })
  const ownerS2 = await call('GET', `${sync}/v1/sessions/${S2}/events`, { token: W.token })
  const lisiS3 = await call('GET', `${sync}/v1/sessions/${S3}`, { token: L.token })
  const ownerS3 = await call('GET', `${sync}/v1/sessions/${S3}`, { token: W.token })
  step('a session in the project\'s code workspace without an Issue: the owner 王五 reads it, the member 李四 does not; one outside any project: neither',
    lisiS2.status === 403 && ownerS2.status === 200 && ownerS2.json.events.length === 1 && lisiS3.status === 403 && ownerS3.status === 403, [lisiS2.status, ownerS2.status, lisiS3.status, ownerS3.status])
  const lisiList = await call('GET', `${sync}/v1/sessions?project=proj_billing`, { token: L.token })
  const ownerList = await call('GET', `${sync}/v1/sessions?project=proj_billing`, { token: W.token })
  step('the list filters by what each may read: 李四 sees S1 and his own S4; 王五 (owner) also S2; neither sees S3',
    conforms('api#/$defs/session_list', lisiList.json) && ids(lisiList).has(S1) && ids(lisiList).has(S4) && !ids(lisiList).has(S2) && !ids(lisiList).has(S3) &&
    ids(ownerList).has(S1) && ids(ownerList).has(S2) && !ids(ownerList).has(S3), [[...ids(lisiList)], [...ids(ownerList)]])
  const qS3 = await call('GET', `${sync}/v1/sessions/${S3}/events`, { token: Q.token })
  const qList = await call('GET', `${sync}/v1/sessions`, { token: Q.token })
  const qAud = (await auditOf('session.read')).filter(r => r.actor === 'qianqi')
  step('钱七 (sessions.read) reads any session, also outside projects, and lists the whole organization; every such read is audited',
    qS3.status === 200 && qS3.json.events.length === 1 && [S1, S2, S3, S4].every(id => ids(qList).has(id)) &&
    qAud.some(r => r.resource === `session:${S3}` && r.result === 'ok') && qAud.some(r => r.resource === 'sessions' && r.reason.startsWith('list:')), [qS3.status, [...ids(qList)], qAud])
  const search = await call('GET', `${sync}/v1/sessions?q=${encodeURIComponent('每页')}`, { token: L.token })
  const searchName = await call('GET', `${sync}/v1/sessions?q=${encodeURIComponent('王小明')}`, { token: Q.token })
  step('search: a two-character Chinese term finds S1 by its text; the masked name finds nothing', ids(search).has(S1) && !ids(search).has(S3) && searchName.json?.sessions?.length === 0, [[...ids(search)], searchName.json])
  const botGet = await call('GET', `${sync}/v1/sessions/${S1}`, asBot)
  const botList = await call('GET', `${sync}/v1/sessions?issue=iss_42`, asBot)
  const botEv = await call('GET', `${sync}/v1/sessions/${S1}/events`, asBot)
  const botAud = (await auditOf('session.read')).filter(r => r.actor === 'org:bot')
  step('the org bot reads manifests and summaries (single and list) but not events (403), the refusal audited denied',
    botGet.status === 200 && botGet.json.summary === '把账单导出改成每页 500 行，测试已过' && ids(botList).has(S1) && ids(botList).has(S4) && botEv.status === 403 &&
    botAud.some(r => r.resource === `session:${S1}` && r.result === 'denied') && botAud.some(r => r.resource === `session:${S1}` && r.result === 'ok'), [botGet.status, botEv.json, botAud])
  const adminGet = await call('GET', `${sync}/v1/sessions/${S3}/events`, { token: adminToken })
  step('the administrator reads any session; audited as admin', adminGet.status === 200 && (await auditOf('session.read')).some(r => r.actor === 'admin' && r.resource === `session:${S3}`), adminGet.status)

  await setSessions({ ...base, visibility: 'self' })
  const selfLisi = await call('GET', `${sync}/v1/sessions/${S1}`, { token: L.token })
  const selfLisiList = await call('GET', `${sync}/v1/sessions`, { token: L.token })
  const selfOwn = await call('GET', `${sync}/v1/sessions/${S1}`, { token: A.token })
  const selfQ = await call('GET', `${sync}/v1/sessions/${S1}`, { token: Q.token })
  const selfBot = await call('GET', `${sync}/v1/sessions/${S1}`, asBot)
  step('visibility: self — 李四 no longer reads 张三\'s Issue session (403, list has only his own), the org bot neither; 张三 and sessions.read still do',
    selfLisi.status === 403 && [...ids(selfLisiList)].join() === S4 && selfOwn.status === 200 && selfQ.status === 200 && selfBot.status === 403, [selfLisi.status, [...ids(selfLisiList)], selfOwn.status, selfQ.status, selfBot.status])
  await setSessions(base)

  const leave = await call('POST', `${access}/v1/access/leave`, { token: L.token })
  const leftList = await call('GET', `${sync}/v1/sessions?issue=iss_42`, { token: A.token })
  const leftS4 = (leftList.json?.sessions ?? []).find((s: any) => s.id === S4)
  const leftEv = await call('GET', `${sync}/v1/sessions/${S4}/events`, { token: A.token })
  const lisiGone = await call('GET', `${sync}/v1/sessions/${S4}`, { token: L.token })
  step('李四 leaves the organization: his session stays, shown with member_left true; project members still read it; his own token is refused',
    leave.status === 204 && leftS4?.member_left === true && leftS4.member === 'lisi' && leftEv.status === 200 && leftEv.json.events.length === 1 && lisiGone.status === 401, [leave.status, leftS4, leftEv.status, lisiGone.status])

  // ---------- NER off, NER unavailable ----------
  await setSessions({ ...base, ner: 'off' })
  const S5 = randomUUID()
  const put5 = await call('PUT', `${sync}/v1/sessions/${S5}`, { token: A.token, body: manifest({ title: 'NER 关闭' }) })
  const callsOff = detectorCalls.length
  await append(A, S5, 0, [ev.message(1, 'user', 'Alice Chen 会来评审')])
  const read5 = await call('GET', `${sync}/v1/sessions/${S5}/events`, { token: A.token })
  const got5 = await call('GET', `${sync}/v1/sessions/${S5}`, { token: A.token })
  step('NER off by policy: the manifest says ner_state skipped, the detector is not asked, the name is stored as sent',
    put5.json?.ner_state === 'skipped' && got5.json?.ner_state === 'skipped' && detectorCalls.length === callsOff && read5.json?.events?.[0]?.text === 'Alice Chen 会来评审', [put5.json?.ner_state, read5.json])
  await setSessions(base)
  const S6 = randomUUID()
  const put6 = await call('PUT', `${sync}/v1/sessions/${S6}`, { token: A.token, body: manifest({ title: '检测器下线' }) })
  await detector.close(); detector = undefined
  const ap6 = await append(A, S6, 0, [ev.message(1, 'user', 'Alice Chen 会来评审')])
  const got6 = await call('GET', `${sync}/v1/sessions/${S6}`, { token: A.token })
  const read6 = await call('GET', `${sync}/v1/sessions/${S6}/events`, { token: A.token })
  step('NER on but the detector is down: the segment is still stored (as sent) and the session turns ner_state skipped',
    put6.json?.ner_state === 'done' && ap6.status === 200 && got6.json?.ner_state === 'skipped' && read6.json?.events?.[0]?.text === 'Alice Chen 会来评审', [put6.json?.ner_state, ap6.json, got6.json?.ner_state])

  // ---------- retention ----------
  const now = Date.now()
  const mk = async (title: string, endedDaysAgo: number) => {
    const id = randomUUID()
    await call('PUT', `${sync}/v1/sessions/${id}`, { token: A.token, body: manifest({ title, started_at: new Date(now - (endedDaysAgo + 1) * DAY).toISOString() }) })
    const a = await append(A, id, 0, [ev.message(1, 'user', `${title}：开始`), ev.compaction(2, `${title}的摘要`)])
    await call('PUT', `${sync}/v1/sessions/${id}/end`, { token: A.token, body: { ended_at: new Date(now - endedDaysAgo * DAY).toISOString(), status: 'done', usage: { input_tokens: 10 } } })
    return { id, sha: a.json?.segment?.sha256 as string }
  }
  const R31 = await mk('31 天前结束', 31)
  const R29 = await mk('29 天前结束', 29)
  const sweep = (nowIso: string) => call('POST', `${sync}/internal/v1/sync/sessions/retention`, { token: serviceToken, body: { now: nowIso } })
  await setSessions({ ...base, retention_days: 0 })
  const keepAll = await sweep(new Date(now + 3650 * DAY).toISOString())
  const r31Kept = await call('GET', `${sync}/v1/sessions/${R31.id}/events`, { token: A.token })
  step('retention_days 0: a run even with "now" ten years on removes nothing', keepAll.status === 200 && keepAll.json.purged.length === 0 && r31Kept.json?.events?.length === 2, [keepAll.json, r31Kept.json?.events?.length])
  await setSessions({ ...base, retention_days: 30 })
  const noAuthSweep = await call('POST', `${sync}/internal/v1/sync/sessions/retention`, { token: A.token, body: {} })
  const run30 = await sweep(new Date(now).toISOString())
  const g31 = await call('GET', `${sync}/v1/sessions/${R31.id}`, { token: A.token })
  const e31 = await call('GET', `${sync}/v1/sessions/${R31.id}/events`, { token: A.token })
  const s31 = await call('GET', `${sync}/v1/sessions?q=${encodeURIComponent('31 天前结束：开始')}`, { token: A.token })
  const g29 = await call('GET', `${sync}/v1/sessions/${R29.id}`, { token: A.token })
  const e29 = await call('GET', `${sync}/v1/sessions/${R29.id}/events`, { token: A.token })
  const bytesGone = !existsSync(join(blobDir, R31.sha.slice(0, 2), R31.sha.slice(2, 4), R31.sha)) && existsSync(join(blobDir, R29.sha.slice(0, 2), R29.sha.slice(2, 4), R29.sha))
  const rows31 = (await db.query(`SELECT (SELECT count(*) FROM session_segments WHERE session_id = $1) AS segs, (SELECT count(*) FROM session_text WHERE session_id = $1) AS texts`, [R31.id])).rows[0]
  const purgeAud = (await auditOf('session.purge')).filter(r => r.resource === `session:${R31.id}`)
  step('retention_days 30: the session ended 31 days ago is cut to its stub (events, search text, summary and segment bytes gone; links, start/end, member, executor, usage kept; audited session.purge); the one ended 29 days ago is untouched; only the service token may trigger a run',
    noAuthSweep.status === 401 && run30.status === 200 && JSON.stringify(run30.json.purged) === JSON.stringify([R31.id]) &&
    g31.status === 200 && conforms('api#/$defs/session', g31.json) && !!g31.json.purged_at && g31.json.purge_reason === 'retention' && g31.json.summary === undefined &&
    g31.json.issue_id === 'iss_42' && g31.json.project_id === 'proj_billing' && g31.json.member === 'zhangsan' && g31.json.executor === 'claude-code' && g31.json.usage?.input_tokens === 10 && !!g31.json.ended_at && !!g31.json.started_at && g31.json.length === 2 &&
    e31.json?.events?.length === 0 && conforms('api#/$defs/session_events_page', e31.json) && !!e31.json.purged_at && s31.json?.sessions?.length === 0 && Number(rows31.segs) === 0 && Number(rows31.texts) === 0 && bytesGone &&
    purgeAud.length === 1 && g29.json?.purged_at === undefined && g29.json?.summary === '29 天前结束的摘要' && e29.json?.events?.length === 2,
    { run30: run30.json, g31: g31.json, e31: e31.json, rows31, bytesGone, purgeAud: purgeAud.length, g29: g29.json?.purged_at })
  const late = await append(A, R31.id, 2, [ev.message(3, 'user', '还在写')])
  step('a purged session takes no more events (409 invalid_state)', late.status === 409 && late.json?.error === 'invalid_state', late.json)
  await setSessions(base)

  // ---------- administrator delete ----------
  const delMember = await call('DELETE', `${sync}/v1/sessions/${S3}`, { token: A.token })
  const delSvc = await call('DELETE', `${sync}/v1/sessions/${S3}`, { token: serviceToken, headers: { 'x-cloister-on-behalf-of': 'zhangsan' } })
  const del = await call('DELETE', `${sync}/v1/sessions/${S3}`, { token: adminToken })
  const after3 = await call('GET', `${sync}/v1/sessions/${S3}/events`, { token: A.token })
  const delAud = (await auditOf('session.delete')).filter(r => r.resource === `session:${S3}` && r.actor === 'admin')
  step('only the administrator deletes a session: it becomes a stub (purge_reason admin), its events are gone, audited session.delete',
    delMember.status === 401 && delSvc.status === 403 && del.status === 200 && conforms('api#/$defs/session', del.json) && del.json.purge_reason === 'admin' && after3.json?.events?.length === 0 && delAud.length === 1,
    [delMember.status, delSvc.status, del.json, after3.json, delAud.length])

  // Purging a session while another session appends identical bytes: the bytes of the one that stays are never lost.
  const raceFails: unknown[] = []
  for (let i = 0; i < 12; i++) {
    const same = [{ seq: 1, type: 'message', at: '2026-12-07T00:00:00.000Z', role: 'user', text: `同样的字节 ${i}` }]
    const P = randomUUID(), Qs = randomUUID()
    await call('PUT', `${sync}/v1/sessions/${P}`, { token: A.token, body: manifest({ title: `竞态 ${i}` }) })
    await call('PUT', `${sync}/v1/sessions/${Qs}`, { token: A.token, body: manifest({ title: `竞态 ${i}` }) })
    const aP = await append(A, P, 0, same)
    const [delP, aQ] = await Promise.all([call('DELETE', `${sync}/v1/sessions/${P}`, { token: adminToken }), append(A, Qs, 0, same)])
    const rQ = await call('GET', `${sync}/v1/sessions/${Qs}/events`, { token: A.token })
    const h = aQ.json?.segment?.sha256 as string
    const onDisk = !!h && existsSync(join(blobDir, h.slice(0, 2), h.slice(2, 4), h))
    if (!(aP.status === 200 && delP.status === 200 && aQ.status === 200 && aP.json.segment.sha256 === h && rQ.status === 200 && rQ.json.events?.[0]?.text === same[0].text && onDisk))
      raceFails.push({ i, aP: aP.status, delP: delP.status, aQ: aQ.status, rQ: rQ.status, onDisk })
  }
  step('12 rounds of an administrator delete racing an append of the same bytes to another session: that session always reads its event and its bytes stay on disk', raceFails.length === 0, raceFails)

  // An attachment both 张三 and 王五 uploaded: purging 张三's session drops his reference and keeps the bytes for 王五;
  // purging 王五's drops his and the bytes.
  const shot = Buffer.from(`截图 ${randomUUID()}`)
  const shotSha = sha(shot)
  const up = async (dev: { token: string }) => (await fetch(`${sync}/v1/sync/blobs/${shotSha}`, { method: 'PUT', headers: { authorization: `Bearer ${dev.token}`, 'content-type': 'application/octet-stream' }, body: shot })).status
  const upA = await up(A), upW = await up(W)
  const withShot = async (dev: { token: string }, title: string) => {
    const id = randomUUID()
    await call('PUT', `${sync}/v1/sessions/${id}`, { token: dev.token, body: manifest({ title }) })
    const r = await append(dev, id, 0, [{ seq: 1, type: 'attachment', at: new Date().toISOString(), kind: 'image', blob: shotSha, size: shot.length }])
    return { id, status: r.status }
  }
  const XA = await withShot(A, '张三的截图'), XW = await withShot(W, '王五的截图')
  const refsOf = async () => (await db.query('SELECT org_user_id FROM blob_refs WHERE sha256 = $1 ORDER BY org_user_id', [shotSha])).rows.map(r => r.org_user_id).join()
  const shotOnDisk = () => existsSync(join(blobDir, shotSha.slice(0, 2), shotSha.slice(2, 4), shotSha))
  const refs0 = await refsOf()
  const delXA = await call('DELETE', `${sync}/v1/sessions/${XA.id}`, { token: adminToken })
  const refs1 = await refsOf(), disk1 = shotOnDisk()
  const delXW = await call('DELETE', `${sync}/v1/sessions/${XW.id}`, { token: adminToken })
  const refs2 = await refsOf(), disk2 = shotOnDisk()
  const blobRow = (await db.query('SELECT count(*)::int AS n FROM blobs WHERE sha256 = $1', [shotSha])).rows[0].n
  step('an attachment uploaded by 张三 and 王五: deleting 张三\'s session removes his blob reference and keeps the bytes for 王五; deleting 王五\'s removes his reference, the blob row and the bytes',
    upA === 200 && upW === 200 && XA.status === 200 && XW.status === 200 && refs0 === 'wangwu,zhangsan' && delXA.status === 200 && refs1 === 'wangwu' && disk1 &&
    delXW.status === 200 && refs2 === '' && !disk2 && blobRow === 0, { upA, upW, XA, XW, refs0, refs1, disk1, refs2, disk2, blobRow })

  // An append reusing an attachment while a purge of another of the member's sessions releases it: the purge's
  // transaction (releaseBytes: the member's reference, then the blob row, then the file) is held open here until the
  // append waits on the reference, then committed. The append is refused (the bytes are going), the member uploads them
  // again and the same segment is then stored with its attachment, the reference and the bytes in place.
  const doc = Buffer.from(`长结果 ${randomUUID()}`)
  const docSha = sha(doc)
  const upDoc = async () => (await fetch(`${sync}/v1/sync/blobs/${docSha}`, { method: 'PUT', headers: { authorization: `Bearer ${A.token}`, 'content-type': 'application/octet-stream' }, body: doc })).status
  const docUp0 = await upDoc()
  const RN = randomUUID()
  await call('PUT', `${sync}/v1/sessions/${RN}`, { token: A.token, body: manifest({ title: '复用附件' }) })
  const docEvents = [{ seq: 1, type: 'attachment', at: new Date().toISOString(), kind: 'tool-result', blob: docSha, size: doc.length }]
  const purger = new pg.Client({ connectionString: dbUrl.toString() })
  await purger.connect()
  let racedAppend: Awaited<ReturnType<typeof append>> | undefined
  let waited = false
  try {
    await purger.query('BEGIN')
    await purger.query('DELETE FROM blob_refs WHERE org_user_id = $1 AND sha256 = $2', [A.user, docSha])
    const pending = append(A, RN, 0, docEvents)
    for (let i = 0; i < 100 && !waited; i++) {
      await new Promise(r => setTimeout(r, 50))
      waited = (await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM blob_refs%FOR KEY SHARE%'`)).rows[0].n > 0
    }
    await purger.query('DELETE FROM blobs WHERE sha256 = $1', [docSha])
    await purger.query('COMMIT')
    rmSync(join(blobDir, docSha.slice(0, 2), docSha.slice(2, 4), docSha), { force: true })
    racedAppend = await pending
  } finally { await purger.end() }
  const afterRace = { length: (await db.query('SELECT length FROM sessions WHERE id = $1', [RN])).rows[0]?.length, arts: (await db.query('SELECT count(*)::int AS n FROM session_artifacts WHERE session_id = $1', [RN])).rows[0].n }
  const docUp1 = await upDoc()
  const retried = await append(A, RN, 0, docEvents, racedAppend.sid)
  const docRef = (await db.query('SELECT count(*)::int AS n FROM blob_refs WHERE org_user_id = $1 AND sha256 = $2', [A.user, docSha])).rows[0].n
  const docArts = (await db.query('SELECT sha256 FROM session_artifacts WHERE session_id = $1', [RN])).rows.map(r => r.sha256).join()
  const docOnDisk = existsSync(join(blobDir, docSha.slice(0, 2), docSha.slice(2, 4), docSha))
  step('an append reusing an attachment while a purge releases the member\'s reference to it (the purge commits while the append waits on that reference): 400 and nothing stored; after uploading the bytes again the same segment is stored with the attachment, the reference and the bytes in place',
    docUp0 === 200 && waited && racedAppend.status === 400 && racedAppend.json?.error === 'invalid_request' && conforms('api#/$defs/error', racedAppend.json) && /attachment/.test(racedAppend.json?.message ?? '') && Number(afterRace.length) === 0 && afterRace.arts === 0 &&
    docUp1 === 200 && retried.status === 200 && docRef === 1 && docArts === docSha && docOnDisk,
    { docUp0, waited, raced: { status: racedAppend.status, body: racedAppend.json }, afterRace, docUp1, retried: { status: retried.status, body: retried.json }, docRef, docArts, docOnDisk })

  const allAudit = await call('GET', `${access}/v1/admin/audit?limit=1000`, { token: adminToken })
  step('every audit record written conforms to the audit-record contract', (allAudit.json ?? []).filter((r: any) => r.action.startsWith('session.')).every((r: any) => conforms('audit-record', r)))
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const r of procs) if (r.p.exitCode === null) r.p.kill('SIGTERM')
  await Promise.all(procs.map(r => r.exited))
  await detector?.close()
  await wecom.close()
  await db.end()
  // All clients are closing. A forced drop can interrupt a pool socket's final shutdown.
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`)
  await admin.end()
  rmSync(blobDir, { recursive: true, force: true })
}

failed = steps.some(s => !s.ok)
mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, 'sessions.md'), [
  '# 会话仓库（ADR 0013 S2）：写入方锁定、追加协议、按权限读与审计、保留清理、服务端 NER', '',
  `运行于 ${new Date().toISOString()} · 结果：${failed ? '**失败**' : '**通过**'} · ${steps.filter(s => s.ok).length}/${steps.length} 步`, '',
  '复现：`DATABASE_URL=postgres://<用户>@<主机>:<端口>/postgres npm run e2e:sessions`（该用户能 CREATE DATABASE；每次建一个临时库与 blob 目录，跑完删除）。', '',
  '真实的 access 与 sync 服务（子进程）、假企微、替身 Detector gRPC 服务（`gatehouse.plugin.v1.Detector`，认出固定的两个人名，按码点给偏移）；项目、成员与 Issue 直接写进项目服务的表（迁移照常执行），项目服务本身不在验收范围。每个 JSON 应答都按 contracts v1 校验。', '',
  '| # | 步骤 | 结果 | 耗时 ms |', '| --- | --- | --- | --- |',
  ...steps.map((s, i) => `| ${i + 1} | ${s.name} | ${s.ok ? '通过' : '失败：' + (s.detail ?? '').replace(/\|/g, '\\|')} | ${s.ms} |`), ''
].join('\n'))
if (failed) for (const r of procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'SESSIONS FAILED' : 'SESSIONS passed'} — report: e2e/report/sessions.md`)
process.exit(failed ? 1 : 0)
