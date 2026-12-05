#!/usr/bin/env node
import { chooseCloud } from './project-cloud-consent.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { call, resetClock, startCloud, step, steps, type CloudEnv } from './cloud-env.ts'
import { hostToken, until } from './engine.ts'
import { DSH_VERSION, launchEngine, prepareEngine, type RunningEngine } from './real-engine.ts'
import { projectModel } from './project-engine-model.ts'

const title = '核验答案交付和审批闭环'
const fileTitle = '核验文件任务通过宿主启动'
const summary = '已整理答案和出处'
const deliverable = { kind: 'answer', text: 'FTP 数据通道分为主动和被动两种模式。', sources: ['RFC 959 §3.2'] }
const creator = 'zhangsan'
const assignee = 'lisi'
const reviewer = 'wangwu'
const here = dirname(fileURLToPath(import.meta.url))
const trackedMethods = new Set(['plan.update', 'host.hello', 'source.deliver', 'task.launch', 'task.update', 'thread.closed', 'task.stop'])

type Exchange = { direction: string; method: string; params?: any; response?: { result?: any; error?: any } }
type EngineController = { stop(): Promise<void>; diagnostic(): string }
type EngineConnection = { work: string; dailyHost: string; token: string; evidence: Record<string, any> }
export type StartEngine = (connection: EngineConnection) => Promise<EngineController>

async function traceHost(dailyHost: string) {
  const [host, port] = dailyHost.split(':')
  const exchanges: Exchange[] = []
  const sockets = new Set<Socket>()
  const relay = createServer(engine => {
    const bothost = connect(Number(port), host)
    const incoming = new Map<number, Exchange>()
    const outgoing = new Map<number, Exchange>()

    function record(socket: Socket, direction: string, requests: Map<number, Exchange>, responses: Map<number, Exchange>) {
      createInterface({ input: socket }).on('line', line => {
        let packet: any
        try { packet = JSON.parse(line) } catch { return }
        if (packet.method) {
          if (!trackedMethods.has(packet.method)) return
          // host.hello carries a credential. Only its response is evidence.
          const exchange: Exchange = { direction, method: packet.method,
            ...(packet.method === 'host.hello' ? {} : { params: packet.params }) }
          exchanges.push(exchange)
          if (typeof packet.id === 'number') requests.set(packet.id, exchange)
        } else {
          const request = responses.get(packet.id)
          if (!request) return
          responses.delete(packet.id)
          request.response = packet.error ? { error: packet.error } : { result: packet.result }
        }
      })
    }

    for (const socket of [engine, bothost]) sockets.add(socket)
    const close = () => { engine.destroy(); bothost.destroy(); sockets.delete(engine); sockets.delete(bothost) }
    engine.on('error', close).on('close', close)
    bothost.on('error', close).on('close', close)
    record(engine, 'engine→bothost', incoming, outgoing)
    record(bothost, 'bothost→engine', outgoing, incoming)
    engine.pipe(bothost)
    bothost.pipe(engine)
  })
  await new Promise<void>((ready, failed) => relay.once('error', failed).listen(0, '127.0.0.1', ready))
  return {
    address: `127.0.0.1:${(relay.address() as { port: number }).port}`,
    exchanges,
    stop: () => new Promise<void>(done => {
      for (const socket of sockets) socket.destroy()
      relay.close(() => done())
    })
  }
}

async function required<T>(description: string, condition: () => T | undefined | Promise<T | undefined>, ms = 25_000) {
  const observed = await until(condition, ms)
  assert(observed, `${description}未在 ${ms / 1000} 秒内出现`)
  return observed
}

function http(response: Awaited<ReturnType<typeof call>>, status: number, description: string) {
  assert.equal(response.status, status, `${description} HTTP ${response.status} ${JSON.stringify(response.json)}`)
  return response.json
}

function failure(error: any) {
  return { message: String(error?.message ?? error), ...(error?.stderr ? { stderr: String(error.stderr).trim().slice(-4500) } : {}),
    ...(error?.stdout ? { stdout: String(error.stdout).trim().slice(-3500) } : {}) }
}

