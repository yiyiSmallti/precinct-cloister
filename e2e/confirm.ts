#!/usr/bin/env node
// Asking the person a yes or no for the engine (daily-tools host interface: host.hello `confirmSources`, a message's
// `settlement: "report"`, and `action.settled`). The engine cannot change its own settings or prompts: it proposes,
// the person is shown the change with a confirm and a reject button, and their click is what applies it. The click
// has to reach the engine from the host and from nowhere else, so this is the host's side of that promise.
//
// How the host can break it, written down before the code:
//   1. it does not tell a member's engine where it can ask, so the engine never proposes; or it tells the org bot's,
//      which must never be able to;
//   2. a click on a device is settled here and the engine never hears of it;
//   3. the same for a click on a WeCom card;
//   4. a message that asked for no report wakes the engine all the same (every "later" a person taps);
//   5. the engine is told twice for one click, or told of a click the host refused (another button of a settled card);
//   6. no engine is attached at that moment: nothing asks for the runner, or the click is forgotten by the time one attaches;
//   7. the engine goes away before it answers and the click is not delivered again;
//   8. the click reaches another member's engine, or another member can click it;
//   9. the member has moved the bot to a device, and the cloud engine, still connected for the moment, is told of a
//      click and applies a change to a bot it no longer runs.
//
// Needs DATABASE_URL only. The engine is a stand-in attached straight to the bot host's daily-host port; the
// orchestrator is a stand-in that records which runner the host asked for. Report: e2e/report/confirm.md.
import pg from 'pg'
import { call, openStream, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const ORG_BOT = 'org:bot'
const env = await startCloud('confirm', {
  bothost: true, sandbox: false, fakeOrch: true, fastPresence: true,
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [3] }]
})
const api = env.bothost!
const { wecom } = env
const streams: ReturnType<typeof openStream>[] = []
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const pub = (method: string, path: string, token: string, body?: unknown) => call(method, api + path, { token, body })
const click = (token: string, messageId: string, actionId: string, kind = actionId) => pub('POST', `/v1/bot/actions/${actionId}`, token, { message_id: messageId, kind })
const clientCh = { source: 'client', thread: 'main', address: {} }
const wecomCh = (u: string) => ({ source: 'wecom', thread: u, address: { touser: u } })
const buttons = [{ id: 'confirm', kind: 'confirm', label: '确认修改' }, { id: 'reject', kind: 'reject', label: '不改' }]
const ask = (id: string, channel: unknown, text: string) => ({ id, channel, kind: 'notice', text, settlement: 'report', actions: buttons })
const engines: Engine[] = []
const engine = () => { const e = new Engine(env.dailyHost, env.serviceToken); engines.push(e); return e }

