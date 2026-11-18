#!/usr/bin/env node
// WeCom channel of the bot host (PRD 3.6, F8; architecture 5.6): the app callback (URL verification, signature,
// decryption), a member's direct message as a Trigger in the same Thread as their client messages, replies and
// pushes to WeCom in order, button cards and their numbered-text fallback settled without the engine, push hours,
// retries and the adapter's circuit breaker, people who may not talk to the bot, and the one-tap switch back to the
// cloud from WeCom while the active device is offline.
//
// Needs DATABASE_URL only (no containers): the engine is a stand-in attached to the bot host's daily-host port.
// Report: e2e/report/wecom.md (+ wecom-sent.json: everything the app sent to WeCom).
//
// CLOISTER_E2E_WECOM=aibot runs the same scenario with the channel as a smart bot on its long connection (no callback
// URL): the steps about the callback envelope become steps about the connection; a dropped connection is dialed again.
// Report: e2e/report/wecom-aibot.md (+ wecom-aibot-sent.json).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { call, conforms, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const env = await startCloud('wecom', {
  bothost: true, sandbox: false, fastPresence: true,
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [3] }, { userid: 'wangwu', name: '王五', department: [3] }],
  bothostEnv: { WECOM_RETRY_BASE_S: '1', WECOM_BREAKER_THRESHOLD: '3', WECOM_BREAKER_OPEN_S: '4', WECOM_HELD_RECHECK_S: '1', WECOM_INBOUND_PER_MIN: '6' }
})
const api = env.bothost!
const { wecom } = env
const streams: ReturnType<typeof openStream>[] = []
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()

