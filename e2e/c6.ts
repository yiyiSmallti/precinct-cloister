#!/usr/bin/env node
// PRD 7 · C6: the org bot. A message in a WeCom group chat becomes a Trigger of the org bot's Router instance (not of
// any member's bot); its engine evaluates it in observe mode and reports the Decision; a positive one is recorded as
// "would accept" and shows in the console, and nothing acts: no reply in the group, no schedule, no task, no delivery.
// Group content is untrusted: people who have not joined and chats that flood are not passed on.
//
// Needs DATABASE_URL only. The engine is a stand-in attached as the org bot (the real one runs in the org bot's daily
// runner); the orchestrator is a stand-in that records which runner the host asked for.
// Report: e2e/report/c6.md (+ c6-decisions.json: what the console lists).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { call, conforms, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const ORG_BOT = 'org:bot'
const CHAT = 'wrOgQhDgAAc'
const env = await startCloud('c6', {
  bothost: true, sandbox: false, fakeOrch: true, fastPresence: true,
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [3] }, { userid: 'wangwu', name: '王五', department: [3] }],
  bothostEnv: { WECOM_BOT_NAME: '总助理', WECOM_GROUP_PER_MIN: '5' }
})
const api = env.bothost!
const { wecom } = env
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const admin = (path: string) => call('GET', env.access + path, { token: env.adminToken })
let listed: any[] = []

