import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import { call, sha, sleep, type CloudEnv } from './cloud-env.ts'
import { Engine } from './engine.ts'

export class ProjectEngine extends Engine {
  constructor(address: string, serviceToken: string) {
    super(address, serviceToken)
    this.mute.add('thread.closed')
    this.mute.add('thread.stop')
    this.mute.add('task.update')
    this.mute.add('replica.apply')
    let next = 0
    // The shared Engine receives and frames the requests. Project control needs its own lifecycle acknowledgement.
    this.sock.on('data', () => {
      for (; next < this.got.length; next++) {
        const frame = this.got[next]
        if (!this.mute.has(frame.method)) continue
        if (frame.method === 'replica.apply') {
          const applied = frame.params.changes.at(-1)?.seq ?? 0
          this.sock.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,result:{ok:true,applied}})+'\n')
          continue
        }
        if (frame.method === 'task.update') {
          // This engine stand-in commits its receipt to real Sync before acknowledging
          // the host; scenario code separately publishes the Ticket projection under test.
          const key = 'c9-event:'+frame.params.event.id
          void this.request('replica.push',{changes:[{table:'kv',pk:{key},op:'update',at:now(),
            row:{key,value:JSON.stringify({ticket:frame.params.ticketId,event:frame.params.event.id})}}]}).then(ack=>{
            const replicated = ack.result?.ok === true && !ack.result.restore?.length
            this.sock.write(JSON.stringify({jsonrpc:'2.0',id:frame.id,result:{ok:replicated,replicated}})+'\n')
          })
          continue
        }
        const ended = frame.params.expectedTicketId ? [frame.params.expectedTicketId] : []
        this.sock.write(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { ended } }) + '\n')
      }
    })
  }
}

export const ownerId = 'zhangsan'
export const workerId = 'lisi'
export const outsiderId = 'wangwu'
export const filename = 'status.txt'
export const now = () => new Date().toISOString()
type HttpResponse = Awaited<ReturnType<typeof call>>
type Change = { table: string; pk: Record<string, string>; op: 'insert' | 'update'; at: string; row: Record<string, string> }
type CapturedReady = {
  task: string; run: number; assignment: string; seq: number; sourceEventId: string; capture: string; summary: string
}
type AssignmentHistory = { ticket: string; started: string; assignments: Record<string, unknown>[] }
type ReportState = 'progress' | 'waiting' | 'blocked' | 'ready' | 'failed'

export function ok(response: { status: number; json?: any }, description: string, codes = [200, 201, 202, 204]) {
  assert(codes.includes(response.status), `${description}: HTTP ${response.status} ${JSON.stringify(response.json)}`)
  return response.json
}

export async function within<T>(description: string, read: () => Promise<T | undefined> | T | undefined) {
  const deadline = performance.now() + 10_000
  do {
    const value = await read()
    if (value !== undefined && value !== false) return value
    await sleep(75)
  } while (performance.now() < deadline)
  throw new Error(`${description}: 10 秒内未观察到预期结果`)
}

export function projectTrigger(engine: Engine, issue: string, kind: string, after = 0) {
  return within(`bothost 投递 ${kind} / ${issue}`, () => engine.triggers.slice(after).find(t =>
    t.meta?.cloisterSource === 'project' && t.meta.issue_id === issue && t.meta.kind === kind
  ))
}

export function assertIssueThread(trigger: any, issue: string) {
  assert.equal(trigger.source, 'org')
  assert(trigger.threads.some((thread: any) => thread.source === 'org' && thread.id === `issue:${issue}`))
}

export function lifecycle(engine: Engine, method: 'thread.closed' | 'thread.stop', issue: string, ticket: string) {
  return within(`bothost 发送 ${method} / ${ticket}`, () => engine.got.find(frame =>
    frame.method === method && frame.params.thread?.source === 'org' &&
    frame.params.thread?.id === `issue:${issue}` && frame.params.expectedTicketId === ticket
  )?.params)
}

function row(table: string, pk: string, value: Record<string, unknown>, op: Change['op'] = 'update'): Change {
  const key = table === 'thread' ? 'key' : 'id'
  return {
    table, pk: { [key]: pk }, op, at: now(),
    row: { [key]: pk, ...(table === 'decision' ? { thread: String(value.threadKey) } : {}), value: JSON.stringify(value) }
  }
}