try {
  resetClock()
  step('access, sync and bothost up (WeCom channel on); the engine and the orchestrator are stand-ins', true)
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const B = await env.enroll('lisi', '李四的笔记本')
  const sL = openStream(env.access, L.token); streams.push(sL)
  await pub('GET', '/v1/bot/instances', L.token)
  await pub('GET', '/v1/bot/instances', B.token)
  await sleep(1200)

  // ---------- (1) who is told where the host can ask ----------
  const eng = engine()
  const h = await eng.hello('zhangsan', 'dr_z_1')
  const org = engine()
  const ho = await org.hello(ORG_BOT, 'dr_org_1')
  step('a member\'s engine is told it can ask on the member\'s own conversations (org, wecom); the org bot\'s engine is told nowhere, so it can never propose a change of its settings',
    h.result?.confirmSources?.join() === 'org,wecom' && !!ho.result && !(ho.result.confirmSources?.length), [h.result, ho.result])
  org.close()

  // ---------- (2) a click on a device ----------
  const s1 = await eng.send(ask('confirm:p1', clientCh, '要这样修改吗？点“确认修改”之前什么都不会变。\neval.mode: "observe" → "auto"'))
  const shown = await sL.waitFor(f => f.type === 'outbox.message' && f.message?.id === 'confirm:p1')
  step('the engine\'s question reaches the member\'s device as a message with its two buttons',
    s1.result?.status === 'sent' && shown?.message.actions?.map((a: any) => a.kind).join() === 'confirm,reject' && shown.message.text.includes('eval.mode'), [s1, shown])
  const triggersBefore = eng.triggers.length
  const c1 = await click(L.token, 'confirm:p1', 'confirm')
  const r1 = await until(() => eng.settled.find(p => p.messageId === 'confirm:p1'), 8000)
  step('the member confirms on the device → the engine is told with action.settled (which message, which button, when), not with a Trigger',
    c1.status === 204 && r1?.actionId === 'confirm' && r1.kind === 'confirm' && !Number.isNaN(Date.parse(r1.at)) && eng.triggers.length === triggersBefore, [c1.status, r1, eng.triggers.length - triggersBefore])

  // ---------- (5) once ----------
  const again = await click(L.token, 'confirm:p1', 'confirm')
  const other = await click(L.token, 'confirm:p1', 'reject')
  await sleep(1200)
  step('the same click again is fine and is not reported again; the other button of a settled message is a conflict and is not reported',
    again.status === 204 && other.status === 409 && eng.settled.filter(p => p.messageId === 'confirm:p1').length === 1, [again.status, other.status, eng.settled])

  // ---------- (4) a message that asked for no report ----------
  await eng.send({ id: 'out_plain', channel: clientCh, kind: 'notice', text: '周报写好了，要现在看吗？', actions: [{ id: 'later', kind: 'later', label: '稍后' }] })
  const plain = await click(L.token, 'out_plain', 'later')
  const plainSettled = await sL.waitFor(f => f.type === 'outbox.settled' && f.settled.message_id === 'out_plain', 8000)
  await sleep(1000)
  step('a message that did not ask is settled as before (devices learn of it) and the engine hears nothing',
    plain.status === 204 && !!plainSettled && !eng.settled.some(p => p.messageId === 'out_plain'), [plain.status, eng.settled])

  // ---------- (3) a click on WeCom ----------
  await eng.send(ask('confirm:p2', wecomCh('zhangsan'), '要这样修改吗？\npaused: false → true'))
  // The device questions above were pushed to WeCom too; this is the one asked there.
  const card = await until(() => wecom.sent.find(s => s.touser === 'zhangsan' && s.msgtype === 'template_card' && JSON.stringify(s.card).includes('paused')), 15000)
  const wc = card ? await wecom.click('zhangsan', card.card.task_id, card.card.button_list[1].key, card.response_code) : undefined
  const r2 = await until(() => eng.settled.find(p => p.messageId === 'confirm:p2'), 8000)
  step('the same question on WeCom is a button card; tapping 不改 there reaches the engine as action.settled with kind reject',
    card?.card.button_list.length === 2 && wc?.status === 200 && r2?.actionId === 'reject' && r2.kind === 'reject', [card?.card, wc?.status, r2])

  // ---------- (9) an engine that no longer runs the bot ----------
  // The member moves the bot to their device. The cloud engine's connection outlives that: stopping its runner is best
  // effort and takes a moment. Who runs the bot is what the instances say, not which engine happens to be attached.
  await eng.send(ask('confirm:p4', clientCh, '要这样修改吗？\neval.timeoutSeconds: 120 → 300'))
  await sL.waitFor(f => f.type === 'outbox.message' && f.message?.id === 'confirm:p4')
  const mine = await pub('POST', '/v1/bot/instances', L.token, { device_id: L.device })
  const moved = await pub('POST', `/v1/bot/instances/${mine.json.instance_id}/activate`, L.token, {})
  const c4 = await click(L.token, 'confirm:p4', 'confirm')
  await sleep(2000)
  step('the bot is on the member\'s device now and the cloud engine is still attached: a click is taken (204) but that engine is not told',
    moved.status === 200 && c4.status === 204 && !eng.settled.some(p => p.messageId === 'confirm:p4'), [moved.status, c4.status, eng.settled.map(p => p.messageId)])
  const back = await pub('POST', '/v1/bot/instances/bi_cloud_zhangsan/activate', L.token, { force: true })
  const r4 = await until(() => eng.settled.find(p => p.messageId === 'confirm:p4'), 15000)
  // The engine stayed attached through the move, so it replayed long ago; coming back still has to end the catch-up, or the
  // cloud would fire none of the member's schedules again and keep asking for a runner.
  const settledUp = await until(async () => !(await db.query("SELECT 1 FROM bot_daily_runners WHERE org_user_id = 'zhangsan' AND catch_up")).rowCount, 5000)
  step('moved back to the cloud, the engine that runs the bot again is told of it, once, and the cloud is caught up again',
    back.status === 200 && r4?.kind === 'confirm' && eng.settled.filter(p => p.messageId === 'confirm:p4').length === 1 && !!settledUp, [back.status, r4, settledUp])

  // ---------- (8) nobody else ----------
  const other2 = engine()
  await other2.hello('lisi', 'dr_l_1')
  await eng.send(ask('confirm:p3', clientCh, '要这样修改吗？\nprompts: scope'))
  await sL.waitFor(f => f.type === 'outbox.message' && f.message?.id === 'confirm:p3')
  const stranger = await click(B.token, 'confirm:p3', 'confirm')
  await sleep(800)
  step('another member cannot click it (404: it is not their message), and nothing was reported to anyone',
    stranger.status === 404 && !eng.settled.some(p => p.messageId === 'confirm:p3') && other2.settled.length === 0, [stranger.status, other2.settled])

  // ---------- (6) no engine attached ----------
  eng.close()
  await until(async () => !(await db.query("SELECT 1 FROM bot_daily_runners WHERE org_user_id = 'zhangsan' AND attached")).rowCount, 10000)
  const asked0 = env.fakeOrch!.dailyAsked.filter(u => u === 'zhangsan').length
  const c3 = await click(L.token, 'confirm:p3', 'confirm')
  const asked = await until(() => env.fakeOrch!.dailyAsked.filter(u => u === 'zhangsan').length > asked0, 15000)
  step('with no engine attached, the click is taken (204) and the host asks the orchestrator for the member\'s runner', c3.status === 204 && !!asked, [c3.status, env.fakeOrch!.dailyAsked])

  // ---------- (7) an engine that goes away before it answers ----------
  const flaky = engine()
  flaky.mute.add('action.settled')
  await flaky.hello('zhangsan', 'dr_z_2')
  const seen = await until(() => flaky.settled.find(p => p.messageId === 'confirm:p3'), 8000)
  flaky.close()
  await until(async () => !(await db.query("SELECT 1 FROM bot_daily_runners WHERE org_user_id = 'zhangsan' AND attached")).rowCount, 10000)
  const eng2 = engine()
  await eng2.hello('zhangsan', 'dr_z_3')
  const r3 = await until(() => eng2.settled.find(p => p.messageId === 'confirm:p3'), 8000)
  await sleep(1200)
  step('the runner that attaches is told of the click; it left before answering, so the next one is told again, once, and that is the end of it; lisi\'s engine saw none of this',
    !!seen && r3?.actionId === 'confirm' && eng2.settled.filter(p => p.messageId === 'confirm:p3').length === 1 && other2.settled.length === 0, [seen, eng2.settled, other2.settled])
  const left = Number((await db.query("SELECT count(*) AS n FROM bot_actions WHERE org_user_id = 'zhangsan' AND report AND NOT acked")).rows[0].n)
  step('nothing is left waiting for the engine', left === 0, left)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const e of engines) e.close()
  for (const s of streams) await s.close().catch(() => {})
  await db.end().catch(() => {})
  await env.stop()
}

const failed = writeReport('confirm.md', '问人一句：要求回报的消息在设备和企微上被点击后回到引擎（宿主接口 confirmSources / settlement / action.settled）',
  '引擎是替身，以成员身份直连 bothost 的 daily 宿主端口；编排器是替身。真实引擎提议改设置、成员点确认后生效的整条链路见 `confirm-engine.ts`。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'confirm FAILED' : 'confirm passed'} — report: e2e/report/confirm.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