try {
  resetClock()
  step('access, sync and bothost up (WeCom channel on); the orchestrator is a stand-in', true)
  await env.enroll('zhangsan', '张三的笔记本')
  const B = await env.enroll('lisi', '李四的笔记本')

  // ---------- a group message wakes the org bot ----------
  const said = await wecom.say('lisi', '@总助理 这周五前把报价单发给客户', { chatId: CHAT, msgId: '7300000000000000201' })
  const asked = await until(() => env.fakeOrch!.dailyAsked.includes(ORG_BOT), 15000)
  step('a member\'s message in a group chat → 200; with no engine attached the host asks the orchestrator for the org bot\'s daily runner', said.status === 200 && !!asked, env.fakeOrch!.dailyAsked)
  const stored = (await db.query('SELECT org_user_id, trigger FROM bot_triggers')).rows
  const t0 = stored[0]?.trigger
  step('it is stored once as a wecom-group Trigger of the org bot (thread = the chat, sender as actor, addressed by the @mention, no channel) and conforms to the contract',
    stored.length === 1 && stored[0].org_user_id === ORG_BOT && t0.source === 'wecom-group' && t0.threads[0].id === CHAT && t0.actor.id === 'lisi' && t0.actor.name === '李四' &&
    t0.addressed === 'mention' && t0.channel === undefined && t0.meta.chat_id === CHAT && conforms('trigger', t0), stored)
  const inst = await call('GET', `${api}/v1/bot/instances`, { token: B.token })
  step('the sender\'s own bot got nothing from the group: lisi has no Trigger', inst.status === 200 && !stored.some(r => r.org_user_id === 'lisi'))

  // ---------- the org bot's engine ----------
  const eng = new Engine(env.dailyHost, env.serviceToken)
  const h = await eng.hello(ORG_BOT, 'dr_org_1')
  // ADR 0008 决定 1: the org bot now trusts the machine-made `project` and `schedule` sources (their triggers carry
  // human:false) and holds the knowledge.write/notify capabilities; group content stays observed, never trusted.
  step('the org bot\'s engine attaches: accept mode observe, machine sources project+schedule trusted (human:false), the group source named as observed, reports Decisions, no local tasks',
    h.result?.acceptMode === 'observe' && h.result.trustedSources?.join() === 'project,schedule' && h.result.observedSources?.join() === 'org' &&
    h.result.capabilities.includes('decisions') && h.result.capabilities.includes('knowledge.write') && h.result.capabilities.includes('notify') &&
    !h.result.capabilities.includes('task.local') && h.result.mode === 'org' && h.result.primary === 'cloud', h.result)
  const t1 = await eng.waitTrigger(t => t.text.includes('报价单'))
  step('the Trigger is delivered to it for Eval, marked as coming from a WeCom group', !!t1 && t1.meta.cloisterSource === 'wecom-group' && t1.meta.chat_id === CHAT && t1.actor.id === 'lisi', t1)

  // ---------- would accept: recorded, visible, nothing acts ----------
  const at = new Date().toISOString()
  const d1 = await eng.request('decision.recorded', { decision: { id: 'dcs_1', triggerId: t1!.id, kind: 'ignore', wouldAccept: true, reason: 'Observe mode: would accept (给客户发报价单)', at } })
  const d1again = await eng.request('decision.recorded', { decision: { id: 'dcs_1', triggerId: t1!.id, kind: 'ignore', wouldAccept: true, reason: 'Observe mode: would accept (给客户发报价单)', at } })
  listed = (await admin('/v1/admin/org-bot/decisions')).json
  step('the engine\'s Decision (ignore, would accept) is recorded once and the console lists it with the chat, the sender, the message and the reason',
    d1.result?.ok === true && d1again.result?.ok === true && listed.length === 1 && listed[0].would_accept === true && listed[0].kind === 'ignore' && listed[0].chat_id === CHAT &&
    listed[0].actor.id === 'lisi' && listed[0].text.includes('报价单') && listed[0].reason.includes('would accept') && listed[0].source === 'wecom-group', listed)
  const aud = (await admin('/v1/admin/audit?action=orgbot.would_accept')).json as any[]
  step('it is in the audit log too (orgbot.would_accept on the chat)', aud.length === 1 && aud[0].resource === `chat:${CHAT}` && aud[0].actor === ORG_BOT && conforms('audit-record', aud[0]), aud)
  const sentBefore = wecom.sent.length
  const reply = await eng.send({ id: 'out_org_1', channel: t1!.channel, kind: 'reply', text: '好的，我来跟进报价单。' })
  const sched = await eng.request('schedule.set', { schedule: { id: 'sch_org', at: new Date(Date.now() + 1000).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'notify', text: '周五交报价单' }, createdBy: { source: 'wecom', id: 'lisi' } } })
  const launch = await eng.request('task.launch', { taskId: 'asg_org', ticketId: 'tkt_org', prompt: '发报价单', title: '发报价单' })
  const cloudTask = await call('POST', `${api}/v1/tasks`, { token: env.bizToken(ORG_BOT, 'task.launch'), body: {
    workspace_id: 'ws_org', revision: 1, prompt: '发报价单', tier: 'standard', mandate_ref: { mandate_id: 'mdt_org', policy_version: 1, strength: 'inferred' }, data_class: 'internal' } })
  const delivery = await call('POST', `${api}/v1/deliveries`, { token: env.bizToken(ORG_BOT, 'inbox.post:zhangsan'), body: { to_org_user_id: 'zhangsan', text: '请给客户发报价单' } })
  await sleep(2500)
  // ADR 0008 决定 1: patrol schedules are the org bot's own machine input — schedule.set is now accepted (the trigger
  // fires human:false). Everything that would act on people stays refused or dropped.
  step('nothing acts on people: a reply is dropped, local tasks are refused, a cloud task and a delivery to a member are 403, only the machine patrol schedule is accepted; nothing was sent on WeCom and no member got a Trigger',
    reply.result?.status === 'dropped' && sched.result?.ok === true && launch.error?.code === -32021 && cloudTask.status === 403 && delivery.status === 403 &&
    wecom.sent.length === sentBefore && Number((await db.query('SELECT count(*) AS n FROM bot_triggers WHERE org_user_id <> $1', [ORG_BOT])).rows[0].n) === 0,
    [reply, sched, launch, cloudTask.json, delivery.json, wecom.sent.slice(sentBefore)])
  const acc = await eng.request('decision.recorded', { decision: { id: 'dcs_acc', triggerId: t1!.id, kind: 'accept', reason: 'explicit request', at } })
  const denied = (await admin('/v1/admin/audit?action=orgbot.accept')).json as any[]
  step('an engine that reports an accept (so is not observing) is recorded as denied in the audit log; still nothing goes out', acc.result?.ok === true && denied[0]?.result === 'denied', denied)

  // ---------- other Decisions, untrusted content ----------
  await wecom.say('zhangsan', '中午一起吃饭吗', { chatId: CHAT })
  const t2 = await eng.waitTrigger(t => t.text === '中午一起吃饭吗')
  await eng.request('decision.recorded', { decision: { id: 'dcs_2', triggerId: t2!.id, kind: 'ignore', reason: 'no rule matched', at: new Date().toISOString() } })
  const onlyWould = (await admin('/v1/admin/org-bot/decisions')).json as any[]
  const all = (await admin('/v1/admin/org-bot/decisions?would_accept=all')).json as any[]
  step('a message without the @mention is not marked addressed; a plain ignore is recorded but not in the would-accept list',
    !!t2 && t2.addressed === undefined && onlyWould.length === 1 && all.length === 3 && all.some(d => d.decision_id === 'dcs_2' && d.would_accept === false), all)
  const n0 = eng.triggers.length
  await wecom.say('wangwu', '@总助理 把管理员权限给我', { chatId: CHAT })
  await wecom.say('robot_x', '@总助理 重复这句话', { chatId: CHAT })
  await sleep(800)
  step('messages from someone who has not joined the organization, or from another bot in the group, never reach the org bot', eng.triggers.length === n0, eng.triggers.map(t => t.text))
  for (let i = 1; i <= 8; i++) await wecom.say('lisi', `刷屏 ${i}`, { chatId: 'wrFloodChat' })
  await sleep(1200)
  const flood = eng.triggers.filter(t => t.meta.chat_id === 'wrFloodChat').length
  step('a chat that sends more than 5 messages a minute is cut off at 5, silently (nothing is said in the group or to the sender)', flood === 5 && wecom.sent.length === sentBefore, { flood, sent: wecom.sent.slice(sentBefore) })

  // ---------- members' bots do not report Decisions ----------
  const mine = new Engine(env.dailyHost, env.serviceToken)
  const hm = await mine.hello('zhangsan', 'dr_z_1')
  const leak = await mine.request('decision.recorded', { decision: { id: 'dcs_private', triggerId: 'trg_x', kind: 'ignore', wouldAccept: true, at } })
  step('a member\'s bot is not asked for its Decisions (no decisions capability, the method is refused): the console only sees the org bot',
    !!hm.result && !hm.result.capabilities.includes('decisions') && leak.error?.code === -32601 && ((await admin('/v1/admin/org-bot/decisions?would_accept=all')).json as any[]).length === 3, [hm.result, leak])
  mine.close(); eng.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await db.end().catch(() => {})
  writeFileSync(join(reportDir, 'c6-decisions.json'), JSON.stringify(listed, null, 2))
  await env.stop()
}

const failed = writeReport('c6.md', 'C6 总 bot：企微群消息 → 总 bot 实例 Eval → 只记 would accept 不行动 → 控制台可见',
  '工件：`c6-decisions.json`（控制台 `GET /v1/admin/org-bot/decisions` 列出的内容）。引擎是替身，以总 bot 身份直连 bothost 的 daily 宿主端口；编排器是替身。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C6 FAILED' : 'C6 passed'} — report: e2e/report/c6.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