export async function runProjectEngine(startEngine: StartEngine) {
  const work = mkdtempSync(join(tmpdir(), 'project-engine-'))
  const evidence: Record<string, any> = { boards: {}, timeline: [] }
  let activeCheck = '准备跨仓运行环境'
  let cloud: CloudEnv | undefined
  let db: pg.Client | undefined
  let relay: Awaited<ReturnType<typeof traceHost>> | undefined
  let engine: EngineController | undefined

  function start(name: string) { activeCheck = name; resetClock() }
  function pass() { step(activeCheck, true) }

  try {
    start('启动真实 Project、Access、Sync、Bothost 和独立 PostgreSQL 临时库')
    assert(process.env.DATABASE_URL, '需设置隔离 PostgreSQL 的 DATABASE_URL')
    delete process.env.CLOISTER_E2E_REAL_BOT
    delete process.env.CLOISTER_E2E_WECOM
    cloud = await startCloud('project-engine', { project: true, bothost: true, sandbox: false, fakeOrch: true,
      bothostEnv: { CLOISTER_LOCAL_TASKS: 'off' }, projectEnv: { GITEA_URL: '' },
      members: [
        { userid: creator, name: 'Issue 创建人', department: [2] },
        { userid: assignee, name: 'Bot 负责人', department: [2] },
        { userid: reviewer, name: '独立审批人', department: [2] }
      ] })
    const env = cloud
    assert(env.project && env.fakeOrch)
    const orch = env.fakeOrch
    const sql = db = new pg.Client({ connectionString: env.databaseUrl })
    await sql.connect()
    relay = await traceHost(env.dailyHost)
    const wire = relay.exchanges
    evidence.rpc = wire
    pass()

    start('成员经 org_token HTTP 新建需要评审的 answer Issue，真实 Bothost 请求负责人的 daily runner')
    const owner = await env.enroll(creator, '创建人设备')
    const worker = await env.enroll(assignee, 'Bot 负责人设备')
    const approver = await env.enroll(reviewer, '审批人设备')
    assert(approver.token !== owner.token && approver.token !== worker.token, '审批人必须持有自己的令牌')
    const api = (method: string, path: string, token: string, body?: unknown) =>
      call(method, env.project + '/v1/projects' + path, { token, body })
    const project = http(await api('POST', '', owner.token, { name: '跨仓真实引擎验收' }), 201, '创建项目')
    const projectPath = '/' + project.id
    for (const user_id of [assignee, reviewer]) {
      http(await api('POST', projectPath + '/members', owner.token, { user_id }), 200, '添加成员')
    }
    const listed = http(await api('GET', '', approver.token), 200, '独立评审人读取项目')
    assert(listed.projects.some((member: any) => member.id === project.id && member.role === 'member'))
    const issue = http(await api('POST', projectPath + '/issues', owner.token, {
      title, body: '用一段话说明 FTP 的数据连接模式，并提供出处。', assignee, kind: 'answer', review: true
    }), 201, '创建 answer Issue')
    assert.equal(issue.creator, creator)
    assert.equal(issue.state, 'pending')
    await chooseCloud(env.databaseUrl,issue.id,assignee)
    evidence.issue = issue
    await required('Bothost 请求 daily runner', () => orch.dailyAsked.includes(assignee))
    pass()

    start('真实 Dovetail 引擎握手，接收成员提交的 answer Issue')
    const token = hostToken(env.serviceToken, assignee, 'dr_project_engine')
    engine = await startEngine({ work, dailyHost: relay.address, token, evidence })
    const hello = await required('Dovetail 握手应答', () => wire.find(event => event.method === 'host.hello' && event.response?.result))
    assert(hello.response?.result.capabilities.includes('task.project'))
    const source = await required('Dovetail 接收 Issue 的 source.deliver', () => wire.find(event =>
      event.method === 'source.deliver' && event.params.trigger?.meta?.issue_id === issue.id && event.response?.result))
    const trigger = source.params.trigger
    assert.equal(trigger.actor.id, assignee)
    assert.equal(trigger.human, true)
    assert.equal(trigger.deliverable, 'answer')
    assert.equal(trigger.review, true)
    assert.deepEqual(trigger.threads, [{ source: 'org', id: 'issue:' + issue.id }])
    assert.equal(source.response?.result.accepted, true)
    pass()

    const board = () => api('GET', projectPath + '/board', approver.token).then(response => http(response, 200, '读取看板'))
    const projected = (id: string, state: string) => required(`Issue ${id} 投影到 ${state}`, async () => {
      const snapshot = await board()
      if (snapshot.issues.some((item: any) => item.id === id && item.state === state)) return snapshot
    })

    start('引擎把接受的 answer Issue 停在待确认，负责人开工后才派 Worker')
    await projected(issue.id, 'awaiting')
    http(await api('POST', `${projectPath}/issues/${issue.id}/start`, worker.token, {}), 200, '负责人开工')
    await required('引擎应答 answer 的 plan.update start', () => wire.find(event => event.method === 'plan.update' &&
      event.params.change?.kind === 'start' && event.response?.result?.applied === true))
    pass()

    start('真实本机 dsh Worker 调用 orchestrator_report，Project 投影出待评审的答案和来源')
    const pendingReview = await projected(issue.id, 'review')
    const ticketId = pendingReview.issues.find((item: any) => item.id === issue.id).ticket_id
    assert(ticketId)
    const ticketAtSync = async (id: string, wanted: (value: any) => boolean) => {
      const changes = (await sql.query(`SELECT change FROM bot_changes WHERE org_user_id=$1
        AND change->>'table'='ticket' AND change->'row'->>'id'=$2 ORDER BY seq DESC`, [assignee, id])).rows
      for (const { change } of changes) {
        const value = JSON.parse(change.row.value)
        if (wanted(value)) return value
      }
    }

    evidence.openTicket = await required('真实引擎复制待评审 Ticket', () =>
      ticketAtSync(ticketId, value => value.assignments?.at(-1)?.report?.state === 'ready'))
    assert.equal(evidence.openTicket.ended, undefined)
    const answerAssignment = evidence.openTicket.assignments.at(-1)
    assert.equal(answerAssignment.report.summary, summary)
    assert.deepEqual(answerAssignment.report.deliverable, deliverable)
    assert(!wire.some(event => event.method === 'task.launch' && event.params.triggerId === trigger.id))
    assert.equal(orch.created.length, 0)
    assert(evidence.openTicket.follows.some((follow: any) => follow.thread === 'org:issue:' + issue.id && follow.own))
    const deliveries = pendingReview.deliveries.filter((entry: any) => entry.issue_id === issue.id)
    assert.equal(deliveries.length, 1)
    const delivery = deliveries[0]
    assert.equal(delivery.state, 'open')
    assert.deepEqual(delivery.reference, deliverable)
    evidence.boards.review = pendingReview
    pass()

    start('非创建人用 org_token 审批，真实 Project 完成 Issue，真实引擎关闭并复制同一 Ticket')
    const approval = http(await api('POST', `${projectPath}/issues/${issue.id}/reviews`, approver.token,
      { action: 'approve', text: '内容与出处核对通过。', delivery_id: delivery.id }), 200, '独立成员审批')
    assert.equal(approval.state, 'completed')
    const done = await projected(issue.id, 'completed')
    assert.equal(done.issues.find((item: any) => item.id === issue.id).ticket_id, ticketId)
    evidence.boards.completed = done
    evidence.timeline = done.events.filter((event: any) => event.issue_id === issue.id)
    assert(evidence.timeline.some((event: any) => event.event === 'approved' && event.actor === reviewer && event.actor !== issue.creator))
    assert.equal(done.deliveries.find((entry: any) => entry.id === delivery.id)?.state, 'merged')
    const closed = await required('引擎应答 Bothost 的 thread.closed', () => wire.find(event => event.method === 'thread.closed' &&
      event.params.expectedTicketId === ticketId && event.response))
    assert.equal(closed.params.outcome, 'merged')
    assert(closed.response?.result?.ended?.includes(ticketId), JSON.stringify(closed.response))
    evidence.closedTicket = await required('Sync 中出现真实引擎关闭的 Ticket', () =>
      ticketAtSync(ticketId, value => value.ended?.outcome === 'merged'))
    assert.equal(evidence.closedTicket.id, ticketId)
    assert.equal(evidence.closedTicket.assignments.at(-1)?.id, answerAssignment.id)
    assert.equal(evidence.closedTicket.origin.triggerId, trigger.id)
    assert.equal(evidence.closedTicket.ended.at, closed.params.at)
    assert.equal(evidence.closedTicket.assignments.at(-1)?.state, 'ended')
    pass()

    start('单独创建 file Issue，真实引擎经 task.launch 进入宿主任务路径')
    const file = http(await api('POST', projectPath + '/issues', owner.token, {
      title: fileTitle, body: '把测试文本写入项目文件。', assignee, kind: 'file', review: true
    }), 201, '创建 file Issue')
    await chooseCloud(env.databaseUrl,file.id,assignee)
    evidence.fileIssue = file
    const fileSource = await required('引擎接受 file Issue 的 source.deliver', () => wire.find(event =>
      event.method === 'source.deliver' && event.params.trigger?.meta?.issue_id === file.id && event.response))
    assert.equal(fileSource.response?.result?.accepted, true, JSON.stringify(fileSource.response))
    const fileTriggerId = fileSource.params.trigger.id
    await projected(file.id, 'awaiting')
    assert(!wire.some(event => event.method === 'task.launch' && event.params.triggerId === fileTriggerId))
    http(await api('POST', `${projectPath}/issues/${file.id}/start`, worker.token, {}), 200, '负责人开工 file Issue')
    // task.launch may beat the Ticket's replica.push. Bothost then refuses the first RPC and the real engine retries.
    const launch = await required('file Issue 的 task.launch 成功应答', () => wire.find(event =>
      event.method === 'task.launch' && event.params.triggerId === fileTriggerId && event.response?.result?.accepted === true))
    assert.equal(launch.direction, 'engine→bothost')
    assert.equal(launch.params.origin, 'project')
    assert.equal(launch.params.taskId, launch.params.assignmentId)
    const fileTicketId = launch.params.ticketId
    const assignmentId = launch.params.assignmentId
    const taskId = await required('编排器替身登记 file 任务', () => orch.created.at(0))
    const task = (await sql.query('SELECT org_user_id,state,run,spec FROM tasks WHERE task_id=$1', [taskId])).rows[0]
    assert.equal(orch.created.length, 1)
    assert.equal(task.org_user_id, assignee)
    assert.equal(task.state, 'running')
    assert.equal(task.spec.ticket_id, fileTicketId)
    assert.deepEqual(task.spec.project,
      { project_id: project.id, issue_id: file.id, generation: file.generation, assignment_id: assignmentId, kind: 'file' })
    evidence.fileTask = { taskId, ticketId: fileTicketId, assignmentId, run: task.run, project: task.spec.project }
    pass()

    start('file 的 Worker 替身上报进度，真实 Bothost 转发给引擎，Project 看板显示进行中')
    const progress = '文件 Worker 替身已开始处理'
    const emitted = await orch.emit(taskId, { type: 'report', run: task.run, summary: progress,
      report: { state: 'progress', summary: progress } })
    assert(emitted)
    evidence.fileWorkerEvent = emitted
    const update = await required('真实引擎应答 file 的 task.update', () => wire.find(event => event.method === 'task.update' &&
      event.params.taskId === assignmentId && event.params.event?.text === progress && event.response))
    assert.equal(update.response?.result?.ok, true, JSON.stringify(update.response))
    const running = await projected(file.id, 'running')
    assert.equal(running.issues.find((item: any) => item.id === file.id).ticket_id, fileTicketId)
    evidence.boards.fileRunning = running
    evidence.fileTicket = await required('真实引擎向 Sync 复制 file 的进度', () =>
      ticketAtSync(fileTicketId, value => value.assignments?.at(-1)?.report?.summary === progress))
    assert.equal(evidence.fileTicket.assignments.at(-1)?.id, assignmentId)
    pass()
  } catch (error) {
    evidence.failure = failure(error)
    step(activeCheck, false, evidence.failure)
    for (const p of cloud?.procs ?? []) evidence[`${p.name}Log`] = p.log.slice(-2500)
    if (engine) evidence.engineLog = engine.diagnostic().slice(-4500)
    if (db && evidence.issue) {
      const id = (evidence.fileIssue ?? evidence.issue).id
      try {
        const snapshot = (await db.query('SELECT state,ticket_id,trigger_id FROM issues WHERE id=$1', [id])).rows[0]
        const changes = (await db.query(`SELECT change->'row'->>'value' AS value FROM bot_changes
          WHERE org_user_id=$1 AND change->>'table'='ticket' AND change->'row'->>'id'=$2 ORDER BY seq DESC LIMIT 3`,
        [assignee, snapshot.ticket_id])).rows
        const timeline = (await db.query('SELECT event,state,actor,at,detail FROM issue_events WHERE issue_id=$1 ORDER BY id', [id])).rows
        evidence.failureState = { issue: snapshot, tickets: changes.map(row => JSON.parse(row.value)), timeline, tasksCreated: cloud?.fakeOrch?.created }
      } catch (readError) { evidence.failureState = failure(readError) }
    }
  } finally {
    start('关闭引擎与临时服务，并释放本轮 PostgreSQL 数据库')
    for (const close of [() => engine?.stop(), () => relay?.stop(), () => db?.end(), () => cloud?.stop()]) {
      try { await close() } catch (error) {
        step(activeCheck, false, failure(error))
      }
    }
    if (cloud && !steps.some(entry => entry.name === activeCheck && !entry.ok)) pass()
    rmSync(work, { recursive: true, force: true })
  }

  const failed = steps.some(entry => !entry.ok)
  const prefix = process.env.PROJECT_ENGINE_OUTPUT ?? join(here, 'report', 'project-engine')
  writeFileSync(prefix + '-evidence.json', JSON.stringify(evidence, null, 2) + '\n')
  writeFileSync(prefix + '-report.md', [
    '# 真实 Dovetail 引擎跨仓验收', '',
    `运行于 ${new Date().toISOString()} · **${failed ? '失败' : '通过'}** · ${steps.filter(entry => entry.ok).length}/${steps.length} 步`,
    '', `引擎运行方式为 ${evidence.engine?.mode ?? '启动阶段未确定'}。Project、Access、Bothost、Sync、PostgreSQL 和 answer 的 dsh Worker 均为真实运行。企微和模型使用本地替身，file 的编排器和 Worker 使用替身。`,
    '', '| 验证步骤 | 结果 | 耗时 ms |', '| --- | --- | --- |',
    ...steps.map(entry => `| ${entry.name} | ${entry.ok ? '通过' : '失败 · ' + (entry.detail ?? '').replaceAll('|', '\\|')} | ${entry.ms} |`),
    '', '从 Cloister 工作树根目录运行以下命令。', '',
    '```sh', "DATABASE_URL='<隔离 PG URL>' DOVETAIL_DIR=../precinct-dovetail node e2e/project-engine.ts", '```',
    '', '同目录 JSON 记录实际 JSON-RPC、模型工具调用、两类 Issue 的看板，以及引擎复制的 answer Ticket。', ''
  ].join('\n'))
  return !failed
}

