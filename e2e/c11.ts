#!/usr/bin/env node
// PRD 7 · C11 (ADR 0008 决定 5, acceptance 5): the org bot organizes, monitors and judges, and never acts.
// Its engine (a stand-in attached as org:bot) sees project changes and its patrol schedule as machine-made Triggers
// (human:false), reads every project's board, writes knowledge only as pending revisions that a member with the
// knowledge.review directory permission approves (effective) or rejects (not effective) on the board's 知识 tab, and
// notifies members through their Outbox. Dispatching, executing, changing an Issue's state and approving a delivery
// are refused (403 / unsupported) and audited.
//
// Ways this can fail, each a step below: a project change or patrol never reaches the org bot, or arrives as a
// person's request; project.read sees nothing or fails; a knowledge write takes effect without review, a member
// without the permission can approve, an approval does not replace the entry, a rejection takes effect, a change
// made after the write is not flagged; notify reaches nobody or anyone outside the org; an acting call succeeds
// or leaves no audit record.
//
// Needs DATABASE_URL only. Report: e2e/report/c11.md.
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { chooseCloud } from './project-cloud-consent.ts'
import { call, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const ORG_BOT = 'org:bot'
const env = await startCloud('c11', {
  bothost: true, project: true, sandbox: false, fakeOrch: true, projectEnv: { GITEA_URL: '' },
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [2] }]
})
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const audit = async (action: string) => (await db.query("SELECT actor, record->>'resource' AS resource, record->>'result' AS result FROM audit WHERE action = $1", [action])).rows
const eng = new Engine(env.dailyHost, env.serviceToken)

