// Isolated HTTP, SSE persistence and daily-host wire scenario. Run against a temporary PostgreSQL database.
import assert from 'node:assert/strict'
import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect, migrate } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { loadContracts } from '@precinct/cloister-contracts'
import { ensureEdition } from '@precinct/cloister-access/policy'
import { TokenSigner } from '@precinct/cloister-access/crypto'
import { buildApp } from '../src/app.ts'
import { DailyHost } from '../src/daily.ts'
import { loadConfig } from '../src/config.ts'
import { TaskEventPusher } from '../src/push.ts'
import { buildApp as buildSync } from '../../sync/src/app.ts'
import { BlobStore } from '../../sync/src/blobs.ts'
import { loadConfig as syncConfig } from '../../sync/src/config.ts'

const adminUrl = new URL(process.env.DATABASE_URL!)
assert(adminUrl.searchParams.get('host')?.startsWith('/'), 'Use an isolated PostgreSQL Unix socket')
const admin = connect(adminUrl.href)
const database = 'bothost_m7_' + randomUUID().replaceAll('-', '')
await admin.query('CREATE DATABASE ' + database)
adminUrl.pathname = '/' + database
const db = connect(adminUrl.href)
const blobDir = await mkdtemp(join(tmpdir(), 'cloister-bothost-e2e-'))
const sockets = new Set<net.Socket>()
const contracts = loadContracts()
const checks: string[] = []
const token = randomUUID()
const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const env = { DATABASE_URL: adminUrl.href, CLOISTER_SERVICE_TOKEN: token, CLOISTER_SIGNING_KEY: pem, CLOISTER_ORG_ID: 'org_m7',
  CLOISTER_BLOB_DIR: blobDir, CLOISTER_DAILY_HOST_PORT: '0', HOST: '127.0.0.1', CLOISTER_LOCAL_TASKS: 'off',
  WECOM_BOT_ID: 'bot_e2e', WECOM_BOT_SECRET: randomUUID(), WECOM_BOT_WS_URL: 'ws://127.0.0.1:1' }
let host: ReturnType<typeof buildApp> | undefined
let sync: ReturnType<typeof buildSync> | undefined
let daily: DailyHost | undefined
let pusher: TaskEventPusher | undefined
let cleanupOrch: (() => Promise<void>) | undefined

