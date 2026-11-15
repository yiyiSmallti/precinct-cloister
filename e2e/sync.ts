#!/usr/bin/env node
// SPEC 3.2 · sync and leases (milestone M2): blobs, workspace revisions, session streams, bot-workspace change
// stream, single-writer leases with fencing, and lease hand-over between two devices of one user.
// Runs the real access and sync services (child processes) against Postgres and the fake WeCom.
// Needs DATABASE_URL pointing at a Postgres server where the user may CREATE DATABASE;
// a throwaway database and blob directory are created per run and removed afterwards.
// Every JSON response is validated against contracts v1. Report: e2e/report/sync.md.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---------- environment ----------
const dbName = `cloister_e2e_${randomBytes(4).toString('hex')}`
const admin = new pg.Client({ connectionString: baseUrl })
await admin.connect()
await admin.query(`CREATE DATABASE ${dbName}`)
const dbUrl = new URL(baseUrl); dbUrl.pathname = `/${dbName}`
const blobDir = mkdtempSync(join(tmpdir(), 'cloister-blobs-'))

const wecom = await startFakeWecom()
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const accessPort = await freePorts(2)
const syncPort = accessPort + 1
const access = `http://127.0.0.1:${accessPort}`
const sync = `http://127.0.0.1:${syncPort}`
const adminToken = randomBytes(24).toString('hex')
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

async function call(method: string, url: string, opts: { token?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  let payload: BodyInit | undefined
  if (opts.raw) { headers['content-type'] = 'application/octet-stream'; payload = new Uint8Array(opts.raw) }
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(opts.body) }
  const r = await fetch(url, { method, headers, body: payload, redirect: 'manual' })
  const bytes = Buffer.from(await r.arrayBuffer())
  let json: any; try { json = bytes.length ? JSON.parse(bytes.toString()) : undefined } catch { json = undefined }
  return { status: r.status, json, bytes, headers: r.headers }
}

