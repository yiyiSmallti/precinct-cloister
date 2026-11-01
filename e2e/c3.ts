#!/usr/bin/env node
// PRD 7 · C3: cloud task full chain (F2). A device dispatches a task through the public /v1/tasks API; the
// workspace lease moves to the task and back; task events reach the device stream as task.event; an approval
// request is answered from the device; pause writes a snapshot that the device pulls back (local takeover);
// resume continues the same session in a new sandbox; resuming after the device moved the workspace on is
// refused and the lease stays with the device.
//
// Needs root, containerd, Go and DATABASE_URL (see cloud-env.ts). Report: e2e/report/c3.md (+ c3-events.json,
// c3-snapshots.json).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, conforms, openStream, reportDir, resetClock, sha, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'

const env = await startCloud('c3', { bothost: true })
const { access, sync } = env
const api = env.bothost!
const timeline: Record<string, any[]> = {}
const snapshots: any[] = []
let stream: ReturnType<typeof openStream> | undefined
try {
  resetClock()
  step('access, sync, orchestrator and bothost up; containerd reachable', true)

  const A = await env.enroll('zhangsan', '张三的笔记本')
  const B = await env.enroll('lisi', '李四的笔记本')
  stream = openStream(access, A.token)
  const s = stream
  const ws = 'ws_c3'
  const wsRes = encodeURIComponent(`workspace:${ws}`)
  const leaseNow = async () => (await call('GET', `${sync}/v1/leases/${wsRes}`, { token: A.token })).json
  /** The device's lease token arrives on its stream (lease.changed) when the lease comes back to it. */
  const tokenBack = async (afterGen: number) => {
    const f = await s.waitFor(x => x.type === 'lease.changed' && x.lease?.holder?.id === A.device && x.lease.generation > afterGen && x.lease.lease_token, 15000)
    return f?.lease as { lease_token: string; generation: number } | undefined
  }
  const taskEvents = (taskId: string) => s.frames.filter(f => f.type === 'task.event' && f.event?.task_id === taskId).map(f => f.event)
  const waitPushed = async (taskId: string, type: string, ms = 90000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const e = taskEvents(taskId).find(x => x.type === type); if (e) return e }
    return undefined
  }
  const pub = (method: string, path: string, body?: unknown, token = A.token) => call(method, api + path, { token, body })

  // ---------- device syncs revision 1 and dispatches (it holds the lease, no token passed) ----------
  const lease = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
  const brief = Buffer.from('# 季度报告\n草稿：收入、成本、下季度计划\n')
  await call('PUT', `${sync}/v1/sync/blobs/${sha(brief)}`, { token: A.token, raw: brief })
  await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: lease.json.lease_token, parent: 0, entries: [{ path: 'notes.md', sha256: sha(brief), size: brief.length }] } })
  const req = {
    workspace_id: ws, revision: 1, ticket_id: 'tkt_c3', prompt: 'C3 quarterly report: draft, then approve sending', tier: 'standard',
    mandate_ref: { mandate_id: 'mdt_c3', policy_version: 1, strength: 'explicit' }, data_class: 'internal', business_scopes: ['docs.read:finance']
  }
  step('task_request conforms to contracts', conforms('api#/$defs/task_request', req))
  const unsynced = await pub('POST', '/v1/tasks', { ...req, revision: 7 })
  step('dispatching an unsynced revision → 409 revision_conflict', unsynced.status === 409 && unsynced.json?.error === 'revision_conflict', unsynced.json)
  // B syncs a workspace of its own, then releases the lease: dispatching it needs the lease again.
  const bRes = encodeURIComponent('workspace:ws_b')
  const bl = await call('POST', `${sync}/v1/leases/${bRes}/acquire`, { token: B.token, body: { holder: { kind: 'device', id: B.device } } })
  await call('PUT', `${sync}/v1/sync/blobs/${sha(brief)}`, { token: B.token, raw: brief })
  await call('POST', `${sync}/v1/sync/workspaces/ws_b/revisions`, { token: B.token, body: { lease_token: bl.json.lease_token, parent: 0, entries: [{ path: 'notes.md', sha256: sha(brief), size: brief.length }] } })
  await call('POST', `${sync}/v1/leases/${bRes}/release`, { token: B.token, body: { lease_token: bl.json.lease_token } })
  const notHolder = await pub('POST', '/v1/tasks', { ...req, workspace_id: 'ws_b' }, B.token)
  step('dispatch without the workspace lease → 409 lease_conflict', notHolder.status === 409 && notHolder.json?.error === 'lease_conflict', notHolder.json)
  // Two overlapping tokenless dispatches: only one may take the lease.
  const both = await Promise.all([pub('POST', '/v1/tasks', req), pub('POST', '/v1/tasks', req)])
  step('two overlapping dispatches: one 201, the other 409 lease_conflict', both.map(r => r.status).sort().join() === '201,409' && both.some(r => r.json?.error === 'lease_conflict'), both.map(r => [r.status, r.json?.error]))
  const t1 = both.find(r => r.status === 201) ?? both[0]
  const task1 = t1.json?.task_id
  step('POST /v1/tasks → 201 task_state running', t1.status === 201 && conforms('api#/$defs/task_state', t1.json) && t1.json.state === 'running', t1.json)
  const l1 = await leaseNow()
  step('workspace lease moved to the task', l1?.holder?.kind === 'task' && l1.holder.id === task1, l1)
  const started = await waitPushed(task1, 'started')
  const startedFrame = s.frames.find(f => f.type === 'task.event' && f.event?.task_id === task1)
  step('task.event started reaches the device stream and conforms', !!started && conforms('api#/$defs/server_event', startedFrame), s.frames.map(f => f.type))
  const other = await pub('GET', `/v1/tasks/${task1}`, undefined, B.token)
  step('another user cannot see the task (404)', other.status === 404, other.json)

  // ---------- approval request → pause → local takeover ----------
  const apr = await waitPushed(task1, 'approval_request')
  step('approval_request pushed to the device with approval id and action', apr?.approval?.approval_id === 'apr_report' && !!apr.approval.action, apr)
  const paused = await pub('POST', `/v1/tasks/${task1}/pause`)
  if (paused.json?.snapshot_id) snapshots.push(paused.json)
  step('pause → snapshot (revision 2, session file)', paused.status === 200 && conforms('snapshot', paused.json) && paused.json.revision === 2 && paused.json.session_files.length === 1, paused.json)
  const back1 = await tokenBack(l1.generation)
  step('lease comes back to the device, its token on the device stream', !!back1?.lease_token, s.frames.filter(f => f.type === 'lease.changed').map(f => f.lease))
  const st1 = await pub('GET', `/v1/tasks/${task1}`)
  step('task_state paused with the snapshot id', st1.json?.state === 'paused' && st1.json.snapshot_id === paused.json?.snapshot_id, st1.json)
  const snapGet = await pub('GET', `/v1/snapshots/${paused.json?.snapshot_id}`)
  const snapOther = await pub('GET', `/v1/snapshots/${paused.json?.snapshot_id}`, undefined, B.token)
  step('GET /v1/snapshots/{id} for the owner only', snapGet.status === 200 && snapGet.json.snapshot_id === paused.json?.snapshot_id && snapOther.status === 404, [snapGet.status, snapOther.status])
  const rev2 = await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/2`, { token: A.token })
  const sessPath = encodeURIComponent(`sessions/${paused.json?.session_id}.jsonl`)
  const sess = await call('GET', `${sync}/v1/sync/workspaces/${ws}/streams/${sessPath}/data?offset=0`, { token: A.token })
  step('device pulls revision 2 and the session JSONL (local takeover)', rev2.json?.author?.kind === 'task' && sess.status === 200 && sess.bytes.toString().includes('C3 quarterly report'), [rev2.json?.author, sess.bytes.toString().slice(0, 200)])

  // ---------- resume in the cloud, same session ----------
  const resumed = await pub('POST', `/v1/tasks/${task1}/resume`, { snapshot_id: paused.json?.snapshot_id, tier: 'large' })
  step('resume → running, same session, on the requested tier', resumed.status === 200 && resumed.json?.state === 'running' && resumed.json.session_id === paused.json?.session_id && resumed.json.tier === 'large', resumed.json)
  const fin1 = await waitPushed(task1, 'finished')
  timeline[task1] = taskEvents(task1)
  const seq1 = timeline[task1].map(e => e.seq)
  step('resumed run finishes; device saw every event once, in order', !!fin1 && seq1.every((n, i) => n === i + 1) && seq1.length === (await pub('GET', `/v1/tasks/${task1}/events`)).json?.length, timeline[task1].map(e => `${e.seq}:${e.type}`))
  const back2 = await tokenBack(back1?.generation ?? 0)
  const st1b = await pub('GET', `/v1/tasks/${task1}`)
  if (st1b.json?.snapshot_id) snapshots.push((await pub('GET', `/v1/snapshots/${st1b.json.snapshot_id}`)).json)
  step('task finished at revision 3; lease back with the device', st1b.json?.state === 'finished' && !!back2?.lease_token && snapshots[1]?.revision === 3, [st1b.json, back2])

  // ---------- second task: dispatched with the lease token, approved from the device ----------
  const t2 = await pub('POST', '/v1/tasks', { ...req, revision: 3, lease_token: back2?.lease_token, prompt: 'approve sending the report' })
  const task2 = t2.json?.task_id
  step('dispatch with the device lease_token → 201', t2.status === 201 && !!task2, t2.json)
  const apr2 = await waitPushed(task2, 'approval_request')
  const approved = await pub('POST', `/v1/tasks/${task2}/approve`, { approval_id: apr2?.approval?.approval_id ?? 'x', decision: 'approve', note: '可以发' })
  step('POST approve → task_state; the runner gets the decision', approved.status === 200 && conforms('api#/$defs/task_state', approved.json), approved.json)
  const fin2 = await waitPushed(task2, 'finished')
  timeline[task2] = taskEvents(task2)
  step('approved task reports the decision and finishes', !!fin2 && timeline[task2].some(e => e.type === 'progress' && /approval apr_report: approve/.test(e.summary ?? '')), timeline[task2].map(e => `${e.seq}:${e.type}:${e.summary}`))
  const back3 = await tokenBack(back2?.generation ?? 0)
  step('lease back with the device after the second task', !!back3?.lease_token, back3)

  // ---------- resume after the device moved the workspace on → refused ----------
  const t3 = await pub('POST', '/v1/tasks', { ...req, revision: 4, lease_token: back3?.lease_token, prompt: 'wait for me' })
  const task3 = t3.json?.task_id
  await waitPushed(task3, 'waiting')
  const p3 = await pub('POST', `/v1/tasks/${task3}/pause`)
  if (p3.json?.snapshot_id) snapshots.push(p3.json)
  const back4 = await tokenBack(back3?.generation ?? 0)
  const latest = (await call('GET', `${sync}/v1/sync/workspaces/${ws}/revisions/latest`, { token: A.token })).json
  const edit = Buffer.from('# 季度报告\n本地改过\n')
  await call('PUT', `${sync}/v1/sync/blobs/${sha(edit)}`, { token: A.token, raw: edit })
  const local = await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: back4?.lease_token, parent: latest.revision, entries: [{ path: 'notes.md', sha256: sha(edit), size: edit.length }] } })
  step('device takes over locally and commits a newer revision', local.status === 201 && p3.status === 200, [p3.json, local.json])
  const stale = await pub('POST', `/v1/tasks/${task3}/resume`, {})
  const l3 = await leaseNow()
  step('resuming the older snapshot → 409 revision_conflict; lease stays with the device', stale.status === 409 && stale.json?.error === 'revision_conflict' && l3?.holder?.id === A.device && l3.state === 'held', [stale.json, l3])
  // The refused resume handed the lease back as a new generation; its token is on the stream again.
  const back5 = await tokenBack(back4?.generation ?? 0)
  const old = await pub('POST', '/v1/tasks', { ...req, revision: 1, lease_token: back5?.lease_token, prompt: 'stale dispatch' })
  const l4 = await leaseNow()
  step('dispatching a revision that is no longer the head → 409 revision_conflict; lease back with the device', old.status === 409 && old.json?.error === 'revision_conflict' && l4?.holder?.id === A.device && l4.state === 'held', [old.json, l4])
  const cancelled = await pub('POST', `/v1/tasks/${task3}/cancel`)
  step('the paused task can be cancelled', cancelled.json?.state === 'cancelled', cancelled.json)
  await sleep(500)
  timeline[task3] = taskEvents(task3)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await stream?.close()
  await env.stop()
}

writeFileSync(join(reportDir, 'c3-events.json'), JSON.stringify(timeline, null, 2))
writeFileSync(join(reportDir, 'c3-snapshots.json'), JSON.stringify(snapshots, null, 2))
const failed = writeReport('c3.md', 'C3 派云端任务全链路（派发、审批、暂停、本机拉回、恢复、冲突）',
  '工件：`c3-events.json`（每个任务在设备事件流上收到的 task.event 序列）、`c3-snapshots.json`（快照清单）。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C3 FAILED' : 'C3 passed'} — report: e2e/report/c3.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
