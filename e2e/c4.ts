#!/usr/bin/env node
// PRD 7 · C4, the chain in order, on the bot host's side: a reminder asked for in a WeCom direct chat → the host asks
// for the member's cloud daily runner → the reminder fires to the client and to WeCom → the primary environment
// moves to a device and the conversation goes on there → the device goes offline: reminders still reach WeCom and
// the member is offered the switch back → forced reclaim from WeCom → when the device returns, the Ticket it changed
// while it no longer held the bot workspace comes back as a conflict for the member to see.
//
// Needs DATABASE_URL only. The engine and the orchestrator are stand-ins (the real cloud runner in a sandbox is
// e2e/daily.ts); the device is this script, playing the Alcove cloister plugin. Report: e2e/report/c4.md
// (+ c4-wecom.json: what the member saw on WeCom; c4-conflicts.json: what sync handed back to the device).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { call, conforms, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const env = await startCloud('c4', { bothost: true, sandbox: false, fakeOrch: true, fastPresence: true })
const api = env.bothost!
const { access, sync, wecom } = env
const orch = env.fakeOrch!
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const streams: ReturnType<typeof openStream>[] = []
const admin = (method: string, path: string, body?: unknown) => call(method, access + path, { token: env.adminToken, body })
const pub = (method: string, path: string, token: string, body?: unknown) => call(method, api + path, { token, body })
const sent = (pred: (m: (typeof wecom.sent)[number]) => boolean, ms = 20000) => until(() => wecom.sent.find(m => m.touser === 'zhangsan' && pred(m)), ms)
const wecomCh = { source: 'wecom', thread: 'zhangsan', address: { touser: 'zhangsan' } }
const botRes = encodeURIComponent('bot:zhangsan')
let conflicts: any[] = []

