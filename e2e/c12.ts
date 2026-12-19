#!/usr/bin/env node
// PRD 7 · C12 (ADR 0008 acceptance 2, server side): a project Issue for a member whose bot runs on their device.
// The Issue is dispatched straight to the device (no inbox offer); the member's engine accepts and plans, and its
// ticket row in awaiting_start puts the Issue into 待确认. Only the assignee starts or returns it; a start reaches the
// engine as plan.update; a return (the engine's return-<ticketId> ignore Decision) puts the Issue back to 待分派;
// the report's executors land in the timeline. The device-side push of a code branch and the human PR need a real
// Gitea (C10) and the cloister plugin's own tests; they are not here.
//
// Ways this can fail, each a step below: the member still gets an inbox offer; no Trigger reaches their bot; the
// awaiting ticket row leaves the Issue in 已分派; someone else can start or return it; the
// start never reaches the engine; a running row does not move the Issue on; a return leaves the Issue stuck; the
// executors note is lost; a blocked Issue retried in the member's Index (a new Assignment on the same Ticket, no new
// dispatch) stays 受阻 with the old reason while the work runs, or that start undoes a stall the watchdog flags later; the device's file delivery cannot be promoted on approval; a 退回 Decision of an earlier
// dispatch unassigns a later one; a cloud task launch for an Issue not started takes the device's lease anyway;
// confirming or reassigning skips an unfinished blocker; a member already on the cloud bot is moved to the device;
// a board 开工 for a cloud bot reaches the engine without the Ticket id; a confirmed engine proposal keeps the bot
// as its creator.
//
// Needs DATABASE_URL only. The member's device engine is played by this script over Sync (bot lease + changes).
// Report: e2e/report/c12.md.
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { connect, migrate } from '@precinct/cloister-access/db'
import { call, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine } from './engine.ts'

const env = await startCloud('c12', {
  bothost: true, project: true, sandbox: false, fakeOrch: true, projectEnv: { GITEA_URL: '' },
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [2] }]
})
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const now = () => new Date().toISOString()
const within = async <T>(read: () => Promise<T | undefined>, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await read(); if (v !== undefined && v !== null && v !== false) return v }
  return undefined
}

