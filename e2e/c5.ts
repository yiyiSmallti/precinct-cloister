#!/usr/bin/env node
// PRD 7 · C5: worker credential isolation, plus the sandbox lifecycle it runs in (SPEC 3.4): a task runs in a
// real containerd container, dumps its environment and file system and finds no long-lived credential,
// reaches only Gatehouse and the Cloister API through its gateway socket, and a business_token stops working
// once it expires (the file is rotated before that). Pause writes the workspace and session back to sync and
// hands the lease back to the device; resume continues the same session in a new container.
//
// Needs root, containerd, Go and DATABASE_URL (see cloud-env.ts). Report: e2e/report/c5.md (+ c5-audit.json, c5-events.json).
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, conforms, reportDir, resetClock, sha, startCloud, step, steps, writeReport } from './cloud-env.ts'

const env = await startCloud('c5')
const { sync, orch, secretsRoot, seen, svc, waitEvent } = env
const enroll = env.enroll
let events: any[] = []
let auditOut: any
try {
  resetClock()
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
  const allowedEnv = ['PATH', 'HOME', 'LANG', 'TZ', 'CLOISTER_TASK_ID', 'CLOISTER_SESSION_ID', 'CLOISTER_TASK_FILE', 'CLOISTER_SECRETS_DIR', 'CLOISTER_GATEWAY_SOCKET', 'CLOISTER_PREVIEW_SOCKET', 'DSH_PROFILE', 'DSH_VERSION']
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
  await env.stop()
}

writeFileSync(join(reportDir, 'c5-audit.json'), JSON.stringify(auditOut ?? null, null, 2))
writeFileSync(join(reportDir, 'c5-events.json'), JSON.stringify(events, null, 2))
const failed = writeReport('c5.md', 'C5 Worker 凭据隔离（含沙盒生命周期：派发、暂停快照、恢复、取消）',
  '工件：`c5-audit.json`（沙盒内自查结果：环境变量、文件扫描、挂载、网络、令牌过期）、`c5-events.json`（任务事件序列）。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C5 FAILED' : 'C5 passed'} — report: e2e/report/c5.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