try {
  resetClock()
  step('access, sync and bothost up (WeCom channel on); engine and orchestrator are stand-ins', true)
  const layer = (await admin('GET', '/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  const rules = structuredClone(layer.rules); delete rules.daily_bot.proactive_push_hours
  await admin('PUT', `/v1/admin/policy/layers/edition/${layer.target}`, { rules })
  const L = await env.enroll('zhangsan', '张三的笔记本')
  let sL = openStream(access, L.token); streams.push(sL)
  await sleep(1200)

  // ---------- 1–2: a reminder asked for on WeCom wakes the cloud daily runner ----------
  await wecom.say('zhangsan', '三秒后提醒我交周报，再过二十秒提醒我订会议室')
  const asked = await until(() => orch.dailyAsked.includes('zhangsan'))
  step('企微单聊设提醒 → the host asks the orchestrator for zhangsan\'s cloud daily runner', !!asked, orch.dailyAsked)
  let eng = new Engine(env.dailyHost, env.serviceToken)
  await eng.hello('zhangsan', 'dr_1')
  const t1 = await eng.waitTrigger(t => t.text.includes('提醒我交周报'))
  const now = Date.now()
  const sched = (id: string, inMs: number, text: string) => eng.request('schedule.set', { schedule: { id, at: new Date(now + inMs).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'notify', text, channel: wecomCh }, createdBy: { source: 'wecom', id: 'zhangsan' } } })
  const set1 = await sched('sch_report', 3000, '该交周报了'), set2 = await sched('sch_room', 24000, '该订会议室了')
  await eng.send({ id: 'out_1', channel: wecomCh, kind: 'reply', text: '好的，到时候提醒你。' })
  step('the engine in the runner gets the message, sets both reminders with the host and answers on WeCom',
    !!t1 && t1.source === 'wecom' && set1.result?.ok === true && set2.result?.ok === true && !!(await sent(m => m.text === '好的，到时候提醒你。')), [t1, set1, set2])

  // ---------- 3: the reminder fires to the client and to WeCom ----------
  const remW = await sent(m => m.text === '该交周报了')
  const remC = await sL.waitFor(f => f.type === 'outbox.message' && f.message.text === '该交周报了')
  step('到点提醒同时到客户端与企微', !!remW && !!remC && remW.at - now >= 2500, [remW, remC?.message])

  // ---------- 4: the primary environment moves to the laptop; the conversation goes on ----------
  const reg = await pub('POST', '/v1/bot/instances', L.token, { device_id: L.device, display_name: '笔记本' })
  const act = await pub('POST', `/v1/bot/instances/${reg.json.instance_id}/activate`, L.token, {})
  const leaseL = await sL.waitFor(f => f.type === 'lease.changed' && f.lease?.resource === 'bot:zhangsan' && f.lease.holder?.id === L.device && f.lease.lease_token)
  const stopped = await until(() => orch.dailyStopped.some(x => x.user === 'zhangsan'))
  step('主力环境切到设备: the laptop instance is active and holds the bot workspace lease; the cloud runner is stopped',
    act.status === 200 && act.json.state === 'active' && !!leaseL && !!stopped, [act.json, orch.dailyStopped])
  eng.close()
  await wecom.say('zhangsan', '周报模板在哪')
  const turn = await sL.waitFor(f => f.type === 'bot.turn' && f.turn.triggers.some((t: any) => t.text === '周报模板在哪'))
  const tr = turn?.turn.triggers.find((t: any) => t.text === '周报模板在哪')
  const ob = await pub('POST', '/v1/bot/outbox', L.token, { turn_id: turn?.turn.turn_id, messages: [{ id: 'out_2', channel: tr?.channel, kind: 'reply', text: '模板在「周报」文件夹里。', at: new Date().toISOString() }] })
  const ans = await sent(m => m.text === '模板在「周报」文件夹里。')
  step('对话连续: the next WeCom message goes to the laptop as a turn in the same Thread (main), and the laptop\'s reply reaches WeCom',
    !!tr && tr.threads[0].id === 'main' && tr.threads[0].source === 'client' && tr.channel.source === 'wecom' && ob.status === 200 && !!ans, [tr, ob.json])
  const at = () => new Date().toISOString()
  const pushL = await call('POST', `${sync}/v1/sync/bot/changes`, { token: L.token, body: { lease_token: leaseL!.lease.lease_token, changes: [
    { table: 'ticket', pk: 'tk_report', op: 'insert', row: { id: 'tk_report', title: '交周报', status: 'open' }, origin_instance: reg.json.instance_id, at: at() }] } })
  step('while it holds the bot workspace, the laptop syncs its changes (a Ticket) to the cloud', pushL.status === 200 && pushL.json.changes.length === 1 && !pushL.json.conflicts?.length, pushL.json)

  // ---------- 5: the laptop goes offline ----------
  await sL.close(); streams.length = 0
  await sleep(3500)
  await wecom.say('zhangsan', '笔记本合上了，帮我看下明天的安排')
  const offCard = await sent(m => m.msgtype === 'template_card' && m.card.sub_title_text.includes('离线'))
  const rem2 = await sent(m => m.text === '该订会议室了', 30000)
  step('设备离线 → 企微仍收到提醒并提示切回: the second reminder still reaches WeCom, and the offline notice comes with a 切回云端 button; the new message waits',
    !!rem2 && !!offCard && offCard.card.button_list[0].text === '切回云端' &&
    Number((await db.query("SELECT count(*) AS n FROM bot_triggers WHERE org_user_id = 'zhangsan' AND NOT done")).rows[0].n) === 1, [rem2, offCard?.card])

  // ---------- 6: forced reclaim from WeCom ----------
  const askedBefore = orch.dailyAsked.length
  await wecom.click('zhangsan', offCard!.card.task_id, offCard!.card.button_list[0].key, offCard!.response_code)
  const reAsked = await until(() => orch.dailyAsked.length > askedBefore)
  eng = new Engine(env.dailyHost, env.serviceToken)
  await eng.hello('zhangsan', 'dr_2')
  const waited = await eng.waitTrigger(t => t.text.includes('明天的安排'))
  const lease = await call('GET', `${sync}/v1/leases/${botRes}`, { token: L.token })
  const forced = ((await admin('GET', '/v1/admin/audit?action=bot.force_switch')).json as any[]).find(r => /via wecom/.test(r.reason))
  const reclaim = ((await admin('GET', '/v1/admin/audit?action=lease.reclaim')).json as any[]).find(r => r.resource === 'bot:zhangsan' && /from wecom/.test(r.reason ?? ''))
  step('强制回收: one tap on WeCom moves the bot back to the cloud (lease reclaimed from the offline laptop, audited); a new runner is asked for and gets the waiting message',
    !!reAsked && !!waited && lease.json?.holder?.kind === 'cloud_bot' && lease.json.generation > leaseL!.lease.generation && !!forced && !!reclaim, [lease.json, forced, reclaim])
  // The cloud continues from the last synced state and moves the Ticket on.
  const cloudLease = (await db.query("SELECT lease_token FROM bot_cloud_leases WHERE org_user_id = 'zhangsan'")).rows[0]?.lease_token
  // A Cloister service writing for the member: the service token, naming the member it acts for.
  const pushC = await fetch(`${sync}/v1/sync/bot/changes`, {
    method: 'POST', headers: { authorization: `Bearer ${env.serviceToken}`, 'x-cloister-on-behalf-of': 'zhangsan', 'content-type': 'application/json' },
    body: JSON.stringify({ lease_token: cloudLease, changes: [{ table: 'ticket', pk: 'tk_report', op: 'update', row: { id: 'tk_report', title: '交周报', status: 'done' }, origin_instance: 'bi_cloud_zhangsan', at: at() }] })
  }).then(async r => ({ status: r.status, json: await r.json() as any }))
  step('the cloud instance, now the holder, continues from the synced state (it closes the Ticket)', pushC.status === 200 && pushC.json.changes?.length === 1, pushC.json)

  // ---------- 7: the laptop returns ----------
  sL = openStream(access, L.token); streams.push(sL)
  const instEv = await sL.waitFor(f => f.type === 'bot.instance' && f.instance.kind === 'cloud' && f.instance.state === 'active')
  // What it did while offline: a note (append-only) and a change to the Ticket, pushed with the lease it no longer holds.
  const back = await call('POST', `${sync}/v1/sync/bot/changes`, { token: L.token, body: { lease_token: leaseL!.lease.lease_token, changes: [
    { table: 'memory', pk: 'mem_offline', op: 'insert', row: { id: 'mem_offline', content: '离线时记的：周五交周报' }, origin_instance: reg.json.instance_id, at: at() },
    { table: 'ticket', pk: 'tk_report', op: 'update', row: { id: 'tk_report', title: '交周报', status: 'blocked' }, origin_instance: reg.json.instance_id, at: at() },
    // and a reply it wrote but could not send: work for whoever runs the bot, not for the cloud to send again.
    { table: 'outbox', pk: 'ob_offline', op: 'insert', row: { id: 'ob_offline', value: '{"status":"pending","text":"离线时写的回复"}' }, origin_instance: reg.json.instance_id, at: at() },
    { table: 'effect', pk: { kind: 'reply', key: 'ob_offline' }, op: 'insert', row: { kind: 'reply', key: 'ob_offline', value: '{}' }, origin_instance: reg.json.instance_id, at: at() }] } })
  conflicts = back.json?.conflicts ?? []
  const pull = await call('GET', `${sync}/v1/sync/bot/changes?after=0`, { token: L.token })
  const tk = pull.json?.changes?.filter((c: any) => c.pk === 'tk_report').at(-1)
  step('设备回线后冲突 Ticket 呈现给用户: the laptop learns the cloud is active; its append-only record merges, its Ticket change comes back as a conflict (for Alcove to show), and the cloud\'s version stands',
    !!instEv && back.status === 200 && conforms('api#/$defs/bot_changes_page', back.json) && back.json.changes.map((c: any) => c.table).join() === 'memory' &&
    conflicts.length === 3 && conflicts[0].table === 'ticket' && conflicts[0].row.status === 'blocked' && tk?.row.status === 'done', [back.json, tk])
  step('each conflict carries the record as the stream has it, so the laptop can put its copy back: the cloud\'s closed Ticket, and no such reply or effect (they are not the cloud\'s to send)',
    conflicts[0]?.current?.row?.status === 'done' && conflicts[0].current.seq === tk?.seq &&
    conflicts.slice(1).map((c: any) => `${c.table}:${c.current}`).join() === 'outbox:null,effect:null' && !pull.json?.changes?.some((c: any) => c.table === 'outbox' || c.table === 'effect'), conflicts)
  const stale = await pub('POST', '/v1/bot/outbox', L.token, { messages: [{ id: 'out_stale', channel: wecomCh, kind: 'reply', text: '离线时写的回复', at: at() }] })
  await sleep(800)
  step('the returned laptop is standby: it may not post for the bot, and nothing of that reaches WeCom', stale.status === 403 && !wecom.sent.some(m => m.text === '离线时写的回复'), stale.json)
  eng.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const s of streams) await s.close()
  await db.end().catch(() => {})
  writeFileSync(join(reportDir, 'c4-wecom.json'), JSON.stringify(wecom.sent.filter(m => m.touser === 'zhangsan'), null, 2))
  writeFileSync(join(reportDir, 'c4-conflicts.json'), JSON.stringify(conflicts, null, 2))
  await env.stop()
}

const failed = writeReport('c4.md', 'C4 日常 bot（宿主侧全链）：企微设提醒 → 拉起云端回合进程 → 双端提醒 → 切到设备 → 离线提醒与切回提示 → 强制回收 → 回线后的冲突 Ticket',
  '工件：`c4-wecom.json`（成员在企微里看到的全部消息）、`c4-conflicts.json`（设备回线后 sync 交还的冲突记录）。引擎和编排器是替身，设备由脚本扮演；真实沙盒里的云端回合进程见 `daily.md`。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C4 FAILED' : 'C4 passed'} — report: e2e/report/c4.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