const pub = (method: string, path: string, token: string, body?: unknown) => call(method, api + path, { token, body })
const admin = (method: string, path: string, body?: unknown) => call(method, env.access + path, { token: env.adminToken, body })
const aibot = wecom.transport === 'aibot'
const reportName = aibot ? 'wecom-aibot' : 'wecom'
/** WeCom has the member's message: the app answered the callback "success", or the frame went out on the long connection. */
const delivered = (r: { status: number; text: string }) => r.status === 200 && r.text === (aibot ? 'delivered' : 'success')
const sentTo = (u: string) => wecom.sent.filter(s => s.touser === u)
const waitSent = (u: string, pred: (s: (typeof wecom.sent)[number]) => boolean, ms = 15000) => until(() => sentTo(u).find(pred), ms)
const audit = async (action: string) => ((await admin('GET', `/v1/admin/audit?action=${action}`)).json ?? []) as any[]
async function setRules(change: (r: any) => void) {
  const layer = (await admin('GET', '/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  const rules = structuredClone(layer.rules); change(rules)
  const r = await admin('PUT', `/v1/admin/policy/layers/edition/${layer.target}`, { rules })
  await sleep(3500) // the channel caches a user's rules for three seconds
  return r
}
const wecomCh = (u: string) => ({ source: 'wecom', thread: u, address: { touser: u } })
const clientCh = { source: 'client', thread: 'main', address: {} }

try {
  resetClock()
  step('access, sync and bothost up (WeCom channel on)', true)
  // Pushes are not bound to the hours of the default policy while the scenario runs.
  await setRules(r => { delete r.daily_bot.proactive_push_hours })
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const B = await env.enroll('lisi', '李四的笔记本')
  let sL = openStream(env.access, L.token); streams.push(sL)
  await pub('GET', '/v1/bot/instances', L.token)
  await sleep(1200)
  const eng = new Engine(env.dailyHost, env.serviceToken)
  const h = await eng.hello('zhangsan', 'dr_1')
  step('a stand-in engine attaches for zhangsan (cloud instance active)', !!h.result?.trustedSources?.includes('wecom'), h)

  if (!aibot) {
    // ---------- callback envelope ----------
    const v = await wecom.verifyUrl()
    step('URL verification: the app answers the decrypted echostr', v.status === 200 && v.ok, v)
    const bad = await wecom.say('zhangsan', '伪造的消息', { tamper: 'signature' })
    await sleep(500)
    step('a callback with a wrong signature → 401, nothing reaches the engine', bad.status === 401 && eng.triggers.length === 0, [bad, eng.triggers])
  } else {
    // ---------- long connection ----------
    const subs = wecom.aibot.subscriptions
    const route = await call('GET', `${api}/v1/wecom/callback`)
    step('智能机器人：bot 宿主主动连上长连接，用 BotID 和 Secret 订阅成功；它不开回调地址（/v1/wecom/callback 是 404）',
      subs.length >= 1 && subs.every(x => x.ok) && wecom.aibot.connected() && route.status === 404, { subs, route: route.status })
  }

  // ---------- direct message ----------
  const said = await wecom.say('zhangsan', '明天上午十点提醒我交周报', { msgId: '7300000000000000101' })
  const t1 = await eng.waitTrigger(t => t.text === '明天上午十点提醒我交周报')
  step('a member\'s direct message → 200 "success"; the engine gets a wecom Trigger (direct, human) that conforms to the contract',
    delivered(said) && !!t1 && t1.source === 'wecom' && t1.human === true && t1.addressed === 'direct' && t1.actor.id === 'zhangsan' && t1.actor.name === '张三' &&
    t1.meta.msg_id === '7300000000000000101' && conforms('trigger', t1), t1)
  step('it sits in the same Thread as the member\'s client messages (primary thread main) and is answered on WeCom (channel wecom, touser)',
    t1?.threads[0].id === 'main' && t1.threads[0].source === 'org' && t1.threads[1].source === 'wecom' && t1.threads[1].id === 'zhangsan' &&
    t1.channel.source === 'wecom' && t1.channel.address.touser === 'zhangsan', t1?.threads)
  const cm = await pub('POST', '/v1/bot/messages', L.token, { client_msg_id: 'cm_1', text: '我在客户端' })
  const tc = await eng.waitTrigger(t => t.text === '我在客户端')
  step('a client message of the same member is in that same primary Thread', cm.status === 202 && tc?.threads[0].source === t1?.threads[0].source && tc?.threads[0].id === t1?.threads[0].id, tc?.threads)
  await wecom.say('zhangsan', '明天上午十点提醒我交周报', { msgId: '7300000000000000101' })
  await sleep(700)
  step('WeCom repeating the callback (same MsgId) does not make a second Trigger', eng.triggers.filter(t => t.text === '明天上午十点提醒我交周报').length === 1, eng.triggers.length)

  // ---------- replies and pushes ----------
  const r1 = await eng.send({ id: 'out_w1', channel: wecomCh('zhangsan'), kind: 'reply', text: '好的，明天 10:00 提醒你交周报。' })
  const s1 = await waitSent('zhangsan', s => s.text === '好的，明天 10:00 提醒你交周报。')
  const d1 = await sL.waitFor(f => f.type === 'outbox.message' && f.message.id === 'out_w1')
  step('the engine\'s reply on the wecom channel goes to the member on WeCom as text, and to their devices as outbox.message', r1.result?.status === 'sent' && s1?.msgtype === 'text' && !!d1, [r1, s1])
  await eng.send({ id: 'out_c1', channel: clientCh, kind: 'reply', text: '这是客户端里的回复' })
  await eng.send({ id: 'out_c2', channel: clientCh, kind: 'notice', text: '周报还没交，今天截止' })
  const s2 = await waitSent('zhangsan', s => s.text === '周报还没交，今天截止')
  await sleep(500)
  step('on the client channel a reply stays in the client; a notice (attention) is also pushed to WeCom',
    !!s2 && !sentTo('zhangsan').some(s => s.text === '这是客户端里的回复') && sL.frames.some(f => f.type === 'outbox.message' && f.message.id === 'out_c1'), sentTo('zhangsan').map(s => s.text))
  await eng.send({ id: 'out_r_on', channel: clientCh, kind: 'reply', purpose: 'result', text: '任务完成：报价单已生成（设备在线）' })
  await sleep(800)
  step('a result is not pushed to WeCom while one of the member\'s devices is online', !sentTo('zhangsan').some(s => s.text?.includes('设备在线')), sentTo('zhangsan').map(s => s.text))
  await eng.send({ id: 'out_link', channel: wecomCh('zhangsan'), kind: 'reply', text: '审批详情要在客户端里看。', actions: [{ id: 'open', kind: 'deeplink', label: '打开审批', url: 'alcove://task/tsk_1/approval' }] })
  const sLink = await waitSent('zhangsan', s => !!s.text?.includes('审批详情'))
  step('a deeplink action is written out as a link line', sLink?.msgtype === 'text' && sLink.text!.includes('打开审批：alcove://task/tsk_1/approval'), sLink)

  // ---------- push hours ----------
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' }).format(Date.now()))
  const pad = (n: number) => String(n % 24).padStart(2, '0')
  await setRules(r => { r.daily_bot.proactive_push_hours = `${pad(hour + 2)}:00-${pad(hour + 3)}:00` })
  await eng.send({ id: 'out_night', channel: clientCh, kind: 'notice', text: '夜里的提醒' })
  await eng.send({ id: 'out_w_after', channel: wecomCh('zhangsan'), kind: 'reply', text: '夜里的回复照常发出' })
  const afterHeld = await waitSent('zhangsan', s => s.text === '夜里的回复照常发出')
  const nightClient = await sL.waitFor(f => f.type === 'outbox.message' && f.message.id === 'out_night')
  step('outside the policy\'s push hours a push waits (the client still gets the message); a reply in the WeCom conversation is not held up by it',
    !!afterHeld && !!nightClient && !sentTo('zhangsan').some(s => s.text === '夜里的提醒'), sentTo('zhangsan').map(s => s.text))
  await setRules(r => { delete r.daily_bot.proactive_push_hours })
  const nightSent = await waitSent('zhangsan', s => s.text === '夜里的提醒', 8000)
  step('once the hours allow it, the waiting push goes out', !!nightSent, sentTo('zhangsan').map(s => s.text))

  // ---------- button card ----------
  const card = {
    id: 'out_card1', channel: wecomCh('zhangsan'), kind: 'reply', ticketId: 'tkt_card1', text: '要把周报同时发给财务群吗？\n发出后不能撤回。',
    actions: [{ id: 'act_yes', kind: 'confirm', label: '发给财务群' }, { id: 'act_no', kind: 'reject', label: '不用' }, { id: 'act_later', kind: 'later', label: '稍后' }]
  }
  await eng.send(card)
  const sc = await waitSent('zhangsan', s => s.msgtype === 'template_card')
  step('a message with confirm / reject / later goes out as a button card (title, text, one button per action)',
    sc?.card.card_type === 'button_interaction' && sc.card.main_title.title === '要把周报同时发给财务群吗？' && sc.card.button_list.length === 3 && sc.card.button_list[0].text === '发给财务群' && !!sc.response_code, sc?.card)
  const before = eng.triggers.length
  const clk = await wecom.click('zhangsan', sc!.card.task_id, sc!.card.button_list[0].key, sc!.response_code)
  const upd = await until(() => wecom.cardUpdates.find(u => u.response_code === sc!.response_code))
  const settledEv = await sL.waitFor(f => f.type === 'outbox.settled' && f.settled.message_id === 'out_card1')
  const follow = await eng.waitTrigger(t => t.meta?.action?.messageId === 'out_card1')
  const a1 = await audit('bot.action_confirm')
  step('clicking 发给财务群 settles it in the host: audited (via wecom), the card\'s buttons are replaced by the choice, devices get outbox.settled',
    clk.status === 200 && upd?.label === '发给财务群' && upd.userids[0] === 'zhangsan' && settledEv?.settled.action_id === 'act_yes' && conforms('api#/$defs/server_event', settledEv) &&
    a1.some(r => r.resource === 'message:out_card1/act_yes' && r.reason === 'via wecom' && r.actor === 'zhangsan'), [upd, settledEv, a1])
  step('the ticket-bound message gets its follow-up Trigger (meta.action) on the wecom channel; nothing else woke the engine',
    follow?.source === 'wecom' && follow.meta.action.actionId === 'act_yes' && follow.text === '发给财务群' && eng.triggers.length === before + 1, follow)
  await wecom.click('zhangsan', sc!.card.task_id, sc!.card.button_list[1].key, sc!.response_code)
  await wecom.click('zhangsan', sc!.card.task_id, sc!.card.button_list[0].key, sc!.response_code)
  await sleep(700)
  const viaClient = await pub('POST', '/v1/bot/actions/act_no', L.token, { message_id: 'out_card1', kind: 'reject' })
  step('another button afterwards changes nothing (settled once; the client gets 409 for it too), the same button again is fine',
    (await audit('bot.action_reject')).length === 0 && (await audit('bot.action_confirm')).length === 1 && viaClient.status === 409 &&
    wecom.cardUpdates.some(u => u.label === '这条已经处理过了'), wecom.cardUpdates)

  // ---------- a link beside the buttons; a click that beats the send's answer ----------
  wecom.delaySends(1500)
  await eng.send({ id: 'out_card_link', channel: wecomCh('zhangsan'), kind: 'reply', text: '报价单要发给客户吗？', actions: [
    { id: 'send_it', kind: 'confirm', label: '发送' }, { id: 'see', kind: 'deeplink', label: '先看报价单', url: 'alcove://task/tsk_quote' }] })
  const cl = await waitSent('zhangsan', s => s.msgtype === 'template_card' && s.card.main_title.title.includes('报价单'))
  step('a card keeps the message\'s deeplink: the link line is in the card text next to the buttons', !!cl && cl.card.sub_title_text.includes('先看报价单：alcove://task/tsk_quote') && cl.card.button_list.length === 1, cl?.card)
  await wecom.click('zhangsan', cl!.card.task_id, cl!.card.button_list[0].key, cl!.response_code)
  // Over the long connection the click is a frame the host handles after it arrives (the callback answered after
  // handling): it must be settled within a second, while the send (answered after 1.5 s) is still on its way.
  const early = !!(await until(async () => (await audit('bot.action_confirm')).some(r => r.resource === 'message:out_card_link/send_it') || undefined, 1000))
  step('a click that arrives before WeCom has answered the send (the card is already on the member\'s screen) is settled, not lost', early, await audit('bot.action_confirm'))
  // While that send is still in flight, the next message of the same member must wait for it.
  await eng.send({ id: 'out_behind', channel: wecomCh('zhangsan'), kind: 'reply', text: '排在它后面的消息' })
  await sleep(600)
  const notYet = !sentTo('zhangsan').some(s => s.text === '排在它后面的消息')
  const inflight = (await db.query("SELECT state FROM bot_wecom_out WHERE message_id = 'out_card_link'")).rows[0]
  wecom.delaySends(0)
  const behind = await waitSent('zhangsan', s => s.text === '排在它后面的消息')
  step('a message queued while an earlier one of the same member is still on its way waits for it, and goes out after it',
    notYet && inflight?.state === 'sending' && !!behind && behind.at >= cl!.at, { notYet, inflight })

  // ---------- numbered text when cards are not available ----------
  wecom.setCards(false)
  await eng.send({ id: 'out_card2', channel: wecomCh('zhangsan'), kind: 'reply', text: '周五的团建你参加吗？', actions: [{ id: 'go', kind: 'confirm', label: '参加' }, { id: 'nogo', kind: 'reject', label: '不参加' }] })
  const sn = await waitSent('zhangsan', s => s.msgtype === 'text' && !!s.text?.includes('周五的团建'))
  step('without card support the same message degrades to numbered text', !!sn && sn.text!.includes('1. 参加') && sn.text!.includes('2. 不参加') && sn.text!.includes('回复数字选择'), sn)
  const n0 = eng.triggers.length
  await wecom.say('zhangsan', '2')
  const ack = await waitSent('zhangsan', s => s.text === '已选择：不参加')
  await sleep(500)
  step('answering 2 settles 不参加 in the host (audited), is acknowledged on WeCom, and does not reach the engine',
    !!ack && (await audit('bot.action_reject')).some(r => r.resource === 'message:out_card2/nogo') && eng.triggers.length === n0, [ack, eng.triggers.length - n0])
  await wecom.say('zhangsan', '2')
  const plain2 = await eng.waitTrigger(t => t.text === '2')
  step('with no numbered question open, a bare number is an ordinary message for the engine', !!plain2, eng.triggers.map(t => t.text))
  await eng.send({ id: 'out_num_old', channel: wecomCh('zhangsan'), kind: 'reply', text: '把上周的报销单提交给财务吗？', actions: [{ id: 'submit', kind: 'confirm', label: '提交' }, { id: 'hold', kind: 'reject', label: '先不提交' }] })
  await waitSent('zhangsan', s => !!s.text?.includes('报销单'))
  await sleep(50)
  await eng.send({ id: 'out_num_new', channel: wecomCh('zhangsan'), kind: 'reply', text: '明天的例会改到下午三点，可以吗？', actions: [{ id: 'ok', kind: 'confirm', label: '可以' }, { id: 'no', kind: 'reject', label: '不行' }] })
  await waitSent('zhangsan', s => !!s.text?.includes('例会'))
  const n1 = eng.triggers.length
  await wecom.say('zhangsan', '1', { msgId: '7300000000000000301' })
  await waitSent('zhangsan', s => s.text === '已选择：可以')
  await wecom.say('zhangsan', '1', { msgId: '7300000000000000301' })
  await wecom.say('zhangsan', '1', { msgId: '7300000000000000301' })
  await sleep(1000)
  const settledNum = (await db.query("SELECT message_id, action_id FROM bot_actions WHERE org_user_id = 'zhangsan' AND message_id IN ('out_num_old', 'out_num_new')")).rows
  step('with two numbered questions open, 1 answers the newer one; WeCom repeating that callback (same MsgId) does not answer the older one, and does not reach the engine',
    settledNum.length === 1 && settledNum[0].message_id === 'out_num_new' && settledNum[0].action_id === 'ok' && eng.triggers.length === n1 &&
    sentTo('zhangsan').filter(s => s.text === '已选择：可以').length === 1 && !sentTo('zhangsan').some(s => s.text === '已选择：提交'), settledNum)
  await wecom.say('zhangsan', '2', { msgId: '7300000000000000302' })
  const older = await waitSent('zhangsan', s => s.text === '已选择：先不提交')
  step('a new message with a number then answers the question that is still open', !!older && (await audit('bot.action_reject')).some(r => r.resource === 'message:out_num_old/hold'), older)
  // Cards are off at WeCom (40008) and the text send is slow: the member sees the numbered text and answers before
  // the app knows the send went through.
  wecom.delaySends(1500)
  await eng.send({ id: 'out_fb', channel: wecomCh('zhangsan'), kind: 'reply', text: '要把这版发给客户吗？', actions: [{ id: 'yes_fb', kind: 'confirm', label: '发' }, { id: 'no_fb', kind: 'reject', label: '不发' }] })
  const fb = await waitSent('zhangsan', s => !!s.text?.includes('要把这版发给客户吗'))
  const nFb = eng.triggers.length
  await wecom.say('zhangsan', '1')
  const fbAck = await waitSent('zhangsan', s => s.text === '已选择：发')
  wecom.delaySends(0)
  step('卡片退化成编号文本时，发送还在途中的那条数字回复也能落账（不会被当成普通消息发给引擎）',
    fb?.msgtype === 'text' && !!fbAck && (await audit('bot.action_confirm')).some(r => r.resource === 'message:out_fb/yes_fb') && eng.triggers.length === nFb, [fb?.text, fbAck])

  const many = Array.from({ length: 12 }, (_, i) => ({ id: `pick_${i + 1}`, kind: i === 11 ? 'reject' : 'confirm', label: `第 ${i + 1} 个时段` }))
  await eng.send({ id: 'out_many', channel: wecomCh('zhangsan'), kind: 'reply', text: '会议定在哪个时段？', actions: many })
  const sm = await waitSent('zhangsan', s => !!s.text?.includes('会议定在哪个时段'))
  await wecom.say('zhangsan', '10')
  const pick = await waitSent('zhangsan', s => s.text === '已选择：第 10 个时段')
  step('a question with more than nine choices is numbered past 9, and a two-digit answer picks that choice',
    !!sm && sm.text!.includes('10. 第 10 个时段') && !!pick && (await audit('bot.action_confirm')).some(r => r.resource === 'message:out_many/pick_10'), sm?.text?.slice(-60))

  await eng.send({ id: 'out_cs_old', channel: wecomCh('zhangsan'), kind: 'reply', text: '周报抄送给部门经理吗？', actions: [{ id: 'cc', kind: 'confirm', label: '抄送' }, { id: 'nocc', kind: 'reject', label: '不抄送' }] })
  await waitSent('zhangsan', s => !!s.text?.includes('部门经理'))
  await sleep(50)
  await eng.send({ id: 'out_cs_new', channel: wecomCh('zhangsan'), kind: 'reply', text: '下周一的日程要我先排上吗？', actions: [{ id: 'plan', kind: 'confirm', label: '排上' }, { id: 'noplan', kind: 'reject', label: '先不排' }] })
  await waitSent('zhangsan', s => !!s.text?.includes('下周一的日程'))
  const inClient = await pub('POST', '/v1/bot/actions/noplan', L.token, { message_id: 'out_cs_new', kind: 'reject' })
  await wecom.say('zhangsan', '1')
  const ccAck = await waitSent('zhangsan', s => s.text === '已选择：抄送')
  step('a numbered question answered in Alcove is no longer the open one: the next number on WeCom answers the older question that is still open',
    inClient.status === 204 && !!ccAck && (await audit('bot.action_confirm')).some(r => r.resource === 'message:out_cs_old/cc') && !sentTo('zhangsan').some(s => s.text === '这条已经处理过了' && s.at > ccAck!.at - 3000), ccAck)
  wecom.setCards(true)

  // ---------- a reminder asked for on WeCom ----------
  const at = new Date(Date.now() + 2000).toISOString()
  await eng.request('schedule.set', { schedule: { id: 'sch_w1', at, timezone: 'Asia/Shanghai', action: { kind: 'notify', text: '该交周报了', channel: wecomCh('zhangsan') }, createdBy: { source: 'wecom', id: 'zhangsan' } } })
  const remW = await waitSent('zhangsan', s => s.text === '该交周报了')
  const remC = await sL.waitFor(f => f.type === 'outbox.message' && f.message.text === '该交周报了')
  step('a reminder set from the WeCom conversation fires to WeCom and to the client', !!remW && !!remC, [remW, remC?.message])

  // ---------- one member's lock must not hold up everyone's reminders ----------
  // A write of zhangsan's holds his bot lock; both members have a reminder due, his the earlier one.
  const hold = new pg.Client({ connectionString: env.databaseUrl })
  await hold.connect()
  await hold.query('BEGIN')
  await hold.query("SELECT pg_advisory_xact_lock(727006, hashtext('zhangsan'))")
  const due = (user: string, id: string, text: string, secondsAgo: number) => db.query(
    `INSERT INTO bot_schedules(org_user_id, schedule_id, schedule, next_at) VALUES ($1, $2, $3, now() - make_interval(secs => $4))`,
    [user, id, { id, at: new Date(Date.now() - secondsAgo * 1000).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'notify', text }, createdBy: { source: 'client', id: user } }, secondsAgo])
  await due('zhangsan', 'sch_locked', '被锁住的人的提醒', 30)
  await due('lisi', 'sch_free', '另一个人的提醒', 10)
  const free = await until(() => wecom.sent.find(s => s.touser === 'lisi' && s.text === '另一个人的提醒'), 15000)
  const blocked = sentTo('zhangsan').some(s => s.text === '被锁住的人的提醒')
  step('一个成员的 bot 锁被别的写入占着时，到点检查跳过他、继续处理别人：另一个人的提醒照常发出，他自己的还没发',
    !!free && !blocked, { free: !!free, blocked })
  await hold.query('COMMIT'); await hold.end()
  const freed = await until(() => sentTo('zhangsan').find(s => s.text === '被锁住的人的提醒'), 15000)
  step('锁放开后，他的提醒补上', !!freed)

  // ---------- retries, order, breaker, unknown recipient ----------
  wecom.failSends(2)
  await eng.send({ id: 'out_o1', channel: wecomCh('zhangsan'), kind: 'reply', text: '顺序一' })
  await eng.send({ id: 'out_o2', channel: wecomCh('zhangsan'), kind: 'reply', text: '顺序二' })
  const subsBefore = wecom.aibot.subscriptions.length
  const o2 = await waitSent('zhangsan', s => s.text === '顺序二', 20000)
  const order = sentTo('zhangsan').map(s => s.text).filter(t => t?.startsWith('顺序'))
  step('sends that fail are retried; each message arrives once and in order', !!o2 && order.join(',') === '顺序一,顺序二', order)
  if (aibot) step('智能机器人：发送时连接断了（没有应答），bot 宿主重新连上并订阅，失败的消息重发',
    wecom.aibot.subscriptions.length > subsBefore && wecom.aibot.subscriptions.every(x => x.ok) && wecom.aibot.connected(), wecom.aibot.subscriptions.length - subsBefore)
  await eng.send({ id: 'out_o1', channel: wecomCh('zhangsan'), kind: 'reply', text: '顺序一' })
  await sleep(800)
  step('the engine resending a message id does not send it to WeCom twice', sentTo('zhangsan').filter(s => s.text === '顺序一').length === 1)
  wecom.loseAnswers(1)
  await eng.send({ id: 'out_lost', channel: wecomCh('zhangsan'), kind: 'reply', text: '报价单可以发给客户了吗？', actions: [{ id: 'lost_ok', kind: 'confirm', label: '发' }, { id: 'lost_no', kind: 'reject', label: '不发' }] })
  const lost = await until(async () => (await db.query("SELECT state, attempts FROM bot_wecom_out WHERE message_id = 'out_lost' AND state IN ('sent', 'dropped')")).rows[0], 20000)
  const lostPrompt = (await db.query("SELECT mode FROM bot_wecom_prompts WHERE message_id = 'out_lost'")).rows[0]
  const lostShown = sentTo('zhangsan').filter(s => (s.card?.main_title?.title ?? s.text ?? '').includes('报价单可以发给客户了吗'))
  step('卡片送到了、应答却丢了：重发时企微回 42014（task_id 已存在），bot 宿主当作已发出，成员只看到这一张卡片，不会再补一条带编号的文字',
    lost?.state === 'sent' && lost.attempts === 1 && lostPrompt?.mode === 'card' && lostShown.length === 1 && lostShown[0].msgtype === 'template_card',
    { lost, lostPrompt, shown: lostShown.map(s => s.msgtype) })
  wecom.failSends(3)
  const tb = Date.now()
  await eng.send({ id: 'out_b1', channel: wecomCh('zhangsan'), kind: 'reply', text: '熔断之后' })
  const b1 = await waitSent('zhangsan', s => s.text === '熔断之后', 30000)
  const row = (await db.query("SELECT attempts FROM bot_wecom_out WHERE message_id = 'out_b1'")).rows[0]
  step('three failures in a row pause the adapter (breaker open 4 s); the message goes out after the pause',
    !!b1 && row?.attempts === 3 && b1.at - tb >= 4000, { waited: b1 ? b1.at - tb : null, row })
  const toOther = await eng.send({ id: 'out_to_lisi', channel: { source: 'wecom', thread: 'lisi', address: { touser: 'lisi' } }, kind: 'reply', text: '冒用应用发给李四' })
  await eng.send({ id: 'out_after_other', channel: wecomCh('zhangsan'), kind: 'reply', text: '后面的照常' })
  const ag = await waitSent('zhangsan', s => s.text === '后面的照常')
  const viaDevice = await sL.waitFor(f => f.type === 'outbox.message' && f.message.id === 'out_to_lisi')
  step('a member\'s bot cannot make the app write to a colleague: a message whose WeCom address names someone else is not sent on WeCom (it only reaches the member\'s own devices)',
    toOther.result?.status === 'sent' && !!ag && !!viaDevice && !wecom.sent.some(s => s.text === '冒用应用发给李四') &&
    Number((await db.query("SELECT count(*) AS n FROM bot_wecom_out WHERE message_id = 'out_to_lisi'")).rows[0].n) === 0, wecom.sent.filter(s => s.touser === 'lisi'))
  // A smart bot is only reachable from inside the organization's directory: nobody outside it can write to it.
  if (!aibot) {
    await wecom.say('ghost', '我不在通讯录里')
    const ghost = await until(async () => (await db.query("SELECT state, attempts, last_error FROM bot_wecom_out WHERE org_user_id = 'ghost' AND state <> 'pending'")).rows[0])
    step('a recipient WeCom does not know (the notice to someone outside the directory) is dropped, not retried', ghost?.state === 'dropped' && ghost.attempts === 0 && /81013/.test(ghost.last_error), ghost)
  }

  // ---------- who may talk to the bot ----------
  const t0 = eng.triggers.length
  await wecom.say('wangwu', '你好')
  await wecom.say('wangwu', '在吗')
  const nj = await waitSent('wangwu', s => !!s.text?.includes('还没有加入组织'))
  await sleep(700)
  step('a colleague who has not joined the organization gets one notice telling them how (not one per message), and no Trigger',
    !!nj && sentTo('wangwu').length === 1 && eng.triggers.length === t0, sentTo('wangwu'))
  await wecom.say('zhangsan', '', { type: 'image' })
  const img = await waitSent('zhangsan', s => s.text === '目前只能处理文字消息。')
  step('a non-text message is answered with a fixed notice', !!img)
  const grp = await wecom.say('zhangsan', '@总助理 这周五前把报价单发给客户', { chatId: 'wrOgQhDgAAc' })
  await sleep(700)
  step('a group message never becomes a Trigger of the sender\'s own bot', grp.status === 200 && !eng.triggers.some(t => t.text?.includes('报价单发给客户')), eng.triggers.map(t => t.text))
  await setRules(r => { r.daily_bot.wecom_conversation = false })
  const tOff = eng.triggers.length
  await wecom.say('zhangsan', '策略关掉之后')
  const off = await waitSent('zhangsan', s => !!s.text?.includes('没有开启在企业微信里和日常助手对话'))
  step('with daily_bot.wecom_conversation off the member is told so and no Trigger is made', !!off && eng.triggers.length === tOff, sentTo('zhangsan').at(-1))
  await setRules(r => { r.daily_bot.wecom_conversation = true })

  // ---------- flood guard (lisi, limit 6 a minute) ----------
  await pub('GET', '/v1/bot/instances', B.token)
  for (let i = 1; i <= 8; i++) await wecom.say('lisi', `第 ${i} 条`)
  const flood = await waitSent('lisi', s => !!s.text?.includes('消息太频繁'))
  const stored = Number((await db.query("SELECT count(*) AS n FROM bot_triggers WHERE org_user_id = 'lisi'")).rows[0].n)
  step('more than 6 direct messages in a minute from one member: the rest are dropped with a single notice', !!flood && stored === 6 && sentTo('lisi').filter(s => s.text?.includes('消息太频繁')).length === 1, { stored, sent: sentTo('lisi') })

  // ---------- active device offline: notice and one-tap switch back, on WeCom ----------
  const reg = await pub('POST', '/v1/bot/instances', L.token, { device_id: L.device, display_name: '笔记本' })
  const act = await pub('POST', `/v1/bot/instances/${reg.json.instance_id}/activate`, L.token, {})
  step('zhangsan makes the laptop the primary environment', act.status === 200 && act.json.state === 'active', act.json)
  await sL.close(); streams.length = 0
  await sleep(3500)
  const nEng = eng.triggers.length
  await wecom.say('zhangsan', '笔记本合上之后发的消息')
  const offCard = await waitSent('zhangsan', s => s.msgtype === 'template_card' && s.card.sub_title_text.includes('离线'))
  step('the laptop is offline: the message waits, and WeCom gets the offline notice as a card with a 切回云端 button',
    !!offCard && offCard.card.button_list.length === 1 && offCard.card.button_list[0].text === '切回云端' && eng.triggers.length === nEng, offCard?.card)
  await wecom.click('zhangsan', offCard!.card.task_id, offCard!.card.button_list[0].key, offCard!.response_code)
  const back = await eng.waitTrigger(t => t.text === '笔记本合上之后发的消息')
  const inst = await pub('GET', '/v1/bot/instances', L.token)
  const lease = await call('GET', `${env.sync}/v1/leases/${encodeURIComponent('bot:zhangsan')}`, { token: L.token })
  const forced = await audit('bot.force_switch')
  step('clicking it switches the bot back to the cloud: cloud instance active, bot lease with the cloud, audited as forced via wecom, card updated',
    inst.json?.find((i: any) => i.kind === 'cloud')?.state === 'active' && lease.json?.holder?.kind === 'cloud_bot' &&
    forced.some(r => /via wecom/.test(r.reason)) && wecom.cardUpdates.some(u => u.label === '已切回云端'), [inst.json, lease.json, forced])
  step('the message that was waiting for the laptop is delivered to the cloud engine', !!back, eng.triggers.map(t => t.text).slice(-3))
  const again = await pub('POST', `/v1/bot/instances/${reg.json.instance_id}/activate`, L.token, {})
  await wecom.click('zhangsan', offCard!.card.task_id, offCard!.card.button_list[0].key, offCard!.response_code)
  await sleep(1000)
  const instAfter = await pub('GET', '/v1/bot/instances', L.token)
  step('zhangsan then chooses the laptop again; the old card\'s button (or WeCom repeating its callback) does not take the bot away a second time',
    again.status === 200 && instAfter.json?.find((i: any) => i.kind === 'device')?.state === 'active' && (await audit('bot.force_switch')).length === forced.length, instAfter.json)
  eng.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const s of streams) await s.close()
  await db.end().catch(() => {})
  writeFileSync(join(reportDir, `${reportName}-sent.json`), JSON.stringify({ sent: wecom.sent, cardUpdates: wecom.cardUpdates, ...(aibot ? { subscriptions: wecom.aibot.subscriptions } : {}) }, null, 2))
  await env.stop()
}

const failed = writeReport(`${reportName}.md`, aibot
  ? '企微通道（智能机器人长连接）：订阅与重连、单聊对话、推送、按钮落账、编号文本、推送时段、重试与熔断、离线切回'
  : '企微通道：回调、单聊对话、推送、按钮落账、编号文本、推送时段、重试与熔断、离线切回',
  `工件：\`${reportName}-sent.json\`（发到假企微的全部消息与卡片更新${aibot ? '，以及长连接的每次订阅' : ''}）。引擎是本场景里的替身，直连 bothost 的 daily 宿主端口。` +
  (aibot ? '假企微按官方文档里的帧格式扮演长连接的服务端；真实企微的错误码、卡片在长连接下是否可用、主动推送的条件还没有实测。' : ''))
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'WECOM FAILED' : 'WECOM passed'} — report: e2e/report/${reportName}.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
