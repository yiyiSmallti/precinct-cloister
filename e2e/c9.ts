#!/usr/bin/env node
import { chooseCloud } from './project-cloud-consent.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { call, resetClock, startCloud, step, steps, type CloudEnv } from './cloud-env.ts'
import { Engine } from './engine.ts'
import {
  ProjectEngine, Worker, assertContent, assertIssueThread, consumed, decline, filename, latest, lifecycle, now, ok,
  outsiderId, ownerId, projectTrigger, within, workerId
} from './c9-harness.ts'

type IssueState = 'proposed' | 'pending' | 'assigned' | 'running' | 'waiting' | 'blocked' | 'review' | 'completed' | 'closed'
type Credentials = { owner: string; worker: string; outsider: string }
type TestProject = { id: string; workspace: string; name: string }

const evidence = {
  boards: {} as Record<string, unknown>,
  timeline: {} as Record<string, unknown>,
  revisions: [] as unknown[],
  proposals: [] as unknown[],
  diffs: {} as Record<string, unknown>,
  lifecycle: {} as Record<string, unknown>,
  decisions: [] as unknown[],
  observed: {} as Record<string, unknown>
}
const projects: TestProject[] = []
const engines: Engine[] = []
let env: CloudEnv | undefined
let db: pg.Client | undefined

function check(name: string, run: () => Promise<unknown>) {
  resetClock()
  return run().then(() => {
    step(name, true)
  }, (e: Error) => {
    step(name, false, e.stack ?? e.message)
    throw e
  })
}

async function scenario(run: () => Promise<unknown>) {
  const before = steps.length
  try { await run() } catch (error) {
    if (!steps.slice(before).some(entry => !entry.ok)) step('独立场景执行', false, String(error))
  }
}

function projectApi(cloud: CloudEnv) {
  return (token: string | undefined, method: string, path: string, body?: object) =>
    call(method, cloud.project + '/v1/projects' + path, { token, body })
}