try {
  resetClock()
  const owner = await env.enroll('zhangsan', '张三的笔记本')
  const B = await env.enroll('lisi', '李四的笔记本')
  const projects = (method: string, path: string, token: string, body?: object) => call(method, env.project + '/v1/projects' + path, { token, body })

  const reg = await call('POST', env.bothost + '/v1/bot/instances', { token: B.token, body: { device_id: B.device } })
  const inst = (await db.query("SELECT kind, state FROM bot_instances WHERE org_user_id='lisi' AND kind='device'")).rows[0]
  step('lisi\'s first device bot instance becomes the primary (daily_bot.default_primary is device by default)', reg.status < 300 && inst?.state === 'active', [reg.json, inst])

  const project = (await projects('POST', '', owner.token, { name: '季度报告' })).json
  await projects('POST', `/${project.id}/members`, owner.token, { user_id: 'lisi' })
  const board = async () => (await projects('GET', `/${project.id}/board`, owner.token)).json
  const issueOf = async (id: string) => (await board()).issues.find((i: any) => i.id === id)
  const newIssue = async (title: string) => (await projects('POST', `/${project.id}/issues`, owner.token, { title, body: title, assignee: 'lisi', kind: 'file', review: true })).json.id as string

  // ---------- dispatched to the device ----------
  const a = await newIssue('汇总三季度数据')
  const trig = await within(async () => (await db.query("SELECT trigger FROM bot_triggers WHERE org_user_id='lisi' AND trigger->'meta'->>'issue_id'=$1", [a])).rows[0]?.trigger)
  const offers = Number((await db.query('SELECT count(*) AS n FROM project_assignment_offers WHERE issue_id=$1', [a])).rows[0].n)
  const timeline = (await board()).events.filter((e: any) => e.issue_id === a).map((e: any) => e.kind ?? e.type ?? e.reason)
  step('the Issue goes straight to lisi\'s bot as issue.assigned, without an inbox offer, and the timeline says dispatch_device',
    !!trig && trig.meta.kind === 'issue.assigned' && offers === 0 && JSON.stringify((await board()).events).includes('dispatch_device'), { trig, offers, issue: (await db.query('SELECT state, trigger_id FROM issues WHERE id=$1', [a])).rows[0], events: (await db.query('SELECT * FROM issue_events WHERE issue_id=$1', [a])).rows, outbox: (await db.query('SELECT attempts, last_error, sent_at FROM project_outbox WHERE issue_id=$1', [a])).rows })

  // ---------- the member's engine on the device: accept and plan, waiting for 开工 ----------
  // Becoming the primary moved the bot lease to this device; the device takes its token as the plugin does.
  const lease = await call('POST', env.sync + '/v1/leases/bot:lisi/reclaim', { token: B.token, body: { to: { kind: 'device', id: B.device }, reason: 'c12 device engine' } })
  const leaseToken = lease.json?.lease_token
  const origin = reg.json?.instance_id
  const ticket = `tkt_${randomUUID()}`, asg = `asg_${randomUUID()}`, threadKey = `org:issue:${a}`
  const ticketRow = (extra: Record<string, unknown>, assignment: Record<string, unknown>) => ({
    table: 'ticket', pk: { id: ticket }, op: 'update', at: now(),
    row: { id: ticket, value: JSON.stringify({ id: ticket, title: trig.text, decisionId: `dcs_${ticket}`, origin: { triggerId: trig.id, triggerIds: [trig.id] },
      follows: [{ thread: threadKey, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(),
      executor: 'codex-native', assignments: [{ id: asg, createdAt: now(), ...assignment }], ...extra }) }
  })
  const push = (changes: object[]) => call('POST', env.sync + '/v1/sync/bot/changes', { token: B.token, body: { lease_token: leaseToken,
    changes: changes.map(ch => ({ origin_instance: origin, ...ch })) } })
  const pushed = await push([ticketRow({ awaitingStart: true }, { state: 'pending' }), {
    table: 'thread', pk: { key: threadKey }, op: 'update', at: now(),
    row: { key: threadKey, value: JSON.stringify({ key: threadKey, ref: { source: 'org', id: `issue:${a}` }, subscriptions: [ticket], correlated: [], pending: [], meta: {}, createdAt: now() }) } }])
  const awaiting = await within(async () => (await issueOf(a))?.state === 'awaiting')
  step('the device engine\'s ticket row in awaiting_start puts the Issue into 待确认', lease.status === 200 && pushed.status < 300 && !!awaiting, [lease.status, pushed.json, await issueOf(a)])

  // ---------- only the assignee ----------
  const ownerStart = await projects('POST', `/${project.id}/issues/${a}/start`, owner.token, {})
  step('the creator cannot start it (403)', ownerStart.status === 403, ownerStart.json)
  const start = await projects('POST', `/${project.id}/issues/${a}/start`, B.token, {})
  const control = await within(async () => (await db.query("SELECT project_control FROM bot_triggers WHERE org_user_id='lisi' AND project_control->>'method'='plan.update'")).rows[0]?.project_control)
  step('lisi\'s 开工 reaches the engine as plan.update {kind:"start"} for that Ticket', start.status < 300 && control?.params?.change?.kind === 'start' && control.params.expectedTicketId === ticket, [start.json, control])
  await push([ticketRow({}, { state: 'running', startedAt: now() })])
  const running = await within(async () => (await issueOf(a))?.state === 'running')
  step('once the Worker runs (the ticket row\'s Assignment running) the Issue is 进行中', !!running, await issueOf(a))
  await push([ticketRow({}, { state: 'running', startedAt: now(),
    report: { state: 'progress', summary: '数据已汇总，在写结论', at: now(), executors: [{ executor: 'codex-native', summary: '汇总了三季度数据' }] } })])
  const note = await within(async () => (await board()).events.find((e: any) => e.issue_id === a && JSON.stringify(e).includes('codex-native')))
  step('the report\'s executors are written into the Issue timeline', !!note, note)

  // ---------- 受阻后在成员的 Index 里重试 ----------
  // lisi's host refused to start the work (here: no local workspace for the repository), so the bot reports blocked and
  // keeps the Issue. Retrying in Index (orchestrator_ticket_retry) ends that Assignment and runs a new one on the same
  // Ticket; the cloud sends nothing new.
  const r = await newIssue('整理客户名单')
  const trigR = await within(async () => (await db.query("SELECT trigger FROM bot_triggers WHERE org_user_id='lisi' AND trigger->'meta'->>'issue_id'=$1", [r])).rows[0]?.trigger)
  const ticketR = `tkt_${randomUUID()}`, threadR = `org:issue:${r}`, refused = `asg_${randomUUID()}`, retried = `asg_${randomUUID()}`
  const reason = '本机没有这个仓库的工作区，没法开始'
  const rowR = (assignments: object[], extra: Record<string, unknown> = {}) => ({ table: 'ticket', pk: { id: ticketR }, op: 'update', at: now(),
    row: { id: ticketR, value: JSON.stringify({ id: ticketR, title: trigR.text, decisionId: `dcs_${ticketR}`, origin: { triggerId: trigR.id, triggerIds: [trigR.id] },
      follows: [{ thread: threadR, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(), executor: 'codex-native', assignments, ...extra }) } })
  await push([rowR([{ id: refused, state: 'pending', createdAt: now() }], { awaitingStart: true }), {
    table: 'thread', pk: { key: threadR }, op: 'update', at: now(),
    row: { key: threadR, value: JSON.stringify({ key: threadR, ref: { source: 'org', id: `issue:${r}` }, subscriptions: [ticketR], correlated: [], pending: [], meta: {}, createdAt: now() }) } }])
  await within(async () => (await issueOf(r))?.state === 'awaiting')
  await projects('POST', `/${project.id}/issues/${r}/start`, B.token, {})
  await push([rowR([{ id: refused, state: 'running', createdAt: now(), startedAt: now() }])])
  await within(async () => (await issueOf(r))?.state === 'running')
  const refusedRun = { id: refused, state: 'running', createdAt: now(), startedAt: now(), report: { state: 'blocked', summary: reason, at: now() } }
  await push([rowR([refusedRun])])
  const timelineR = async () => (await board()).events.filter((e: any) => e.issue_id === r)
  const blockedR = await within(async () => { const i = await issueOf(r); return i?.state === 'blocked' ? i : undefined })
  const blockedAt = (await timelineR()).at(-1)
  step('a blocked report (the host refused to start) puts the Issue in 受阻 with the reason, still on lisi and the same Ticket',
    blockedR?.assignee === 'lisi' && blockedR.ticket_id === ticketR && blockedAt?.event === 'blocked' && blockedAt.detail?.summary === reason,
    { issue: blockedR ?? await issueOf(r), last: blockedAt })

  const ended = { ...refusedRun, state: 'ended', endedAt: now() }
  await push([rowR([ended, { id: retried, state: 'pending', createdAt: now() }])])
  await push([rowR([ended, { id: retried, state: 'running', createdAt: now(), startedAt: now() }])])
  const resumed = await within(async () => { const i = await issueOf(r); return i?.state === 'running' ? i : undefined })
  const resumedAt = (await timelineR()).at(-1)
  const dispatches = Number((await db.query("SELECT count(*) AS n FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='issue.assigned'", [r])).rows[0].n)
  step('retried in Index, the new Assignment\'s start puts the Issue back to 进行中 with no reason left, on the same dispatch',
    resumed?.assignee === 'lisi' && resumed.ticket_id === ticketR && resumed.generation === blockedR?.generation && resumed.anomaly === null &&
      resumed.blocked_reason === null && resumedAt?.event === 'started' && dispatches === 1,
    { issue: resumed ?? await issueOf(r), last: resumedAt, dispatches })

  // The watchdog flags the new Assignment as stalled (its table as the watchdog service creates it, and the row it
  // writes once it has told the member). The same Assignment's next row, a turn ended with still no report, must not
  // take the flag back.
  const pool = connect(env.databaseUrl)
  await migrate(pool, fileURLToPath(new URL('../services/watchdog/migrations', import.meta.url))).finally(() => pool.end())
  await db.query("INSERT INTO watchdog_ticket_actions(org_user_id, ticket_id, assignment_id, mark, rule, detail, state) VALUES ('lisi', $1, $2, $3, 'turns', '连续 8 个回合没有报告', 'done')",
    [ticketR, retried, now()])
  const stalled = await within(async () => (await issueOf(r))?.state === 'blocked', 15000)
  await push([rowR([ended, { id: retried, state: 'running', createdAt: now(), startedAt: now(), idleAt: now() }])])
  const head = Number((await db.query("SELECT last_seq FROM bot_change_heads WHERE org_user_id='lisi'")).rows[0].last_seq)
  const seen = await within(async () => Number((await db.query("SELECT last_seq FROM project_bot_cursor WHERE org_user_id='lisi'")).rows[0]?.last_seq) >= head)
  const still = await issueOf(r)
  step('a stall the watchdog flags on that Assignment stays 受阻 when its next row (a turn ended, no report) arrives',
    !!stalled && !!seen && still?.state === 'blocked' && (await timelineR()).at(-1)?.event === 'stalled', { issue: still, last: (await timelineR()).at(-1) })

  // ---------- 退回 ----------
  const b = await newIssue('写四季度计划')
  const trigB = await within(async () => (await db.query("SELECT trigger FROM bot_triggers WHERE org_user_id='lisi' AND trigger->'meta'->>'issue_id'=$1", [b])).rows[0]?.trigger)
  const ticketB = `tkt_${randomUUID()}`, threadB = `org:issue:${b}`
  await push([{ table: 'ticket', pk: { id: ticketB }, op: 'update', at: now(), row: { id: ticketB, value: JSON.stringify({ id: ticketB, title: trigB.text, decisionId: `dcs_${ticketB}`,
    origin: { triggerId: trigB.id, triggerIds: [trigB.id] }, follows: [{ thread: threadB, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(),
    awaitingStart: true, assignments: [{ id: `asg_${randomUUID()}`, state: 'pending', createdAt: now() }] }) } }, {
    table: 'thread', pk: { key: threadB }, op: 'update', at: now(),
    row: { key: threadB, value: JSON.stringify({ key: threadB, ref: { source: 'org', id: `issue:${b}` }, subscriptions: [ticketB], correlated: [], pending: [], meta: {}, createdAt: now() }) } }])
  await within(async () => (await issueOf(b))?.state === 'awaiting')
  const ret = await projects('POST', `/${project.id}/issues/${b}/return`, B.token, { reason: '这周排不开' })
  const decision = `dcs_${randomUUID()}`
  await push([{ table: 'decision', pk: { id: decision }, op: 'insert', at: now(), row: { id: decision, thread: threadB, value: JSON.stringify({
    id: decision, evalId: `return-${ticketB}`, threadKey: threadB, triggerIds: [trigB.id], kind: 'ignore', strength: 'explicit', reason: '这周排不开', at: now(), policyVersion: '1' }) } }])
  const back = await within(async () => (await issueOf(b))?.state === 'pending')
  step('lisi\'s 退回 goes to the engine, and its return-<ticketId> ignore Decision puts the Issue back to 待分派', ret.status < 300 && !!back, [ret.json, await issueOf(b)])
  // ---------- the device's file delivery is promoted on approval ----------
  const content = Buffer.from('# 三季度汇总\n收入 120 万\n')
  const hash = createHash('sha256').update(content).digest('hex')
  await call('PUT', `${env.sync}/v1/sync/blobs/${hash}`, { token: B.token, raw: content })
  const fd = await projects('POST', `/${project.id}/issues/${a}/file-delivery`, B.token, { entries: [{ path: '三季度汇总.md', sha256: hash, size: content.length }] })
  await push([ticketRow({}, { state: 'running', startedAt: now(),
    report: { state: 'ready', summary: '汇总完成', at: now(), deliverable: { kind: 'file', revision: fd.json?.revision, paths: ['三季度汇总.md'] } } })])
  const delivery = await within(async () => (await board()).deliveries?.find((d: any) => d.issue_id === a && d.state === 'open'))
  const approved = await projects('POST', `/${project.id}/issues/${a}/reviews`, owner.token, { action: 'approve', text: '可以', delivery_id: delivery?.id })
  const promoted = (await db.query('SELECT revision, entries FROM revisions WHERE org_user_id=$1 AND workspace_id=$2 ORDER BY revision DESC LIMIT 1', [`project:${project.id}`, project.id])).rows[0]
  step('lisi\'s device file delivery (file-delivery + ready report naming it) is promoted to project revision 1 when approved, and the Issue completes',
    fd.status === 201 && !!delivery && approved.status === 200 && approved.json?.state === 'completed' && promoted?.revision === 1 && promoted.entries?.[0]?.sha256 === hash,
    { fd: fd.json, delivery, approved: approved.json, promoted, issue: await issueOf(a) })

  // ---------- a 退回 Decision of an earlier dispatch does not unassign the next one ----------
  await projects('POST', `/${project.id}/issues/${b}/assign`, owner.token, { assignee: 'lisi' })
  const trigB2 = await within(async () => (await db.query("SELECT trigger FROM bot_triggers WHERE org_user_id='lisi' AND trigger->'meta'->>'issue_id'=$1 AND trigger_id<>$2", [b, trigB.id])).rows[0]?.trigger)
  const ticketB2 = `tkt_${randomUUID()}`
  await push([{ table: 'ticket', pk: { id: ticketB2 }, op: 'update', at: now(), row: { id: ticketB2, value: JSON.stringify({ id: ticketB2, title: trigB2.text, decisionId: `dcs_${ticketB2}`,
    origin: { triggerId: trigB2.id, triggerIds: [trigB2.id] }, follows: [{ thread: threadB, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(),
    awaitingStart: true, assignments: [{ id: `asg_${randomUUID()}`, state: 'pending', createdAt: now() }] }) } }, {
    table: 'thread', pk: { key: threadB }, op: 'update', at: now(),
    row: { key: threadB, value: JSON.stringify({ key: threadB, ref: { source: 'org', id: `issue:${b}` }, subscriptions: [ticketB2], correlated: [], pending: [], meta: {}, createdAt: now() }) } }])
  const again = await within(async () => (await issueOf(b))?.state === 'awaiting')
  const replayed = `dcs_${randomUUID()}`
  await push([{ table: 'decision', pk: { id: replayed }, op: 'insert', at: now(), row: { id: replayed, thread: threadB, value: JSON.stringify({
    id: replayed, evalId: `return-${ticketB}`, threadKey: threadB, triggerIds: [trigB.id], kind: 'ignore', strength: 'explicit', reason: '这周排不开', at: now(), policyVersion: '1' }) } }])
  await sleep(1500)
  const kept = (await db.query('SELECT state, assignee, ticket_id FROM issues WHERE id=$1', [b])).rows[0]
  step('a late return-<old ticket> Decision leaves the re-dispatched Issue in 待确认 on its new Ticket',
    !!again && kept?.state === 'awaiting' && kept.ticket_id === ticketB2 && kept.assignee === 'lisi',
    { again, kept, trigB2: trigB2?.id, events: (await db.query('SELECT * FROM issue_events WHERE issue_id=$1 ORDER BY 1', [b])).rows })

  // ---------- a cloud task for an Issue that has not started leaves the device's lease alone ----------
  const wsRes = encodeURIComponent('workspace:ws_c12')
  const wl = await call('POST', `${env.sync}/v1/leases/${wsRes}/acquire`, { token: B.token, body: { holder: { kind: 'device', id: B.device } } })
  await call('POST', `${env.sync}/v1/sync/workspaces/ws_c12/revisions`, { token: B.token, body: { lease_token: wl.json?.lease_token, parent: 0, entries: [{ path: 'notes.md', sha256: hash, size: content.length }] } })
  const early = await call('POST', env.bothost + '/v1/tasks', { token: B.token, body: { workspace_id: 'ws_c12', revision: 1, ticket_id: ticketB2, issue_id: b, prompt: '写四季度计划',
    tier: 'standard', mandate_ref: { mandate_id: 'mdt_c12', policy_version: 1, strength: 'explicit' }, data_class: 'internal' } })
  const held = (await call('GET', `${env.sync}/v1/leases/${wsRes}`, { token: B.token })).json
  step('POST /v1/tasks for an Issue still in 待确认 is 409, and the workspace lease stays with lisi\'s device',
    early.status === 409 && held?.state === 'held' && held.holder?.kind === 'device' && held.holder.id === B.device, [early.json, held])

  // ---------- blockers hold across confirm and reassign ----------
  const dec = `dcs_${randomUUID()}`
  await db.query("INSERT INTO org_bot_decisions(decision_id,trigger_id,kind,would_accept,reason,decision,at) VALUES ($1,$2,'ignore',true,'建议立项','{}',now())", [dec, `trg_${randomUUID()}`])
  const proposal = (await projects('POST', `/${project.id}/issues`, owner.token, { title: '写年度总结', body: '写年度总结', assignee: 'lisi', kind: 'file', review: true, decision_id: dec, blocked_by: [b] })).json
  await projects('POST', `/${project.id}/issues/${proposal.id}/confirm`, owner.token, {})
  const waiting = (await projects('POST', `/${project.id}/issues`, owner.token, { title: '排年度预算', body: '排年度预算', assignee: 'lisi', kind: 'file', review: true, blocked_by: [b] })).json
  await projects('POST', `/${project.id}/issues/${waiting.id}/assign`, owner.token, { assignee: 'zhangsan' })
  await sleep(1000)
  const held2 = (await db.query('SELECT id, state, assignee, trigger_id FROM issues WHERE id=ANY($1::text[]) ORDER BY id', [[proposal.id, waiting.id]])).rows
  const leaked = Number((await db.query("SELECT count(*) AS n FROM project_outbox WHERE issue_id=ANY($1::text[]) AND payload->>'kind'='issue.assigned'", [[proposal.id, waiting.id]])).rows[0].n)
  step('confirming a proposal and reassigning an Issue whose blocker is unfinished both keep it 受阻, with nothing dispatched',
    held2.length === 2 && held2.every((r: any) => r.state === 'blocked' && !r.trigger_id) && held2.find((r: any) => r.id === waiting.id)?.assignee === 'zhangsan' && leaked === 0,
    { held2, leaked })

  // ---------- a member already on the cloud bot ----------
  const eng = new Engine(env.dailyHost, env.serviceToken)
  const hello = await eng.hello('zhangsan', 'dr_c12_zhangsan')
  const regA = await call('POST', env.bothost + '/v1/bot/instances', { token: owner.token, body: { device_id: owner.device } })
  const zs = (await db.query("SELECT kind, state FROM bot_instances WHERE org_user_id='zhangsan' ORDER BY kind")).rows
  step('zhangsan, whose cloud bot already ran, keeps it as primary when he registers his first device',
    !!hello.result && regA.status < 300 && zs.find((r: any) => r.kind === 'cloud')?.state === 'active' && zs.find((r: any) => r.kind === 'device')?.state === 'standby', [hello, zs])

  const z = (await projects('POST', `/${project.id}/issues`, owner.token, { title: '审定报告封面', body: '审定报告封面', assignee: 'zhangsan', kind: 'file', review: true })).json.id as string
  const trigZ = await eng.waitTrigger(t => t.meta?.issue_id === z)
  const ticketZ = `tkt_${randomUUID()}`, threadZ = `org:issue:${z}`
  const pushedZ = trigZ && await eng.request('replica.push', { changes: [{ table: 'ticket', pk: { id: ticketZ }, op: 'update', at: now(), row: { id: ticketZ, value: JSON.stringify({ id: ticketZ, title: trigZ.text,
    decisionId: `dcs_${ticketZ}`, origin: { triggerId: trigZ.id, triggerIds: [trigZ.id] }, follows: [{ thread: threadZ, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(),
    awaitingStart: true, assignments: [{ id: `asg_${randomUUID()}`, state: 'pending', createdAt: now() }] }) } }, {
    table: 'thread', pk: { key: threadZ }, op: 'update', at: now(),
    row: { key: threadZ, value: JSON.stringify({ key: threadZ, ref: { source: 'org', id: `issue:${z}` }, subscriptions: [ticketZ], correlated: [], pending: [], meta: {}, createdAt: now() }) } }] })
  await within(async () => (await issueOf(z))?.state === 'awaiting')
  const startZ = await projects('POST', `/${project.id}/issues/${z}/start`, owner.token, {})
  const planZ = await within(async () => eng.got.find(f => f.method === 'plan.update'))
  step('zhangsan\'s board 开工 reaches his cloud engine as plan.update { id: <Ticket>, change: { kind: "start" } }',
    startZ.status < 300 && planZ?.params?.id === ticketZ && planZ.params.change?.kind === 'start', { pushedZ, trigZ: trigZ?.id, startZ: startZ.json, planZ, issue: await issueOf(z),
      changes: (await db.query("SELECT * FROM bot_changes WHERE org_user_id='zhangsan' ORDER BY 1 DESC LIMIT 3")).rows })

  const proposed = await eng.request('issue.propose', { ticketId: ticketZ, title: '补一页目录', body: '补一页目录', assignee: 'lisi' })
  const pid = proposed.result?.proposalId
  await projects('POST', `/${project.id}/issues/${pid}/confirm`, B.token, {})
  const confirmed = (await db.query('SELECT creator, proposed_by, state FROM issues WHERE id=$1', [pid])).rows[0]
  step('an engine proposal confirmed by lisi has lisi as its creator and keeps bot:zhangsan as proposed_by',
    confirmed?.creator === 'lisi' && confirmed.proposed_by === 'bot:zhangsan' && confirmed.state !== 'proposed', { proposed, confirmed })
  eng.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await db.end().catch(() => {})
  await env.stop()
}

const failed = writeReport('c12.md', 'C12 项目 Issue 在成员本机执行（服务端）：直接派到设备、待确认、只有负责人开工或退回、执行者进时间线',
  '成员设备上的引擎由脚本扮演：持 bot 租约经 Sync 写 ticket/thread/decision 行。代码分支推送与人工 PR 需要真实 Gitea（C10）与 cloister 插件自己的测试，不在这里。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C12 FAILED' : 'C12 passed'} — report: e2e/report/c12.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