const exec = (command: string, args: string[], cwd: string) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

async function dshEngine({ work, dailyHost, token, evidence }: EngineConnection): Promise<EngineController> {
  const dovetail = resolve(process.env.DOVETAIL_DIR ?? join(here, '../../precinct-dovetail'))
  const snapshot = join(work, 'dovetail-source')
  const prepared = process.env.CLOISTER_E2E_DAILY_TGZ
  evidence.engine = { mode: '本机 dsh + 真实 @precinct/daily 包', head: exec('git', ['rev-parse', '--short', 'HEAD'], dovetail).trim(),
    dirty: Boolean(exec('git', ['status', '--porcelain'], dovetail).trim()) }
  if (!prepared) {
    // build.sh generates files and installs dependencies. Run it on a copy of the present working-tree sources.
    mkdirSync(snapshot)
    const files = exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], dovetail)
    execFileSync('rsync', ['-a', '--from0', '--files-from=-', dovetail + '/', snapshot + '/'], { input: files })
    execFileSync('git', ['init', '-q', snapshot])
    const originalGitDir = exec('git', ['rev-parse', '--absolute-git-dir'], dovetail).trim()
    writeFileSync(join(snapshot, '.git', 'objects', 'info', 'alternates'),
      exec('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], dovetail).trim() + '\n')
    writeFileSync(join(snapshot, '.git', 'HEAD'), exec('git', ['--git-dir=' + originalGitDir, 'rev-parse', 'HEAD'], dovetail).trim() + '\n')
  }
  const prevDir = process.env.DOVETAIL_DIR
  process.env.DOVETAIL_DIR = prepared ? dovetail : snapshot
  let kit
  try { kit = prepareEngine(work) }
  finally {
    if (prevDir === undefined) delete process.env.DOVETAIL_DIR
    else process.env.DOVETAIL_DIR = prevDir
  }
  assert.equal(kit.version, DSH_VERSION)
  evidence.engine.dsh = kit.version
  const model = await projectModel({ answer: title, file: fileTitle }, { summary, deliverable })
  let engine: RunningEngine
  try { engine = await launchEngine(kit, { cwd: join(work, 'bot'), dailyHost, token, modelUrl: model.url }) }
  catch (error) { await model.close(); throw error }
  return {
    async stop() {
      try { await engine.stop() }
      finally {
        evidence.model = { calls: model.calls, requests: model.requests }
        await model.close()
      }
    },
    diagnostic: () => engine.stderr()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = (await runProjectEngine(dshEngine)) ? 0 : 1
  console.log(`跨仓引擎验收${process.exitCode ? '失败' : '通过'} · e2e/report/project-engine-report.md`)
}
