import { startCloud, call, openStream, sleep } from './cloud-env.ts'
import { Engine, until } from './engine.ts'
import review from '../deploy/xjr-cloister/cloud-index/issue-review.cjs'
import assert from 'node:assert/strict'
import pg from 'pg'
const ids = ['qa_submit', 'qa_lead', 'qa_worker', 'qa_peer']
const c = await startCloud('flowreview', {
  project: true,
  bothost: true,
  sandbox: false,
  fakeOrch: true,
  bothostEnv: { CLOISTER_LOCAL_TASKS: 'off' },
  projectEnv: { GITEA_URL: '' },
  members: ids.map((userid) => ({
    userid,
    name: userid,
    department: [userid === 'qa_peer' ? 3 : 2]
  }))
})
const db = new pg.Client({ connectionString: c.databaseUrl })
const streams = [],
  engines = []
try {
  await db.connect()
  const people = []
  for (const id of ids) {
    const person = await c.enroll(id, id + ' Alcove')
    assert(person.token)
    people.push(person)
    streams.push(openStream(c.access, person.token))
  }
  const [author, lead, worker, peer] = people
  const send = (p, path, body, base = c.project) =>
    call(body === undefined ? 'GET' : 'POST', base + path, {
      token: p.token,
      body
    })
  const ok = async (promise) => {
    const r = await promise
    if (r.status >= 300)
      throw Error('unexpected ' + r.status + ' ' + String(r.json?.message ?? r.json?.error?.message).slice(0, 85))
    return r.json
  }
  const bot = (p, path, body) => send(p, '/v1/bot/' + path, body, c.bothost)
  const project = await ok(send(author, '/v1/projects', { name: 'QA 隔离流程测试' }))
  const base = '/v1/projects/' + project.id
  for (const user_id of [ids[1], ids[2], ids[3]]) await ok(send(author, base + '/members', { user_id }))
  await db.query(
    `UPDATE users SET department=CASE WHEN org_user_id='qa_peer' THEN '后勤部' ELSE '教学部' END,
   org_role=CASE WHEN org_user_id='qa_lead' THEN 'dept_lead' ELSE 'member' END WHERE org_user_id=ANY($1)`,
    [ids]
  )
  const connect = async (id, generate) => {
    const engine = new Engine(c.dailyHost, c.serviceToken)
    engines.push(engine)
    const request = async (method, data) => {
      const r = await engine.request(method, data)
      if (r.error || r.timeout) throw Error(method + ' ' + (r.error?.message || 'timeout'))
      return r.result
    }
    engine.handler = review({
      request,
      model: 'fixture',
      gwRequest: async (_method, _path, body) => ({
        choices: [{ message: { content: generate(body.messages[1].content) } }]
      })
    })
    assert((await engine.hello(id, 'dr_' + id.replace(':', '_'))).result)
    return engine
  }
  await ok(bot(worker, 'instances'))
  const revision = '增加空结果用例'
  const advice = '建议由熟悉学籍查询的成员负责，先明确组合筛选与数据权限。'
  const plans = []
  const prompts = []
  await connect(ids[2], (input) => {
    prompts.push(input)
    const plan = '按班级和姓名取交集，验收同名学生隔离。' + (input.includes(revision) ? revision : '')
    plans.push(plan)
    return plan
  })
  await ok(bot(worker, 'instances', { device_id: worker.device }))
  const org = await connect('org:bot', (input) => (input.includes('学生查询') ? advice : '缺少需求'))
  const path = base + '/issues'
  const task = {
    title: '学生查询支持多条件筛选',
    body: '以模拟数据验证班级和姓名同时筛选，提交测试结果。',
    kind: 'answer',
    review: false
  }
  const board = async (id) => (await ok(send(author, path + '/' + id))).issue
  const wait = async (fn, label) => {
    const r = await until(fn, 13000)
    assert(r, label)
    return r
  }
  const msg = (s, id) =>
    s.frames
      .filter((e) => e.type === 'outbox.message' && e.message.channel.thread === 'issue:' + id)
      .map((e) => e.message)
  // Every member of the project dispatches to any member, themselves included (2026-12-19), across departments;
  // nobody dispatches outside the project. An Issue may still start unassigned, for the org bot's advice.
  const scope = async (p) => (await ok(send(p, base + '/board'))).assignable
  for (const p of people) assert.deepEqual((await scope(p)).sort(), ids.slice().sort())
  assert.equal((await send(author, path, { ...task, assignee: 'qa_outsider' })).status, 403)
  const i = await ok(send(author, path, task))
  const ip = path + '/' + i.id
  assert.equal(i.assignee, null)
  await wait(
    async () =>
      (await ok(send(author, ip))).events.some(
        (e) => e.actor === 'org:bot' && e.event === 'comment' && e.detail.text === advice
      ),
    'org suggestion'
  )
  const event = org.triggers.find(t => t.meta.issue_id === i.id && t.meta.kind === 'issue.created')
  assert(event)
  const duplicate = await org.request('issue.suggest', { ...event.meta, text: '重复建议' })
  assert.equal(duplicate.result.added, false)
  assert.equal((await ok(send(author, ip))).events.filter(e => e.event === 'comment').length, 1)
  assert.equal(plans.length, 0)
  console.log('待分配，总 Bot 评论', advice)
  const assign = (p, assignee) => send(p, ip + '/assign', { assignee })
  assert.equal((await assign(peer, 'qa_outsider')).status, 403)
  const cards = () => msg(streams[2], i.id).filter((m) => m.actions?.length)
  const click = (card, start = true, p = worker) =>
    bot(p, 'actions/' + (start ? 'start' : 'return'), {
      message_id: card.id,
      kind: start ? 'confirm' : 'reject'
    })
  async function next(n) {
    const card = await wait(() => cards()[n], 'card ' + n)
    await wait(async () => (await board(i.id)).state === 'awaiting', 'awaiting')
    assert.equal(c.fakeOrch.created.length, 0)
    return card
  }
  // A member of another department dispatches it, as any member may.
  await ok(assign(peer, ids[2]))
  const first = await next(0)
  assert(msg(streams[2], i.id)[0].id.startsWith('receipt'))
  for (const index of [0, 1, 3]) assert.equal(msg(streams[index], i.id).length, 0)
  assert.equal((await click(first, true, lead)).status, 404)
  await ok(click(first, false))
  await wait(async () => (await board(i.id)).assignee === null, 'returned')
  console.log('仅接单人收到提醒与方案，退回清空分配')
  await ok(assign(lead, ids[2]))
  const second = await next(1)
  const feedback = {
    text: revision,
    generation: (await board(i.id)).generation
  }
  assert.equal((await send(peer, ip + '/revise-plan', feedback)).status, 403)
  await ok(send(worker, ip + '/revise-plan', feedback))
  const final = await next(2)
  assert.equal((await send(worker, ip + '/revise-plan', feedback)).status, 409)
  assert(plans.at(-1).includes(revision))
  assert(prompts.at(-1).includes('上版方案：' + plans[1]))
  await click(second)
  await sleep(500)
  assert.equal(c.fakeOrch.created.length, 0)
  console.log('旧审批未开工，新方案', plans.at(-1))
  await ok(click(final))
  await ok(click(final))
  await wait(() => c.fakeOrch.created.length, 'launch')
  const [tid] = c.fakeOrch.created
  const spec = (await db.query('SELECT spec FROM tasks WHERE task_id=$1', [tid])).rows[0].spec
  assert(spec.prompt.includes(plans.at(-1)))
  const rows = [
    [1, '林一', '一班'],
    [2, '林一', '二班'],
    [3, '张三', '一班']
  ]
  const query = (name, group) => rows.filter((r) => r[1] === name && r[2] === group).map((r) => r[0])
  assert.deepEqual(query('林一', '一班'), [1])
  assert.deepEqual(query('张三', '二班'), [])
  const summary = '同名学生按班级筛选命中 1 条，不匹配时返回 0 条。'
  await c.fakeOrch.emit(tid, {
    type: 'report',
    report: {
      state: 'ready',
      summary,
      deliverable: { kind: 'answer', text: summary, sources: [] }
    }
  })
  await wait(async () => (await board(i.id)).state === 'completed', 'completed')
  assert.equal((await ok(send(author, ip))).deliveries.length, 1)
  assert.equal(c.fakeOrch.created.length, 1)
  console.log('重复审批仅执行一次，交付完成', summary)
} finally {
  for (const e of engines) e.close()
  for (const s of streams) await s.close()
  await db.end()
  await c.stop()
}
