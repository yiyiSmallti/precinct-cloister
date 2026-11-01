#!/usr/bin/env node
// PRD 7 · C4 (cloud daily runner part): with the cloud instance active, a client message starts the user's daily
// runner (a daily-tier sandbox running a stand-in engine that speaks the daily-tools host interface v1 back to the
// bot host through the orchestrator), the reply reaches the devices, reminders fire on time from the host whether
// or not the engine runs, the engine is told to exit when idle, an outbox message left unsent by a crash is resent
// by the next runner, the bot workspace survives between runs, and switching to a device stops the runner without
// losing messages.
//
// Needs root, containerd, Go and DATABASE_URL (like C3/C5). Report: e2e/report/daily.md (+ daily-frames.json).
import { createHmac } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { call, conforms, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'

const IDLE_S = 4
const env = await startCloud('daily', { bothost: true, bothostEnv: { CLOISTER_DAILY_IDLE_S: String(IDLE_S), CLOISTER_SCHEDULE_TICK_MS: '200' } })
const api = env.bothost!
const streams: ReturnType<typeof openStream>[] = []
let framesOut: any[] = []

/** One JSON-RPC exchange on a fresh connection to the bot host's daily-host port. */
function rpc(frames: unknown[]): Promise<any[]> {
  const [host, port] = env.dailyHost.split(':')
  return new Promise(resolve => {
    const s = net.connect(Number(port), host)
    const got: any[] = []; let buf = ''
    const done = () => { s.destroy(); resolve(got) }
    s.on('data', d => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1) }
      if (got.length >= frames.length) done()
    })
    s.on('close', done); s.on('error', done)
    s.on('connect', () => { for (const f of frames) s.write(JSON.stringify(f) + '\n') })
    setTimeout(done, 5000)
  })
}
const hostToken = (user: string, runner: string) => {
  const p = Buffer.from(JSON.stringify({ u: user, r: runner, o: 'org_e2e' })).toString('base64url')
  return `${p}.${createHmac('sha256', env.serviceToken).update(`daily-host/1|${p}`).digest('base64url')}`
}
const hello = (token: string, protocol = 'daily-tools-host/1') => ({ jsonrpc: '2.0', id: 1, method: 'host.hello', params: { protocol, token, engine: { version: 't', schemaVersion: 1 } } })
const runner = async () => (await env.svc('GET', '/internal/v1/daily/zhangsan')).json
const engineState = () => { try { return JSON.parse(readFileSync(join(env.botDir, 'zhangsan', 'workspace', 'engine-state.json'), 'utf8')) } catch { return undefined } }
async function until<T>(fn: () => Promise<T> | T, ms = 20000): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v }
  return undefined
}

