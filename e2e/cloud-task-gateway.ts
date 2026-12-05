#!/usr/bin/env node
// Cloud sandbox task gateway.token resolution through Cloister /v1/gateway/resolve:
// a cloud task's gateway.token (signed by the orchestrator with task_id != dr_*) resolves to the owning member
// (user/on_behalf_of), instance_id=task_id, workspace_id, and current workspace data_class (so confidential tasks
// never route to external models). executors.local.enabled=false does not block cloud tasks; cancellation,
// completion, or member departure revokes resolution (401), and tokens with TTL > 1h or wrong scope are rejected.
//
// Needs root, containerd, Go and DATABASE_URL (like e2e/c5.ts and e2e/cloud-bot-gateway.ts).
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, conforms, resetClock, sha, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'

const env = await startCloud('cloud-task-gateway')
const { access, sync, secretsRoot, svc, waitEvent } = env
const until = async <T>(fn: () => Promise<T> | T, ms: number): Promise<T | undefined> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v }
  return undefined
}
const resolve = (token: string) => call('POST', `${access}/v1/gateway/resolve`, { token: env.gatewaySecret, body: { token, request_meta: { model: 'deepseek-chat' } } })
const setPolicy = (rules: any) => call('PUT', `${access}/v1/admin/policy/layers/edition/default`, { token: env.adminToken, body: { rules } })

async function launchTask(member: { token: string; device: string; user: string }, ws: string, dataClass: 'internal' | 'confidential') {
  const reg = await call('PUT', `${sync}/v1/sync/workspaces/${ws}`, { token: member.token, body: { name: ws, data_class: dataClass } })
  const wsRes = encodeURIComponent(`workspace:${ws}`)
  const lease = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: member.token, body: { holder: { kind: 'device', id: member.device } } })
  const body = Buffer.from('# task\n')
  await call('PUT', `${sync}/v1/sync/blobs/${sha(body)}`, { token: member.token, raw: body })
  await call('POST', `${sync}/v1/sync/workspaces/${ws}/revisions`, {
    token: member.token,
    body: { lease_token: lease.json.lease_token, parent: 0, entries: [{ path: 'notes.md', sha256: sha(body), size: body.length }] },
  })
  const taskId = `task_gw_${randomBytes(3).toString('hex')}`
  const handoff = await call('POST', `${sync}/v1/leases/${wsRes}/transfer`, {
    token: member.token,
    body: { lease_token: lease.json.lease_token, to: { kind: 'task', id: taskId } },
  })
  const beforeDirs = new Set(existsSync(secretsRoot) ? readdirSync(secretsRoot) : [])
  const taskSpec = {
    task_id: taskId, ticket_id: `tkt_${taskId}`, org_id: 'org_e2e', org_user_id: member.user, workspace_id: ws, lease_token: handoff.json.lease_token,
    executor: { kind: 'cloud', tier: 'standard' }, profile: 'worker', dsh_version: '0.2.1-e2e',
    workspace_source: { kind: 'sync', workspace_id: ws, revision: 1 },
    prompt: 'cloud task gateway check, then wait', mandate_ref: { mandate_id: `mdt_${taskId}`, policy_version: 1, strength: 'explicit' },
    env_policy: 'strip_secrets', tokens: { gateway_key_ref: `gw:${taskId}`, business_tokens: [] },
    limits: { wall_clock_s: 600 }, data_class: dataClass, created_at: new Date().toISOString(),
  }
  const launched = await svc('POST', '/internal/v1/tasks', { spec: taskSpec, return_to: { kind: 'device', id: member.device } })
  const waiting = await waitEvent(taskId, 'waiting', 90000)
  const token = await until(() => {
    if (!existsSync(secretsRoot)) return ''
    for (const dir of readdirSync(secretsRoot)) {
      if (beforeDirs.has(dir)) continue
      try { const v = readFileSync(join(secretsRoot, dir, 'gateway.token'), 'utf8').trim(); if (v) return v } catch {}
    }
    return ''
  }, 20000)
  return { reg, taskId, launched, waiting, token }
}