function suite(cloud: CloudEnv, database: pg.Client, auth: Credentials, assignee: Engine, orgBot: Engine) {
  const api = projectApi(cloud)
  const own = (method: string, path: string, body?: object) => api(auth.owner, method, path, body)
  const projectPath = (project: TestProject) => '/' + project.id
  const issuePath = (project: TestProject, issue: string) => projectPath(project) + '/issues/' + issue

  async function createProject(name: string) {
    const project = ok(await own('POST', '', { name }), '创建项目')
    assert.equal(typeof project.id, 'string')
    assert.equal(project.name, name)
    assert.equal(project.workspace_id, project.id)
    const entry = { id: project.id, workspace: project.workspace_id, name }
    projects.push(entry)
    ok(await own('POST', projectPath(entry) + '/members', { user_id: workerId }), '项目负责人添加成员')
    return entry
  }

  async function board(project: TestProject, token = auth.owner) {
    const snapshot = ok(await api(token, 'GET', projectPath(project) + '/board'), '读取项目看板', [200])
    for (const key of ['issues', 'members', 'deliveries', 'events']) assert(Array.isArray(snapshot[key]), `看板缺少 ${key}`)
    assert(Array.isArray(snapshot.load), '看板缺少成员负载')
    return snapshot
  }

  const issue = (snapshot: any, id: string) => snapshot.issues.find((entry: any) => entry.id === id)
  const deliveries = (snapshot: any, id: string) => snapshot.deliveries.filter((entry: any) => entry.issue_id === id)
  const timeline = (snapshot: any, id: string) => snapshot.events.filter((entry: any) => entry.issue_id === id)
  async function state(project: TestProject, id: string, expected: IssueState, ticket?: string) {
    return within(`看板 Issue ${id} 切换到 ${expected}`, async () => {
      const snapshot = await board(project)
      const current = issue(snapshot, id)
      if (current?.state !== expected) return
      if (ticket !== undefined) assert.equal(current.ticket_id, ticket)
      return snapshot
    })
  }

  async function createIssue(project: TestProject, title: string, review = true, decision?: string) {
    const created = ok(await own('POST', projectPath(project) + '/issues', {
      title, body: '更新项目工作区中的 status.txt', assignee: workerId, kind: 'file', review,
      ...(decision ? { decision_id: decision } : {})
    }), '创建文件 Issue')
    assert.equal(typeof created.id, 'string')
    assert.equal(created.state, decision ? 'proposed' : 'pending')
    return created.id as string
  }

  async function worker(project: TestProject, id: string, title: string, after = 0) {
    await chooseCloud(cloud.databaseUrl,id,workerId)
    const trigger = await projectTrigger(assignee, id, 'issue.assigned', after)
    assertIssueThread(trigger, id)
    assert.equal(trigger.actor.id, workerId)
    assert.equal(trigger.human, true)
    assert.equal(trigger.addressed, 'direct')
    assert.equal(trigger.deliverable, 'file')
    assert.equal(trigger.review, true, '文件交付写回前必须让 Ticket 保持开启')
    assert.equal(trigger.title ?? trigger.meta.title, title)
    assert(trigger.text.includes(title))
    const workspace = trigger.meta.workspace_id
    assert.equal(workspace, project.workspace)
    return new Worker(cloud, database, assignee, workerId, project.id, workspace, id, trigger)
  }

  const action = (project: TestProject, id: string, verb: string, input: object) => own('POST', issuePath(project, id) + '/' + verb, input)
  const review = (project: TestProject, id: string, delivery_id: string, actionType: string, text: string) =>
    action(project, id, 'reviews', { action: actionType, text, delivery_id })

  const deliveryPath = (project: TestProject, delivery: string) => projectPath(project) + '/deliveries/' + delivery

  async function observeDiff(project: TestProject, key: string, delivery: any, proposal: any, after: string, before?: string) {
    const path = deliveryPath(project, delivery.id)
    const diff = ok(await own('GET', path + '/diff'), '通过 Project 读取交付差异', [200])
    assert.equal(diff.proposal_id, proposal.proposal_id)
    const file = diff.files.find((entry: any) => entry.path === filename)
    assert(file)
    assert.equal(file.change, before === undefined ? 'added' : 'modified')
    assert(file.lines.some((line: any) => line.op === 'add' && line.line === after))
    if (before !== undefined) assert(file.lines.some((line: any) => line.op === 'remove' && line.line === before))
    const bytes = await own('GET', path + '/file?side=after&path=' + filename)
    ok(bytes, '通过 Project 下载待定版本中的文件', [200])
    assert.equal(bytes.bytes.toString('utf8'), after)
    evidence.diffs[key] = diff
  }

  async function memberFile(project: TestProject, expected: string) {
    const url = cloud.sync + `/v1/sync/projects/${project.id}/workspaces/${project.workspace}/revisions/latest/file?path=${filename}`
    const file = await call('GET', url, { token: auth.worker })
    ok(file, '通过成员设备读取 Sync 正式文件', [200])
    assert.equal(file.bytes.toString('utf8'), expected)
    const denied = await call('GET', url, { token: auth.outsider })
    assert([403, 404].includes(denied.status))
  }

  async function notice(project: TestProject, user: string, text: string) {
    const found = await within(`发送通知 ${text}`, async () => {
      const events = await database.query(`SELECT e.event
        FROM device_events e JOIN devices d USING(device_id) WHERE d.org_user_id = $1 AND (
          (e.event->>'type' = 'project.changed' AND e.event->>'project_id' = $2) OR
          (e.event->>'type' = 'outbox.message' AND e.event->'message'->>'text' = $3))
        ORDER BY e.id`, [user, project.id, text])
      const update = events.rows.find(row => row.event.type === 'project.changed')
      const outbox = events.rows.find(row => row.event.type === 'outbox.message')
      const wecom = cloud.wecom.sent.find(message => message.touser === user && message.text?.includes(text))
      if (update && outbox && wecom) return { user, text, deviceEvent: outbox.event.type, boardEvent: update.event.type }
    })
    evidence.observed[text] = found
  }

  async function ready(w: Worker, round: number) {
    const report = await w.report('ready', `文件等待写回（第 ${round} 轮）`, w.deliverable())
    await consumed(database, workerId, report.seq)
    return report.change
  }

  async function mainReview() {
    const title = '文件评审与同 Ticket 返工'
    let project: TestProject
    let id: string
    let w: Worker
    let delivery: any
    let firstReady: Awaited<ReturnType<typeof ready>>

    await check('成员建项目和 Issue，Project 经真实 bothost 投递显式请求，Router 替身接受', async () => {
      project = await createProject('C9 文件评审')
      id = await createIssue(project, title)
      w = await worker(project, id, title)
      await state(project, id, 'pending')
      await w.accept()
      const snapshot = await state(project, id, 'assigned', w.ticket)
      assert(snapshot.members.some((member: any) => member.user_id === ownerId && member.role === 'owner'))
      assert(snapshot.members.some((member: any) => member.user_id === workerId && member.role === 'member'))
      assert.equal(snapshot.load.find((entry: any) => entry.user_id === workerId)?.count, 1)
      evidence.boards.assigned = snapshot
    })

    await check('ADR 0008: 本机执行器的 project launch 被按层拒绝（accepted:false 给出原因），cloud-sandbox 照常接受', async () => {
      const refusal = await assignee.request('task.launch', {
        taskId: w.assignment + '_local', assignmentId: w.assignment + '_local', ticketId: w.ticket, triggerId: w.trigger.id,
        title: w.trigger.meta.title, prompt: w.trigger.text, executor: 'pi'
      }, 10_000)
      assert.equal(refusal.result?.accepted, false, JSON.stringify(refusal))
      assert(String(refusal.result?.reason).includes('pi'), '拒绝原因应点名执行器: ' + JSON.stringify(refusal.result))
      assert.equal(refusal.error, undefined, '按层拒绝不应是协议错误')
      const dup = (await database.query('SELECT count(*) AS n FROM bot_project_tasks WHERE assignment_id=$1', [w.assignment + '_local'])).rows[0]
      assert.equal(Number(dup.n), 0, '按层拒绝不登记任务')
    })

    await check('Worker 在同一 Ticket 上报告进行中、等人和受阻，评论经 bothost 到同一线程', async () => {
      await w.start(0)
      evidence.boards.running = await state(project, id, 'running', w.ticket)
      await w.report('waiting', '等待项目负责人补充范围')
      await state(project, id, 'waiting', w.ticket)
      const comment = '请只修改 status.txt'
      ok(await action(project, id, 'comments', { text: comment }), '提交评论')
      const trigger = await projectTrigger(assignee, id, 'issue.comment')
      assertIssueThread(trigger, id)
      assert(trigger.text.includes(comment))
      evidence.observed.commentInput = await w.input(trigger)
      await w.report('progress', '已按评论缩小文件范围')
      await state(project, id, 'running', w.ticket)
      await w.report('blocked', '暂缺文件内容')
      await state(project, id, 'blocked', w.ticket)
      await w.report('progress', '文件内容已补齐')
      await state(project, id, 'running', w.ticket)
    })

    await check('先收到 ready，待定 revision 尚未出现时保持进行中；后到 proposal 使交付进入评审', async () => {
      firstReady = await ready(w, 1)
      const before = await board(project)
      assert.equal(issue(before, id).state, 'running')
      assert.equal(deliveries(before, id).length, 0)
      const checkpoint = await database.query('SELECT round, assignment_id FROM project_checkpoints WHERE issue_id = $1', [id])
      assert.deepEqual(checkpoint.rows, [{ round: 1, assignment_id: w.assignment }])
      assert.equal((await latest(cloud, project.id, w.workspace)).revision, 0)
      const proposal = await w.proposal(0, 1, 'C9 first draft\n')
      const inReview = await state(project, id, 'review', w.ticket)
      assert.equal(deliveries(inReview, id).length, 1)
      delivery = deliveries(inReview, id)[0]
      assert.equal(delivery.state, 'open')
      assert.equal(delivery.round, 1)
      assert.equal((await latest(cloud, project.id, w.workspace)).revision, 0)
      await observeDiff(project, 'firstDraft', delivery, proposal, 'C9 first draft\n')
      evidence.boards.firstReview = inReview
    })

    await check('重复 ready 经过新 Sync 序号重放，只保留原交付和时间线', async () => {
      const before = await board(project)
      const sequence = await w.push([firstReady])
      await consumed(database, workerId, sequence)
      const after = await state(project, id, 'review', w.ticket)
      assert.deepEqual(deliveries(after, id), deliveries(before, id))
      assert.deepEqual(timeline(after, id), timeline(before, id))
    })

    await check('组织成员无项目权限时看不到项目，不能新建、评论、审批或被指派', async () => {
      const visible = ok(await api(auth.outsider, 'GET', ''), '非项目成员读取自己的项目列表', [200])
      assert(!visible.projects.some((entry: any) => entry.id === project.id))
      const member = ok(await api(auth.worker, 'GET', ''), '项目成员读取自己的项目列表', [200])
      assert(member.projects.some((entry: any) => entry.id === project.id))
      assert.equal(issue(await board(project, auth.worker), id).ticket_id, w.ticket)
      const before = await board(project)
      const requests = [
        await api(undefined, 'GET', projectPath(project) + '/board'),
        await api(auth.outsider, 'GET', projectPath(project) + '/board'),
        await api(auth.outsider, 'GET', deliveryPath(project, delivery.id) + '/diff'),
        await api(auth.outsider, 'POST', projectPath(project) + '/issues', { title, body: title, assignee: workerId, kind: 'file', review: true }),
        await api(auth.outsider, 'POST', issuePath(project, id) + '/comments', { text: '越权评论' }),
        await api(auth.outsider, 'POST', issuePath(project, id) + '/reviews', { action: 'approve', text: '越权审批', delivery_id: delivery.id }),
        await action(project, id, 'assign', { assignee: outsiderId })
      ]
      assert.equal(requests[0].status, 401)
      for (const denied of requests.slice(1)) assert([400, 403, 404, 422].includes(denied.status), JSON.stringify(denied.json))
      evidence.observed.membershipStatuses = requests.map(request => request.status)
      const after = await board(project)
      assert.deepEqual(after.issues, before.issues)
      assert.deepEqual(after.deliveries, before.deliveries)
      assert.deepEqual(after.events, before.events)
    })

    await check('负责人要求修改后原 Ticket 继续，第二轮到达时拒绝旧轮审批和旧 ready 重放', async () => {
      const text = '请将内容改为定稿'
      ok(await review(project, id, delivery.id, 'changes_requested', text), '要求修改第一轮交付')
      await state(project, id, 'running', w.ticket)
      const trigger = await projectTrigger(assignee, id, 'issue.review')
      assertIssueThread(trigger, id)
      assert(trigger.text.includes(text))
      evidence.observed.reviewInput = await w.input(trigger)
      const eventId = await w.capturedReady(0, 2, 'C9 final approved text\n')
      const second = await state(project, id, 'review', w.ticket)
      const rounds = deliveries(second, id)
      assert.equal(rounds.length, 2)
      assert.equal(rounds.find((d:any) => d.round===2).reference.source_event_id,eventId)
      assert.equal(rounds.find((entry: any) => entry.round === 1)?.state, 'changes_requested')
      assert.equal(rounds.find((entry: any) => entry.round === 2)?.state, 'open')
      const denied = await review(project, id, delivery.id, 'approve', '旧轮审批不得生效')
      assert([409, 422].includes(denied.status), `旧交付审批返回 ${denied.status}`)
      await consumed(database, workerId, await w.push([firstReady]))
      const replayed = await state(project, id, 'review', w.ticket)
      assert.deepEqual(deliveries(replayed, id), rounds)
      assert.deepEqual(timeline(replayed, id), timeline(second, id))
      assert.equal((await latest(cloud, project.id, w.workspace)).revision, 0)
      delivery = rounds.find((entry: any) => entry.round === 2)
      evidence.boards.secondReview = replayed
    })

    await check('批准第二轮，真实 Sync 写回文件并经 bothost 发送 thread.closed merged', async () => {
      ok(await review(project, id, delivery.id, 'approve', '批准写回'), '批准第二轮交付')
      const done = await state(project, id, 'completed', w.ticket)
      assert.equal(deliveries(done, id).find((entry: any) => entry.id === delivery.id)?.state, 'merged')
      assert.equal(done.load.find((entry: any) => entry.user_id === workerId)?.count, 0)
      assert.equal(await assertContent(cloud, project.id, w.workspace, 0, 'C9 final approved text\n'), 1)
      await memberFile(project, 'C9 final approved text\n')
      const closed = await lifecycle(assignee, 'thread.closed', id, w.ticket)
      assert.equal(closed.outcome, 'merged')
      evidence.lifecycle.approved = closed
      evidence.boards.reviewCompleted = done
    })

    await check('看板变更和通知进入设备事件日志，评审、修改、完成消息送达模拟企微', async () => {
      await notice(project, ownerId, title + '：请评审')
      await notice(project, workerId, title + '：需要修改')
      await notice(project, ownerId, title + '：已完成')
    })
  }

  async function declined() {
    await check('Router 不接时 Issue 回到待分派且记录原因，人工可关闭', async () => {
      const title = 'Router 不接'
      const project = await createProject('C9 拒接')
      const id = await createIssue(project, title)
      const w = await worker(project, id, title)
      await consumed(database, workerId, await decline(database, assignee, workerId, id, w.trigger.id, 'unavailable'))
      const snapshot = await state(project, id, 'pending')
      assert.equal(issue(snapshot, id).ticket_id, null)
      const change = timeline(snapshot, id).find((entry: any) =>
        entry.state === 'pending' && JSON.stringify(entry.detail).includes('not_supported')
      )
      assert(change, '时间线缺少 Router 拒绝理由')
      assert.equal(deliveries(snapshot, id).length, 0)
      ok(await action(project, id, 'close', { reason: '人工确认不再处理' }), '关闭未分派 Issue')
      evidence.boards.declined = await state(project, id, 'closed')
    })
  }

  async function proposalDecision() {
    await check('总 Bot 的真实 Decision 可建提议；只有成员确认后才投递，重复确认不会新派', async () => {
      const project = await createProject('C9 总 Bot 提议')
      const title = '请跟进项目文件整理'
      const reply = await cloud.wecom.say(ownerId, title, { chatId: 'wrC9ProjectDecision' })
      assert.equal(reply.status, 200)
      const group = await within('总 Bot 收到企微群消息', () => orgBot.triggers.find(trigger => trigger.text === title))
      const id = 'dcs_c9_would_accept'
      const recorded = await orgBot.request('decision.recorded', {
        decision: { id, triggerId: group.id, kind: 'ignore', wouldAccept: true, reason: '建议由项目负责人确认', at: now() }
      }, 10_000)
      assert.equal(recorded.result?.ok, true, JSON.stringify(recorded))
      const rows = (await database.query('SELECT decision_id, trigger_id, would_accept, reason FROM org_bot_decisions WHERE decision_id = $1', [id])).rows
      assert.equal(rows.length, 1)
      assert.equal(rows[0].would_accept, true)
      evidence.decisions = rows
      const draft = await createIssue(project, title, true, id)
      const snapshot = await state(project, draft, 'proposed')
      evidence.boards.proposed = snapshot
      assert.equal((await database.query('SELECT count(*)::int AS n FROM project_outbox WHERE issue_id = $1', [draft])).rows[0].n, 0)
      assert(!assignee.triggers.some(trigger => trigger.meta?.issue_id === draft))
      const denied = await api(auth.outsider, 'POST', issuePath(project, draft) + '/confirm', {})
      assert([403, 404].includes(denied.status))
      ok(await action(project, draft, 'confirm', {}), '成员确认提议')
      const w = await worker(project, draft, title)
      assert.equal(w.trigger.actor.id, workerId)
      const duplicate = await action(project, draft, 'confirm', {})
      assert([200, 204, 409].includes(duplicate.status))
      evidence.boards.confirmedProposal = await state(project, draft, 'pending')
      const outbox = await database.query("SELECT count(*)::int AS n FROM project_outbox WHERE issue_id = $1 AND payload->>'kind' = 'issue.assigned'", [draft])
      assert.equal(outbox.rows[0].n, 1)
    })
  }

  async function baselineConflict() {
    const title = '旧基线上返回的交付'
    let project: TestProject
    let id: string
    let w: Worker
    let stale: any
    await check('待审交付保持基线；另一张免评审文件 Issue 自动写回并前移基线', async () => {
      project = await createProject('C9 基线冲突与免评审')
      id = await createIssue(project, title)
      w = await worker(project, id, title)
      await w.accept()
      await state(project, id, 'assigned', w.ticket)
      await w.start(0)
      await state(project, id, 'running', w.ticket)
      await w.proposal(0, 1, 'C9 stale output\n')
      await ready(w, 1)
      stale = deliveries(await state(project, id, 'review', w.ticket), id)[0]
      assert.equal((await latest(cloud, project.id, w.workspace)).revision, 0)

      const autoTitle = '免评审写回当前基线'
      const autoId = await createIssue(project, autoTitle, false)
      const auto = await worker(project, autoId, autoTitle)
      await auto.accept()
      await auto.start(0)
      await state(project, autoId, 'running', auto.ticket)
      await auto.proposal(0, 1, 'C9 current base\n')
      await ready(auto, 1)
      const done = await state(project, autoId, 'completed', auto.ticket)
      assert.equal(deliveries(done, autoId)[0].state, 'merged')
      assert.equal(await assertContent(cloud, project.id, w.workspace, 0, 'C9 current base\n'), 1)
      const closed = await lifecycle(assignee, 'thread.closed', autoId, auto.ticket)
      assert.equal(closed.outcome, 'merged')
      evidence.lifecycle.noReview = closed
      evidence.boards.noReviewCompleted = done
    })

    await check('批准旧基线交付触发冲突，最新版本不变；同 Ticket 基于新版本返工后写回', async () => {
      const response = await review(project, id, stale.id, 'approve', '尝试批准已过时版本')
      assert([200, 202, 409].includes(response.status), JSON.stringify(response.json))
      const conflict = await state(project, id, 'running', w.ticket)
      assert.equal(await assertContent(cloud, project.id, w.workspace, 0, 'C9 current base\n'), 1)
      const trigger = await projectTrigger(assignee, id, 'issue.review')
      assertIssueThread(trigger, id)
      assert(/基线|base/i.test(trigger.text))
      evidence.boards.baseConflict = conflict
      evidence.observed.rebase = await w.expectRebase(1)
      evidence.observed.rebaseInput = await w.input(trigger)
      const proposal = await w.proposal(1, 2, 'C9 rebased text\n')
      await ready(w, 2)
      const second = await state(project, id, 'review', w.ticket)
      const current = deliveries(second, id).find((entry: any) => entry.round === 2)
      assert(current)
      await observeDiff(project, 'rebased', current, proposal, 'C9 rebased text\n', 'C9 current base\n')
      ok(await review(project, id, current.id, 'approve', '批准新基线上的第 2 轮'), '批准重做后的交付')
      evidence.boards.rebasedCompleted = await state(project, id, 'completed', w.ticket)
      assert.equal(await assertContent(cloud, project.id, w.workspace, 1, 'C9 rebased text\n'), 2)
    })
  }

  async function rejected() {
    await check('人工拒绝交付会结束 Ticket，关闭 Issue，并保留正式工作区版本', async () => {
      const title = '人工拒绝交付'
      const project = await createProject('C9 拒绝交付')
      const id = await createIssue(project, title)
      const w = await worker(project, id, title)
      await w.accept()
      await w.start(0)
      await state(project, id, 'running', w.ticket)
      await w.proposal(0, 1, 'C9 rejected draft\n')
      await ready(w, 1)
      const delivery = deliveries(await state(project, id, 'review', w.ticket), id)[0]
      ok(await review(project, id, delivery.id, 'reject', '文档超出范围'), '拒绝交付')
      const closed = await state(project, id, 'closed', w.ticket)
      assert.equal(deliveries(closed, id)[0].state, 'closed')
      assert.equal((await latest(cloud, project.id, w.workspace)).revision, 0)
      const ended = await lifecycle(assignee, 'thread.closed', id, w.ticket)
      assert.equal(ended.outcome, 'closed')
      evidence.lifecycle.rejected = ended
    })
  }

  async function reassigned() {
    await check('重新指派结束旧 Ticket；旧代的迟到 ready 无法影响新 Ticket', async () => {
      const title = '重新指派隔离旧 Ticket'
      const project = await createProject('C9 指派代次')
      const id = await createIssue(project, title)
      const old = await worker(project, id, title)
      await old.accept()
      await state(project, id, 'assigned', old.ticket)
      await old.start(0)
      await state(project, id, 'running', old.ticket)
      await old.proposal(0, 1, 'C9 output from prior dispatch\n')
      const before = assignee.triggers.length
      ok(await action(project, id, 'assign', { assignee: workerId }), '重新指派已运行的 Issue')
      const stopped = await lifecycle(assignee, 'thread.stop', id, old.ticket)
      assert.equal(stopped.reason, 'reassigned')
      const current = await worker(project, id, title, before)
      assert(old.trigger.id !== current.trigger.id)
      assert.equal(current.trigger.meta.generation, old.trigger.meta.generation + 1)
      await current.accept()
      const assigned = await state(project, id, 'assigned', current.ticket)
      await ready(old, 1)
      const after = await state(project, id, 'assigned', current.ticket)
      assert.deepEqual(timeline(after, id), timeline(assigned, id))
      assert.equal(deliveries(after, id).length, 0)
      assert.equal((await latest(cloud, project.id, old.workspace)).revision, 0)
      evidence.lifecycle.reassigned = stopped

      // The first dispatch already persisted proposal 1, but never created delivery 1.
      await current.start(0)
      await ready(current, 2)
      const reserved = await database.query('SELECT round FROM project_checkpoints WHERE issue_id=$1 AND generation=$2',
        [id, current.trigger.meta.generation])
      assert.deepEqual(reserved.rows, [{round: 2}])
      // Model a queued checkpoint saved by the earlier allocator before an upgrade.
      await database.query("UPDATE project_checkpoints SET round=1,due=now() WHERE issue_id=$1 AND generation=$2",
        [id, current.trigger.meta.generation])
      await within('已保存的冲突轮次重新获得空闲轮次', async () =>
        (await database.query('SELECT round FROM project_checkpoints WHERE issue_id=$1 AND generation=$2',
          [id, current.trigger.meta.generation])).rows[0]?.round === 2)

      // Reassign again before proposal 2 is written. The delayed checkpoint can still use
      // its number, so the next dispatch must reserve 3 and publish only its own files.
      const offset = assignee.triggers.length
      ok(await action(project, id, 'assign', {assignee: workerId}), '重新指派正在归档的 Issue')
      await lifecycle(assignee, 'thread.stop', id, current.ticket)
      const replacement = await worker(project, id, title, offset)
      await replacement.accept()
      await replacement.start(0)
      await ready(replacement, 3)
      const proposal = await replacement.proposal(0, 3, 'C9 replacement delivery\n')
      const inReview = await state(project, id, 'review', replacement.ticket)
      const items = deliveries(inReview, id)
      assert.equal(items.length, 1)
      assert.equal(items[0].round, 3)
      assert.equal(items[0].reference.proposal_id, proposal.proposal_id)
      ok(await review(project, id, items[0].id, 'approve', '批准新代的文件'), '批准重新分派后的交付')
      await state(project, id, 'completed', replacement.ticket)
      assert.equal(await assertContent(cloud, project.id, project.workspace, 0, 'C9 replacement delivery\n'), 1)
    })
  }

  async function checkpoints(id: string) {
    return (await database.query(`SELECT generation,round,assignment_id,task_id,run,source_event_id,last_error,
      coalesce((to_jsonb(k)->>'retired')::boolean,false) AS retired,
      due='-infinity'::timestamptz AS forced_due
      FROM project_checkpoints k WHERE issue_id=$1 ORDER BY generation,round`, [id])).rows
  }

  async function pendingFile(name: string) {
    const project = await createProject('C9 ' + name)
    const id = await createIssue(project, name)
    const w = await worker(project, id, name)
    await w.accept()
    await state(project, id, 'assigned', w.ticket)
    return { project, id, w }
  }

  async function approveOnlyCurrent(project: TestProject, id: string, w: Worker, proposal: any, round: number, source: string | null, contents: string) {
    const snapshot = await state(project, id, 'review', w.ticket)
    const items = deliveries(snapshot, id)
    assert.equal(items.length, 1)
    const delivery = items[0]
    assert.equal(delivery.round, round)
    assert.equal(delivery.generation, 1)
    assert.equal(delivery.reference.proposal_id, proposal.proposal_id)
    assert.equal(delivery.reference.assignment_id, w.assignment)
    assert.equal(delivery.reference.run, proposal.run)
    assert.equal(delivery.reference.source_event_id ?? null, source)
    if (source) assert.deepEqual(JSON.parse(delivery.report_key), [w.assignment, source, 'ready'])
    assert.equal((await latest(cloud, project.id, project.workspace)).revision, 0)
    ok(await review(project, id, delivery.id, 'approve', '批准唯一有效的文件交付'), '审批当前轮交付')
    await state(project, id, 'completed', w.ticket)
    assert.equal(await assertContent(cloud, project.id, project.workspace, 0, contents), 1)
    return delivery
  }

  async function waitForCheckpoint(id: string, round: number, expected: Record<string, unknown>) {
    return within(`检查点 ${round} 已匹配 ${JSON.stringify(expected)}`, async () => {
      const found = (await checkpoints(id)).find(row => row.round === round)
      if (found && Object.entries(expected).every(([key, value]) => found[key] === value)) return found
    })
  }

  async function supersededCheckpoint(mode: 'unbound' | 'bound' | 'assignment' | 'upgrade') {
    const names = {
      unbound: '未绑定检查点在原任务恢复到 run 2 后退休，旧 ready 重播不能拦住新轮',
      bound: '已绑定检查点在原任务恢复到 run 2 后退休，新 ready 可评审',
      assignment: '同一 Ticket 更换 Assignment 后，旧检查点退休并保留第 1 轮',
      upgrade: '升级后恢复已复制且被旧投影标记的最新 ready，不重播该事件'
    }
    await check(names[mode], async () => {
      const { project, id, w } = await pendingFile(names[mode])
      await w.start(0)
      await state(project, id, 'running', w.ticket)
      const old = await w.captureReady('C9 obsolete file bytes\n', '旧检查点报告')
      const record: Record<string, unknown> = evidence.observed[mode] = { old }
      if (mode === 'unbound') {
        // Keep the first reservation queued until the test has advanced the task. Only
        // this fixture's first round is held; the process and its other jobs stay live.
        await database.query(`CREATE FUNCTION c9_hold_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF NEW.issue_id=TG_ARGV[0] AND NEW.round=1 THEN NEW.due='infinity'; END IF;
            RETURN NEW;
          END $$`)
        await database.query(`CREATE TRIGGER c9_hold_checkpoint BEFORE INSERT ON project_checkpoints
          FOR EACH ROW EXECUTE FUNCTION c9_hold_checkpoint('${id}')`)
      }
      let current = w
      try {
        const oldReady = await w.publishReady(old)
        await consumed(database, workerId, oldReady.seq)
        record.before = await waitForCheckpoint(id, 1, {
          task_id: mode === 'unbound' ? null : old.task, run: mode === 'unbound' ? null : 1,
          source_event_id: old.sourceEventId, retired: false
        })
        assert.equal(deliveries(await board(project), id).length, 0)
        if (mode === 'upgrade') {
          await database.query("UPDATE project_checkpoints SET due='infinity' WHERE issue_id=$1 AND round=1", [id])
        }
        if (mode === 'assignment') {
          current = await w.replaceAssignment(oldReady.change)
          assert.equal(current.ticket, w.ticket)
          assert.notEqual(current.assignment, w.assignment)
          await current.start(0)
        } else {
          record.resumed = await w.pauseAndResume(0)
          const blocked = await w.capturedProposal(old, 0, 1, 409)
          assert.equal(blocked.error, 'stale_proposal')
        }
        const contents = 'C9 approved bytes after ' + mode + '\n'
        const next = await current.captureReady(contents, '新检查点报告')
        record.current = next
        assert.notEqual(next.sourceEventId, old.sourceEventId)
        if (mode === 'assignment') {
          assert.notEqual(next.task, old.task)
          assert.equal(next.run, 1)
        } else {
          assert.equal(next.task, old.task)
          assert.equal(next.assignment, old.assignment)
          assert.equal(next.run, 2)
        }

        if (mode === 'upgrade') {
          // Recreate the persisted upgrade state: real Sync accepted the latest aggregate,
          // the previous Project marked its report and advanced the cursor, but reserved no slot.
          await database.query('SELECT pg_advisory_lock(727501,hashtext($1))', [workerId])
          try {
            const copied = await current.publishReady(next)
            const key = JSON.stringify([next.assignment, next.sourceEventId, 'ready'])
            await database.query('INSERT INTO project_report_marks VALUES($1,1,$2)', [id, key])
            await database.query('UPDATE project_bot_cursor SET last_seq=$2 WHERE org_user_id=$1', [workerId, copied.seq])
            assert.deepEqual((await checkpoints(id)).map(k => [k.round,k.retired,k.source_event_id]),
              [[1,false,old.sourceEventId]])
            record.copiedSeq = copied.seq
          } finally {
            await database.query('SELECT pg_advisory_unlock(727501,hashtext($1))', [workerId])
          }
        } else {
          const copied = await current.publishReady(next)
          await consumed(database, workerId, copied.seq)
          if (mode === 'unbound') {
            // Re-emit the previous event ID in a new aggregate while round 2 is pending.
            const replay = await w.publishReady(old)
            await consumed(database, workerId, replay.seq)
            record.replaySeq = replay.seq
          }
        }
        await database.query("UPDATE project_checkpoints SET due='-infinity' WHERE issue_id=$1 AND round=1", [id])
        const proposal = await current.capturedProposal(next, 0, 2)
        record.proposal = proposal
        try {
          record.delivery = await approveOnlyCurrent(project, id, current, proposal, 2, next.sourceEventId, contents)
          if (mode === 'upgrade') {
            const head = (await database.query('SELECT last_seq FROM bot_change_heads WHERE org_user_id=$1', [workerId])).rows[0]
            assert.equal(Number(head.last_seq), record.copiedSeq, '恢复前没有新的 Bot 变更或 ready 重播')
          }
          const oldRound = await waitForCheckpoint(id, 1, { source_event_id: old.sourceEventId, retired: true, forced_due: true })
          assert.equal(oldRound.generation, 1)
          assert.equal(oldRound.assignment_id, old.assignment)
          assert.deepEqual((await checkpoints(id)).map(k => [k.round,k.retired,k.source_event_id]),
            [[1,true,old.sourceEventId]])
        } finally {
          record.after = await checkpoints(id)
          record.state = issue(await board(project), id).state
        }
      } finally {
        if (mode === 'unbound') {
          await database.query('DROP TRIGGER c9_hold_checkpoint ON project_checkpoints')
          await database.query('DROP FUNCTION c9_hold_checkpoint()')
        }
      }
    })
  }

  async function temporarilyMissingCheckpoint() {
    await check('合法检查点等待任务和 proposal 到达，保留原轮次并审批真实文件', async () => {
      const { project, id, w } = await pendingFile('暂未到达的任务和 proposal')
      // A legacy engine can replicate ready before the trusted task is visible and without a source event ID.
      const ready = await w.report('ready', '旧版复制报告等待任务和 proposal', w.deliverable())
      await consumed(database, workerId, ready.seq)
      const waiting = await waitForCheckpoint(id, 1, { task_id: null, run: null, source_event_id: null, retired: false })
      assert.equal(waiting.assignment_id, w.assignment)
      await database.query("UPDATE project_checkpoints SET due='-infinity' WHERE issue_id=$1 AND round=1", [id])
      await waitForCheckpoint(id, 1, { task_id: null, retired: false, forced_due: false })
      assert.equal(deliveries(await board(project), id).length, 0)

      await w.start(0, false)
      const bound = await waitForCheckpoint(id, 1, { run: 1, retired: false, source_event_id: null })
      assert(bound.task_id)
      assert.equal(deliveries(await board(project), id).length, 0)
      const contents = 'C9 original queued bytes\n'
      const proposal = await w.proposal(0, 1, contents)
      const delivery = await approveOnlyCurrent(project, id, w, proposal, 1, null, contents)
      evidence.observed.temporarilyMissing = { waiting, bound, delivery }
    })
  }

  async function collect() {
    for (const project of projects) {
      const current = await board(project)
      evidence.boards[project.name] = current
      evidence.timeline[project.name] = current.events
      for (const event of current.events) {
        assert.equal(typeof event.actor, 'string')
        assert(event.actor.length > 0)
        assert(Number.isFinite(Date.parse(event.at)))
      }
    }
    assert(projects.length > 0)
    evidence.revisions = (await database.query("SELECT org_user_id, workspace_id, revision, parent, created_at, entries FROM revisions WHERE org_user_id LIKE 'project:%' ORDER BY org_user_id, workspace_id, revision")).rows
    evidence.proposals = (await database.query('SELECT * FROM project_revision_proposals ORDER BY project_id, issue_id, round')).rows
  }

  async function existingProposal() {
    await check('升级后，新代已持有的合法 proposal 仍可评审，即使旧代保留了同号检查点', async () => {
      const title = '已写入的本代文件'
      const project = await createProject('C9 已有 proposal')
      const id = await createIssue(project, title)
      const old = await worker(project, id, title)
      await old.accept()
      await old.start(0)
      await ready(old, 1)
      const offset = assignee.triggers.length
      ok(await action(project, id, 'assign', {assignee: workerId}), '重新分派待归档任务')
      const current = await worker(project, id, title, offset)
      await current.accept()
      await current.start(0)
      const staged = await current.proposal(0, 1, 'C9 staged before upgrade\n')
      await ready(current, 1)
      const published = deliveries(await state(project, id, 'review', current.ticket), id)
      assert.deepEqual(published.map(d => [d.round,d.reference.proposal_id]), [[1,staged.proposal_id]])
      ok(await review(project, id, published[0].id, 'approve', '保留既有版本'), '批准本代已有的 proposal')
      await state(project, id, 'completed', current.ticket)
    })
  }

  return { mainReview, declined, proposalDecision, baselineConflict, rejected, reassigned, existingProposal, supersededCheckpoint, temporarilyMissingCheckpoint, collect }
}