try {
  resetClock()
  const owner = await env.enroll('zhangsan', '张三的笔记本')
  const member = await env.enroll('lisi', '李四的笔记本')
  const projects = (method: string, path: string, token: string, body?: object) => call(method, env.project + '/v1/projects' + path, { token, body })
  const knowledge = (method: string, path: string, token: string, body?: object) => call(method, env.project + '/v1/org/knowledge/revisions' + path, { token, body })

  const h = await eng.hello(ORG_BOT, 'dr_c11_org')
  const caps: string[] = h.result?.capabilities ?? []
  step('the org bot attaches observing, in the cloud, trusting only the machine sources project and schedule, with project.read, knowledge.write and notify',
    h.result?.acceptMode === 'observe' && h.result.primary === 'cloud' && h.result.trustedSources?.join() === 'project,schedule' &&
    ['project.read', 'knowledge.write', 'notify'].every(c => caps.includes(c)), h.result)

  // ---------- a project change is a machine Trigger of the org bot ----------
  const project = (await projects('POST', '', owner.token, { name: '报价系统' })).json
  await projects('POST', `/${project.id}/members`, owner.token, { user_id: 'lisi' })
  const issue = (await projects('POST', `/${project.id}/issues`, owner.token, { title: '整理本周报价', body: '把报价单汇总', assignee: 'lisi', kind: 'answer', review: false })).json
  await chooseCloud(env.databaseUrl, issue.id, 'lisi')
  const seen = await eng.waitTrigger(t => t.meta?.cloisterSource === 'project' && t.meta?.issue_id === issue.id && t.meta?.kind === 'issue.assigned')
  step('the dispatch of an Issue reaches the org bot as a project Trigger: human:false, from the project (not a person), the Issue and its assignee in meta',
    !!seen && seen.human === false && seen.actor.id === 'project' && seen.meta.project_id === project.id && seen.meta.assignee === 'lisi',
    seen ?? eng.triggers)

  // ---------- project.read ----------
  const read = await eng.request('project.read', { view: 'issues', project: project.id })
  step('project.read returns the project\'s Issues', Array.isArray(read.result?.items) && read.result.items.some((i: any) => i.id === issue.id), read)
  const ci = await eng.request('project.read', { view: 'ci', project: project.id })
  step('project.read view ci answers with the project\'s pull requests (none without Gitea), not an error', Array.isArray(ci.result?.items) && !ci.error, ci)

  // ---------- knowledge: pending until reviewed ----------
  // The public TLS server forwards the 知识 tab's API to services/project like the rest of the board's.
  const conf = readFileSync(new URL('../deploy/xjr-cloister/cloister.conf', import.meta.url), 'utf8')
  const routes = [...conf.matchAll(/location ~ (\S+) \{([^}]*)\}/g)].map(m => ({ re: new RegExp(m[1]), proxied: /proxy_pass http:\/\/127\.0\.0\.1:18085;/.test(m[2]) }))
  const routed = ['/v1/org/knowledge/revisions', '/v1/org/knowledge/revisions/r1/approve'].map(path => routes.find(r => r.re.test(path))?.proxied === true)
  step('deploy/xjr-cloister/cloister.conf proxies /v1/org/knowledge to services/project', routed.every(Boolean), routed)
  const w1 = await eng.request('knowledge.write', { id: 'kn_1', target: 'faq/报价', content: '报价单周五前发给客户。', reason: '本周三个 Issue 都在问报价时限' })
  const w2 = await eng.request('knowledge.write', { id: 'kn_2', target: 'faq/休假', content: '休假找人事。', reason: '群里问过一次' })
  const queue = (await knowledge('GET', '?state=proposed', member.token)).json
  step('knowledge.write gives pending revisions; the board\'s queue lists both, and lisi may not review yet',
    typeof w1.result?.revision === 'string' && typeof w2.result?.revision === 'string' && queue?.revisions?.length === 2 && queue.may_review === false, [w1, w2, queue])
  const denied = await knowledge('POST', `/${w1.result.revision}/approve`, member.token, {})
  const deniedAudit = await audit('knowledge.approve')
  step('approving without knowledge.review is 403 and audited as denied', denied.status === 403 && deniedAudit.some(r => r.actor === 'lisi' && r.result === 'denied'), [denied.json, deniedAudit])
  const granted = await call('PUT', env.access + '/v1/admin/users/lisi/permissions', { token: env.adminToken, body: { permissions: ['knowledge.review'] } })
  const approved = await knowledge('POST', `/${w1.result.revision}/approve`, member.token, {})
  const rejected = await knowledge('POST', `/${w2.result.revision}/reject`, member.token, {})
  const d1 = (await knowledge('GET', `/${w1.result.revision}`, member.token)).json
  const d2 = (await knowledge('GET', `/${w2.result.revision}`, member.token)).json
  step('with the permission granted by the admin, the approved revision replaces the entry and the rejected one never takes effect',
    granted.status === 200 && approved.status === 200 && rejected.status === 200 && d1?.revision?.state === 'approved' && d1.current?.content === '报价单周五前发给客户。' &&
    d2?.revision?.state === 'rejected' && d2.current === null, [approved.json, rejected.json, d1, d2])
  const w3 = await eng.request('knowledge.write', { id: 'kn_3', target: 'faq/报价', content: '报价单周四前发给客户。', reason: '客户要求提前' })
  const w4 = await eng.request('knowledge.write', { id: 'kn_4', target: 'faq/报价', content: '报价单周三前发给客户。', reason: '再次提前' })
  await knowledge('POST', `/${w3.result.revision}/approve`, member.token, {})
  const d4 = (await knowledge('GET', `/${w4.result.revision}`, member.token)).json
  step('a revision whose entry changed after it was written is flagged 内容已在提交后变化 (changed_since_write)', d4?.changed_since_write === true, d4)

  // ---------- notify ----------
  const sent = await eng.send({ id: 'out_c11_1', channel: { source: 'org', thread: 'issue:' + issue.id, address: { member: 'lisi' } }, kind: 'notice', purpose: 'attention', text: '报价 Issue 停了两天' })
  const outsider = await eng.send({ id: 'out_c11_2', channel: { source: 'org', thread: 'x', address: { member: 'stranger' } }, kind: 'notice', purpose: 'attention', text: '你好' })
  step('notify reaches a member\'s Outbox (audited orgbot.notify); someone outside the organization gets nothing',
    sent.result?.status === 'sent' && outsider.result?.status === 'dropped' && (await audit('orgbot.notify')).some(r => r.resource === 'member:lisi'), [sent, outsider])

  // ---------- the patrol schedule ----------
  const sched = await eng.request('schedule.set', { schedule: { id: 'sch_patrol', at: new Date(Date.now() + 1500).toISOString(), timezone: 'Asia/Shanghai',
    action: { kind: 'trigger', text: '巡检全部项目' }, createdBy: { source: 'schedule', id: 'org:bot' } } })
  const patrol = await eng.waitTrigger(t => t.meta?.schedule_id === 'sch_patrol', 20000)
  step('the patrol schedule fires as a machine Trigger (human:false)', sched.result?.ok === true && !!patrol && patrol.human === false, patrol ?? eng.triggers)

  // ---------- it never acts ----------
  const launch = await eng.request('task.launch', { taskId: 'asg_c11', ticketId: 'tkt_c11', prompt: '发报价单', title: '发报价单' })
  const asOrgBot = await fetch(env.project + `/v1/projects/${project.id}/issues/${issue.id}/start`, {
    method: 'POST', headers: { authorization: 'Bearer ' + env.serviceToken, 'x-cloister-on-behalf-of': ORG_BOT, 'content-type': 'application/json' }, body: '{}' })
  await sleep(300)
  const forbidden = await audit('orgbot.forbidden')
  step('dispatching (task.launch) is unsupported and changing an Issue\'s state in its name is 403; both are audited as orgbot.forbidden',
    launch.error?.code === -32021 && asOrgBot.status === 403 && forbidden.some(r => r.resource === 'task.launch') && forbidden.some(r => String(r.resource).includes('/start')),
    [launch, asOrgBot.status, forbidden])
  await until(() => true, 10)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  eng.close()
  await db.end().catch(() => {})
  await env.stop()
}

const failed = writeReport('c11.md', 'C11 总 bot：项目变更与巡检进来、读看板、知识只作待定修订由人评审、经 Outbox 提醒，派单与改状态一律拒绝并审计',
  '引擎是替身，以总 bot 身份直连 bothost 的 daily 宿主端口；编排器是替身。知识评审经 services/project 的 `/v1/org/knowledge/revisions`（看板「知识」页签用的同一组接口）。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C11 FAILED' : 'C11 passed'} — report: e2e/report/c11.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
