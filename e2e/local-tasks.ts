#!/usr/bin/env node
// Local tasks (API 1.3.0, architecture "云端 bot 发起的本地任务"): a stand-in daily engine attached to the bot host
// asks for a local task (task.launch); the user's devices get a confirmation card (local_task launch), the first
// answer wins and the other devices close the card; task.input and task.stop reach only the accepting device; the
// worker's events come back as task.update, replayed after the engine reconnects; requests nobody answers expire;
// with no device online the host does not offer local tasks and a launch is refused at once.
// In the cloud (API 1.7.0): the device dispatches the work as a cloud task for the launch's ticket_id and answers with
// its id; what the task reported before and after the answer reaches the engine as task.update, a final report ends
// it, a stop cancels it, and a task cannot stand for another ticket or for two cards. The orchestrator is the stand-in.
//
// Needs DATABASE_URL only (no containers). Report: e2e/report/local-tasks.md (+ local-tasks-frames.json).
import { createHmac } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { call, conforms, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'

const ANSWER_S = 3
const env = await startCloud('local-tasks', { bothost: true, sandbox: false, fakeOrch: true, fastPresence: true, bothostEnv: { CLOISTER_LOCAL_TASK_ANSWER_S: String(ANSWER_S) } })
const api = env.bothost!
const streams: ReturnType<typeof openStream>[] = []
let framesOut: Record<string, any[]> = {}

const hostToken = (user: string, runner: string) => {
  const p = Buffer.from(JSON.stringify({ u: user, r: runner, o: 'org_e2e' })).toString('base64url')
  return `${p}.${createHmac('sha256', env.serviceToken).update(`daily-host/1|${p}`).digest('base64url')}`
}

/** A stand-in engine: one connection, answers the host's requests ({ok:true}) and records them. */
class Engine {
  sock: net.Socket
  got: any[] = []
  private buf = ''
  private next = 1
  private waiting = new Map<number, (f: any) => void>()
  constructor(port: number, host: string) {
    this.sock = net.connect(port, host)
    this.sock.on('data', d => {
      this.buf += d
      let i
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const f = JSON.parse(this.buf.slice(0, i)); this.buf = this.buf.slice(i + 1)
        if (f.method) {
          this.got.push(f)
          this.sock.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result: f.method === 'source.deliver' ? { accepted: true, duplicate: false } : { ok: true } }) + '\n')
        } else this.waiting.get(f.id)?.(f)
      }
    })
    this.sock.on('error', () => {})
  }
  request(method: string, params: unknown, ms = 30000): Promise<any> {
    const id = this.next++
    return new Promise(resolve => {
      const t = setTimeout(() => { this.waiting.delete(id); resolve({ timeout: true }) }, ms)
      this.waiting.set(id, f => { clearTimeout(t); this.waiting.delete(id); resolve(f) })
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  hello(user: string, runner: string) { return this.request('host.hello', { protocol: 'daily-tools-host/1', token: hostToken(user, runner), engine: { version: 't', schemaVersion: 1 } }) }
  updates(taskId: string) { return this.got.filter(f => f.method === 'task.update' && f.params.taskId === taskId).map(f => f.params) }
  close() { this.sock.destroy() }
}
const connect = () => { const [h, p] = env.dailyHost.split(':'); return new Engine(Number(p), h) }
async function until<T>(fn: () => Promise<T> | T, ms = 15000): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v }
  return undefined
}
const launchParams = (n: number) => ({ taskId: `asg_${n}`, ticketId: `tkt_${n}`, assignmentId: `asg_${n}`, prompt: JSON.stringify({ ticket_id: `tkt_${n}`, title: `任务 ${n}` }), title: `任务 ${n}` })