export class Worker {
  readonly ticket: string
  readonly assignment = `asg_${randomUUID()}`
  private task = ''
  private session = ''
  private run = 1
  readonly started = now()
  private readonly thread: { source: string; id: string }
  private readonly threadKey: string
  private readonly history: AssignmentHistory

  private readonly env: CloudEnv
  private readonly db: pg.Client
  private readonly engine: Engine
  private readonly user: string
  readonly project: string
  readonly workspace: string
  readonly issue: string
  readonly trigger: any

  constructor(env: CloudEnv, db: pg.Client, engine: Engine, user: string, project: string, workspace: string, issue: string, trigger: any, history?: AssignmentHistory) {
    this.ticket = history?.ticket ?? `tkt_${randomUUID()}`
    this.history = history ?? { ticket: this.ticket, started: this.started, assignments: [] }
    this.env = env
    this.db = db
    this.engine = engine
    this.user = user
    this.project = project
    this.workspace = workspace
    this.issue = issue
    this.trigger = trigger
    this.thread = { source: 'org', id: `issue:${issue}` }
    this.threadKey = `${this.thread.source}:${this.thread.id}`
  }

  async accept() {
    await this.push([this.ticketRow(undefined, false), row('thread', this.threadKey, {
      key: this.threadKey, ref: this.thread, subscriptions: [this.ticket], correlated: [], pending: [], meta: {},
      createdAt: this.started
    })])
  }

  async replaceAssignment(previous: Change) {
    const ticket = JSON.parse(previous.row.value)
    assert.equal(ticket.id, this.ticket)
    const history = { ticket: this.ticket, started: this.history.started,
      assignments: ticket.assignments.map((assignment: object) => ({ ...assignment, state: 'ended', endedAt: now() })) }
    const worker = new Worker(this.env, this.db, this.engine, this.user, this.project, this.workspace, this.issue, this.trigger, history)
    await worker.push([worker.ticketRow(undefined, false)])
    return worker
  }

  async start(parent: number, announce = true) {
    const response = await this.engine.request('task.launch', {
      taskId: this.assignment, assignmentId: this.assignment, ticketId: this.ticket, triggerId: this.trigger.id,
      title: this.trigger.meta.title, prompt: this.trigger.text, executor: 'cloud-sandbox'
    }, 10_000)
    assert.equal(response.result?.accepted, true, JSON.stringify(response))
    const launch = (await this.db.query(`SELECT t.task_id, t.base_revision, t.session_id, t.spec FROM tasks t
      JOIN bot_project_tasks b ON b.task_id = t.task_id WHERE b.assignment_id = $1 AND b.org_user_id = $2`,
    [this.assignment, this.user])).rows[0]
    assert(launch, 'bothost 应通过编排器替身登记真实的 tasks 记录')
    assert.equal(launch.base_revision, parent)
    assert.deepEqual(launch.spec.project, {
      project_id: this.project, issue_id: this.issue, assignment_id: this.assignment,
      generation: this.trigger.meta.generation, kind: 'file'
    })
    assert.equal(launch.spec.ticket_id, this.ticket)
    this.task = launch.task_id
    this.session = launch.session_id
    if (announce) await this.report('progress', '开始修改 status.txt')
  }

  private ticketRow(report?: Record<string, unknown>, running = true) {
    const at = typeof report?.at === 'string' ? report.at : now()
    return row('ticket', this.ticket, {
      id: this.ticket, title: this.trigger.text, decisionId: `dcs_${this.ticket}`,
      assignments: [...this.history.assignments, {
        id: this.assignment, state: running ? 'running' : 'pending', createdAt: this.started,
        ...(running ? { startedAt: this.started } : {}), ...(report ? { report } : {})
      }],
      origin: { triggerId: this.trigger.id, triggerIds: [this.trigger.id] },
      follows: [{ thread: this.threadKey, own: true }], inputs: [], undelivered: [], channels: [],
      createdAt: this.history.started, updatedAt: at
    })
  }

  async push(changes: Change[]) {
    return pushChanges(this.db, this.engine, this.user, changes)
  }

  async report(state: ReportState, summary: string, deliverable?: Record<string, unknown>, sourceEventId?: string) {
    const change = this.ticketRow({ state, summary, at: now(), ...(sourceEventId ? {sourceEventId} : {}), ...(deliverable ? { deliverable } : {}) })
    const seq = await this.push([change])
    return { change, seq }
  }

  proposalIdentity(round: number) {
    return { issue_id: this.issue, task_id: this.task, assignment_id: this.assignment, run: this.run, round }
  }