try {
  resetClock()
  const A = await env.enroll('zhangsan', '张三的笔记本')
  const ws = 'ws_cloud_gw'
  const run1 = await launchTask({ ...A, user: 'zhangsan' }, ws, 'internal')
  step('cloud sandbox task launches and writes gateway.token',
    run1.launched.status === 201 && !!run1.waiting.e && !!run1.token,
    { status: run1.launched.status, taskId: run1.taskId, hasToken: !!run1.token })

  const ctx = await resolve(run1.token ?? '')
  const expMs = ctx.json?.expires_at ? Date.parse(ctx.json.expires_at) : 0
  step('Cloister resolves cloud task gateway.token (200) to member, instance_id=task_id, workspace_id, data_class=internal, exp<=1h',
    ctx.status === 200 && conforms('gateway-context', ctx.json) &&
    ctx.json.user === 'zhangsan' && ctx.json.on_behalf_of === 'zhangsan' &&
    ctx.json.instance_id === run1.taskId && ctx.json.workspace_id === ws &&
    ctx.json.data_class === 'internal' && expMs > Date.now() && expMs <= Date.now() + 3660_000,
    [ctx.status, ctx.json])

  // Policy: executors.local.enabled=false must NOT block cloud tasks, while device tokens get 403.
  const pol = await call('GET', `${access}/v1/access/policy`, { token: A.token })
  const baseRules = pol.json.rules
  const devBot = await call('POST', `${access}/v1/access/bot-gateway-token`, { token: A.token })
  await setPolicy({ ...baseRules, executors: { ...baseRules.executors, local: { ...baseRules.executors?.local, enabled: false } } })
  const cloudOff = await resolve(run1.token ?? '')
  const devOff = await resolve(devBot.json?.gateway_token ?? '')
  step('executors.local.enabled=false: device token → 403, cloud task token still resolves (200)',
    devOff.status === 403 && cloudOff.status === 200 && cloudOff.json.instance_id === run1.taskId,
    [devOff.status, cloudOff.status, cloudOff.json])

  // Confidential workspace class: raising workspace to confidential restricts allowed_groups to local-only.
  await setPolicy({
    ...baseRules,
    models: {
      ...(baseRules.models ?? {}),
      allowed_groups: ['local-default', 'cloud-external'],
      data_class_routing: { ...(baseRules.models?.data_class_routing ?? {}), confidential: ['local-*'] },
    },
  })
  const raised = await call('PUT', `${sync}/v1/sync/workspaces/${ws}`, { token: A.token, body: { name: ws, data_class: 'confidential' } })
  const confCtx = await resolve(run1.token ?? '')
  step('raising workspace data_class to confidential narrows allowed_groups to local-* (no external group)',
    raised.status === 200 && confCtx.status === 200 && confCtx.json.data_class === 'confidential' &&
    Array.isArray(confCtx.json.allowed_groups) && confCtx.json.allowed_groups.includes('local-default') &&
    !confCtx.json.allowed_groups.includes('cloud-external'),
    [raised.status, confCtx.status, confCtx.json])
  await setPolicy(baseRules)

  // Revocation: cancelling the task immediately invalidates its gateway.token (401).
  const cancelled = await svc('POST', `/internal/v1/tasks/${run1.taskId}/cancel`)
  const afterCancel = await resolve(run1.token ?? '')
  step('cancelling the cloud task revokes its gateway.token (401)',
    cancelled.status === 200 && afterCancel.status === 401,
    [cancelled.status, afterCancel.status, afterCancel.json])

  // Revocation: member departure invalidates a running cloud task's gateway.token (401).
  const B = await env.enroll('lisi', '李四的笔记本')
  const run2 = await launchTask({ ...B, user: 'lisi' }, 'ws_cloud_gw_lisi', 'internal')
  const beforeLeave = await resolve(run2.token ?? '')
  const left = await call('POST', `${access}/v1/access/leave`, { token: B.token })
  const afterLeave = await resolve(run2.token ?? '')
  await svc('POST', `/internal/v1/tasks/${run2.taskId}/cancel`)
  step('member leaving the org revokes their running cloud task gateway.token (401)',
    beforeLeave.status === 200 && (left.status === 200 || left.status === 204) && afterLeave.status === 401,
    [beforeLeave.status, left.status, afterLeave.status, afterLeave.json])

  // Tampered token, wrong scope, or unknown task_id -> 401.
  const wrongScope = await resolve(env.bizToken('zhangsan', 'task.launch'))
  const forged = run1.token ? run1.token.slice(0, -4) + (run1.token.endsWith('AAAA') ? 'BBBB' : 'AAAA') : 'x.y.z'
  const tampered = await resolve(forged)
  step('wrong scope or tampered token → 401', wrongScope.status === 401 && tampered.status === 401, [wrongScope.status, tampered.status])
} catch (e) {
  step('scenario ran to completion', false, String((e as Error).stack ?? e))
} finally {
  await env.stop()
}

const failed = writeReport('cloud-task-gateway.md', '云端沙盒任务的 gateway.token 经 Cloister /v1/gateway/resolve 解析',
  '在真实 containerd 沙盒里运行云端任务，读取编排器签发的 gateway.token 并直接交给 /v1/gateway/resolve 验证身份、分级、策略与吊销。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'CLOUD-TASK-GATEWAY FAILED' : 'CLOUD-TASK-GATEWAY passed'} — report: e2e/report/cloud-task-gateway.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