try {
  resetClock()
  step('access, sync, orchestrator and bothost up; containerd reachable', true)
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const pub = (method: string, path: string, body?: unknown) => call(method, api + path, { token: L.token, body })
  const sL = openStream(env.access, L.token); streams.push(sL)
  await sleep(800)
  const outbox = (pred: (m: any) => boolean) => sL.frames.filter(f => f.type === 'outbox.message' && pred(f.message))
  const waitOut = (pred: (m: any) => boolean, ms = 30000) => sL.waitFor(f => f.type === 'outbox.message' && pred(f.message), ms)
  const say = (id: string, text: string) => pub('POST', '/v1/bot/messages', { client_msg_id: id, text })

  // ---------- host endpoint guards ----------
  const early = await rpc([{ jsonrpc: '2.0', id: 7, method: 'schedule.set', params: {} }])
  const proto = await rpc([hello(hostToken('zhangsan', 'dr_x'), 'daily-tools-host/2')])
  const badTok = await rpc([hello(hostToken('zhangsan', 'dr_x').slice(0, -4) + 'AAAA')])
  step('daily host: methods before hello → -32013, another major protocol → -32011 (with supported), a bad token → -32012',
    early[0]?.error?.code === -32013 && proto[0]?.error?.code === -32011 && proto[0].error.data?.supported?.includes('daily-tools-host/1') && badTok[0]?.error?.code === -32012, [early, proto, badTok])

  // ---------- wake, deliver, reply ----------
  const inst = await pub('GET', '/v1/bot/instances')
  step('the cloud instance is active', inst.json?.[0]?.kind === 'cloud' && inst.json[0].state === 'active', inst.json)
  const m1 = await say('cm_1', '你好')
  const r1 = await waitOut(m => m.text === '收到：你好')
  const st1 = await runner()
  step('a client message starts the daily runner; the engine replies through channel.send to the device', m1.status === 202 && !!r1 && conforms('outbox-message', r1.message) && st1?.state === 'running' && /^dr_/.test(st1.runner_id), [m1.json, st1])
  await say('cm_1', '你好')
  await sleep(1500)
  step('a repeated client message is not delivered twice', outbox(m => m.text === '收到：你好').length === 1, outbox(() => true).map(m => m.message.text))
  const dup = await rpc([hello(hostToken('zhangsan', 'dr_other'))])
  step('a second engine for the same user → -32010 already_attached', dup[0]?.error?.code === -32010, dup)
  const s0 = engineState()
  step('the engine runs in the bot workspace (/workspace) with no token besides its host token; host says org mode with schedules and trusts org/wecom/schedule',
    s0?.env?.cwd === '/workspace' && s0.env.hasTokenEnv === false && s0.hello?.mode === 'org' && s0.hello.capabilities?.includes('schedule') && s0.hello.host?.name === 'cloister-bothost' &&
    ['org', 'wecom', 'schedule'].every(x => s0.hello.trustedSources?.includes(x)), s0)
  step('client messages reach the engine as source org (original kept in meta.cloisterSource), none refused; replies go back on the client channel',
    !s0?.refused?.length && r1?.message?.channel?.source === 'client' && !('cloisterSource' in (r1?.message?.channel?.address ?? {})), { refused: s0?.refused, channel: r1?.message?.channel })

  // ---------- reminders ----------
  await say('cm_2', '提醒我2秒后喝水')
  const ack = await waitOut(m => m.text === '好的，2 秒后提醒你喝水')
  const fired = await waitOut(m => m.text === '提醒：喝水' && m.kind === 'notice', 15000)
  step('a reminder the engine set fires from the host on time, as a notice on the device', !!ack && !!fired && conforms('outbox-message', fired.message) && fired.message.id.startsWith('out_sched_'),
    [ack?.message, fired?.message])
  const ackd = await until(() => engineState()?.fired?.length === 1)
  step('the engine hears schedule.fired and drops the one-shot schedule', !!ackd && engineState()?.schedules?.length === 0, engineState())

  // ---------- idle exit; reminders without an engine ----------
  await say('cm_3', '提醒我8秒后开会')
  await waitOut(m => m.text === '好的，8 秒后提醒你开会')
  const stopped = await until(async () => (await runner())?.state === 'stopped', 15000)
  step(`after ${IDLE_S} s without traffic the host sends engine.idle and the runner goes away`, !!stopped, await runner())
  const meeting = await waitOut(m => m.text === '提醒：开会', 20000)
  const whileStopped = (await runner())?.state
  step('a reminder still fires while no engine runs', !!meeting && whileStopped === 'stopped' && engineState()?.fired?.length === 1, [meeting?.message, whileStopped])
  await sleep(1000)
  step('each reminder fired once', outbox(m => m.text === '提醒：开会').length === 1 && outbox(m => m.text === '提醒：喝水').length === 1, outbox(m => m.kind === 'notice').map(m => m.message.text))

  // ---------- crash, resend, workspace kept ----------
  await say('cm_4', '崩溃')
  const crashed = await until(async () => engineState()?.outbox?.some((o: any) => o.text === '崩溃前的回复' && o.status === 'pending') && (await runner())?.state === 'stopped', 20000)
  step('the engine stores a reply and dies before sending it (runner gone, reply not delivered)', !!crashed && outbox(m => m.text === '崩溃前的回复').length === 0, engineState()?.outbox)
  const replayed = await until(() => engineState()?.fired?.length === 2)
  step('the restarted engine heard the missed schedule.fired after its handshake', !!replayed, engineState()?.fired)
  await say('cm_5', '在吗')
  const resent = await waitOut(m => m.text === '崩溃前的回复')
  const r5 = await waitOut(m => m.text === '收到：在吗')
  const s5 = engineState()
  step('the next runner resends the unsent reply, then answers; the bot workspace kept every earlier trigger',
    !!resent && !!r5 && s5?.runs >= 3 && s5.seen.length === 5 && outbox(m => m.text === '崩溃前的回复').length === 1, { runs: s5?.runs, seen: s5?.seen })

  // ---------- switch to the device and back ----------
  const reg = await pub('POST', '/v1/bot/instances', { device_id: L.device })
  const toDevice = await pub('POST', `/v1/bot/instances/${reg.json.instance_id}/activate`, {})
  const gone = await until(async () => (await runner())?.state === 'stopped', 20000)
  step('switching to the device stops the cloud runner', toDevice.status === 200 && toDevice.json.state === 'active' && !!gone, [toDevice.json, await runner()])
  await say('cm_6', '帮我看看日程')
  const turn = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.triggers.some((t: any) => t.text === '帮我看看日程'))
  await sleep(1000)
  step('with the device active, messages go to it as bot.turn and no runner starts', !!turn && (await runner())?.state === 'stopped', [turn?.turn, await runner()])
  const toCloud = await pub('POST', '/v1/bot/instances/bi_cloud_zhangsan/activate', {})
  const r6 = await waitOut(m => m.text === '收到：帮我看看日程')
  step('switching back to the cloud hands the unanswered message to a new runner, none lost', toCloud.status === 200 && !!r6, [toCloud.json, r6?.message])
  framesOut = sL.frames
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const s of streams) await s.close()
  await env.stop()
}

writeFileSync(join(reportDir, 'daily-frames.json'), JSON.stringify(framesOut, null, 2))
const failed = writeReport('daily.md', 'C4（云端 daily 回合进程）唤醒、交付、定时提醒、空闲退出、Outbox 补发、切换',
  '工件：`daily-frames.json`（设备事件流上收到的帧）。引擎为替身（`e2e/sandbox/daily-engine.js`），按 daily-tools 宿主接口 v1 与 bot 宿主通信。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-6000)}`)
console.log(`\n${failed ? 'DAILY FAILED' : 'DAILY passed'} — report: e2e/report/daily.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