try {
  await check('启动隔离的 Project、Access、Sync、Bothost 和临时 PostgreSQL 数据库', async () => {
    assert(process.env.DATABASE_URL, '需设置本机隔离 PostgreSQL 的 DATABASE_URL')
    delete process.env.CLOISTER_E2E_REAL_BOT
    delete process.env.CLOISTER_E2E_WECOM
    env = await startCloud('c9', {
      bothost: true, project: true, sandbox: false, fakeOrch: true, projectEnv: { GITEA_URL: '' },
      members: [
        { userid: ownerId, name: '张三', department: [2] },
        { userid: workerId, name: '李四', department: [2] },
        { userid: outsiderId, name: '王五', department: [3] }
      ]
    })
    assert(env.project)
    assert(env.bothost)
    assert(env.fakeOrch)
    db = new pg.Client({ connectionString: env.databaseUrl })
    await db.connect()
    // The edition policy holds proactive WeCom pushes outside 08:00-21:00 (Asia/Shanghai); e2e/wecom.ts covers
    // that window. The notices checked here would be held, rightly, whenever C9 runs at night, so it is lifted.
    const policy = (path: string, body?: object) => call(body ? 'PUT' : 'GET', env!.access + path, { token: env!.adminToken, body })
    const layer = ok(await policy('/v1/admin/policy/layers'), '读取版本策略').find((l: any) => l.level === 'edition')
    const rules = structuredClone(layer.rules)
    delete rules.daily_bot.proactive_push_hours
    ok(await policy(`/v1/admin/policy/layers/edition/${layer.target}`, { rules }), '取消企微主动推送时段')
  })
  const cloud = env!
  const database = db!
  let auth: Credentials
  const assignee = new ProjectEngine(cloud.dailyHost, cloud.serviceToken)
  const orgBot = new Engine(cloud.dailyHost, cloud.serviceToken)
  engines.push(assignee, orgBot)
  await check('三个真实设备令牌登记完成，成员 Bot 与总 Bot 的引擎替身已握手', async () => {
    const owner = await cloud.enroll(ownerId, 'C9 负责人')
    const worker = await cloud.enroll(workerId, 'C9 项目成员')
    const outsider = await cloud.enroll(outsiderId, 'C9 组织成员')
    auth = { owner: owner.token, worker: worker.token, outsider: outsider.token }
    for (const token of Object.values(auth)) assert(typeof token === 'string' && token.length > 0)
    const attached = await assignee.hello(workerId, 'dr_c9_assignee')
    assert.equal(attached.result?.replica?.origin, `bi_cloud_${workerId}`)
    const observed = await orgBot.hello('org:bot', 'dr_c9_org')
    assert.equal(observed.result?.acceptMode, 'observe')
  })
  const run = suite(cloud, database, auth!, assignee, orgBot)
  for (const mode of ['unbound', 'bound', 'assignment', 'upgrade'] as const) {
    await scenario(() => run.supersededCheckpoint(mode))
  }
  await scenario(run.temporarilyMissingCheckpoint)
  await scenario(run.mainReview)
  await scenario(run.declined)
  await scenario(run.proposalDecision)
  await scenario(run.baselineConflict)
  await scenario(run.rejected)
  await scenario(run.reassigned)
  await scenario(run.existingProposal)
  await scenario(() => check('导出实际看板、Issue 时间线和 PostgreSQL revision 清单', run.collect))
} catch (error) {
  if (!steps.some(entry => !entry.ok)) step('C9 场景执行', false, String(error))
} finally {
  for (const engine of engines) engine.close()
  if (db || env) {
    await scenario(() => check('关闭服务并释放本轮临时 PostgreSQL 数据库', async () => {
      try { await db?.end() } finally { await env?.stop() }
    }))
  }
}