  deliverable() {
    return { kind: 'file', paths: [filename] }
  }

  async proposal(parent: number, round: number, contents: string) {
    const bytes = Buffer.from(contents)
    const checksum = sha(bytes)
    await sync(this.env, this.project, 'PUT', `/v1/sync/blobs/${checksum}`, bytes)
    const path = `/internal/v1/sync/projects/${this.project}/workspaces/${this.workspace}/proposals`
    const response = await sync(this.env, this.project, 'POST', path, {
      ...this.proposalIdentity(round), parent, entries: [{ path: filename, sha256: checksum, size: bytes.length }]
    })
    assert.equal(response.state, 'proposed')
    assert.equal(response.parent, parent)
    assert.equal(response.assignment_id, this.assignment)
    assert.equal(response.task_id, this.task)
    assert.equal(response.round, round)
    assert.equal(typeof response.proposal_id, 'string')
    return response
  }

  async captureReady(content: string, summary = '文件已归档，等待评审'): Promise<CapturedReady> {
    const bytes = Buffer.from(content)
    const checksum = sha(bytes)
    const capture = randomUUID()
    const entries = [{ path: filename, sha256: checksum, size: bytes.length }]
    await sync(this.env, this.project, 'PUT', '/v1/sync/blobs/' + checksum, bytes)
    const event = await this.env.fakeOrch!.emit(this.task, {
      type: 'report', run: this.run, summary, report_capture_id: capture,
      report: { state: 'ready', summary, deliverable: this.deliverable() }
    })
    assert(event)
    // The worker stand-in provides the immutable manifest the real orchestrator would save with this event.
    await this.db.query('INSERT INTO project_task_report_captures(task_id,seq,run,capture_id,entries) VALUES($1,$2,$3,$4,$5)',
      [this.task, event.seq, this.run, capture, JSON.stringify(entries)])
    const sourceEventId = this.task + ':' + event.seq
    await within('真实 Bothost 转发 ready 的来源事件 ' + sourceEventId, () => this.engine.got.find(frame =>
      frame.method === 'task.update' && frame.params.taskId === this.assignment && frame.params.ticketId === this.ticket &&
      frame.params.event?.id === sourceEventId && frame.params.event?.state === 'ready'))
    return { task: this.task, run: this.run, assignment: this.assignment, seq: event.seq, sourceEventId, capture, summary }
  }

  publishReady(report: CapturedReady) {
    assert.equal(report.assignment, this.assignment)
    return this.report('ready', report.summary, this.deliverable(), report.sourceEventId)
  }

  async capturedProposal(report: CapturedReady, parent: number, round: number, status = 201) {
    const response = await syncRequest(this.env, this.project, 'POST',
      '/internal/v1/sync/projects/' + this.project + '/workspaces/' + this.workspace + '/proposals', {
        issue_id: this.issue, task_id: report.task, assignment_id: report.assignment,
        run: report.run, parent, round, report_seq: report.seq
      })
    const proposal = ok(response, 'Sync 写入 ready 来源事件对应的待定版本', [status])
    if (status === 201) {
      assert.equal(proposal.report_capture_id, report.capture)
      assert.equal(proposal.report_seq, report.seq)
    }
    return proposal
  }

  async capturedReady(parent: number, round: number, content: string) {
    const report = await this.captureReady(content)
    await this.capturedProposal(report, parent, round)
    await this.publishReady(report)
    return report.sourceEventId
  }

  async pauseAndResume(parent: number) {
    const path = '/internal/v1/tasks/' + this.task
    ok(await this.env.svc('POST', path + '/pause', { expected_run: this.run }), '暂停原任务')
    assert.equal(ok(await this.env.svc('GET', path), '读取暂停状态').state, 'paused')
    await this.env.fakeOrch!.resume(this.task)
    assert.equal(ok(await this.env.svc('GET', path), '读取恢复状态').state, 'running')
    return this.expectRebase(parent)
  }

  async expectRebase(parent: number) {
    const expected = this.run + 1
    const task = await within(`编排器替身在原会话启动 run=${expected}`, async () => {
      const result = await this.db.query('SELECT run, base_revision, session_id, spec FROM tasks WHERE task_id = $1', [this.task])
      const state = result.rows[0]
      if (state?.run === expected) return state
    })
    assert.equal(task.base_revision, parent)
    assert.equal(task.session_id, this.session)
    assert.equal(task.spec.ticket_id, this.ticket)
    assert.equal(task.spec.project.assignment_id, this.assignment)
    this.run = expected
    return { task: this.task, ticket: this.ticket, assignment: this.assignment, session: this.session, run: this.run, parent }
  }

