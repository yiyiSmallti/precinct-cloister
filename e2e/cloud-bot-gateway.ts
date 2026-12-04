#!/usr/bin/env node
// ADR 0008 F2: the member's cloud daily runner (the cloud BotInstance) reaches Gatehouse with the gateway.token the
// orchestrator writes into its sandbox, and Cloister resolves it: policy executors.local.enabled=false only stops
// device-bound tokens, a revoked or unapproved device still gets 401, and the context names the cloud instance and
// the member it acts for (audit on_behalf_of / instance_id).
//
// Needs root, containerd, Go and DATABASE_URL (like e2e/daily.ts). Report: e2e/report/cloud-bot-gateway.md.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, openStream, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'

const env = await startCloud('cloud-bot-gateway', { bothost: true, bothostEnv: { CLOISTER_DAILY_IDLE_S: '120' } })
const streams: ReturnType<typeof openStream>[] = []
const until = async <T>(fn: () => Promise<T> | T, ms: number): Promise<T | undefined> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v }
  return undefined
}
const resolve = (token: string) => call('POST', `${env.access}/v1/gateway/resolve`, { token: env.gatewaySecret, body: { token, request_meta: { model: 'deepseek-chat' } } })
const setLocal = async (enabled: boolean, rules: any) => call('PUT', `${env.access}/v1/admin/policy/layers/edition/default`,
  { token: env.adminToken, body: { rules: { ...rules, executors: { ...rules.executors, local: { ...rules.executors?.local, enabled } } } } })

try {
  resetClock()
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const s = openStream(env.access, L.token); streams.push(s)
  await sleep(800)
  const inst = await call('GET', `${env.bothost}/v1/bot/instances`, { token: L.token })
  const cloud = (inst.json ?? []).find((i: any) => i.kind === 'cloud')
  step('the member has a cloud BotInstance', !!cloud, inst.json)
  await call('POST', `${env.bothost}/v1/bot/messages`, { token: L.token, body: { client_msg_id: 'cm_1', text: '你好' } })
  const runner = await until(async () => { const r = (await env.svc('GET', '/internal/v1/daily/zhangsan')).json; return r?.state === 'running' && r.runner_id ? r : undefined }, 60000)
  const file = runner ? join(env.secretsRoot, runner.runner_id, 'gateway.token') : ''
  const token = await until(() => { try { return readFileSync(file, 'utf8').trim() } catch { return '' } }, 20000)
  step('the cloud daily runner starts and its sandbox has a gateway.token', !!token, runner)

  const ctx = await resolve(token ?? '')
  step('Cloister resolves the cloud runner\'s gateway.token (200), as the cloud BotInstance acting for the member, class internal, no workspace',
    ctx.status === 200 && ctx.json.user === 'zhangsan' && ctx.json.on_behalf_of === 'zhangsan' && ctx.json.instance_id === cloud?.instance_id &&
    ctx.json.data_class === 'internal' && !ctx.json.workspace_id, [ctx.status, ctx.json])

  const devBot = await call('POST', `${env.access}/v1/access/bot-gateway-token`, { token: L.token })
  const pol = await call('GET', `${env.access}/v1/access/policy`, { token: L.token })
  const off = await setLocal(false, pol.json.rules)
  const cloudOff = await resolve(token ?? '')
  const devOff = await resolve(devBot.json?.gateway_token ?? '')
  step('executors.local.enabled=false: the device bot token is refused (403), the cloud runner token still resolves (200)',
    off.status === 200 && devBot.status === 200 && devOff.status === 403 && cloudOff.status === 200 && cloudOff.json.instance_id === cloud?.instance_id,
    [off.status, devOff.status, devOff.json, cloudOff.status, cloudOff.json])
  await setLocal(true, pol.json.rules)

  const forged = token ? token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA') : 'x.y.z'
  const launch = await resolve(env.bizToken('zhangsan', 'task.launch'))
  const tampered = await resolve(forged)
  step('a tampered token or one signed for another scope → 401', tampered.status === 401 && launch.status === 401, [tampered.json, launch.json])

  const rev = await call('POST', `${env.access}/v1/admin/devices/${L.device}/revoke`, { token: env.adminToken })
  const devRev = await resolve(devBot.json?.gateway_token ?? '')
  step('after the device is revoked its bot token → 401', rev.status === 200 && devRev.status === 401, [rev.status, devRev.json])
} catch (e) {
  step('scenario ran to completion', false, String((e as Error).stack ?? e))
} finally {
  for (const s of streams) await s.close()
  await env.stop()
}

const failed = writeReport('cloud-bot-gateway.md', "ADR 0008 F2 · 云端 daily 回合进程的 gateway_token 经 Cloister 解析",
  '云端 daily 回合进程（真实编排器沙盒，替身引擎 `e2e/sandbox/daily-engine.js`）的 `gateway.token` 直接交给 `/v1/gateway/resolve`，与 gatehouse-cloister 的调用相同。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'CLOUD-BOT-GATEWAY FAILED' : 'CLOUD-BOT-GATEWAY passed'} — report: e2e/report/cloud-bot-gateway.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