const failed = steps.some(entry => !entry.ok)
const coverage = [
  '真实进程为 Project、Access、Sync 和 Bothost，使用独立 PostgreSQL 临时库及真实的 Sync blob、变更流、待定 revision、写回和数据库约束。',
  '企微为本地 HTTP 替身。Router、总 Bot 引擎与 Worker 由 harness 驱动，走 bothost 的 daily RPC；真实 bothost 把任务交给 fake-orch 进程内替身，后者写入真实 tasks 表。基线冲突后，真实 Project 经内部 HTTP 驱动编排器替身在原会话从最新版本开启新 run。文件字节经 Sync 上传。实际容器内执行和模型行为未运行。',
  '本次检查点回归以真实 Bothost task.update 的来源事件 ID 写入 Sync。恢复旧版持久状态的分支用测试库游标与去重标记模拟旧投影已消费最新报告，并在任何新 Bot 变更前验证自动补偿。'
]
const reportPath = (filename: string) => process.env.C9_REPORT_DIR
  ? resolve(process.env.C9_REPORT_DIR, filename) : new URL('./report/' + filename, import.meta.url)
writeFileSync(reportPath('c9-evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
writeFileSync(reportPath('c9-report.md'), [
  '# C9 文件 Issue 端到端验收', '', `运行于 ${now()} · **${failed ? '失败' : '通过'}** · ${steps.filter(entry => entry.ok).length}/${steps.length} 步`,
  '', ...coverage, '', '运行命令为 `DATABASE_URL=<隔离 PostgreSQL URL> C9_REPORT_DIR=<现存工件目录> node e2e/c9.ts`。', '',
  '证据见同目录 `c9-evidence.json`，包括实际 API 看板、Issue 时间线、交付差异和 PostgreSQL revision 清单。',
  '', '| 步骤 | 结果 | 耗时 ms |', '| --- | --- | --- |',
  ...steps.map(entry => `| ${entry.name} | ${entry.ok ? '通过' : '失败 · ' + (entry.detail ?? '').replaceAll('|', '\\|')} | ${entry.ms} |`), ''
].join('\n'))
console.log(`\n${failed ? 'C9 FAILED' : 'C9 passed'} — ${String(reportPath('c9-report.md'))} and ${String(reportPath('c9-evidence.json'))}`)
process.exitCode = failed ? 1 : 0