  async input(trigger: any) {
    assert.equal(trigger.meta.expected_ticket_id, this.ticket)
    const input = { taskId: this.assignment, inputId: trigger.id, text: trigger.text }
    const response = await this.engine.request('task.input', input, 10_000)
    assert.equal(response.result?.delivered, true, JSON.stringify(response))
    const received = this.env.fakeOrch!.inputs.find(message => message.input_id === input.inputId)
    assert.deepEqual(received, { task: this.task, run: this.run, input_id: input.inputId, text: input.text })
    return received
  }
}

async function pushChanges(db: pg.Client, engine: Engine, user: string, changes: Change[]) {
  const previous = Number((await db.query('SELECT last_seq FROM bot_change_heads WHERE org_user_id = $1', [user])).rows[0]?.last_seq ?? 0)
  const response = await engine.request('replica.push', { changes }, 10_000)
  assert.equal(response.result?.ok, true, JSON.stringify(response))
  const written = await db.query(`SELECT seq, change FROM bot_changes WHERE org_user_id = $1 AND seq > $2 AND change->>'table' <> 'kv' ORDER BY seq`, [user, previous])
  assert.equal(written.rowCount, changes.length, 'bothost 必须把 harness 上报提交到真实 Sync 变更流')
  assert.deepEqual(written.rows.map(item => item.change.row), changes.map(change => change.row))
  return Number(written.rows.at(-1)?.seq)
}

export function decline(db: pg.Client, engine: Engine, user: string, issue: string, trigger: string, kind: 'ignore' | 'unavailable') {
  const id = `dcs_${randomUUID()}`
  const threadKey = `org:issue:${issue}`
  return pushChanges(db, engine, user, [row('decision', id, {
    id, evalId: `eval_${id}`, threadKey, triggerIds: [trigger], kind, strength: 'explicit',
    reason: ['not_supported'], at: now(), policyVersion: '1'
  }, 'insert')])
}

export async function consumed(db: pg.Client, user: string, sequence: number) {
  await within(`Project 变更游标处理 ${user}@${sequence}`, async () => {
    const current = await db.query('SELECT last_seq FROM project_bot_cursor WHERE org_user_id = $1', [user])
    if (Number(current.rows[0]?.last_seq) >= sequence) return true
  })
}

export async function syncRequest(env: CloudEnv, project: string, method: string, path: string, body?: Buffer | object) {
  const headers: Record<string, string> = { authorization: `Bearer ${env.serviceToken}`, 'x-cloister-on-behalf-of': `project:${project}` }
  if (body) headers['content-type'] = Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json'
  const response = await fetch(env.sync + path, {
    method, headers, signal: AbortSignal.timeout(10_000),
    ...(body ? { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) } : {})
  })
  const contentType = response.headers.get('content-type')
  const json = contentType?.includes('json') ? await response.json() : undefined
  const bytes = json === undefined ? Buffer.from(await response.arrayBuffer()) : Buffer.alloc(0)
  return { status: response.status, json, bytes, headers: response.headers } as HttpResponse
}

async function sync(env: CloudEnv, project: string, method: string, path: string, body?: Buffer | object) {
  return ok(await syncRequest(env, project, method, path, body), `Sync ${method} ${path}`)
}

export async function latest(env: CloudEnv, project: string, workspace: string) {
  const response = await syncRequest(env, project, 'GET', `/v1/sync/workspaces/${workspace}/revisions/latest`)
  if (response.status === 404) return { revision: 0, entries: [] }
  return ok(response, 'Sync 读取最新正式 revision')
}

export async function assertContent(env: CloudEnv, project: string, workspace: string, parent: number, expected: string) {
  const revision = await latest(env, project, workspace)
  assert.equal(revision.parent, parent)
  const entry = revision.entries.find((entry: { path: string }) => entry.path === filename)
  assert(entry, `revision 缺少 ${filename}`)
  const response = await syncRequest(env, project, 'GET', `/v1/sync/blobs/${entry.sha256}`)
  ok(response, 'Sync 读取正式 revision 的 blob')
  assert.equal(response.bytes.toString('utf8'), expected)
  assert.equal(entry.sha256, sha(Buffer.from(expected)))
  return revision.revision as number
}
