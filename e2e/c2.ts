#!/usr/bin/env node
// PRD 7 · C2 (Cloister side): org workspaces registered by the device, a device-scoped gateway_token for running an
// org workspace locally, and the gateway policy gatehouse-cloister calls (/v1/gateway/resolve and /v1/gateway/audit).
// The device side (Alcove plugin: encrypted local cache, launch hook, wipe) is tested in precinct-dovetail.
//
// Needs DATABASE_URL only (no containers). Report: e2e/report/c2.md.
import { randomBytes } from 'node:crypto'
import { call, conforms, resetClock, startCloud, step, writeReport } from './cloud-env.ts'

const env = await startCloud('c2', { sandbox: false })
const { access, sync, adminToken } = env
let audit: any[] = []
try {
  resetClock()
  step('access and sync up', true)
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const B = await env.enroll('lisi', '李四的笔记本')
  const gw = (path: string, body: unknown, secret = env.gatewaySecret) => call('POST', access + path, { token: secret, body })

  // ---------- org workspace registry ----------
  const reg = await call('PUT', `${sync}/v1/sync/workspaces/ws_report`, { token: L.token, body: { name: '季度报告', data_class: 'internal' } })
  step('device registers an org workspace → 201 org_workspace', reg.status === 201 && conforms('api#/$defs/org_workspace', reg.json) && reg.json.latest_revision === 0 && reg.json.data_class === 'internal', reg.json)
  const up = await call('PUT', `${sync}/v1/sync/workspaces/ws_report`, { token: L.token, body: { name: '季度报告（财务）', data_class: 'confidential' } })
  step('renaming and raising data_class → 200', up.status === 200 && up.json.name === '季度报告（财务）' && up.json.data_class === 'confidential', up.json)
  const down = await call('PUT', `${sync}/v1/sync/workspaces/ws_report`, { token: L.token, body: { name: 'x', data_class: 'public' } })
  step('lowering data_class → 403', down.status === 403 && down.json.error === 'forbidden', down.json)
  const bad = await call('PUT', `${sync}/v1/sync/workspaces/ws_bad`, { token: L.token, body: { name: '', data_class: 'secret' } })
  step('invalid workspace meta → 400', bad.status === 400, bad.json)
  const list = await call('GET', `${sync}/v1/sync/workspaces`, { token: L.token })
  const listB = await call('GET', `${sync}/v1/sync/workspaces`, { token: B.token })
  step("listing shows the user's own workspaces only", list.status === 200 && list.json.length === 1 && list.json.every((w: any) => conforms('api#/$defs/org_workspace', w)) && listB.json.length === 0, [list.json, listB.json])

  // ---------- gateway_token ----------
  const none = await call('POST', `${access}/v1/access/gateway-token`, { token: L.token, body: { workspace_id: 'ws_unknown' } })
  step('gateway_token for an unregistered workspace → 404', none.status === 404, none.json)
  const other = await call('POST', `${access}/v1/access/gateway-token`, { token: B.token, body: { workspace_id: 'ws_report' } })
  step("gateway_token for someone else's workspace → 404", other.status === 404, other.json)
  const g = await call('POST', `${access}/v1/access/gateway-token`, { token: L.token, body: { workspace_id: 'ws_report' } })
  const ttl = (new Date(g.json?.expires_at).getTime() - Date.now()) / 1000
  step('gateway_token issued (1h, workspace data_class, gateway url)', g.status === 200 && conforms('api#/$defs/gateway_token_grant', g.json) && g.json.data_class === 'confidential' && g.json.gateway_url === env.gatewayUrl && ttl > 3500 && ttl <= 3600, g.json)

  // ---------- gateway policy (what gatehouse-cloister calls) ----------
  const noSecret = await call('POST', `${access}/v1/gateway/resolve`, { body: { token: g.json.gateway_token } })
  const wrongSecret = await gw('/v1/gateway/resolve', { token: g.json.gateway_token }, 'x'.repeat(48))
  step('resolve without the gateway secret → 401', noSecret.status === 401 && wrongSecret.status === 401, [noSecret.json, wrongSecret.json])
  const ctx = await gw('/v1/gateway/resolve', { token: g.json.gateway_token, request_meta: { model: 'deepseek-chat' } })
  step('resolve → GatewayContext for the user, device and workspace', ctx.status === 200 && conforms('gateway-context', ctx.json) && ctx.json.tenant === 'org_e2e' && ctx.json.user === 'zhangsan' && ctx.json.instance_id === L.device && ctx.json.workspace_id === 'ws_report' && ctx.json.data_class === 'confidential' && Array.isArray(ctx.json.allowed_groups), ctx.json)
  step('confidential workspace: allowed groups narrowed by data_class_routing', ctx.json.allowed_groups.length > 0 && ctx.json.allowed_groups.every((g: string) => g.startsWith('local-')), ctx.json.allowed_groups)
  await call('PUT', `${sync}/v1/sync/workspaces/ws_notes`, { token: L.token, body: { name: '内部笔记', data_class: 'internal' } })
  const gi = await call('POST', `${access}/v1/access/gateway-token`, { token: L.token, body: { workspace_id: 'ws_notes' } })
  const ci = await gw('/v1/gateway/resolve', { token: gi.json?.gateway_token })
  step('internal workspace keeps the external groups', ci.status === 200 && ci.json.allowed_groups.some((g: string) => !g.startsWith('local-')), ci.json?.allowed_groups)
  await call('PUT', `${sync}/v1/sync/workspaces/ws_notes`, { token: L.token, body: { name: '内部笔记', data_class: 'confidential' } })
  const ci2 = await gw('/v1/gateway/resolve', { token: gi.json?.gateway_token })
  step('raising the class applies to tokens already issued', ci2.json?.data_class === 'confidential' && ci2.json.allowed_groups.every((g: string) => g.startsWith('local-')), ci2.json)
  const race = await Promise.all(['confidential', 'public'].map(dc => call('PUT', `${sync}/v1/sync/workspaces/ws_race`, { token: L.token, body: { name: 'race', data_class: dc } })))
  const raced = (await call('GET', `${sync}/v1/sync/workspaces`, { token: L.token })).json.find((w: any) => w.workspace_id === 'ws_race')
  const codes = race.map(r => r.status).sort().join()
  step('concurrent first registrations never lower the class', raced?.data_class === 'confidential' && (codes === '201,403' || codes === '200,201'), [codes, raced])
  const unknown = await gw('/v1/gateway/resolve', { token: 'gwt_' + randomBytes(16).toString('hex') })
  step('unknown gateway_token → 401', unknown.status === 401, unknown.json)

  const rec = {
    id: `aud_gw_${randomBytes(6).toString('hex')}`, origin: 'gateway', actor: 'zhangsan', on_behalf_of: 'zhangsan', action: 'model.call', resource: 'route:default/deepseek-chat',
    workspace_id: 'ws_report', data_class: 'confidential', instance_id: L.device, policy_version: ctx.json.policy_version, ts: new Date().toISOString(), result: 'ok',
    gateway: { route_group: 'default', model: 'deepseek-chat', target: 'external', redaction_mode: 'mask', redaction_counts: { phone: 2 }, tokens_in: 120, tokens_out: 80 }
  }
  const a1 = await gw('/v1/gateway/audit', { records: [rec] })
  const a2 = await gw('/v1/gateway/audit', { records: [rec] })
  step('gateway audit ingest is idempotent on id', a1.status === 200 && a1.json.accepted === 1 && a2.json.accepted === 0, [a1.json, a2.json])
  const aud = await call('GET', `${access}/v1/admin/audit?limit=200`, { token: adminToken })
  audit = aud.json ?? []
  step('gateway records show on the admin audit (redacted counts only)', audit.filter(r => r.id === rec.id).length === 1 && audit.find(r => r.id === rec.id).gateway.redaction_counts.phone === 2, audit.slice(0, 3))
  step('workspace registration is audited', ['workspace.register', 'workspace.reclassify'].every(a => audit.some(r => r.action === a && r.resource === 'workspace:ws_report')), audit.map(r => r.action))

  // ---------- policy turns local execution off ----------
  const pol = await call('GET', `${access}/v1/access/policy`, { token: L.token })
  const off = { ...pol.json.rules, executors: { ...pol.json.rules.executors, local: { ...pol.json.rules.executors?.local, enabled: false } } }
  const put = await call('PUT', `${access}/v1/admin/policy/layers/edition/default`, { token: adminToken, body: { rules: off } })
  const stale = await gw('/v1/gateway/resolve', { token: g.json.gateway_token })
  step('policy without local execution → an issued token no longer resolves (403)', stale.status === 403, stale.json)
  const denied = await call('POST', `${access}/v1/access/gateway-token`, { token: L.token, body: { workspace_id: 'ws_report' } })
  const deniedAud = (await call('GET', `${access}/v1/admin/audit?actor=zhangsan`, { token: adminToken })).json
  step('policy without local execution → gateway_token 403, denial audited', put.status === 200 && denied.status === 403 && deniedAud.some((r: any) => r.action === 'gateway.token' && r.result === 'denied'), [put.json, denied.json])
  const restore = await call('PUT', `${access}/v1/admin/policy/layers/edition/default`, { token: adminToken, body: { rules: pol.json.rules } })
  const ctx2 = await gw('/v1/gateway/resolve', { token: g.json.gateway_token })
  step('resolve carries the current policy version', restore.status === 200 && ctx2.status === 200 && ctx2.json.policy_version === restore.json.policy_version, [restore.json, ctx2.json])

  // ---------- revoked device ----------
  const rev = await call('POST', `${access}/v1/admin/devices/${L.device}/revoke`, { token: adminToken })
  const after = await gw('/v1/gateway/resolve', { token: g.json.gateway_token })
  step("after the device is revoked its gateway_token no longer resolves → 401", rev.status === 200 && after.status === 401, after.json)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await env.stop()
}
const failed = writeReport('c2.md', 'C2 · 组织工作区登记与网关策略（Cloister 侧）', `## 审计（节选）\n\n\`\`\`json\n${JSON.stringify(audit.slice(0, 10), null, 2)}\n\`\`\``)
process.exit(failed ? 1 : 0)