try {
  resetClock()
  step('access, sync and bothost up', true)
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const D = await env.enroll('zhangsan', '张三的台式机')
  const pub = (method: string, path: string, token: string, body?: unknown) => call(method, api + path, { token, body })
  const sL = openStream(env.access, L.token); streams.push(sL)
  const sD = openStream(env.access, D.token); streams.push(sD)
  const inst = await pub('GET', '/v1/bot/instances', L.token)
  await sleep(1200)
  const lt = (s: typeof sL, pred: (e: any) => boolean, ms?: number) => s.waitFor(f => f.type === 'local_task' && pred(f.local_task), ms)
  const answer = (task: string, token: string, body: unknown) => pub('POST', `/v1/bot/local-tasks/${task}/answer`, token, body)
  const update = (task: string, token: string, event: unknown) => pub('POST', `/v1/bot/local-tasks/${task}/updates`, token, { event })

  // ---------- hello ----------
  let eng = connect()
  const h = await eng.hello('zhangsan', 'dr_1')
  step('the cloud instance is active; with a device online the host offers task.local (and schedule) in host.hello', inst.json?.[0]?.kind === 'cloud' && inst.json[0].state === 'active' && !!h.result?.capabilities?.includes('task.local') && h.result.capabilities.includes('schedule'), h.result)

  // ---------- accept ----------
  const l1 = eng.request('task.launch', launchParams(1), 20000)
  const cardL = await lt(sL, e => e.task_id === 'asg_1' && e.op === 'launch')
  const cardD = await lt(sD, e => e.task_id === 'asg_1' && e.op === 'launch')
  step('task.launch becomes a local_task launch card on every device of the user, with title, prompt and expires_at',
    !!cardL && !!cardD && cardL.local_task.title === '任务 1' && !!cardL.local_task.prompt && !!cardL.local_task.expires_at && conforms('api#/$defs/server_event', cardL), cardL)
  const send = await eng.request('channel.send', { message: { id: 'out_lt_1', channel: { source: 'client', thread: 'main', address: {} }, text: '我在等你确认', kind: 'notice', at: new Date().toISOString() } }, 5000)
  step('while a launch waits for the user, the engine\'s other requests are answered (channel.send)', send.result?.status === 'sent', send)
  const noWs = await answer('asg_1', L.token, { accepted: true })
  const accL = await answer('asg_1', L.token, { accepted: true, workspace_id: 'ws_local_1' })
  const r1 = await l1
  const settledD = await lt(sD, e => e.task_id === 'asg_1' && e.op === 'settled')
  step('accepting needs a workspace (400); the laptop accepts, the engine gets {accepted: true}, the other device closes its card (settled accepted)',
    noWs.status === 400 && accL.status === 200 && r1.result?.accepted === true && settledD?.local_task.state === 'accepted' && settledD.local_task.device_id === L.device, [noWs.json, r1, settledD])
  const lateD = await answer('asg_1', D.token, { accepted: true, workspace_id: 'ws_x' })
  const againL = await answer('asg_1', L.token, { accepted: true, workspace_id: 'ws_local_1' })
  step('a later answer from another device is refused (409); the same device repeating its answer is fine', lateD.status === 409 && againL.status === 200, [lateD.json, againL.status])
  const again = await eng.request('task.launch', launchParams(1), 5000)
  step('a repeated task.launch (same taskId, e.g. after a reconnect) returns the same answer without a new card',
    again.result?.accepted === true && sL.frames.filter(f => f.type === 'local_task' && f.local_task.task_id === 'asg_1' && f.local_task.op === 'launch').length === 1, again)

  // ---------- input ----------
  const in1 = await eng.request('task.input', { taskId: 'asg_1', inputId: 'trg_follow_1', text: '顺便把附件也看一下' })
  const gotIn = await lt(sL, e => e.task_id === 'asg_1' && e.op === 'input')
  await sleep(500)
  step('task.input goes only to the accepting device (delivered: true)', in1.result?.delivered === true && gotIn?.local_task.text === '顺便把附件也看一下' && gotIn.local_task.input_id === 'trg_follow_1' &&
    !sD.frames.some(f => f.type === 'local_task' && f.local_task.op === 'input'), [in1, gotIn])
  const in404 = await eng.request('task.input', { taskId: 'asg_none', inputId: 'i', text: 'x' })
  step('task.input for a task no device runs → delivered: false', in404.result?.delivered === false, in404)

  // ---------- updates ----------
  const u1 = await update('asg_1', L.token, { id: 'ev_1', kind: 'started', sessionRef: 'sess_1' })
  const u2 = await update('asg_1', L.token, { id: 'ev_2', kind: 'report', text: '看了一半', final: false })
  const u2b = await update('asg_1', L.token, { id: 'ev_2', kind: 'report', text: '看了一半', final: false })
  const uD = await update('asg_1', D.token, { id: 'ev_x', kind: 'started' })
  const got2 = await until(() => eng.updates('asg_1').length >= 2 ? eng.updates('asg_1') : undefined)
  step('worker events from the accepting device reach the engine as task.update {taskId, ticketId, event}, in order, once per event id; another device may not report (403)',
    u1.status === 200 && u2.status === 200 && u2b.json?.accepted === 0 && uD.status === 403 &&
    got2?.map(u => u.event.id).join(',') === 'ev_1,ev_2' && got2[0].ticketId === 'tkt_1' && got2[0].event.sessionRef === 'sess_1', [got2, uD.json])

  // ---------- replay after reconnect ----------
  eng.close()
  await sleep(500)
  await update('asg_1', L.token, { id: 'ev_3', kind: 'report', text: '做完了', final: true, state: 'ready' })
  eng = connect()
  await eng.hello('zhangsan', 'dr_2')
  const replay = await until(() => eng.updates('asg_1').find(u => u.event.id === 'ev_3'))
  await sleep(500)
  step('an event that arrived while no engine was attached is replayed after the next hello (and earlier acknowledged ones are not)',
    !!replay && replay.event.text === '做完了' && eng.updates('asg_1').length === 1, eng.updates('asg_1'))
  const afterFinal = await eng.request('task.input', { taskId: 'asg_1', inputId: 'i2', text: '还在吗' })
  step('a final report ends the task: later input is not delivered', afterFinal.result?.delivered === false, afterFinal)

  // ---------- decline ----------
  const l2 = eng.request('task.launch', launchParams(2), 20000)
  await lt(sD, e => e.task_id === 'asg_2' && e.op === 'launch')
  const dec = await answer('asg_2', D.token, { accepted: false, reason: '这台机器上没有那个仓库' })
  const r2 = await l2
  const settledL = await lt(sL, e => e.task_id === 'asg_2' && e.op === 'settled')
  step('a device declines: the engine gets {accepted: false, reason} with the user\'s reason, other devices close the card (settled declined)',
    dec.status === 200 && r2.result?.accepted === false && r2.result.reason.includes('没有那个仓库') && settledL?.local_task.state === 'declined', [r2, settledL])

  // ---------- expiry ----------
  const t0 = Date.now()
  const r3 = await eng.request('task.launch', launchParams(3), 20000)
  const exp = await lt(sL, e => e.task_id === 'asg_3' && e.op === 'settled')
  const lateAns = await answer('asg_3', L.token, { accepted: true, workspace_id: 'ws_local_1' })
  step(`nobody answers in ${ANSWER_S}s: the engine gets {accepted: false}, the cards close (settled expired), a late answer → 409`,
    r3.result?.accepted === false && Date.now() - t0 >= ANSWER_S * 1000 && exp?.local_task.state === 'expired' && lateAns.status === 409, [r3, exp, lateAns.json])

  // ---------- stop before answering / while running ----------
  const l4 = eng.request('task.launch', launchParams(4), 20000)
  await lt(sL, e => e.task_id === 'asg_4' && e.op === 'launch')
  const stop4 = await eng.request('task.stop', { taskId: 'asg_4', reason: '用户撤回了请求' })
  const r4 = await l4
  const stopCards = await lt(sD, e => e.task_id === 'asg_4' && e.op === 'stop')
  step('task.stop before anyone answered: every device drops the card (stop), the waiting launch returns {accepted: false}',
    stop4.result?.ok === true && r4.result?.accepted === false && !!stopCards, [r4, stopCards])
  const l5 = eng.request('task.launch', launchParams(5), 20000)
  await lt(sD, e => e.task_id === 'asg_5' && e.op === 'launch')
  await answer('asg_5', D.token, { accepted: true, workspace_id: 'ws_desk' })
  const r5 = await l5
  const stop5 = await eng.request('task.stop', { taskId: 'asg_5', reason: '不需要了' })
  const stopD = await lt(sD, e => e.task_id === 'asg_5' && e.op === 'stop')
  await sleep(500)
  const ended = await update('asg_5', D.token, { id: 'ev_5_end', kind: 'ended', reason: '不需要了' })
  const endUpd = await until(() => eng.updates('asg_5').find(u => u.event.kind === 'ended'))
  step('task.stop of a running task goes only to the device running it; its ended event still reaches the engine',
    r5.result?.accepted === true && stop5.result?.ok === true && stopD?.local_task.reason === '不需要了' &&
    !sL.frames.some(f => f.type === 'local_task' && f.local_task.task_id === 'asg_5' && f.local_task.op === 'stop') && ended.status === 200 && !!endUpd, [stopD, endUpd])

  const audit = await call('GET', `${env.access}/v1/admin/audit?action=bot.local_task_accept`, { token: env.adminToken })
  const recs = audit.json?.records ?? audit.json ?? []
  step('answers are audited (bot.local_task_accept / decline)', Array.isArray(recs) && recs.some((r: any) => r.resource === 'local_task:asg_1'), recs)

  // ---------- in the cloud (1.7.0) ----------
  const orch = env.fakeOrch!
  const l7 = eng.request('task.launch', launchParams(7), 20000)
  const card7 = await lt(sL, e => e.task_id === 'asg_7' && e.op === 'launch')
  step('the launch card carries the engine\'s ticket_id (1.7.0)', card7?.local_task.ticket_id === 'tkt_7' && conforms('api#/$defs/server_event', card7), card7)
  // The laptop dispatches for the ticket on its org workspace; the task reports before the answer links it.
  const cloud7 = await orch.addTask('zhangsan', 'ws_org_7', 'tkt_7')
  await orch.emit(cloud7, { type: 'progress', summary: '读了季度数据' })
  const other = await orch.addTask('zhangsan', 'ws_org_7', 'tkt_other')
  const wrongTicket = await answer('asg_7', L.token, { accepted: true, workspace_id: 'ws_org_7', cloud_task_id: other })
  const wrongWs = await answer('asg_7', L.token, { accepted: true, workspace_id: 'ws_org_x', cloud_task_id: cloud7 })
  const declineCloud = await answer('asg_7', L.token, { accepted: false, cloud_task_id: cloud7 })
  const acc7 = await answer('asg_7', L.token, { accepted: true, workspace_id: 'ws_org_7', cloud_task_id: cloud7 })
  const r7 = await l7
  step('a cloud task dispatched for another ticket or on another workspace is refused (400), as is a decline that names one; the matching task is accepted and the engine gets {accepted: true}',
    wrongTicket.status === 400 && wrongWs.status === 400 && declineCloud.status === 400 && acc7.status === 200 && r7.result?.accepted === true, [wrongTicket.json, wrongWs.json, declineCloud.json, acc7.json, r7])
  const back7 = await until(() => eng.updates('asg_7').length >= 2 ? eng.updates('asg_7') : undefined)
  step('what the cloud task reported before the answer reaches the engine: started, then a progress report (ids <task>:<seq>)',
    back7?.map(u => `${u.event.kind}:${u.event.state ?? ''}`).join(',') === 'started:,report:progress' && back7[0].ticketId === 'tkt_7' && back7[0].event.id === `${cloud7}:1` && back7[1].event.text === '读了季度数据', back7)
  await orch.emit(cloud7, { type: 'waiting', summary: '等你看一眼草稿' })
  await orch.emit(cloud7, { type: 'approval_request', summary: 'needs approval', approval: { approval_id: 'apr_7', action: '发给财务组' } })
  await orch.emit(cloud7, { type: 'paused', summary: 'snapshot taken' })
  const later7 = await until(() => eng.updates('asg_7').length >= 5 ? eng.updates('asg_7').slice(2) : undefined)
  step('later events follow as they come: waiting → a waiting report, an approval request → a blocker whose question names the card, paused → waiting',
    later7?.map(u => u.event.state).join(',') === 'waiting,blocked,waiting' && /发给财务组/.test(later7[1].event.question ?? '') && /任务卡片/.test(later7[1].event.question) && /已暂停/.test(later7[2].event.text), later7)
  const devUpd = await update('asg_7', L.token, { id: 'ev_7_x', kind: 'report', text: 'x', final: false })
  const in7 = await eng.request('task.input', { taskId: 'asg_7', inputId: 'i7', text: '批准' })
  step('the device does not report for a task that runs in the cloud (403); free-text input is not delivered to it', devUpd.status === 403 && in7.result?.delivered === false, [devUpd.json, in7])
  await orch.finish(cloud7)
  const fin7 = await until(() => eng.updates('asg_7').find(u => u.event.final))
  const in7b = await eng.request('task.input', { taskId: 'asg_7', inputId: 'i7b', text: '还在吗' })
  step('finished → a final ready report; the local task has ended', fin7?.event.state === 'ready' && in7b.result?.delivered === false, fin7)
  // A new Assignment of the same ticket: the old task cannot stand for it; a new one can, and a stop cancels it.
  const l8 = eng.request('task.launch', { ...launchParams(8), ticketId: 'tkt_7' }, 20000)
  await lt(sL, e => e.task_id === 'asg_8' && e.op === 'launch')
  const reuse = await answer('asg_8', L.token, { accepted: true, workspace_id: 'ws_org_7', cloud_task_id: cloud7 })
  const cloud8 = await orch.addTask('zhangsan', 'ws_org_7', 'tkt_7')
  const acc8 = await answer('asg_8', L.token, { accepted: true, workspace_id: 'ws_org_7', cloud_task_id: cloud8 })
  await l8
  const stop8 = await eng.request('task.stop', { taskId: 'asg_8', reason: '不需要了' })
  const gone8 = await until(() => orch.cancelled.includes(cloud8))
  await sleep(300)
  step('a cloud task already standing for a card cannot stand for another (409); task.stop of a card in the cloud cancels its task and sends no stop to the device',
    reuse.status === 409 && acc8.status === 200 && stop8.result?.ok === true && !!gone8 && !sL.frames.some(f => f.type === 'local_task' && f.local_task.task_id === 'asg_8' && f.local_task.op === 'stop'), [reuse.json, orch.cancelled])

  // ---------- no device online ----------
  eng.close()
  framesOut = { laptop: [...sL.frames], desktop: [...sD.frames] }
  await sL.close(); await sD.close(); streams.length = 0
  await sleep(3500)
  eng = connect()
  const h2 = await eng.hello('zhangsan', 'dr_3')
  const r6 = await eng.request('task.launch', launchParams(6), 5000)
  step('with no device online the host does not offer task.local, and a launch is refused at once ({accepted: false})',
    !!h2.result && !h2.result.capabilities.includes('task.local') && r6.result?.accepted === false && /不在线/.test(r6.result.reason), [h2.result, r6])
  eng.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const s of streams) await s.close()
  await env.stop()
}

writeFileSync(join(reportDir, 'local-tasks-frames.json'), JSON.stringify(framesOut, null, 2))
const failed = writeReport('local-tasks.md', '本机任务（API 1.3.0、1.7.0）：确认卡、先到先得、追问与停止、进展回放、过期、离线、改派云端',
  '工件：`local-tasks-frames.json`（两台设备事件流上收到的帧）。引擎是本场景里的替身，直连 bothost 的 daily 宿主端口。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'LOCAL TASKS FAILED' : 'LOCAL TASKS passed'} — report: e2e/report/local-tasks.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