/** WeCom login → join → admin approval → refresh: returns an approved device's org_token. */
async function enroll(userid: string, name: string) {
  wecom.setLogin(userid)
  const a1 = await call('GET', `${access}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
  const a2 = await call('GET', a1.headers.get('location')!)
  const a3 = await call('GET', a2.headers.get('location')!)
  const code = new URL(a3.headers.get('location')!).searchParams.get('code')
  const j = await call('POST', `${access}/v1/access/join`, { body: { code, device: { name, platform: 'windows' } } })
  await call('POST', `${access}/v1/admin/devices/${j.json.device_id}/approve`, { token: adminToken })
  const g = await call('POST', `${access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  if (!g.json?.org_token) throw new Error(`enroll ${userid}: ${JSON.stringify(g.json)}`)
  return { device: j.json.device_id as string, token: g.json.org_token as string }
}

/** Opens a device's event stream and collects frames. */
function openStream(token: string) {
  const ac = new AbortController()
  const frames: any[] = []
  void (async () => {
    try {
      const r = await fetch(`${access}/v1/access/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal })
      let buf = ''
      for await (const chunk of r.body as any) {
        buf += Buffer.from(chunk).toString()
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2)
          const data = block.split('\n').find(l => l.startsWith('data: '))
          if (data) frames.push(JSON.parse(data.slice(6)))
        }
      }
    } catch {}
  })()
  const waitFor = async (pred: (f: any) => boolean, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const f = frames.find(pred); if (f) return f }
    return undefined
  }
  return { frames, waitFor, close: () => ac.abort() }
}

let failed = false
try {
  const acc = start('access', '../services/access/src/main.ts', {
    ...common, PORT: String(accessPort), CLOISTER_PUBLIC_URL: access,
    CLOISTER_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    CLOISTER_KEK: randomBytes(32).toString('base64'), CLOISTER_ADMIN_TOKEN: adminToken,
    WECOM_CORP_ID: wecom.corpId, WECOM_AGENT_ID: '1000002', WECOM_SECRET: wecom.secret,
    WECOM_API_BASE: wecom.url, WECOM_OPEN_BASE: wecom.url, WECOM_LOGIN_BASE: wecom.url
  })
  await ready(access, acc)
  // Sync verifies org_token with the public key only.
  const syn = start('sync', '../services/sync/src/main.ts', {
    ...common, PORT: String(syncPort), CLOISTER_BLOB_DIR: blobDir,
    CLOISTER_SIGNING_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString()
  })
  await ready(sync, syn)
  t0 = Date.now()
  step('access and sync healthy (sync verifies org_token with the public key only)', true)

  const A = await enroll('zhangsan', '张三的笔记本')
  const B = await enroll('zhangsan', '张三的台式机')
  const L = await enroll('lisi', '李四的笔记本')
  step('two devices of 张三 and one of 李四 enrolled and approved', !!(A.token && B.token && L.token))
  const streamB = openStream(B.token)
  await sleep(200)

  const ws = 'ws_e2e'
  const wsRes = encodeURIComponent(`workspace:${ws}`)

  // ---------- leases ----------
  const noAuth = await call('GET', `${sync}/v1/leases/${wsRes}`)
  step('sync endpoints require an org_token', noAuth.status === 401 && conforms('api#/$defs/error', noAuth.json), noAuth.json)
  const acqA = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
  step('device A acquires the workspace lease (generation 1, token returned to the holder)', acqA.status === 200 && conforms('lease', acqA.json) && acqA.json.generation === 1 && acqA.json.state === 'held' && !!acqA.json.lease_token && acqA.json.ttl_s === 1800, acqA.json)
  const tokA = acqA.json.lease_token
  const acqB = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: B.token, body: { holder: { kind: 'device', id: B.device } } })
  step('device B cannot acquire a held lease → 409 lease_conflict with the current lease, no token', acqB.status === 409 && acqB.json.error === 'lease_conflict' && acqB.json.current?.holder?.id === A.device && !acqB.json.current.lease_token && conforms('api#/$defs/error', acqB.json), acqB.json)
  const spoof = await call('POST', `${sync}/v1/leases/${encodeURIComponent('workspace:other')}/acquire`, { token: B.token, body: { holder: { kind: 'device', id: A.device } } })
  step('a device cannot acquire in the name of another device', spoof.status === 403, spoof.json)
  const fresh = encodeURIComponent('workspace:ws_race')
  const race = await Promise.all([A, B, A, B].map(d => call('POST', `${sync}/v1/leases/${fresh}/acquire`, { token: d.token, body: { holder: { kind: 'device', id: d.device } } })))
  step('concurrent first acquires of a new resource: exactly one wins (generation 1), the rest get lease_conflict', race.filter(r => r.status === 200).length === 1 && race.filter(r => r.status === 409).length === 3 && race.find(r => r.status === 200)!.json.generation === 1, race.map(r => r.status))
  const peek = await call('GET', `${sync}/v1/leases/${wsRes}`, { token: B.token })
  step('lease is readable by the user\'s other device, without its token', peek.status === 200 && conforms('lease', peek.json) && !peek.json.lease_token && peek.json.holder.id === A.device, peek.json)
  const otherUser = await call('GET', `${sync}/v1/leases/${wsRes}`, { token: L.token })
  step('another user has a separate namespace (no lease there)', otherUser.status === 404, otherUser.json)
  const foreignBot = await call('POST', `${sync}/v1/leases/${encodeURIComponent('bot:zhangsan')}/acquire`, { token: L.token, body: { holder: { kind: 'device', id: L.device } } })
  step('a user cannot take another user\'s bot workspace lease', foreignBot.status === 403, foreignBot.json)

  // ---------- blobs ----------
  const f1 = Buffer.from('# 项目说明\n第一版\n'); const f2 = randomBytes(300_000)
  const miss1 = await call('POST', `${sync}/v1/sync/blobs/missing`, { token: A.token, body: { sha256: [sha(f1), sha(f2)] } })
  step('blobs/missing lists both new blobs', miss1.status === 200 && conforms('api#/$defs/blobs_missing_response', miss1.json) && miss1.json.missing.length === 2, miss1.json)
  const put1 = await call('PUT', `${sync}/v1/sync/blobs/${sha(f1)}`, { token: A.token, raw: f1 })
  const put2 = await call('PUT', `${sync}/v1/sync/blobs/${sha(f2)}`, { token: A.token, raw: f2 })
  step('blobs upload as raw bytes', put1.status === 200 && conforms('sync-object#/$defs/blob', put1.json) && put2.json?.size === f2.length, [put1.json, put2.json])
  const bad = await call('PUT', `${sync}/v1/sync/blobs/${sha(f1)}`, { token: A.token, raw: Buffer.from('tampered') })
  step('a blob whose bytes do not match its sha256 is refused', bad.status === 400 && bad.json.error === 'invalid_request', bad.json)
  const miss2 = await call('POST', `${sync}/v1/sync/blobs/missing`, { token: A.token, body: { sha256: [sha(f1), sha(f2)] } })
  step('blobs/missing is empty after upload', miss2.json?.missing?.length === 0, miss2.json)
  const get2 = await call('GET', `${sync}/v1/sync/blobs/${sha(f2)}`, { token: B.token })
  step('the user\'s other device downloads identical bytes', get2.status === 200 && get2.bytes.equals(f2), get2.status)
  const leak = await call('GET', `${sync}/v1/sync/blobs/${sha(f2)}`, { token: L.token })
  const leakMiss = await call('POST', `${sync}/v1/sync/blobs/missing`, { token: L.token, body: { sha256: [sha(f2)] } })
  step('another user cannot read the blob or learn it exists', leak.status === 404 && leakMiss.json?.missing?.length === 1, [leak.status, leakMiss.json])

  // ---------- revisions ----------
  const entries = [{ path: 'README.md', sha256: sha(f1), size: f1.length, mode: 420 }, { path: 'data/sample.bin', sha256: sha(f2), size: f2.length }]
  const rev1 = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: tokA, parent: 0, entries } })
  step('holder commits revision 1 (author and lease generation recorded)', rev1.status === 201 && conforms('sync-object#/$defs/revision', rev1.json) && rev1.json.revision === 1 && rev1.json.author.id === A.device && rev1.json.lease_generation === 1, rev1.json)
  const stale = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: tokA, parent: 0, entries } })
  step('commit on a stale parent → 409 revision_conflict with the latest revision', stale.status === 409 && stale.json.error === 'revision_conflict' && stale.json.current?.revision === 1, stale.json)
  const ghost = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: tokA, parent: 1, entries: [{ path: 'x.txt', sha256: sha(Buffer.from('never uploaded')), size: 14 }] } })
  step('commit referencing a blob that was not uploaded is refused', ghost.status === 400, ghost.json)
  const intruder = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: B.token, body: { lease_token: 'lt_guess', parent: 1, entries } })
  step('commit without the lease token → 409 lease_conflict', intruder.status === 409 && intruder.json.error === 'lease_conflict', intruder.json)
  const latest = await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/latest`, { token: B.token })
  step('other device reads the latest revision manifest', latest.status === 200 && conforms('sync-object#/$defs/revision', latest.json) && latest.json.revision === 1 && latest.json.entries.length === 2, latest.json)

  // ---------- session streams ----------
  const stream = encodeURIComponent('sessions/s_e2e.jsonl')
  const seg1 = Buffer.from('{"type":"user","text":"你好"}\n'); const seg2 = Buffer.from('{"type":"assistant","text":"在的"}\n')
  const ap1 = await call('POST', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}?offset=0&lease_token=${encodeURIComponent(tokA)}`, { token: A.token, raw: seg1 })
  const ap2 = await call('POST', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}?offset=${seg1.length}&lease_token=${encodeURIComponent(tokA)}`, { token: A.token, raw: seg2 })
  step('session JSONL appends as contiguous segments', ap1.status === 200 && conforms('sync-object#/$defs/segment', ap1.json) && ap2.json?.index === 1 && ap2.json.offset === seg1.length && ap2.json.sha256 === sha(seg2), [ap1.json, ap2.json])
  const gap = await call('POST', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}?offset=3&lease_token=${encodeURIComponent(tokA)}`, { token: A.token, raw: seg2 })
  step('append at the wrong offset → 409', gap.status === 409 && gap.json.current?.length === seg1.length + seg2.length, gap.json)
  const huge = await call('POST', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}?offset=${seg1.length + seg2.length}&lease_token=${encodeURIComponent(tokA)}`, { token: A.token, raw: Buffer.alloc(4 * 1024 * 1024 + 1, 0x61) })
  step('a segment over 4 MiB is refused', huge.status === 413 || huge.status === 400, huge.status)
  const info = await call('GET', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}`, { token: B.token })
  step('stream info lists length and segments', info.status === 200 && conforms('api#/$defs/stream_info', info.json) && info.json.length === seg1.length + seg2.length && info.json.segments.length === 2, info.json)
  const tail = await call('GET', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}/data?offset=5`, { token: B.token })
  step('stream data from an offset returns exactly the remaining bytes', tail.status === 200 && tail.bytes.equals(Buffer.concat([seg1, seg2]).subarray(5)), tail.bytes.toString())

  const longWs = 'w' + 'x'.repeat(127)
  const longStream = encodeURIComponent(`sessions/${'会话'.repeat(100)}.jsonl`)
  const lLease = await call('POST', `${sync}/v1/leases/${encodeURIComponent(`workspace:${longWs}`)}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
  const lAppend = await call('POST', `${sync}/v1/sync/workspaces/${longWs}/streams/${longStream}?offset=0&lease_token=${encodeURIComponent(lLease.json?.lease_token ?? '')}`, { token: A.token, raw: seg1 })
  step('128-character workspace ids and long (URL-encoded) stream paths are routed', lLease.status === 200 && lAppend.status === 200, [lLease.status, lAppend.status, lAppend.json])

  // ---------- hand-over A → B (fencing) ----------
  const tr = await call('POST', `${sync}/v1/leases/${wsRes}/transfer`, { token: A.token, body: { lease_token: tokA, to: { kind: 'device', id: B.device } } })
  step('A transfers the lease to B (generation 2)', tr.status === 200 && conforms('lease', tr.json) && tr.json.generation === 2 && tr.json.holder.id === B.device, tr.json)
  const ev = await streamB.waitFor(f => f.type === 'lease.changed' && f.lease?.generation === 2)
  step('B receives lease.changed with its lease token on the device stream', !!ev?.lease?.lease_token && conforms('api#/$defs/server_event', ev), ev ?? streamB.frames)
  const tokB = ev?.lease?.lease_token ?? tr.json.lease_token
  const fenced = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: tokA, parent: 1, entries } })
  const fencedAppend = await call('POST', `${sync}/v1/sync/workspaces/${ws}/streams/${stream}?offset=${seg1.length + seg2.length}&lease_token=${encodeURIComponent(tokA)}`, { token: A.token, raw: seg1 })
  step('A\'s old token is fenced: commit and append → 409 lease_conflict', fenced.status === 409 && fenced.json.error === 'lease_conflict' && fenced.json.current?.generation === 2 && fencedAppend.status === 409, [fenced.json, fencedAppend.json])
  const f3 = Buffer.from('# 项目说明\n第二版（台式机）\n')
  await call('PUT', `${sync}/v1/sync/blobs/${sha(f3)}`, { token: B.token, raw: f3 })
  const rev2 = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: B.token, body: { lease_token: tokB, parent: 1, entries: [{ ...entries[0], sha256: sha(f3), size: f3.length }, entries[1]] } })
  step('B continues: revision 2 on top of A\'s revision 1', rev2.status === 201 && rev2.json.revision === 2 && rev2.json.parent === 1 && rev2.json.author.id === B.device && rev2.json.lease_generation === 2, rev2.json)
  const rn = await call('POST', `${sync}/v1/leases/${wsRes}/renew`, { token: B.token, body: { lease_token: tokB } })
  step('holder renews (heartbeat) and keeps its generation', rn.status === 200 && conforms('lease', rn.json) && rn.json.generation === 2 && Date.parse(rn.json.expires_at) >= Date.parse(tr.json.expires_at), rn.json)
  const rl = await call('POST', `${sync}/v1/leases/${wsRes}/release`, { token: B.token, body: { lease_token: tokB } })
  step('holder releases the lease', rl.status === 200 && rl.json.state === 'released' && !rl.json.lease_token, rl.json)

  // ---------- expiry and forced reclaim ----------
  const shortA = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device }, ttl_s: 1 } })
  await sleep(1300)
  const exp = await call('GET', `${sync}/v1/leases/${wsRes}`, { token: B.token })
  const lateRenew = await call('POST', `${sync}/v1/leases/${wsRes}/renew`, { token: A.token, body: { lease_token: shortA.json?.lease_token } })
  step('an unrenewed lease expires; the late holder can no longer renew', shortA.json?.generation === 3 && exp.json?.state === 'expired' && lateRenew.status === 409, [shortA.json, exp.json, lateRenew.json])
  const acqB2 = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: B.token, body: { holder: { kind: 'device', id: B.device } } })
  step('after expiry another device acquires (generation 4)', acqB2.status === 200 && acqB2.json.generation === 4, acqB2.json)
  const rc = await call('POST', `${sync}/v1/leases/${wsRes}/reclaim`, { token: A.token, body: { to: { kind: 'device', id: A.device }, reason: '台式机离线，切回笔记本' } })
  const afterRc = await call('POST', `${sync}/v1/leases/${wsRes}/renew`, { token: B.token, body: { lease_token: acqB2.json?.lease_token } })
  step('forced reclaim moves the lease to A (generation 5) and B\'s token stops working', rc.status === 200 && conforms('lease', rc.json) && rc.json.generation === 5 && rc.json.holder.id === A.device && afterRc.status === 409, [rc.json, afterRc.json])
  const aud = await call('GET', `${access}/v1/admin/audit?limit=200`, { token: adminToken })
  const acts = (aud.json ?? []).map((r: any) => r.action)
  step('audit records commits, transfer and reclaim (with the reason)', ['sync.commit', 'lease.transfer', 'lease.reclaim'].every(x => acts.includes(x)) && aud.json.some((r: any) => r.action === 'lease.reclaim' && r.reason === '台式机离线，切回笔记本') && aud.json.every((r: any) => conforms('audit-record', r)), acts)

  // ---------- bot workspace change stream ----------
  const botRes = encodeURIComponent('bot:zhangsan')
  const bl = await call('POST', `${sync}/v1/leases/${botRes}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
  const at = new Date().toISOString()
  const push1 = await call('POST', `${sync}/v1/sync/bot/changes`, { token: A.token, body: { lease_token: bl.json?.lease_token, changes: [
    { table: 'trigger', pk: 'tr_1', op: 'insert', row: { id: 'tr_1', text: '明天 10 点提醒我交周报' }, origin_instance: 'bi_dev_a', at },
    { table: 'ticket', pk: 'tk_1', op: 'insert', row: { id: 'tk_1', status: 'open' }, origin_instance: 'bi_dev_a', at, seq: 999 }
  ] } })
  step('bot-workspace holder pushes changes; server assigns seq 1, 2 (client seq ignored)', push1.status === 200 && conforms('api#/$defs/bot_changes_page', push1.json) && push1.json.changes.map((c: any) => c.seq).join() === '1,2' && push1.json.last_seq === 2, push1.json)
  const push2 = await call('POST', `${sync}/v1/sync/bot/changes`, { token: B.token, body: { lease_token: 'lt_stale', changes: [
    { table: 'decision', pk: 'de_1', op: 'insert', row: { id: 'de_1' }, origin_instance: 'bi_dev_b', at },
    { table: 'ticket', pk: 'tk_1', op: 'update', row: { id: 'tk_1', status: 'done' }, origin_instance: 'bi_dev_b', at },
    { table: 'trigger', pk: 'tr_1', op: 'delete', origin_instance: 'bi_dev_b', at },
    { table: 'outbox', pk: 'ob_1', op: 'insert', row: { id: 'ob_1', status: 'pending' }, origin_instance: 'bi_dev_b', at }
  ] } })
  const cur = Object.fromEntries((push2.json?.conflicts ?? []).map((c: any) => [c.table, c.current]))
  step('a non-holder: history inserts merge by union; a ticket update, a trigger delete and an outbox insert (work for whoever runs the bot) come back as conflicts, each with the record as the stream has it',
    push2.status === 200 && push2.json.changes.length === 1 && push2.json.changes[0].table === 'decision' && push2.json.changes[0].seq === 3 &&
    push2.json.conflicts?.map((c: any) => `${c.table}.${c.op}`).join() === 'ticket.update,trigger.delete,outbox.insert' &&
    cur.ticket?.seq === 2 && cur.ticket.op === 'insert' && cur.ticket.row?.status === 'open' && cur.trigger?.seq === 1 && cur.trigger.row?.id === 'tr_1' && cur.outbox === null, push2.json)
  const pull = await call('GET', `${sync}/v1/sync/bot/changes?after=1&limit=10`, { token: B.token })
  step('changes are pulled in seq order after a cursor', pull.status === 200 && conforms('api#/$defs/bot_changes_page', pull.json) && pull.json.changes.map((c: any) => c.seq).join() === '2,3' && pull.json.last_seq === 3, pull.json)
  const pullL = await call('GET', `${sync}/v1/sync/bot/changes?after=0`, { token: L.token })
  step('another user\'s bot stream is separate', pullL.json?.changes?.length === 0 && pullL.json.last_seq === 0, pullL.json)

  // ---------- bot conversation log ----------
  // Events as the engine stores them; the server keeps them as sent (the NUL escape and the non-ASCII text included).
  const logEv = (seq: number, text = `第 ${seq} 条`) => ({ seq, type: 'user/message', time: 1700000000000 + seq, data: { role: 'user', content: [{ type: 'text', text }] }, surfaceOp: 'append' })
  const log1 = await call('POST', `${sync}/v1/sync/bot/log`, { token: A.token, body: { lease_token: bl.json?.lease_token, offset: 0, events: [logEv(0), logEv(1, 'a\u0000b'), logEv(2)] } })
  step('the bot lease holder starts the conversation log at offset 0', log1.status === 200 && conforms('api#/$defs/bot_log_length', log1.json) && log1.json.length === 3, log1.json)
  const logStale = await call('POST', `${sync}/v1/sync/bot/log`, { token: B.token, body: { lease_token: 'lt_stale', offset: 3, events: [logEv(3)] } })
  step('a writer without the bot lease cannot append to the log → 409 lease_conflict', logStale.status === 409 && logStale.json?.error === 'lease_conflict', logStale.json)
  const logBehind = await call('POST', `${sync}/v1/sync/bot/log`, { token: A.token, body: { lease_token: bl.json?.lease_token, offset: 1, events: [logEv(1, '另一个版本')] } })
  step('an append at an offset that is not the log\'s length → 409 offset_conflict with the length; nothing is written', logBehind.status === 409 && logBehind.json?.error === 'offset_conflict' && logBehind.json.current?.length === 3, logBehind.json)
  const logGap = await call('POST', `${sync}/v1/sync/bot/log`, { token: A.token, body: { lease_token: bl.json?.lease_token, offset: 3, events: [logEv(4)] } })
  step('events whose seq is not their position are refused (400)', logGap.status === 400 && logGap.json?.error === 'invalid_request', logGap.json)
  // Two big ones: a page stops at about 1 MiB, with at least one event.
  const big = 'x'.repeat(700 * 1024)
  const log2 = await call('POST', `${sync}/v1/sync/bot/log`, { token: A.token, body: { lease_token: bl.json?.lease_token, offset: 3, events: [logEv(3, big), logEv(4, big)] } })
  const page1 = await call('GET', `${sync}/v1/sync/bot/log?offset=0&limit=10`, { token: B.token })
  const page2 = await call('GET', `${sync}/v1/sync/bot/log?offset=${page1.json?.events?.length ?? 0}&limit=10`, { token: B.token })
  const page3 = await call('GET', `${sync}/v1/sync/bot/log?offset=1&limit=1`, { token: B.token })
  step('the log is read in pages from an offset, bounded by limit and by size, with its length; events come back exactly as sent',
    log2.status === 200 && log2.json.length === 5 && conforms('api#/$defs/bot_log_page', page1.json) &&
    page1.json.events.map((e: any) => e.seq).join() === '0,1,2,3' && page1.json.length === 5 && page2.json?.events?.map((e: any) => e.seq).join() === '4' &&
    JSON.stringify(page1.json.events[1]) === JSON.stringify(logEv(1, 'a\u0000b')) && page1.json.events[3].data.content[0].text === big &&
    page3.json?.events?.length === 1 && page3.json.events[0].seq === 1, { log2: log2.json, seqs1: page1.json?.events?.map((e: any) => e.seq), seqs2: page2.json?.events?.map((e: any) => e.seq), page3: page3.json?.events?.length })
  const logL = await call('GET', `${sync}/v1/sync/bot/log?offset=0`, { token: L.token })
  step('another user\'s bot log is separate', logL.status === 200 && logL.json.events.length === 0 && logL.json.length === 0, logL.json)

  // ---------- revocation ----------
  await call('POST', `${access}/v1/admin/devices/${B.device}/revoke`, { token: adminToken })
  const rev = await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/latest`, { token: B.token })
  step('a revoked device is refused by sync with wipe', rev.status === 401 && rev.json.error === 'revoked' && rev.json.wipe === true, rev.json)
  streamB.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const r of procs) if (r.p.exitCode === null) r.p.kill('SIGTERM')
  await Promise.all(procs.map(r => r.exited))
  await wecom.close()
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
  await admin.end()
  rmSync(blobDir, { recursive: true, force: true })
}

failed = steps.some(s => !s.ok)
mkdirSync(reportDir, { recursive: true })
writeFileSync(join(reportDir, 'sync.md'), [
  '# 同步与租约（M2）：blob、修订、会话流、bot 变更流、租约转移与栅栏', '',
  `运行于 ${new Date().toISOString()} · 结果：${failed ? '**失败**' : '**通过**'} · ${steps.filter(s => s.ok).length}/${steps.length} 步`, '',
  '| # | 步骤 | 结果 | 耗时 ms |', '| --- | --- | --- | --- |',
  ...steps.map((s, i) => `| ${i + 1} | ${s.name} | ${s.ok ? '通过' : '失败：' + (s.detail ?? '').replace(/\|/g, '\\|')} | ${s.ms} |`), ''
].join('\n'))
if (failed) for (const r of procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'SYNC FAILED' : 'SYNC passed'} — report: e2e/report/sync.md`)
process.exit(failed ? 1 : 0)
