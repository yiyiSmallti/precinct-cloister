#!/usr/bin/env node
// PRD 7 · C8: leaving the organization (F7, the whole chain). A member with two devices, a bot conversation, a
// reminder, a synced bot workspace and a running cloud task leaves: every device is revoked and told to wipe (on its
// stream, and with 401 revoked + wipe on any later call), keys and gateway tokens stop working, what still ran for
// them is stopped, and their cloud data is treated as policy says — exported, then destroyed (memory.on_leave:
// export_then_destroy) or destroyed outright (destroy, here for a member an administrator removes). Other members
// are untouched, and the one who left can join again and starts from nothing.
//
// Needs DATABASE_URL only. The orchestrator is a stand-in that records what the bot host asked of it (stop, cancel,
// export and purge of the bot workspace); access, sync and the bot host are the real services.
// Report: e2e/report/c8.md (+ c8-export.json, c8-audit.json).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import pg from 'pg'
import { call, conforms, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const env = await startCloud('c8', {
  bothost: true, sandbox: false, fakeOrch: true, fastPresence: true,
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [3] }, { userid: 'wangwu', name: '王五', department: [3] }]
})
const api = env.bothost!
const { access, sync, wecom } = env
const orch = env.fakeOrch!
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const streams: ReturnType<typeof openStream>[] = []
const admin = (method: string, path: string, body?: unknown) => call(method, access + path, { token: env.adminToken, body })
const audit = async (action: string) => ((await admin('GET', `/v1/admin/audit?action=${action}`)).json ?? []) as any[]
const count = async (table: string, user: string) => Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE org_user_id = $1`, [user])).rows[0].n)
const botRows = async (user: string) => {
  let n = 0
  for (const t of ['bot_instances', 'bot_triggers', 'bot_outbox', 'bot_schedules', 'bot_actions', 'bot_turns', 'bot_wecom_out', 'bot_changes', 'bot_change_heads', 'bot_log']) n += await count(t, user)
  return n
}
const artifacts: { export?: any; audit: any[] } = { audit: [] }

/** Gives a member a bot conversation, a reminder and a synced bot workspace change. */
async function seedBot(user: string, dev: { device: string; token: string }, runner: string) {
  await call('GET', `${api}/v1/bot/instances`, { token: dev.token })
  await sleep(1200)
  const eng = new Engine(env.dailyHost, env.serviceToken)
  await eng.hello(user, runner)
  await call('POST', `${api}/v1/bot/messages`, { token: dev.token, body: { client_msg_id: `cm_${user}`, text: `${user}：记一下，我对花生过敏` } })
  await eng.waitTrigger(t => t.text.includes('花生过敏'))
  await eng.send({ id: `out_${user}_1`, channel: { source: 'client', thread: 'main', address: {} }, kind: 'reply', text: '记住了：你对花生过敏。' })
  await eng.request('schedule.set', { schedule: { id: `sch_${user}`, at: new Date(Date.now() + 6000).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'notify', text: `${user} 的提醒` }, createdBy: { source: 'client', id: user } } })
  // The cloud instance holds the bot lease only after a switch; the device takes it to push a change of its own.
  const res = encodeURIComponent(`bot:${user}`)
  const lease = await call('POST', `${sync}/v1/leases/${res}/acquire`, { token: dev.token, body: { holder: { kind: 'device', id: dev.device } } })
  const push = await call('POST', `${sync}/v1/sync/bot/changes`, { token: dev.token, body: { lease_token: lease.json.lease_token, changes: [{ table: 'memory', pk: `mem_${user}`, op: 'insert', row: { id: `mem_${user}`, kind: 'fact', content: '对花生过敏' }, origin_instance: `bi_cloud_${user}`, at: new Date().toISOString() }] } })
  if (push.status !== 200 || !push.json.changes?.length) throw new Error(`seed bot changes for ${user}: ${push.status} ${JSON.stringify(push.json)}`)
  // And a turn of the bot's main conversation, in its log.
  const turn = [{ seq: 0, type: 'turn/start', time: Date.now(), data: { turn: 1 } }, { seq: 1, type: 'turn/end', time: Date.now(), data: { turn: 1, reason: 'completed', note: `${user}：花生`, raw: 'a\u0000b' } }]
  const log = await call('POST', `${sync}/v1/sync/bot/log`, { token: dev.token, body: { lease_token: lease.json.lease_token, offset: 0, events: turn } })
  if (log.status !== 200 || log.json.length !== 2) throw new Error(`seed bot log for ${user}: ${log.status} ${JSON.stringify(log.json)}`)
  return eng
}

try {
  resetClock()
  step('access, sync and bothost up; the orchestrator is a stand-in', true)
  const A1 = await env.enroll('zhangsan', '张三的笔记本')
  const A2 = await env.enroll('zhangsan', '张三的台式机')
  // A third device that was lost and revoked by the administrator on its own, before zhangsan leaves.
  const A3 = await env.enroll('zhangsan', '张三丢了的平板')
  await admin('POST', `/v1/admin/devices/${A3.device}/revoke`)
  const B = await env.enroll('lisi', '李四的笔记本')
  const C = await env.enroll('wangwu', '王五的笔记本')
  const s1 = openStream(access, A1.token), s2 = openStream(access, A2.token), sB = openStream(access, B.token), sC = openStream(access, C.token)
  streams.push(s1, s2, sB, sC)

  // ---------- what zhangsan has in the cloud ----------
  const engA = await seedBot('zhangsan', A1, 'dr_a')
  const wsRes = encodeURIComponent('workspace:ws_org')
  const wl = await call('POST', `${sync}/v1/leases/${wsRes}/acquire`, { token: A1.token, body: { holder: { kind: 'device', id: A1.device } } })
  await call('PUT', `${sync}/v1/sync/workspaces/ws_org`, { token: A1.token, body: { name: '季度报告', data_class: 'internal' } })
  const gw = await call('POST', `${access}/v1/access/gateway-token`, { token: A1.token, body: { workspace_id: 'ws_org' } })
  const task = await orch.addTask('zhangsan', 'ws_org', 'tkt_a')
  orch.workspaces.set('zhangsan', gzipSync(Buffer.from('stand-in tar of zhangsan\'s bot workspace')))
  const engC = await seedBot('wangwu', C, 'dr_c')
  const before = { zhangsan: await botRows('zhangsan'), wangwu: await botRows('wangwu') }
  const resolveBefore = await call('POST', `${access}/v1/gateway/resolve`, { token: env.gatewaySecret, body: { token: gw.json.gateway_token } })
  const copies = Number((await db.query(`SELECT count(*) AS n FROM device_events e JOIN devices d USING (device_id) WHERE d.org_user_id = 'zhangsan' AND e.event->>'type' = 'outbox.message'`)).rows[0].n)
  step('zhangsan has two devices, a bot conversation with a reminder, a synced bot workspace, an org workspace with a gateway token, a running cloud task; wangwu has a bot too',
    before.zhangsan >= 6 && before.wangwu >= 6 && copies >= 2 && wl.status === 200 && gw.status === 200 && resolveBefore.status === 200, { before, copies, gw: gw.status, resolve: resolveBefore.status })

  // ---------- zhangsan leaves from the laptop ----------
  // A write of the desktop that has passed authentication but waits for the bot workspace's lock (held here), so it
  // reaches its transaction only after the departure.
  const hold = new pg.Client({ connectionString: env.databaseUrl })
  await hold.connect()
  await hold.query('BEGIN')
  await hold.query("SELECT pg_advisory_xact_lock(727004, hashtext('zhangsan|bot:zhangsan'))")
  const stale = call('POST', `${sync}/v1/sync/bot/changes`, { token: A2.token, body: { lease_token: 'lt_none', changes: [
    { table: 'memory', pk: 'mem_stale', op: 'insert', row: { id: 'mem_stale', kind: 'fact', content: '退出之后才写进来的记忆' }, origin_instance: 'bi_dev_a2', at: new Date().toISOString() }] } })
  await sleep(500)
  const leave = await call('POST', `${access}/v1/access/leave`, { token: A1.token })
  await sleep(500)
  await hold.query('COMMIT'); await hold.end()
  const staleRes = await stale
  const wipe1 = await s1.waitFor(f => f.type === 'wipe', 10000)
  const wipe2 = await s2.waitFor(f => f.type === 'wipe', 10000)
  step('POST /v1/access/leave → 204; both of zhangsan\'s devices get device.state revoked and wipe on their streams, also the one that did not ask',
    leave.status === 204 && !!wipe1 && !!wipe2 && s2.frames.some(f => f.type === 'device.state' && f.device_state === 'revoked') && conforms('api#/$defs/server_event', wipe2), [leave.status, s2.frames.map(f => f.type)])
  const again = await Promise.all([
    call('GET', `${access}/v1/access/policy`, { token: A2.token }),
    call('GET', `${api}/v1/bot/instances`, { token: A2.token }),
    call('GET', `${sync}/v1/sync/workspaces`, { token: A1.token }),
    call('POST', `${api}/v1/bot/messages`, { token: A1.token, body: { client_msg_id: 'cm_after', text: '我还在吗' } })
  ])
  step('every later call with either device\'s org_token is 401 revoked with wipe: true, on access, the bot host and sync',
    again.every(r => r.status === 401 && r.json?.error === 'revoked' && r.json.wipe === true && conforms('api#/$defs/error', r.json)), again.map(r => [r.status, r.json]))
  const resolveAfter = await call('POST', `${access}/v1/gateway/resolve`, { token: env.gatewaySecret, body: { token: gw.json.gateway_token } })
  // A sandbox of zhangsan's may have been handed business tokens that are still within their hour.
  const lateTask = await call('POST', `${api}/v1/tasks`, { token: env.bizToken('zhangsan', 'task.launch'), body: {
    workspace_id: 'ws_org', revision: 1, lease_token: wl.json.lease_token, prompt: '退出之后再派一个任务', tier: 'standard', mandate_ref: { mandate_id: 'mdt_late', policy_version: 1, strength: 'explicit' }, data_class: 'internal' } })
  const lateDelivery = await call('POST', `${api}/v1/deliveries`, { token: env.bizToken('zhangsan', 'inbox.post:wangwu'), body: { to_org_user_id: 'wangwu', text: '退出之后的投递' } })
  step('business tokens issued to zhangsan\'s sandboxes before the departure no longer act for them: launching a task and posting to a colleague are 403',
    lateTask.status === 403 && lateDelivery.status === 403 && Number((await db.query("SELECT count(*) AS n FROM tasks WHERE org_user_id = 'zhangsan' AND state IN ('pending', 'running')")).rows[0].n) === 0, [lateTask.json, lateDelivery.json])
  step('the gateway token issued for the org workspace no longer resolves (Gatehouse gets 401)', resolveAfter.status === 401, resolveAfter.json)

  // ---------- cloud data: stopped, exported, destroyed ----------
  const done = await until(async () => (await db.query("SELECT state FROM leave_jobs WHERE org_user_id = 'zhangsan'")).rows[0]?.state === 'done', 30000)
  step('what still ran for zhangsan is stopped: the engine connection is dropped, the daily runner is stopped, the running cloud task is cancelled',
    !!done && orch.dailyStopped.some(x => x.user === 'zhangsan' && !x.purge) && orch.cancelled.includes(task) &&
    (await engA.request('channel.send', { message: { id: 'out_late', channel: { source: 'client', thread: 'main', address: {} }, kind: 'reply', text: '迟到的回复', at: new Date().toISOString() } }, 2000)).timeout === true,
    { stopped: orch.dailyStopped, cancelled: orch.cancelled })
  const mine = await call('POST', `${access}/v1/access/export`, { body: { refresh_token: A2.refresh } })
  artifacts.export = mine.json
  const e = mine.json?.export
  // Each conversation event is its JSON text (jsonb takes no NUL; this one has one).
  const conversation = (e?.bot_conversation ?? []).map((x: string) => JSON.parse(x))
  step('policy says export_then_destroy: zhangsan fetches the export from a device the departure revoked (with its refresh token): the conversation, the reminder, the bot workspace changes and the bot conversation log (an event with a NUL in it as well)',
    mine.status === 200 && e?.org_user_id === 'zhangsan' && e.bot.triggers.some((t: any) => t.text.includes('花生过敏')) && e.bot.outbox.some((m: any) => m.text === '记住了：你对花生过敏。') &&
    e.bot.schedules.some((s: any) => s.id === 'sch_zhangsan') && e.bot_workspace_changes.some((c: any) => c.pk === 'mem_zhangsan') &&
    conversation.map((x: any) => x.seq).join() === '0,1' && conversation[1].data.note === 'zhangsan：花生' && conversation[1].data.raw === 'a\u0000b' && mine.json.has_workspace === true, mine.json)
  const tgz = await call('POST', `${access}/v1/access/export/workspace`, { body: { refresh_token: A1.refresh } })
  step('the bot workspace kept by the orchestrator is part of the export, byte for byte', tgz.status === 200 && tgz.bytes.equals(orch.workspaces.get('zhangsan')!), tgz.status)
  const lostDev = await call('POST', `${access}/v1/access/export`, { body: { refresh_token: A3.refresh } })
  const other = await call('POST', `${access}/v1/access/export`, { body: { refresh_token: C.refresh } })
  const bogus = await call('POST', `${access}/v1/access/export`, { body: { refresh_token: 'rt_not_a_token' } })
  step('nobody else can: the tablet revoked on its own before the departure gets 404, a current member\'s device gets 404, an unknown token 401',
    lostDev.status === 404 && other.status === 404 && bogus.status === 401, [lostDev.status, other.status, bogus.status])
  const meta = await admin('GET', '/v1/admin/users/zhangsan/export')
  const adminRecords = await admin('GET', '/v1/admin/users/zhangsan/export/records')
  const adminWs = await admin('GET', '/v1/admin/users/zhangsan/export/workspace')
  const deniedReads = (await audit('memory.read')).filter(r => r.resource === 'user:zhangsan')
  step('the administrator sees that the export exists and how big it is, but may not read it while policy memory.admin_access is none: both downloads are 403 and audited as denied',
    meta.status === 200 && meta.json.counts.triggers >= 1 && meta.json.has_workspace === true && meta.json.export === undefined && adminRecords.status === 403 && adminWs.status === 403 &&
    deniedReads.length === 2 && deniedReads.every(r => r.result === 'denied' && conforms('audit-record', r)), [meta.json, adminRecords.json, deniedReads])
  const evRows = (await db.query(`SELECT e.event->>'type' AS type, count(*)::int AS n FROM device_events e JOIN devices d USING (device_id) WHERE d.org_user_id = 'zhangsan' GROUP BY 1`)).rows
  step('the copies of the bot\'s messages and turns in the device event log are gone too; only the revocation and wipe events of zhangsan\'s devices remain',
    evRows.length > 0 && evRows.every(r => r.type === 'wipe' || r.type === 'device.state') && evRows.find(r => r.type === 'wipe')?.n === 3, evRows)
  step('a bot workspace write that was already authenticated when zhangsan left is refused once it gets to write (401 revoked): it cannot put memory back',
    staleRes.status === 401 && staleRes.json?.error === 'revoked' && Number((await db.query("SELECT count(*) AS n FROM bot_changes WHERE org_user_id = 'zhangsan'")).rows[0].n) === 0, [staleRes.status, staleRes.json])
  // An engine that comes back for a member who left (a runner that was still starting) is refused at the handshake,
  // so nothing it would write can reach the tables the cleanup just emptied.
  const back = new Engine(env.dailyHost, env.serviceToken)
  const helloBack = await back.hello('zhangsan', 'dr_after')
  const wrote = await back.request('schedule.set', { schedule: { id: 'sch_after', at: new Date(Date.now() + 60000).toISOString(), timezone: 'Asia/Shanghai', action: { kind: 'notify', text: '退出之后新建的提醒' }, createdBy: { source: 'client', id: 'zhangsan' } } }, 5000)
  back.close()
  step('退出之后再连上来的引擎在握手就被拒，它要建的提醒也没有落库',
    helloBack.error?.code === -32012 && !wrote.result && Number((await db.query("SELECT count(*) AS n FROM bot_schedules WHERE org_user_id = 'zhangsan'")).rows[0].n) === 0, [helloBack.error, wrote])
  const left = await botRows('zhangsan')
  step('then everything is destroyed: no bot record of zhangsan is left in the bot host or in sync, and the orchestrator was told to purge the bot workspace',
    left === 0 && orch.dailyStopped.some(x => x.user === 'zhangsan' && x.purge), { left, stopped: orch.dailyStopped })
  await sleep(6500)
  const said = await wecom.say('zhangsan', '我还能在企微里用吗')
  const nojoin = await until(() => wecom.sent.find(m => m.touser === 'zhangsan' && m.text?.includes('还没有加入组织')))
  step('the reminder zhangsan had set does not fire any more; on WeCom they are told they are not in the organization, and no Trigger is made',
    said.status === 200 && !!nojoin && !wecom.sent.some(m => m.text === 'zhangsan 的提醒') && (await count('bot_triggers', 'zhangsan')) === 0, wecom.sent.filter(m => m.touser === 'zhangsan'))
  const orgWs = (await db.query("SELECT 1 FROM org_workspaces WHERE org_user_id = 'zhangsan' AND workspace_id = 'ws_org'")).rowCount
  const keys = (await db.query("SELECT key_version, retired_at FROM workspace_keys WHERE org_user_id = 'zhangsan'")).rows
  step('the organization workspace stays (it is the organization\'s); zhangsan\'s workspace key is retired, so no device gets it again', orgWs === 1 && keys.length === 1 && !!keys[0].retired_at, { orgWs, keys })
  const trail = [...await audit('org.leave'), ...await audit('memory.export'), ...await audit('memory.destroy')].filter(r => r.resource.includes('zhangsan'))
  step('audited: org.leave by zhangsan (with the policy version and what happens to the data), memory.export (made by the bot host, fetched by zhangsan), memory.destroy (bot host and sync)',
    trail.some(r => r.action === 'org.leave' && r.actor === 'zhangsan' && /export_then_destroy/.test(r.reason) && r.policy_version >= 1) && trail.some(r => r.action === 'memory.export' && r.on_behalf_of === 'zhangsan') &&
    trail.filter(r => r.action === 'memory.export' && r.actor === 'zhangsan').length === 2 &&
    trail.filter(r => r.action === 'memory.destroy').map(r => r.origin).sort().join() === 'bothost,sync' && trail.every(r => conforms('audit-record', r)), trail)

  // ---------- others are untouched ----------
  await call('POST', `${api}/v1/bot/messages`, { token: C.token, body: { client_msg_id: 'cm_c2', text: '我还在' } })
  const cOk = await engC.waitTrigger(t => t.text === '我还在')
  const cRem = await sC.waitFor(f => f.type === 'outbox.message' && f.message.text === 'wangwu 的提醒', 15000)
  step('wangwu is untouched: same bot records, the engine still attached and getting messages, the reminder fires, no wipe',
    (await botRows('wangwu')) >= before.wangwu && !!cOk && !!cRem && !sC.frames.some(f => f.type === 'wipe') && !sB.frames.some(f => f.type === 'wipe'), sC.frames.map(f => f.type))

  // ---------- an administrator removes lisi; policy now says destroy ----------
  const layer = (await admin('GET', '/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  await admin('PUT', `/v1/admin/policy/layers/edition/${layer.target}`, { rules: { ...layer.rules, memory: { ...layer.rules.memory, on_leave: 'destroy' } } })
  const engB = await seedBot('lisi', B, 'dr_b')
  const rm = await admin('POST', '/v1/admin/users/lisi/remove')
  const wipeB = await sB.waitFor(f => f.type === 'wipe', 10000)
  const doneB = await until(async () => (await db.query("SELECT state FROM leave_jobs WHERE org_user_id = 'lisi'")).rows[0]?.state === 'done', 30000)
  const noExp = await admin('GET', '/v1/admin/users/lisi/export')
  const rmAudit = (await audit('org.remove')).find(r => r.resource === 'user:lisi')
  step('removed by an administrator with on_leave: destroy → lisi\'s device is wiped, the cloud data is destroyed without an export (404), audited as org.remove on lisi\'s behalf',
    rm.status === 200 && rm.json.mode === 'destroy' && !!wipeB && !!doneB && (await botRows('lisi')) === 0 && noExp.status === 404 &&
    rmAudit?.actor === 'admin' && rmAudit.on_behalf_of === 'lisi' && !(await audit('memory.export')).some(r => r.resource === 'user:lisi'), [rm.json, noExp.status, rmAudit])
  const twice = await admin('POST', '/v1/admin/users/lisi/remove')
  const nobody = await admin('POST', '/v1/admin/users/nobody/remove')
  step('removing someone who already left → 409; an unknown member → 404', twice.status === 409 && nobody.status === 404, [twice.json, nobody.json])
  engB.close()

  // ---------- the export is handed over and deleted ----------
  const layer2 = (await admin('GET', '/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  await admin('PUT', `/v1/admin/policy/layers/edition/${layer2.target}`, { rules: { ...layer2.rules, memory: { ...layer2.rules.memory, admin_access: 'read' } } })
  const readNow = await admin('GET', '/v1/admin/users/zhangsan/export/records')
  step('once policy sets memory.admin_access to read, the administrator can read the export (audited as memory.read, ok)',
    readNow.status === 200 && readNow.json.bot.triggers.some((t: any) => t.text.includes('花生过敏')) && (await audit('memory.read')).some(r => r.resource === 'user:zhangsan' && r.result === 'ok'), readNow.status)
  const del = await admin('DELETE', '/v1/admin/users/zhangsan/export')
  const gone = await admin('GET', '/v1/admin/users/zhangsan/export')
  const goneMine = await call('POST', `${access}/v1/access/export`, { body: { refresh_token: A2.refresh } })
  step('the administrator deletes the export when it is no longer needed (audited as destroyed); after that nobody can fetch it',
    del.status === 204 && gone.status === 404 && goneMine.status === 404 && (await audit('memory.destroy')).some(r => r.reason === 'leave export deleted'), [del.status, gone.status, goneMine.status])

  // ---------- joining while a departure is still committing ----------
  // A departure of lisi that holds the member's row and has written its cleanup job, but has not committed yet.
  const dep = new pg.Client({ connectionString: env.databaseUrl })
  await dep.connect()
  await dep.query('BEGIN')
  await dep.query("SELECT 1 FROM users WHERE org_user_id = 'lisi' FOR UPDATE")
  await dep.query("INSERT INTO leave_jobs(job_id, org_user_id, mode, requested_by) VALUES ('leave_inflight', 'lisi', 'destroy', 'admin')")
  const code = await env.wecomCode('lisi')
  const joining = call('POST', `${access}/v1/access/join`, { body: { code, device: { name: '李四的新电脑', platform: 'windows' } } })
  await sleep(800)
  await dep.query('COMMIT'); await dep.end()
  const joined = await joining
  const lisiNow = (await db.query("SELECT left_at IS NOT NULL AS left, (SELECT count(*)::int FROM devices WHERE org_user_id = 'lisi' AND state IN ('pending', 'approved')) AS devices FROM users WHERE org_user_id = 'lisi'")).rows[0]
  step('a join that overlaps a departure waits for it and is then refused (409) while the cleanup is pending: no device is registered and the member stays out',
    joined.status === 409 && joined.json?.error === 'conflict' && lisiNow.left === true && lisiNow.devices === 0, [joined.status, joined.json, lisiNow])
  await until(async () => (await db.query("SELECT state FROM leave_jobs WHERE job_id = 'leave_inflight'")).rows[0]?.state === 'done', 30000)

  // ---------- joining again starts from nothing ----------
  const R = await env.enroll('zhangsan', '张三的新电脑')
  const inst = await call('GET', `${api}/v1/bot/instances`, { token: R.token })
  const keysR = (await db.query("SELECT key_version, retired_at FROM workspace_keys WHERE org_user_id = 'zhangsan' ORDER BY key_version")).rows
  const oldToken = await call('GET', `${access}/v1/access/devices/self`, { token: A1.token })
  step('zhangsan joins again with a new device: a fresh cloud bot with no earlier records, a new workspace key version (the retired one is not issued), the old devices stay revoked',
    !!R.token && inst.status === 200 && inst.json.length === 1 && inst.json[0].state === 'active' && (await count('bot_triggers', 'zhangsan')) === 0 && (await count('bot_outbox', 'zhangsan')) === 0 &&
    keysR.length === 2 && !!keysR[0].retired_at && !keysR[1].retired_at && oldToken.status === 401, { inst: inst.json, keysR, old: oldToken.status })
  artifacts.audit = [...await audit('org.leave'), ...await audit('org.remove'), ...await audit('memory.export'), ...await audit('memory.destroy'), ...await audit('memory.read')]
  engA.close(); engC.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  for (const s of streams) await s.close()
  await db.end().catch(() => {})
  writeFileSync(join(reportDir, 'c8-export.json'), JSON.stringify(artifacts.export ?? null, null, 2))
  writeFileSync(join(reportDir, 'c8-audit.json'), JSON.stringify(artifacts.audit, null, 2))
  await env.stop()
}

const failed = writeReport('c8.md', 'C8 退出组织（F7 全链路）：设备撤销与清除、令牌与密钥失效、云端数据按策略导出并销毁、管理员移除、重新加入',
  '工件：`c8-export.json`（管理员拿到的导出）、`c8-audit.json`（退出、移除、导出、销毁的审计）。编排器是替身（记录 bothost 要它停止、取消、导出、清除的请求）；access、sync、bothost 是真实服务，引擎是替身。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C8 FAILED' : 'C8 passed'} — report: e2e/report/c8.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