const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)
const stable = (s: string) => 'trg_project_' + digest(s)
async function until<T>(read: () => T | Promise<T>, label: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 10000
  do {
    const v = await read()
    if (v) return v as NonNullable<T>
    await delay(25)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function peer(user: string) {
  const frames: any[] = []
  const waiters = new Map<number, (reply: any) => void>()
  let next = 0
  let disconnectStop = false
  const s = net.connect(daily!.port!, '127.0.0.1')
  sockets.add(s)
  const send = (frame: object) => s.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  let buffer = ''
  s.setEncoding('utf8')
  s.on('data', (chunk: string) => {
    buffer += chunk
    let end: number
    while ((end = buffer.indexOf('\n')) >= 0) {
      const frame = JSON.parse(buffer.slice(0, end))
      buffer = buffer.slice(end + 1)
      if (!frame.method) { waiters.get(frame.id)?.(frame); waiters.delete(frame.id); continue }
      frames.push(frame)
      if (frame.method === 'thread.stop' && disconnectStop) { s.destroy(); break }
      if (frame.method === 'task.update') continue
      send({ id: frame.id, result: frame.method === 'source.deliver' ? { accepted: true } : frame.method === 'replica.apply'
        ? { applied: frame.params.changes.at(-1)?.seq ?? 0 } : { ok: true, ended: [] } })
    }
  })
  async function rpc(method: string, params: unknown) {
    const id = ++next
    const reply = new Promise<any>(resolve => waiters.set(id, resolve))
    send({ id, method, params })
    return Promise.race([reply, delay(5000, undefined, { ref: false }).then(() => { throw new Error('RPC timed out: ' + method) })])
  }
  await new Promise<void>((resolve, reject) => { s.once('connect', resolve); s.once('error', reject) })
  const payload = Buffer.from(JSON.stringify({ u: user, r: 'runner_' + user, o: 'org_m7' })).toString('base64url')
  assert.equal((await rpc('host.hello', { protocol: 'daily-tools-host/1',
    token: payload + '.' + createHmac('sha256', token).update('daily-host/1|' + payload).digest('base64url'), engine: { version: 'e2e', schemaVersion: 1 } })).error, undefined)
  return { rpc, frames, reply: (frame: any, result: object) => send({ id: frame.id, result }),
    close: () => s.destroy(), disconnectOnStop: () => { disconnectStop = true } }
}

try {
  await migrate(db)
  await ensureEdition(db)
  for (const service of ['sync', 'bothost', 'orchestrator']) await migrate(db, join(import.meta.dirname, '..', '..', service, 'migrations'))
  const events = new EventHub(db, adminUrl.href)
  const blobs = new BlobStore(blobDir)
  await blobs.init()
  sync = buildSync({ db, events, blobs, cfg: syncConfig(env) })
  const syncUrl = await sync.listen({ port: 0, host: env.HOST })
  const cfg = loadConfig({ ...env, CLOISTER_SYNC_URL: syncUrl, CLOISTER_ORCHESTRATOR_URL: 'http://127.0.0.1:1' })
  const orchestration: Array<{ method: string; path: string; body?: any }> = []
  let workerState = 'running'
  let workerRun = 1
  const recordOrch = async (method: string, path: string, body?: any) => {
    orchestration.push({ method, path, body })
    if (path.startsWith('/internal/v1/daily/')) return { runner_id: 'runner_' + path.split('/').at(-1), started: true }
    if (method === 'POST' && path === '/internal/v1/tasks') {
      const spec = body.spec
      await db.query(`INSERT INTO tasks(task_id,org_user_id,workspace_id,spec,state,session_id,run)
        VALUES ($1,$2,$3,$4,'running',$5,1)`, [spec.task_id, spec.org_user_id, spec.workspace_id, spec, 'session_' + spec.task_id])
      return { task_id: spec.task_id, ticket_id: spec.ticket_id, state: 'running', project: spec.project }
    }
    if (method === 'POST' && path.endsWith('/input') && workerState !== 'running') return { error: 'invalid_state', status: 409 }
    if (method === 'POST' && path.endsWith('/project/resume')) {
      assert.equal(body.expected_run, workerRun)
      workerState = 'running'
      workerRun++
    }
    return { state: workerState, run: workerRun }
  }
  const { createServer } = await import('node:http')
  const orchestrator = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    res.setHeader('content-type', 'application/json')
    const result = await recordOrch(req.method!, req.url!, body ? JSON.parse(body) : undefined)
    res.statusCode = result.status ?? 200
    res.end(JSON.stringify(result))
  })
  await new Promise<void>(resolve => orchestrator.listen(0, '127.0.0.1', resolve))
  cleanupOrch = () => new Promise<void>(resolve => orchestrator.close(() => resolve()))
  cfg.orchestratorUrl = 'http://127.0.0.1:' + (orchestrator.address() as net.AddressInfo).port
  host = buildApp({ cfg, db, events })
  const dailyLogs: string[] = []
  daily = new DailyHost({ cfg, db, bot: host.bot, project: host.project, orch: host.orch, syncAs: host.syncAs,
    log: message => dailyLogs.push(message) })
  await daily.start()
  pusher = new TaskEventPusher(db, adminUrl.href, events)
  await pusher.start()
  for (const user of ['alice', 'bob'])
    await db.query('INSERT INTO users(org_user_id,display_name) VALUES ($1,$1)', [user])
  await db.query("INSERT INTO devices(device_id,org_user_id,name,platform,state) VALUES ('bob_dev','bob','Bob','macos','approved')")
  const signer = new TokenSigner(pem)
  const now = Math.floor(Date.now() / 1000)
  const deviceToken = signer.sign({ iss: 'cloister-access', sub: 'bob', org_id: 'org_m7', device_id: 'bob_dev', policy_version: 1, iat: now, exp: now + 120, jti: 'device_e2e' })
  const headers = { authorization: 'Bearer ' + token }
  const deviceHeaders = { authorization: 'Bearer ' + deviceToken }
  const device = (method: 'GET' | 'POST', url: string, payload?: object) => host!.app.inject({ method, url, headers: deviceHeaders, payload })
  const issue = { project_id: 'project_e2e', issue_id: 'issue_e2e', generation: 1, expected_ticket_id: null, org_user_id: 'alice', actor: 'bob' }
  const assignment = { ...issue, kind: 'issue.assigned', event_id: 'evt_assign_1', title: 'Deliver the report', text: 'Update the report',
    workspace_id: issue.project_id, review: false, deliverable: 'file' }
  const url = '/internal/v1/bot/project'
  const command = (payload: object) => host!.app.inject({ method: 'POST', url, headers, payload })
  assert.equal((await host.app.inject({ method: 'POST', url, payload: assignment })).statusCode, 401)

  const first = await command(assignment)
  assert.equal(first.statusCode, 202, first.body)
  assert.deepEqual(first.json(), { event_id: assignment.event_id, trigger_id: stable(assignment.event_id), after_seq: 0 })
  assert.deepEqual((await command(assignment)).json(), first.json())
  assert.equal((await command({ ...assignment, text: 'changed retry' })).statusCode, 409)
  let engine = await peer('alice')
  const wire = await until(() => engine.frames.find(f => f.method === 'source.deliver'), 'cloud assignment')
  assert.equal(wire.params.trigger.source, 'org')
  assert.equal(wire.params.trigger.meta.cloisterSource, 'project')
  assert.equal(wire.params.trigger.review, true)
  assert.equal(wire.params.trigger.human, true)
  assert.deepEqual(wire.params.trigger.threads, [{ source: 'org', id: 'issue:' + issue.issue_id }])

  const ticketId = 'ticket_first'
  const threadKey = 'org:issue:' + issue.issue_id
  checks.push('service authentication, stable dispatch ID, duplicate and changed retry, cloud Source and Sync cursor')
  const changes = [
    { table: 'ticket', pk: { id: ticketId }, row: { id: ticketId, value: JSON.stringify({ id: ticketId, origin: { triggerId: wire.params.trigger.id } }) } },
    { table: 'thread', pk: { key: threadKey }, row: { key: threadKey, value: JSON.stringify({ key: threadKey, subscriptions: [ticketId] }) } }
  ].map(change => ({ ...change, op: 'insert', at: new Date().toISOString() }))
  assert.equal((await engine.rpc('replica.push', { changes })).error, undefined)
  const page = await host.syncAs('alice', 'GET', '/v1/sync/bot/changes?after=0')
  assert.deepEqual(page.changes.map((c: any) => [c.seq, c.table]), [[1, 'ticket'], [2, 'thread']])

  const launchParams = { taskId: 'assignment_1', assignmentId: 'assignment_1', ticketId, triggerId: wire.params.trigger.id, title: 'Project task', prompt: 'Run the project' }
  for (let n = 0; n < 2; n++) assert.deepEqual((await engine.rpc('task.launch', launchParams)).result, { accepted: true })
  assert.equal(orchestration.filter(call => call.path === '/internal/v1/tasks').length, 1)
  const spec = orchestration.find(call => call.path === '/internal/v1/tasks')?.body.spec
  assert.deepEqual(spec.project, { project_id: issue.project_id, issue_id: issue.issue_id, generation: 1, assignment_id: 'assignment_1', kind: 'file' })
  assert.equal(spec.org_user_id, 'alice')
  assert.equal(spec.ticket_id, ticketId)
  assert.equal(spec.workspace_id, issue.project_id)

  const report = { ...issue, expected_ticket_id: ticketId, kind: 'issue.review', actor: 'project', event_id: 'evt_ci_1', text: 'CI failed' }
  assert.equal((await command({ ...report, event_id: 'evt_wrong_ticket', expected_ticket_id: 'other' })).statusCode, 409)
  assert.equal((await command(report)).statusCode, 202)
  const review = await until(() => engine.frames.find(f => f.params?.trigger?.id === stable(report.event_id)), 'CI review')
  assert.equal(review.params.trigger.meta.expected_ticket_id, ticketId)
  assert.equal(review.params.trigger.human, false)

  const cloudReport = { task_id: spec.task_id, seq: 1, type: 'report', run: 1, ts: new Date().toISOString(), summary: 'Ready',
    report: { state: 'ready', summary: 'Ready', deliverable: { kind: 'file', paths: ['status.txt'] } } }
  assert(contracts.validate('event', cloudReport).ok)
  await db.query('INSERT INTO task_events(task_id,seq,event) VALUES ($1,$2,$3)', [spec.task_id, cloudReport.seq, cloudReport])
  await pusher.push(spec.task_id)
  const delivery = await until(() => engine.frames.find(f => f.method === 'task.update' && f.params.event.state === 'ready'), 'structured cloud report')
  const acked = async () => (await db.query('SELECT acked FROM bot_project_task_updates WHERE task_id = $1 AND event_id = $2',
    [spec.task_id, delivery.params.event.id])).rows[0].acked
  engine.reply(delivery, { ok: true })
  await until(async () => await acked() || dailyLogs.some(message => message.includes('has not confirmed replication')), 'legacy report reply handled')
  assert.equal(await acked(), false, 'a local-only ACK must keep the project report queued for failover')
  assert.equal(delivery.params.requireReplica, true)
  assert.deepEqual(delivery.params.event.deliverable, cloudReport.report.deliverable)
  assert.equal(delivery.params.taskId, launchParams.assignmentId)
  assert.equal(delivery.params.ticketId, ticketId)
  engine.close()
  await until(async () => !(await db.query("SELECT attached FROM bot_daily_runners WHERE org_user_id = 'alice'")).rows[0].attached,
    'legacy engine disconnected')
  engine = await peer('alice')
  const replayed = await until(() => engine.frames.find(f => f.method === 'task.update'), 'same report on the replacement engine')
  assert.deepEqual(replayed.params, delivery.params)
  const ticketRow = { id: ticketId, origin: { triggerId: wire.params.trigger.id },
    assignments: [{ id: launchParams.assignmentId, report: cloudReport.report }] }
  const reportChange = { ...changes[0], op: 'update', row: { id: ticketId, value: JSON.stringify(ticketRow) } }
  assert.deepEqual((await engine.rpc('replica.push', { changes: [reportChange] })).result, { ok: true })
  const persisted = await host.syncAs('alice', 'GET', '/v1/sync/bot/changes?after=2')
  assert.deepEqual(JSON.parse(persisted.changes.at(-1).row.value), ticketRow)
  assert.equal(await acked(), false)
  engine.reply(replayed, { ok: true, replicated: true })
  await until(acked, 'project report acknowledged after replication')
  checks.push('legacy cloud ACK keeps report queued; replacement engine commits it to Sync before acknowledging')

  for (const state of ['paused', 'finished']) {
    workerState = state
    const from = orchestration.length
    const inputId = 'rework_' + state
    assert.deepEqual((await engine.rpc('task.input', { taskId: launchParams.assignmentId, inputId, text: 'Revise the report' })).result, { delivered: true })
    const calls = orchestration.slice(from)
    const realTask = '/internal/v1/tasks/' + spec.task_id
    assert.deepEqual(calls.map(c => [c.method, c.path]), [
      ['POST', realTask + '/input'], ['GET', realTask], ['POST', realTask + '/project/resume'], ['POST', realTask + '/input']
    ])
    assert.deepEqual(calls[0].body, calls[3].body)
    assert.equal(calls[2].body.assignment_id, launchParams.assignmentId)
  }
  checks.push('orchestrator TaskSpec, structured ready report, stable input ID and same-Worker resume after pause and finish')
  const stop = { ...issue, expected_trigger_id: stable(assignment.event_id), event_id: 'evt_stop_1', kind: 'thread.stop', reason: 'reassigned' }
  engine.disconnectOnStop()
  assert.equal((await command({ ...stop, expected_trigger_id: 'old_trigger', event_id: 'evt_wrong_trigger' })).statusCode, 409)
  assert.equal((await command(stop)).statusCode, 202)
  const lost = await until(() => engine.frames.find(f => f.method === 'thread.stop'), 'the first stop attempt')
  assert.equal(lost.params.expectedTicketId, ticketId)
  assert.equal((await command({ ...report, event_id: 'evt_after_stop' })).statusCode, 409)
  const engineAfter = await peer('alice')
  const resent = await until(() => engineAfter.frames.find(f => f.method === 'thread.stop'), 'the retried stop')
  assert.deepEqual(resent.params, lost.params)
  const staleLaunch = await engineAfter.rpc('task.launch', { taskId: 'assignment_stale', assignmentId: 'assignment_stale',
    ticketId, triggerId: wire.params.trigger.id, title: 'Late project task', prompt: 'Do not run this' })
  assert.equal(staleLaunch.result?.accepted, false)
  await until(() => orchestration.find(call => call.path.endsWith('/cancel')), 'cloud worker cancellation')

  checks.push('null Ticket terminal command late binding, stale trigger rejection, retry after disconnect and late launch fencing')

  const reg = await device('POST', '/v1/bot/instances', { device_id: 'bob_dev' })
  assert(reg.statusCode < 300, reg.body)
  const act = await device('POST', '/v1/bot/instances/' + reg.json().instance_id + '/activate', {})
  assert(act.statusCode < 300, act.body)
  const staleCloud = await peer('bob')
  const refusedValue = { id: 'ticket_unreplicated', value: JSON.stringify({ report: 'the stale cloud lost its lease' }) }
  const rejected = { table: 'ticket', pk: { id: refusedValue.id }, row: refusedValue, op: 'insert', at: new Date().toISOString() }
  assert.deepEqual((await staleCloud.rpc('replica.push', { changes: [rejected] })).result, {
    ok: true, restore: [{ table: rejected.table, pk: rejected.pk, current: null }]
  })
  assert.deepEqual((await host.syncAs('bob', 'GET', '/v1/sync/bot/changes?after=0')).changes, [])
  staleCloud.close()
  checks.push('the real Sync service refuses a stale cloud push and its restore result reaches the engine')
  const second = { ...assignment, generation: 2, org_user_id: 'bob', event_id: 'evt_assign_2', deliverable: 'answer' }
  assert.equal((await command(second)).statusCode, 202)
  const deviceEvents = async () => (await db.query("SELECT event FROM device_events WHERE device_id = 'bob_dev' ORDER BY id")).rows.map(r => r.event)
  const turn = await until(async () => (await deviceEvents()).find(e => e.type === 'bot.turn' && e.turn.triggers.some(t => t.id === stable(second.event_id))), 'device assignment')
  assert.equal((await device('POST', '/v1/bot/outbox', { turn_id: turn.turn.turn_id, messages: [] })).statusCode, 200)
  const lease = await sync.inject({ method: 'POST', url: '/v1/leases/bot%3Abob/reclaim', headers: deviceHeaders,
    payload: { to: { kind: 'device', id: 'bob_dev' }, reason: 'replicate the device ticket' } })
  assert.equal(lease.statusCode, 200, lease.body)
  const secondTicket = 'ticket_second'
  const replica = await sync.inject({ method: 'POST', url: '/v1/sync/bot/changes', headers: deviceHeaders, payload: {
    lease_token: lease.json().lease_token, changes: [
      { ...changes[0], pk: { id: secondTicket }, row: { id: secondTicket, value: JSON.stringify({ origin: { triggerId: stable(second.event_id) } }) } },
      { ...changes[1], row: { key: threadKey, value: JSON.stringify({ subscriptions: [secondTicket] }) } }
    ].map(change => ({ ...change, origin_instance: reg.json().instance_id }))
  } })
  assert.equal(replica.statusCode, 200, replica.body)
  const launchOnDevice = await device('POST', '/v1/bot/project/tasks', { ...launchParams, origin: 'project', triggerId: stable(second.event_id),
    ticketId: secondTicket, taskId: 'assignment_2', assignmentId: 'assignment_2' })
  assert.deepEqual(launchOnDevice.json(), { accepted: true })
  const deviceSpec = orchestration.filter(call => call.path === '/internal/v1/tasks').at(-1)?.body.spec
  assert.equal(deviceSpec.project.generation, 2)
  assert.equal(deviceSpec.ticket_id, secondTicket)
  const deviceReport = { ...cloudReport, task_id: deviceSpec.task_id, report: { state: 'ready', summary: 'Ready',
    deliverable: { kind: 'answer', text: 'Done' } } }
  await db.query('INSERT INTO task_events(task_id,seq,event) VALUES ($1,$2,$3)', [deviceSpec.task_id, deviceReport.seq, deviceReport])
  await pusher.push(deviceSpec.task_id)
  const updatesUrl = '/v1/bot/project/tasks/updates'
  const updates = await device('GET', updatesUrl)
  const [pendingUpdate] = updates.json().updates
  assert.deepEqual(pendingUpdate.event.deliverable, deviceReport.report.deliverable)
  assert.equal((await device('POST', updatesUrl + '/ack', { seq: pendingUpdate.seq })).statusCode, 204)
  assert.deepEqual((await device('GET', updatesUrl)).json().updates, [])

  const closed = { ...issue, generation: 2, org_user_id: 'bob', kind: 'thread.closed', event_id: 'evt_closed_2', outcome: 'closed' }
  assert.equal((await command(closed)).statusCode, 202)
  const outbound = await until(async () => (await deviceEvents()).find(e => e.type === 'bot.project.command'), 'device close')
  assert.equal(outbound.project_command.method, 'thread.closed')
  assert.equal(outbound.project_command.params.expectedTicketId, secondTicket)
  assert(contracts.validate('api#/$defs/server_event', { ...outbound, id: 'device_ev', at: new Date().toISOString() }).ok)
  const dropped = { task_id: deviceSpec.task_id, seq: 2, type: 'dropped', run: 1, ts: new Date().toISOString(), summary: 'cancelled' }
  await db.query('INSERT INTO task_events(task_id,seq,event) VALUES ($1,$2,$3)', [dropped.task_id, dropped.seq, dropped])
  await pusher.push(dropped.task_id)
  assert.deepEqual((await device('GET', updatesUrl)).json().updates, [])
  assert.equal((await device('POST', '/v1/bot/project/commands/' + closed.event_id + '/ack', { turn_id: outbound.project_command.turn_id })).statusCode, 204)
  const [closedUpdate] = (await device('GET', updatesUrl)).json().updates
  assert.equal(closedUpdate.event.state, 'dropped', 'deliver the orchestrator cancellation after the engine records closed')

  const urgentIssue = { ...issue, issue_id: 'issue_urgent', org_user_id: 'bob' }
  const urgentAssignment = { ...assignment, ...urgentIssue, event_id: 'evt_urgent_assignment' }
  const firstUrgent = await command(urgentAssignment)
  assert.equal(firstUrgent.statusCode, 202)
  const openTurn = await until(async () => (await deviceEvents()).find(e => e.type === 'bot.turn'
    && e.turn.triggers.some(t => t.id === firstUrgent.json().trigger_id)), 'ordinary device turn left open')
  const urgentTicket = 'ticket_urgent'
  const urgentThread = 'org:issue:' + urgentIssue.issue_id
  const urgentTrigger = firstUrgent.json().trigger_id
  const urgentReplica = await sync.inject({ method: 'POST', url: '/v1/sync/bot/changes', headers: deviceHeaders, payload: {
    lease_token: lease.json().lease_token, changes: [
      { ...changes[0], pk: { id: urgentTicket }, row: { id: urgentTicket, value: JSON.stringify({ origin: { triggerId: urgentTrigger } }) } },
      { ...changes[1], pk: { key: urgentThread }, row: { key: urgentThread, value: JSON.stringify({ subscriptions: [urgentTicket] }) } }
    ].map(change => ({ ...change, origin_instance: reg.json().instance_id }))
  } })
  assert.equal(urgentReplica.statusCode, 200, urgentReplica.body)
  const urgentLaunch = await device('POST', '/v1/bot/project/tasks', { ...launchParams, origin: 'project', triggerId: urgentTrigger,
    ticketId: urgentTicket, taskId: 'assignment_urgent', assignmentId: 'assignment_urgent' })
  assert.deepEqual(urgentLaunch.json(), { accepted: true })
  const urgentTask = orchestration.filter(call => call.path === '/internal/v1/tasks').at(-1)?.body.spec.task_id
  const urgentStop = { ...urgentIssue, expected_trigger_id: urgentTrigger, kind: 'thread.stop',
    event_id: 'evt_urgent_stop', reason: 'Stop before the ordinary turn ACK' }
  assert.equal((await command(urgentStop)).statusCode, 202)
  const urgent = await until(async () => (await deviceEvents()).find(e => e.project_command?.event_id === urgentStop.event_id), 'stop while ordinary device turn is still open')
  assert.equal(urgent.project_command.params.expectedTriggerId, firstUrgent.json().trigger_id)
  assert.equal(urgent.project_command.params.expectedTicketId, urgentTicket)
  await until(() => orchestration.find(call => call.path === '/internal/v1/tasks/' + urgentTask + '/cancel'), 'cancel the live device assignment before the ordinary ACK')
  assert.equal(await db.query("SELECT state FROM bot_turns WHERE turn_id = $1", [openTurn.turn.turn_id]).then(r => r.rows[0].state), 'open')
  const secondUrgent = await command({ ...urgentAssignment, generation: 2, event_id: 'evt_urgent_reassignment' })
  assert.equal(secondUrgent.statusCode, 202)
  assert.equal((await device('POST', '/v1/bot/outbox', { turn_id: openTurn.turn.turn_id, messages: [] })).statusCode, 200)
  const emittedReplacement = async () => (await deviceEvents()).find(e => e.type === 'bot.turn'
    && e.turn.triggers.some(t => t.id === secondUrgent.json().trigger_id))
  assert.equal(await emittedReplacement(), undefined)
  const ackUrl = '/v1/bot/project/commands/' + urgentStop.event_id + '/ack'
  for (let retry = 0; retry < 2; retry++) assert.equal((await device('POST', ackUrl, { turn_id: urgent.project_command.turn_id })).statusCode, 204)
  await until(emittedReplacement, 'same-device reassignment after stop ACK')
  checks.push('device stop bypasses open turn, preserves its ACK and fences same-assignee reassignment')

  const notice = { ...issue, kind: 'issue.notify', org_user_id: 'bob', event_id: 'evt_notice_1', text: '请评审' }
  assert.equal((await command(notice)).statusCode, 202)
  assert.equal((await command(notice)).statusCode, 202)
  assert.equal((await deviceEvents()).filter(e => e.type === 'outbox.message' && e.message.text === notice.text).length, 1)
  const wecomNotice = await db.query("SELECT touser,proactive FROM bot_wecom_out WHERE message->>'text' = $1", [notice.text])
  assert.deepEqual(wecomNotice.rows, [{ touser: 'bob', proactive: true }])
  checks.push('device-primary assignment, real Sync replica input, cloud worker launch and report ACK, close ACK and client/WeCom Outbox dedupe')
  if (process.env.CLOISTER_E2E_REPORT) await writeFile(process.env.CLOISTER_E2E_REPORT, JSON.stringify({ status: 'passed', checks }, null, 2) + '\n')
  console.log('PASS project command auth, fencing, retry, cloud wire, orchestrator TaskSpec, structured report, same-Worker rework, Sync projection, device wire and Outbox')
} finally {
  for (const s of sockets) s.destroy()
  await pusher?.stop()
  await daily?.stop()
  await host?.app.close()
  await sync?.close()
  await cleanupOrch?.()
  await db.end()
  await rm(blobDir, { recursive: true, force: true })
  await admin.query('DROP DATABASE ' + database)
  await admin.end()
}
