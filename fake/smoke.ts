// End-to-end smoke run against the fake: join (with approval), policy, leases, sync,
// cloud task dispatch / pause / resume / finish, bot primary switch, gateway resolve and audit.
// Every response is validated by the fake itself; this script asserts the flow.
import { createHash } from 'node:crypto'
import { startFake } from './server.ts'

const fake = await startFake({ requireApproval: true })
const base = fake.url
let failures = 0
const step = (name: string, cond: unknown, detail?: unknown) => {
  if (cond) console.log(`ok   ${name}`)
  else { failures++; console.error(`FAIL ${name}`, detail ?? '') }
}
async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: Buffer } = {}) {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const r = await fetch(base + path, { method, headers, body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined), redirect: 'manual' })
  const text = await r.text()
  let json: any; try { json = text ? JSON.parse(text) : undefined } catch { json = text }
  return { status: r.status, json, headers: r.headers }
}

try {
  // C1: join → approval → policy → audit
  const auth = await call('GET', `/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:1/cb')}&state=s1&fake_user=zhangsan`)
  const code = new URL(auth.headers.get('location')!).searchParams.get('code')!
  step('fake WeCom redirects with code', auth.status === 302 && code === 'fake:zhangsan', auth)
  const join = await call('POST', '/v1/access/join', { body: { code, device: { name: '张三的笔记本', platform: 'windows' } } })
  step('join returns pending device without org_token', join.status === 200 && join.json.device_state === 'pending' && !join.json.org_token, join.json)
  const pending = await call('POST', '/v1/access/refresh', { body: { refresh_token: join.json.refresh_token } })
  step('refresh while pending → 403 device_pending', pending.status === 403 && pending.json.error === 'device_pending', pending.json)
  await call('POST', `/_fake/devices/${join.json.device_id}/approve`)
  const granted = await call('POST', '/v1/access/refresh', { body: { refresh_token: join.json.refresh_token } })
  const org = granted.json.org_token as string
  const device = join.json.device_id as string
  step('refresh after approval returns org_token and workspace key', granted.status === 200 && org && granted.json.workspace_keys?.length === 1, granted.json)
  const pol = await call('GET', '/v1/access/policy', { token: org })
  step('policy snapshot arrives', pol.status === 200 && pol.json.policy_version >= 1, pol.json)
  const notModified = await call('GET', '/v1/access/policy', { token: org, body: undefined })
  step('policy etag', notModified.headers.get('etag') === `"${pol.json.policy_version}"`)
  const bad = await call('POST', '/v1/access/join', { body: { code, device: { name: 'x', platform: 'android' } } })
  step('non-conforming request → 400 invalid_request', bad.status === 400 && bad.json.error === 'invalid_request', bad.json)

  // C3: lease → sync → dispatch → events → pause (lease back) → resume → finish
  const ws = 'ws_report'
  const lease = await call('POST', `/v1/leases/${encodeURIComponent('workspace:' + ws)}/acquire`, { token: org, body: { holder: { kind: 'device', id: device } } })
  step('device acquires workspace lease', lease.status === 200 && lease.json.lease_token && lease.json.generation === 1, lease.json)
  const content = Buffer.from('# 季度报告\n')
  const sha = createHash('sha256').update(content).digest('hex')
  const missing = await call('POST', '/v1/sync/blobs/missing', { token: org, body: { sha256: [sha] } })
  step('blob reported missing', missing.json.missing?.[0] === sha, missing.json)
  const put = await call('PUT', `/v1/sync/blobs/${sha}`, { token: org, raw: content })
  step('blob uploaded', put.status === 200 && put.json.size === content.length, put.json)
  const commit = await call('POST', `/v1/sync/workspaces/${ws}/revisions`, { token: org, body: { lease_token: lease.json.lease_token, parent: 0, entries: [{ path: 'report.md', sha256: sha, size: content.length, mode: 420 }] } })
  step('revision 1 committed under lease', commit.status === 201 && commit.json.revision === 1, commit.json)
  const stale = await call('POST', `/v1/sync/workspaces/${ws}/revisions`, { token: org, body: { lease_token: lease.json.lease_token, parent: 0, entries: [] } })
  step('stale parent → 409 revision_conflict', stale.status === 409 && stale.json.error === 'revision_conflict', stale.json)
  const seg = await call('POST', `/v1/sync/workspaces/${ws}/streams/${encodeURIComponent('sessions/s1.jsonl')}?offset=0&lease_token=${lease.json.lease_token}`, { token: org, raw: Buffer.from('{"type":"user"}\n') })
  step('session JSONL segment appended', seg.status === 200 && seg.json.index === 0, seg.json)

  const task = await call('POST', '/v1/tasks', { token: org, body: { workspace_id: ws, revision: 1, lease_token: lease.json.lease_token, prompt: '整理报告', tier: 'standard', mandate_ref: { mandate_id: 'mdt_1', policy_version: pol.json.policy_version, strength: 'explicit' }, business_scopes: ['docs.read:finance'], data_class: 'internal' } })
  const taskId = task.json.task_id
  step('cloud task dispatched', task.status === 201 && task.json.state === 'running', task.json)
  const afterDispatch = await call('POST', `/v1/sync/workspaces/${ws}/revisions`, { token: org, body: { lease_token: lease.json.lease_token, parent: 1, entries: [] } })
  step('device lease is fenced after dispatch', afterDispatch.status === 409 && afterDispatch.json.error === 'lease_conflict', afterDispatch.json)
  const specs = await call('GET', '/_fake/task-specs')
  step('TaskSpec strips secrets and caps business_token TTL', specs.json[0].env_policy === 'strip_secrets' && specs.json[0].tokens.business_tokens[0].ttl_s <= 3600, specs.json[0])
  await call('POST', `/_fake/tasks/${taskId}/emit`, { body: { type: 'approval_request', summary: '需要审批 git push', approval: { approval_id: 'apr_1', action: 'git push' } } })
  const approve = await call('POST', `/v1/tasks/${taskId}/approve`, { token: org, body: { approval_id: 'apr_1', decision: 'approve' } })
  step('approval accepted', approve.status === 200, approve.json)
  const paused = await call('POST', `/v1/tasks/${taskId}/pause`, { token: org })
  step('pause returns snapshot', paused.status === 200 && paused.json.snapshot_id, paused.json)
  const leaseView = await call('GET', `/v1/leases/${encodeURIComponent('workspace:' + ws)}`, { token: org })
  step('lease returned to device after pause', leaseView.json.holder?.kind === 'device' && leaseView.json.holder.id === device && !leaseView.json.lease_token, leaseView.json)
  const resumed = await call('POST', `/v1/tasks/${taskId}/resume`, { token: org, body: { snapshot_id: paused.json.snapshot_id } })
  step('resume continues same session', resumed.json.state === 'running' && resumed.json.session_id === task.json.session_id, resumed.json)
  await call('POST', `/_fake/tasks/${taskId}/emit`, { body: { type: 'finished', summary: '完成' } })
  const events = await call('GET', `/v1/tasks/${taskId}/events`, { token: org })
  const types = events.json.map((e: any) => e.type).join(',')
  step('event sequence', types === 'started,approval_request,progress,paused,resumed,finished', types)

  // C4 slice: bot message routing and primary switch
  const msg = await call('POST', '/v1/bot/messages', { token: org, body: { client_msg_id: 'm1', text: '明天十点提醒我交周报' } })
  step('client message becomes a Trigger', msg.status === 202 && msg.json.source === 'client', msg.json)
  const outbox = await call('GET', '/_fake/outbox')
  step('cloud-active bot replies via outbox', outbox.json.some((m: any) => m.text.includes('交周报')), outbox.json)
  await call('POST', '/_fake/outbox', { body: { org_user_id: 'zhangsan', id: 'out_confirm_1', channel: { source: 'wecom', thread: 'zhangsan', address: { touser: 'zhangsan' } }, text: '把会议改到周五？', kind: 'notice', ticketId: 'tkt_9', at: new Date().toISOString(), actions: [{ id: 'act_yes', kind: 'confirm', label: '确认' }] } })
  const settle = await call('POST', '/v1/bot/actions/act_yes', { token: org, body: { message_id: 'out_confirm_1', kind: 'confirm' } })
  const trig = (await call('GET', '/_fake/triggers')).json.find((t: any) => t.meta?.action?.messageId === 'out_confirm_1')
  step('confirm settled and follow-up Trigger sent for ticket', settle.status === 204 && trig?.source === 'wecom' && trig.human === true && trig.text === '确认' && trig.meta.action.kind === 'confirm', trig)
  const foreign = await call('POST', '/v1/bot/instances', { token: org, body: { device_id: 'dev_not_mine' } })
  step('bot instance needs an approved device of the caller', foreign.status === 403, foreign.json)
  const replay = await call('POST', '/v1/sync/bot/changes', { token: org, body: { lease_token: 'stale', changes: [{ seq: 999, table: 'memory', pk: 'mem_x', op: 'insert', row: { id: 'mem_x' }, origin_instance: 'bi_dev', at: new Date().toISOString() }] } })
  step('server-assigned seq wins over client seq', replay.json.changes?.[0]?.seq === replay.json.last_seq && replay.json.last_seq !== 999, replay.json)
  const inst = await call('POST', '/v1/bot/instances', { token: org, body: { device_id: device, display_name: '张三的笔记本' } })
  const toDevice = await call('POST', `/v1/bot/instances/${inst.json.instance_id}/activate`, { token: org, body: {} })
  step('primary switched to device', toDevice.json.state === 'active' && toDevice.json.kind === 'device', toDevice.json)
  const back = await call('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, { token: org, body: {} })
  step('device offline → switch back needs force', back.status === 409, back.json)
  const forced = await call('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, { token: org, body: { force: true } })
  step('forced reclaim back to cloud', forced.json.state === 'active' && forced.json.kind === 'cloud', forced.json)

  // Gatehouse: resolve + audit ingest
  const gw = await call('POST', '/_fake/gateway-tokens', { body: { org_user_id: 'zhangsan', data_class: 'internal' } })
  const noSecret = await call('POST', '/v1/gateway/resolve', { body: { token: gw.json.token } })
  step('resolve without service secret → 401', noSecret.status === 401)
  const ctx = await call('POST', '/v1/gateway/resolve', { token: 'fake-gw-secret', body: { token: gw.json.token, request_meta: { model: 'deepseek-chat' } } })
  step('resolve returns GatewayContext', ctx.status === 200 && ctx.json.tenant === 'org_fake' && ctx.json.user === 'zhangsan', ctx.json)
  step('resolve defaults the department', ctx.json.department === 'default', ctx.json)
  const gwFin = await call('POST', '/_fake/gateway-tokens', { body: { org_user_id: 'zhangsan', department: 'finance' } })
  const bot = await call('POST', '/v1/access/bot-gateway-token', { token: org, body: {} })
  const botCtx = await call('POST', '/v1/gateway/resolve', { token: 'fake-gw-secret', body: { token: bot.json.gateway_token } })
  step('bot gateway token → internal context without a workspace', bot.status === 200 && botCtx.status === 200 && botCtx.json.data_class === 'internal' && !botCtx.json.workspace_id, { bot: bot.json, ctx: botCtx.json })
  const ctxFin = await call('POST', '/v1/gateway/resolve', { token: 'fake-gw-secret', body: { token: gwFin.json.token } })
  step('resolve returns the department given with the token', ctxFin.status === 200 && ctxFin.json.department === 'finance', ctxFin.json)
  const rec = { id: 'aud_gw_1', origin: 'gateway', actor: 'zhangsan', action: 'model.call', resource: 'route:external-strong', ts: new Date().toISOString(), result: 'ok', gateway: { target: 'external', redaction_mode: 'mask', redaction_counts: { phone: 1 } } }
  const a1 = await call('POST', '/v1/gateway/audit', { token: 'fake-gw-secret', body: { records: [rec] } })
  const a2 = await call('POST', '/v1/gateway/audit', { token: 'fake-gw-secret', body: { records: [rec] } })
  step('audit ingest is idempotent', a1.json.accepted === 1 && a2.json.accepted === 0, [a1.json, a2.json])
  const audit = await call('GET', '/_fake/audit')
  const actions = new Set(audit.json.map((r: any) => r.action))
  step('audit has device, sync, task, reclaim and gateway records', ['device.register', 'device.approve', 'sync.commit', 'task.create', 'lease.reclaim', 'model.call'].every(a => actions.has(a)), [...actions])

  // SSE: policy change reaches the device stream
  const ac = new AbortController()
  const sse = await fetch(`${base}/v1/access/stream`, { headers: { authorization: `Bearer ${org}` }, signal: ac.signal })
  const reader = sse.body!.getReader()
  await call('PUT', '/_fake/policy', { body: { devices: { require_admin_approval: true, max_devices_per_user: 2 } } })
  let seen = ''
  const deadline = Date.now() + 2000
  while (!seen.includes('event: policy.updated') && Date.now() < deadline) {
    const { value, done } = await reader.read(); if (done) break
    seen += new TextDecoder().decode(value)
  }
  ac.abort()
  step('policy.updated pushed on the device stream', seen.includes('event: policy.updated'), seen.slice(-300))

  // local tasks (1.3.0): launch card → accept → input → updates
  await call('POST', '/_fake/local-tasks', { body: { org_user_id: 'zhangsan', task_id: 'asg_1', title: '整理周报', prompt: '{"ticket_id":"tkt_1"}' } })
  const noWs = await call('POST', '/v1/bot/local-tasks/asg_1/answer', { token: org, body: { accepted: true } })
  const acc = await call('POST', '/v1/bot/local-tasks/asg_1/answer', { token: org, body: { accepted: true, workspace_id: 'ws_report' } })
  const fed = await call('POST', '/_fake/local-tasks/asg_1/input', { body: { text: '加上下周计划' } })
  const upd = await call('POST', '/v1/bot/local-tasks/asg_1/updates', { token: org, body: { event: { id: 'ev_1', kind: 'report', text: '写好了', final: true } } })
  const lts = await call('GET', '/_fake/local-tasks')
  step('local task: accept needs a workspace, input reaches the device, a final report ends it',
    noWs.status === 400 && acc.status === 200 && fed.json.delivered === true && upd.json.accepted === 1 && lts.json[0].state === 'ended' && lts.json[0].updates[0].text === '写好了', lts.json)

  // C8 slice: revoke → wipe
  await call('POST', `/_fake/devices/${device}/revoke`)
  const revoked = await call('GET', '/v1/access/policy', { token: org })
  step('revoked device → 401 revoked + wipe', revoked.status === 401 && revoked.json.error === 'revoked' && revoked.json.wipe === true, revoked.json)
} catch (err) {
  failures++; console.error(err)
} finally {
  await fake.close()
}
console.log(failures ? `\n${failures} failures` : '\nall smoke steps passed')
process.exit(failures ? 1 : 0)
