#!/usr/bin/env node
// PRD 7 · C4 (bot host part, without the cloud daily runner): BotInstance registration and primary switch with the
// bot-workspace lease, client messages and member deliveries as Triggers, per-user serial turns to the active
// device, outbox fan-out to every device, quick actions settled without the engine, the offline notice, forced
// switch back to the cloud, no message lost across switches, and a switch made elsewhere waiting for the device that
// runs the bot to hand over (bot.handover; API 1.6.0).
//
// Needs DATABASE_URL only (no containers). Report: e2e/report/bot.md (+ bot-frames.json).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, conforms, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'

const env = await startCloud('bot', { bothost: true, sandbox: false, fastPresence: true, bothostEnv: { CLOISTER_BOT_HANDOVER_S: '3' } })
const { access, sync } = env
const api = env.bothost!
const streams: ReturnType<typeof openStream>[] = []
let framesOut: Record<string, any[]> = {}
try {
  resetClock()
  step('access, sync and bothost up', true)
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const D = await env.enroll('zhangsan', '张三的台式机')
  const B = await env.enroll('lisi', '李四的笔记本')
  const pub = (method: string, path: string, token: string, body?: unknown) => call(method, api + path, { token, body })
  let sL = openStream(access, L.token); streams.push(sL)
  const sD = openStream(access, D.token); streams.push(sD)
  await sleep(800)

  // ---------- instances ----------
  const list = await pub('GET', '/v1/bot/instances', L.token)
  step('a user starts with the cloud instance active', list.status === 200 && list.json.length === 1 && list.json[0].kind === 'cloud' && list.json[0].state === 'active' && list.json.every((i: any) => conforms('bot-instance', i)), list.json)
  const regL = await pub('POST', '/v1/bot/instances', L.token, { device_id: L.device })
  const regL2 = await pub('POST', '/v1/bot/instances', L.token, { device_id: L.device, display_name: '笔记本' })
  const regD = await pub('POST', '/v1/bot/instances', D.token, { device_id: D.device })
  step('devices register as standby instances (idempotent per device)', regL.status === 201 && regL.json.state === 'standby' && regL2.json.instance_id === regL.json.instance_id && regD.status === 201, [regL.json, regL2.json])
  const foreign = await pub('POST', '/v1/bot/instances', B.token, { device_id: L.device })
  step("registering someone else's device → 403", foreign.status === 403, foreign.json)

  const act = await pub('POST', `/v1/bot/instances/${regL.json.instance_id}/activate`, L.token, {})
  const leaseL = await sL.waitFor(f => f.type === 'lease.changed' && f.lease?.resource === `bot:zhangsan` && f.lease.holder?.id === L.device && f.lease.lease_token)
  const instEv = await sD.waitFor(f => f.type === 'bot.instance' && f.instance?.instance_id === regL.json.instance_id && f.instance.state === 'active')
  step('switch cloud → laptop: instance active, bot lease (with token) to the laptop, bot.instance on every device', act.status === 200 && act.json.state === 'active' && !!leaseL && !!instEv && act.json.lease_generation === leaseL.lease.generation, [act.json, leaseL, instEv])

  // ---------- client messages, serial turns, outbox ----------
  const m1 = await pub('POST', '/v1/bot/messages', D.token, { client_msg_id: 'cm_1', text: '明天上午十点提醒我交季度报告' })
  const m1b = await pub('POST', '/v1/bot/messages', D.token, { client_msg_id: 'cm_1', text: '明天上午十点提醒我交季度报告' })
  step('client message → 202 Trigger (source client); a repeat is the same Trigger', m1.status === 202 && conforms('trigger', m1.json) && m1.json.source === 'client' && m1b.json.id === m1.json.id, [m1.json, m1b.json])
  const turn1 = await sL.waitFor(f => f.type === 'bot.turn')
  step('the active laptop gets one bot.turn with the trigger', turn1?.turn?.triggers?.length === 1 && turn1.turn.triggers[0].id === m1.json.id && conforms('api#/$defs/server_event', turn1), turn1)
  await pub('POST', '/v1/bot/messages', D.token, { client_msg_id: 'cm_2', text: '再加一条：周五团建' })
  await sleep(500)
  step('while a turn is open, the next message waits (one turn per user)', sL.frames.filter(f => f.type === 'bot.turn').length === 1, sL.frames.map(f => f.type))
  const reply = {
    id: 'out_r1', channel: { source: 'client', thread: 'main', address: {} }, text: '好的，明天 10:00 提醒你。需要我同时发给财务群吗？', kind: 'reply', ticketId: 'tkt_r1',
    at: new Date().toISOString(), actions: [{ id: 'act_yes', kind: 'confirm', label: '发给财务群' }, { id: 'act_no', kind: 'reject', label: '不用' }]
  }
  step('outbox message conforms', conforms('outbox-message', reply))
  const notActive = await pub('POST', '/v1/bot/outbox', D.token, { turn_id: turn1.turn.turn_id, messages: [reply] })
  step('only the active instance may post outbox → 403 for the desktop', notActive.status === 403, notActive.json)
  const ob = await pub('POST', '/v1/bot/outbox', L.token, { turn_id: turn1.turn.turn_id, messages: [reply] })
  const obAgain = await pub('POST', '/v1/bot/outbox', L.token, { turn_id: turn1.turn.turn_id, messages: [reply] })
  const seen = await sD.waitFor(f => f.type === 'outbox.message' && f.message?.id === 'out_r1')
  step('outbox accepted once and fanned out to the other device', ob.json?.accepted === 1 && obAgain.json?.accepted === 0 && !!seen, [ob.json, obAgain.json])
  const turn2 = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.turn_id !== turn1.turn.turn_id)
  step('closing the turn releases the queued message as the next turn', turn2?.turn?.triggers?.length === 1 && turn2.turn.triggers[0].text.includes('团建'), turn2)

  // ---------- quick actions ----------
  const yes = await pub('POST', '/v1/bot/actions/act_yes', D.token, { message_id: 'out_r1', kind: 'confirm' })
  const yes2 = await pub('POST', '/v1/bot/actions/act_yes', D.token, { message_id: 'out_r1', kind: 'confirm' })
  const no = await pub('POST', '/v1/bot/actions/act_no', D.token, { message_id: 'out_r1', kind: 'reject' })
  const wrong = await pub('POST', '/v1/bot/actions/act_yes', D.token, { message_id: 'out_r1', kind: 'later' })
  step('confirm settles once (204, repeat 204); the other action → 409; a kind the message lacks → 400', yes.status === 204 && yes2.status === 204 && no.status === 409 && wrong.status === 400, [yes.status, yes2.status, no.status, wrong.status])
  await pub('POST', '/v1/bot/outbox', L.token, { turn_id: turn2.turn.turn_id, messages: [{ id: 'out_r2', channel: { source: 'client', thread: 'main', address: {} }, text: '已记下周五团建', kind: 'reply', at: new Date().toISOString() }] })
  const turn3 = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.triggers.some((t: any) => t.meta?.action?.actionId === 'act_yes'))
  const follow = turn3?.turn.triggers.find((t: any) => t.meta?.action)
  step('the ticket-bound message gets a follow-up Trigger (text = button label, meta.action)', follow?.text === '发给财务群' && follow.human === true && follow.meta.action.messageId === 'out_r1' && conforms('trigger', follow), follow)
  await pub('POST', '/v1/bot/outbox', L.token, { turn_id: turn3?.turn.turn_id, messages: [] })

  // ---------- deliveries ----------
  const tok = env.bizToken('lisi', 'inbox.post:zhangsan')
  const dl = await call('POST', `${api}/v1/deliveries`, { token: tok, body: { to_org_user_id: 'zhangsan', text: '周五下午的评审改到三点', kind: 'schedule_proposal' } })
  const dlWrong = await call('POST', `${api}/v1/deliveries`, { token: env.bizToken('lisi', 'inbox.post:wangwu'), body: { to_org_user_id: 'zhangsan', text: 'x' } })
  const dlOrg = await call('POST', `${api}/v1/deliveries`, { token: B.token, body: { to_org_user_id: 'zhangsan', text: 'x' } })
  const turnDl = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.triggers.some((t: any) => t.source === 'delivery'))
  step('delivery with biz:inbox.post:zhangsan → 202, arrives as a delivery Trigger in the next turn', dl.status === 202 && conforms('trigger', dl.json) && !!turnDl && turnDl.turn.triggers[0].actor.id === 'lisi', [dl.json, turnDl])
  step('delivery outside the token scope → 403; with an org_token → 401', dlWrong.status === 403 && dlOrg.status === 401, [dlWrong.json, dlOrg.json])
  await pub('POST', '/v1/bot/outbox', L.token, { turn_id: turnDl?.turn.turn_id, messages: [] })

  // ---------- laptop goes offline ----------
  await sL.close(); streams.splice(streams.indexOf(sL), 1)
  await sleep(2600)
  await pub('POST', '/v1/bot/messages', D.token, { client_msg_id: 'cm_3', text: '下午三点的会帮我推迟' })
  await pub('POST', '/v1/bot/messages', D.token, { client_msg_id: 'cm_4', text: '顺便订个会议室' })
  const notice = await sD.waitFor(f => f.type === 'outbox.message' && f.message?.kind === 'notice' && f.message.actions?.some((x: any) => x.kind === 'deeplink'))
  await sleep(500)
  const notices = sD.frames.filter(f => f.type === 'outbox.message' && f.message?.kind === 'notice')
  const link = notice?.message.actions.find((x: any) => x.kind === 'deeplink')?.url
  step('active laptop offline: the user is told once, with a switch-back link Alcove hands to the cloister plugin', !!notice && notices.length === 1 && notice.message.text.includes('离线') &&
    link === 'alcove://plugin/@precinct/cloister/bot/activate?instance=bi_cloud_zhangsan&force=1' && conforms('outbox-message', notice.message), notices)
  const soft = await pub('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, D.token, {})
  step('switching to the cloud while the laptop is unreachable needs force → 409', soft.status === 409 && soft.json?.error === 'lease_conflict', soft.json)
  const forced = await pub('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, D.token, { force: true })
  const lease = await call('GET', `${sync}/v1/leases/${encodeURIComponent('bot:zhangsan')}`, { token: D.token })
  step('forced switch back: cloud active, bot lease with the cloud instance', forced.status === 200 && forced.json.state === 'active' && forced.json.kind === 'cloud' && lease.json?.holder?.kind === 'cloud_bot', [forced.json, lease.json])

  // ---------- laptop back online ----------
  sL = openStream(access, L.token); streams.push(sL)
  const stale = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.triggers.some((t: any) => t.text.includes('推迟')))
  const lateOutbox = await pub('POST', '/v1/bot/outbox', L.token, { turn_id: stale?.turn.turn_id, messages: [] })
  step('the laptop catches up on the turn it missed, but may not answer it any more (403)', !!stale && lateOutbox.status === 403, [stale?.turn.turn_id, lateOutbox.json])
  await sleep(800)
  const back = await pub('POST', `/v1/bot/instances/${regL.json.instance_id}/activate`, L.token, {})
  const requeued = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.turn_id !== stale?.turn.turn_id && f.turn.triggers.some((t: any) => t.text.includes('推迟')))
  step('switching back to the laptop delivers the queued messages again, none lost', back.status === 200 && requeued?.turn.triggers.map((t: any) => t.text).join('|') === '下午三点的会帮我推迟|顺便订个会议室', requeued?.turn)

  // ---------- a switch made elsewhere: the laptop hands over first ----------
  await pub('POST', '/v1/bot/outbox', L.token, { turn_id: requeued?.turn.turn_id, messages: [] })
  const t0 = Date.now()
  const away = pub('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, D.token, {})
  const ask = await sL.waitFor(f => f.type === 'bot.handover' && f.handover?.instance_id === regL.json.instance_id)
  step('the desktop switches to the cloud while the laptop runs the bot and is online: the laptop is asked to hand over (bot.handover)',
    !!ask && conforms('api#/$defs/server_event', ask) && !sD.frames.some(f => f.type === 'bot.handover'), ask)
  await sleep(1200) // the laptop's engine pushes and exits
  const notMine = await pub('POST', `/v1/bot/instances/${regL.json.instance_id}/handed_over`, D.token, { handover_id: ask?.handover.handover_id })
  let settled = false
  away.then(() => { settled = true })
  await sleep(300)
  const waited = !settled
  const done = await pub('POST', `/v1/bot/instances/${regL.json.instance_id}/handed_over`, L.token, { handover_id: ask?.handover.handover_id })
  const moved = await away
  step('the switch waits until the laptop says it handed over (another device cannot say so for it → 404), then moves the bot to the cloud',
    waited && notMine.status === 404 && done.status === 204 && moved.status === 200 && moved.json.kind === 'cloud' && moved.json.state === 'active' && Date.now() - t0 >= 1500, [notMine.json, done.status, moved.json])
  await pub('POST', `/v1/bot/instances/${regL.json.instance_id}/activate`, L.token, {})
  const t1 = Date.now()
  const away2 = await pub('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, D.token, {})
  const ask2 = sL.frames.filter(f => f.type === 'bot.handover').length
  step('a laptop that does not answer only delays the switch (CLOISTER_BOT_HANDOVER_S, here 3 s)',
    away2.status === 200 && away2.json.kind === 'cloud' && ask2 === 2 && Date.now() - t1 >= 2900 && Date.now() - t1 < 10000, [away2.json, Date.now() - t1])
  const own = sL.frames.filter(f => f.type === 'bot.handover').length
  await pub('POST', `/v1/bot/instances/${regL.json.instance_id}/activate`, L.token, {})
  await pub('POST', `/v1/bot/instances/bi_cloud_zhangsan/activate`, L.token, {})
  await sleep(300)
  step('a switch made from the laptop itself does not ask it (it handed over before asking)', sL.frames.filter(f => f.type === 'bot.handover').length === own)
  const audit = await call('GET', `${access}/v1/admin/audit?action=bot.force_switch`, { token: env.adminToken })
  step('the forced switch is audited', (audit.json?.records ?? audit.json ?? []).some?.((r: any) => r.action === 'bot.force_switch') ?? false, audit.json)
  framesOut = { laptop: sL.frames, desktop: sD.frames }
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const s of streams) await s.close()
  await env.stop()
}

writeFileSync(join(reportDir, 'bot-frames.json'), JSON.stringify(framesOut, null, 2))
const failed = writeReport('bot.md', 'C4（bot 宿主部分）实例切换、客户端消息、串行回合、Outbox、按钮落账、投递、离线与强制切回',
  '工件：`bot-frames.json`（两台设备事件流上收到的帧）。云端 daily 回合进程不在本场景内。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'BOT FAILED' : 'BOT passed'} — report: e2e/report/bot.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
