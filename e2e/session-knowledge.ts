#!/usr/bin/env node
// ADR 0013 S4 · sessions as a source of organization knowledge, against the real access, sync, project and bot host
// services, the fake WeCom, Postgres and a headless Chrome. The org bot's engine is a stand-in attached as org:bot that
// plays the model: when a Trigger asks it to, it calls knowledge.write the way the 总 bot's knowledge_write tool does.
// Sessions are written the way a device's cloister plugin writes them; the Issue is completed through the real
// dispatch path (an external receiver on the assignee's device claims it and reports; the answer needs no review, so
// the delivery is accepted and the Issue completes).
//
// What could go wrong, each checked below:
// - the completed Issue never reaches the org bot, or reaches it without its sessions, with sessions of other Issues,
//   or with the events' text instead of the summary the org bot may read;
// - a revision the org bot drafts has no source, or a source whose excerpt is the bot's own words instead of what the
//   session stores, or cites a range that holds no summary and is accepted anyway;
// - a reviewer without access to the session (knowledge.review, not in the project) gets the session's address, can
//   open it, or sees no excerpt; a reviewer who may open it gets no address;
// - 「提为知识」 in the session view does not reach the org bot, takes text the member did not pick, or lets someone
//   who may not read the session suggest from it;
// - anything from a session becomes knowledge before a reviewer approves it: while pending, after a suggestion, after a
//   rejection.
// Needs DATABASE_URL (a Postgres where the user may CREATE DATABASE) and Chrome or Chromium (CHROME_BIN, or found in
// the usual places). Report: e2e/report/session-knowledge.md, screenshots in e2e/report/session-knowledge/.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { boardSignIn, startChrome } from './board-browser.ts'
import { call, reportDir, sleep, startCloud, step, writeReport } from './cloud-env.ts'
import { Engine } from './engine.ts'
import { chooseReceiver } from './project-cloud-consent.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const shots = join(reportDir, 'session-knowledge')
mkdirSync(shots, { recursive: true })
const ORG_BOT = 'org:bot'

const members = [
  { userid: 'zhangsan', name: '张三', department: [2] },
  { userid: 'lisi', name: '李四', department: [2] },
  { userid: 'wangwu', name: '王五', department: [3] },
  { userid: 'zhaoliu', name: '赵六', department: [3] }
]
const env = await startCloud('session-knowledge', { bothost: true, project: true, sandbox: false, fakeOrch: true, projectEnv: { GITEA_URL: '' }, members })
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const eng = new Engine(env.dailyHost, env.serviceToken)
let browser: Awaited<ReturnType<typeof startChrome>> | undefined
const pictures: string[] = []
const targets = async () => (await db.query('SELECT target, content FROM knowledge_targets ORDER BY target')).rows as { target: string; content: string }[]
const audits = async (action: string) => (await db.query("SELECT actor, record->>'resource' AS resource, record->>'result' AS result, record->>'reason' AS reason FROM audit WHERE action = $1 ORDER BY id", [action])).rows

try {
  const board = env.project!
  const sync = env.sync
  const zs = await env.enroll('zhangsan', '张三的笔记本')
  const ls = await env.enroll('lisi', '李四的笔记本')
  const ww = await env.enroll('wangwu', '王五的笔记本')
  const zl = await env.enroll('zhaoliu', '赵六的笔记本')
  const knowledge = (method: string, path: string, token: string, body?: object) => call(method, `${board}/v1/org/knowledge/revisions${path}`, { token, body })

  const h = await eng.hello(ORG_BOT, 'dr_s4_org')
  step('the org bot\'s engine (the stand-in playing the model) attaches with knowledge.write', (h.result?.capabilities ?? []).includes('knowledge.write'), h.result)
  const granted = await call('PUT', `${env.access}/v1/admin/users/wangwu/permissions`, { token: env.adminToken, body: { permissions: ['knowledge.review'] } })

  // ---------- an Issue and the session that did it ----------
  const p = await call('POST', `${board}/v1/projects`, { token: zs.token, body: { name: '报价系统' } })
  const project = p.json?.id
  const added = await call('POST', `${board}/v1/projects/${project}/members`, { token: zs.token, body: { user_id: 'lisi' } })
  const i = await call('POST', `${board}/v1/projects/${project}/issues`, { token: zs.token, body: { title: '整理报价规则', body: '把最近三个月报价单里的规矩整理出来。', assignee: 'lisi', kind: 'answer', review: false } })
  const issue = i.json?.id
  step('project 报价系统 (owner 张三, member 李四) with an answer Issue for 李四 that needs no review; 王五 may review knowledge but is in no project, nor is 赵六',
    p.status === 201 && added.status === 200 && i.status === 201 && granted.status === 200, [p.json, added.status, i.json, granted.status])

  const at = (min: number) => new Date(Date.now() - min * 60e3).toISOString()
  async function write(dev: { token: string }, m: Record<string, unknown>, events: Record<string, unknown>[]) {
    const id = randomUUID()
    const put = await call('PUT', `${sync}/v1/sessions/${id}`, { token: dev.token, body: {
      tasks: [`task_${id.slice(0, 6)}`], agent_sessions: [randomUUID()], kind: 'issue-run', runtime: 'claude-code', executor: 'claude-code', mode: 'local',
      model: 'claude-sonnet', status: 'running', started_at: at(90), redaction: { version: '2026-12-07', hits: { SECRET: 1 } }, ...m } })
    const lines = events.map((e, n) => ({ seq: n + 1, at: at(80 - n), ...e }))
    const body = lines.map(e => JSON.stringify(e)).join('\n') + '\n'
    const app = await fetch(`${sync}/v1/sessions/${id}/events?offset=0&segment_id=${encodeURIComponent(`${id}:1-${lines.length}:${sha(body)}`)}`,
      { method: 'POST', headers: { authorization: `Bearer ${dev.token}`, 'content-type': 'application/x-ndjson' }, body })
    const end = await call('PUT', `${sync}/v1/sessions/${id}/end`, { token: dev.token, body: { status: 'done', ended_at: at(10) } })
    if (put.status !== 201 || app.status !== 200 || end.status !== 200) throw new Error(`write ${id}: ${put.status} ${app.status} ${await app.text()} ${end.status}`)
    return id
  }
  const SUMMARY = '整理出报价规则：报价单周五前发给客户；含税价必须单列，否则会被退回；折扣超过 15% 需要主管确认。'
  const onIssue = await write(ls, { workspace_id: project, project_id: project, issue_id: issue, generation: 1, title: '整理报价规则' }, [
    { type: 'message', role: 'user', text: '整理报价规则。临时口令 {{SECRET_ab2cd3ef}} 不要外传。' },
    { type: 'message', role: 'assistant', text: '先查最近三个月的报价单。样品都放在仓库三楼，客户来取样要提前一天说。' },
    { type: 'tool', tool: 'read_file', args: { path: 'quotes/2026-11.csv' }, result: '客户,含税价,折扣\n甲,—,20%', isError: false },
    { type: 'message', role: 'assistant', text: '发现：含税价漏列的报价单都被客户退回了。' },
    { type: 'compaction', text: SUMMARY },
    { type: 'message', role: 'assistant', text: '已整理好，回报给项目。' }
  ])
  const elsewhere = await write(ls, { workspace_id: 'ws_lisi', kind: 'task', title: '李四自己的周报' }, [
    { type: 'message', role: 'user', text: '整理我的周报。' }, { type: 'compaction', text: '李四的周报：本周写了报价规则。' }
  ])
  step('李四\'s device uploads the session that worked on the Issue (6 events, the summary at #5) and one on no project', !!onIssue && !!elsewhere)

  // ---------- the Issue completes: an external receiver on 李四's device does it ----------
  const receiver = randomUUID()
  const inbox = await call('GET', `${board}/v1/project/dispatch/inbox?receiver=${receiver}`, { token: ls.token })
  const offer = inbox.json?.items?.find((x: any) => x.issue_id === issue)
  await chooseReceiver(env.databaseUrl, offer.id, 'lisi', receiver)
  const claim = await call('POST', `${board}/v1/project/dispatch/${offer.id}/claim`, { token: ls.token, body: { receiver } })
  const report = await call('POST', `${board}/v1/project/dispatch/${offer.id}/report`, { token: ls.token, body: { receiver, state: 'completed', summary: SUMMARY } })
  const done = (await call('GET', `${board}/v1/projects/${project}/issues/${issue}`, { token: zs.token })).json
  step('the Issue completes through the dispatch path: 李四\'s receiver claims it, reports, the answer is accepted without review',
    inbox.status === 200 && !!offer && claim.status === 200 && report.status === 200 && (done?.issue?.state ?? done?.state) === 'completed',
    [inbox.status, inbox.json, claim.status, report.status, report.json, done?.issue?.state ?? done?.state])

  const completed = await eng.waitTrigger(t => t.meta?.kind === 'issue.completed' && t.meta?.issue_id === issue, 30000)
  const digests = completed?.meta?.sessions ?? []
  step('the org bot hears of the completed Issue as a machine Trigger (human:false) carrying that Issue\'s session: its summary and where it sits (#5), and no other session',
    !!completed && completed.human === false && digests.length === 1 && digests[0].id === onIssue && digests[0].summary === SUMMARY && digests[0].summary_seq === 5 &&
    digests[0].length === 6 && completed.text.includes(SUMMARY) && !completed.text.includes(elsewhere), completed ?? eng.triggers)
  step('what the org bot reads is the summary, not the events: no message or tool text from the session is in its Trigger',
    !!completed && !JSON.stringify(completed).includes('仓库三楼') && !JSON.stringify(completed).includes('SECRET_ab2cd3ef') && !JSON.stringify(completed).includes('quotes/2026-11.csv'), completed)
  const botReads = (await audits('session.read')).filter(r => r.actor === ORG_BOT)
  step('the org bot\'s read of the Issue\'s sessions is audited (session.read)', botReads.some(r => String(r.reason).includes(onIssue)), botReads)

  // ---------- the model drafts a revision with its source ----------
  const CONTENT = '## 报价\n- 报价单周五前发给客户。\n- 含税价单列。\n- 折扣超过 15% 要主管确认。'
  const noSummary = await eng.request('knowledge.write', { id: 'kn_bad', target: 'faq/报价', content: CONTENT, reason: '试试', sources: [{ session: onIssue, from_seq: 1, to_seq: 4 }] })
  const tooFar = await eng.request('knowledge.write', { id: 'kn_bad2', target: 'faq/报价', content: CONTENT, reason: '试试', sources: [{ session: onIssue, from_seq: 1, to_seq: 9 }] })
  step('a source range the org bot could not have read (no summary in #1–#4) or past the session\'s end is refused, and nothing is written',
    noSummary.error?.code === -32602 && tooFar.error?.code === -32602 &&
    !(await db.query("SELECT 1 FROM knowledge_revisions WHERE id IN ('kn_bad','kn_bad2')")).rowCount, [noSummary, tooFar])
  // A summary longer than the excerpt allows is cut, not dropped.
  const LONG = '长摘要开头：' + '报价规则细节。'.repeat(2000)
  const longSession = await write(ls, { workspace_id: 'ws_lisi', kind: 'task', title: '很长的摘要' }, [{ type: 'compaction', text: LONG }])
  const wLong = await eng.request('knowledge.write', { id: 'kn_long', target: 'faq/长', content: '长', reason: '截断', sources: [{ session: longSession, from_seq: 1, to_seq: 1 }] })
  const longExcerpt = (await db.query("SELECT excerpt FROM knowledge_revision_sources WHERE revision_id = 'kn_long'")).rows[0]?.excerpt ?? ''
  step('a summary longer than an excerpt holds (8000 characters) is cut with its beginning kept, not dropped',
    wLong.result?.revision === 'kn_long' && longExcerpt.startsWith('#1 压缩摘要：长摘要开头：') && longExcerpt.endsWith('…（摘录到此截断）') && longExcerpt.length <= 8020, [wLong, longExcerpt.length, longExcerpt.slice(0, 40)])
  await knowledge('POST', '/kn_long/reject', ww.token, {})
  const w1 = await eng.request('knowledge.write', { id: 'kn_quote', target: 'faq/报价', content: CONTENT,
    reason: 'Issue「整理报价规则」完成，会话摘要里有三条报价做法', sources: [{ session: onIssue, from_seq: 1, to_seq: digests[0]?.summary_seq ?? 5 }] })
  const queue = (await knowledge('GET', '?state=proposed', ww.token)).json
  const row = queue?.revisions?.find((r: any) => r.id === 'kn_quote')
  step('Issue 完成后出现一条带来源的待评审修订: knowledge.write with sources gives a pending revision; the review queue shows it with one source',
    w1.result?.revision === 'kn_quote' && row?.state === 'proposed' && row.source_count === 1 && row.author === ORG_BOT, [w1, queue])

  const asReviewer = (await knowledge('GET', '/kn_quote', ww.token)).json
  const src = asReviewer?.sources?.[0]
  const openDenied = await call('GET', `${board}/v1/org/sessions/${onIssue}`, { token: ww.token })
  const deniedAudit = (await audits('session.read')).filter(r => r.actor === 'wangwu' && r.result === 'denied')
  step('评审人无会话权限时只见摘录: 王五 (knowledge.review, not in the project) sees the excerpt — the summary as stored, the secret still a mark — and no session address',
    asReviewer?.sources?.length === 1 && src.can_open === false && src.session_id === undefined && !JSON.stringify(asReviewer).includes(onIssue) &&
    src.excerpt.includes(SUMMARY) && src.from_seq === 1 && src.to_seq === 5 && src.from === 'summary' && !src.excerpt.includes('仓库三楼'), asReviewer)
  step('…and opening the session itself is refused (403) and audited as denied', openDenied.status === 403 && deniedAudit.length > 0, [openDenied.status, deniedAudit])
  const asOwner = (await knowledge('GET', '/kn_quote', zs.token)).json
  step('张三 (project owner, may read the session) sees the same excerpt and gets the session to open',
    asOwner?.sources?.[0]?.can_open === true && asOwner.sources[0].session_id === onIssue && asOwner.sources[0].excerpt === src?.excerpt, asOwner)
  step('会话不经评审不会出现在知识里 (1): while the revision is pending, knowledge has no entry at all', (await targets()).length === 0, await targets())

  // ---------- the board: what each reviewer sees, and 「提为知识」 ----------
  const cookies = { wangwu: await boardSignIn(env, 'wangwu'), zhangsan: await boardSignIn(env, 'zhangsan'), lisi: await boardSignIn(env, 'lisi') }
  browser = await startChrome(shots)
  const b = browser
  const expand = async (id: string) => {
    await b.until(`[...document.querySelectorAll('.knowledge-card h2 button')].some(x => x.textContent === 'faq/报价')`)
    await b.evaluate(`[...document.querySelectorAll('.knowledge-card h2 button')].find(x => x.textContent === 'faq/报价').click()`)
    await b.until(`document.querySelector('.knowledge-source')`)
    void id
  }
  await b.signedInAs(board, cookies.wangwu)
  await b.open(`${board}/board/#/knowledge`)
  await expand('kn_quote')
  const wwView = await b.evaluate(`({ link: !!document.querySelector('.knowledge-source a.source-link'), text: document.querySelector('.knowledge-sources').textContent,
    open: document.querySelector('.knowledge-source').dataset.canOpen, stray: [...document.querySelector('.knowledge-detail').childNodes].some(n => n.nodeType === 3 && /^(false|null|undefined)$/.test(n.textContent.trim())), chips: [...document.querySelectorAll('.knowledge-card .chip')].map(c => c.textContent) })`)
  pictures.push(await b.shot('1-knowledge-reviewer-without-session.png'))
  step('on the 知识 tab 王五 sees 「来源：1 段会话」 and the excerpt, marked 「只能看摘录」, with no link to the session',
    wwView.link === false && wwView.open === 'false' && wwView.stray === false && wwView.text.includes('只能看摘录') && wwView.text.includes('含税价必须单列') && wwView.chips.includes('来源：1 段会话'), wwView)

  await b.signedInAs(board, cookies.zhangsan)
  await b.open(`${board}/board/#/knowledge`)
  await expand('kn_quote')
  const zsView = await b.evaluate(`({ href: document.querySelector('.knowledge-source a.source-link')?.getAttribute('href'), text: document.querySelector('.knowledge-sources').textContent })`)
  pictures.push(await b.shot('2-knowledge-reviewer-with-session.png'))
  step('张三 sees the same source as a link to the session', zsView.href === `#/s/${encodeURIComponent(onIssue)}` && !zsView.text.includes('只能看摘录'), zsView)

  await b.signedInAs(board, cookies.lisi)
  await b.open(`${board}/board/#/s/${encodeURIComponent(onIssue)}`)
  await b.until(`document.querySelector('.ev[data-seq="6"]')`)
  await b.evaluate(`[...document.querySelectorAll('.suggest button')].find(x => x.textContent === '提为知识').click()`)
  await b.evaluate(`document.querySelector('.ev[data-seq="2"] .seq').click()`)
  await b.evaluate(`document.querySelector('.ev[data-seq="3"] .seq').click()`)
  await b.evaluate(`(() => { const t = document.querySelector('.suggest-form input[name=target]'); t.value = 'faq/样品'; const n = document.querySelector('.suggest-form textarea'); n.value = '取样规矩值得写下来' })()`)
  const picked = await b.evaluate(`[...document.querySelectorAll('.ev.picked')].map(e => e.dataset.seq)`)
  pictures.push(await b.shot('3-session-suggest-form.png'))
  await b.evaluate(`document.querySelector('.suggest-form button[type=submit]').click()`)
  const sent = await b.until(`document.querySelector('.suggest-form [role=status]')?.textContent.includes('已交给总 bot') && document.querySelector('.suggest-form [role=status]').textContent`)
  pictures.push(await b.shot('4-session-suggest-sent.png'))
  step('李四 picks #2–#3 in the session view (clicking their numbers), names 「faq/样品」 and sends it: 「已交给总 bot」',
    JSON.stringify(picked) === '["2","3"]' && String(sent).includes('第 2–3 条'), { picked, sent })

  const suggested = await eng.waitTrigger(t => t.meta?.kind === 'knowledge.suggested' && t.meta?.session_id === onIssue, 20000)
  step('the org bot hears the suggestion as a machine Trigger with the excerpt of exactly #2–#3 (the message and the tool call), and 李四\'s note',
    !!suggested && suggested.human === false && suggested.meta.from_seq === 2 && suggested.meta.to_seq === 3 && suggested.meta.member === 'lisi' &&
    suggested.text.includes('仓库三楼') && suggested.text.includes('read_file') && suggested.text.includes('取样规矩值得写下来') &&
    !suggested.text.includes('含税价漏列') && !suggested.text.includes('SECRET_ab2cd3ef'), suggested ?? eng.triggers)
  const outsider = await call('POST', `${board}/v1/org/knowledge/suggestions`, { token: zl.token, body: { id: randomUUID(), session_id: onIssue, from_seq: 1, to_seq: 2, target: 'faq/偷看' } })
  const outsiderAudit = (await audits('session.read')).filter(r => r.actor === 'zhaoliu' && r.result === 'denied')
  step('赵六, who may not read the session, cannot suggest from it: 403, audited as a denied read, no Trigger',
    outsider.status === 403 && outsiderAudit.length > 0 && !eng.triggers.some((t: any) => t.meta?.kind === 'knowledge.suggested' && t.meta?.member === 'zhaoliu'), [outsider.status, outsider.json, outsiderAudit])
  step('会话不经评审不会出现在知识里 (2): a suggestion is not knowledge either', (await targets()).length === 0, await targets())

  const w2 = await eng.request('knowledge.write', { id: 'kn_sample', target: 'faq/样品', content: '样品在仓库三楼，客户取样提前一天说。', reason: '李四在会话里提为知识',
    sources: [{ session: onIssue, from_seq: 2, to_seq: 3, suggestion: suggested?.meta?.suggestion_id }] })
  const d2 = (await knowledge('GET', '/kn_sample', ww.token)).json
  step('the org bot drafts from the suggestion; the reviewer without the session again sees only the excerpt, the member\'s range as it was picked',
    w2.result?.revision === 'kn_sample' && d2?.sources?.[0]?.from === 'suggestion' && d2.sources[0].can_open === false && d2.sources[0].session_id === undefined &&
    d2.sources[0].excerpt.includes('仓库三楼') && d2.sources[0].excerpt.includes('#3 工具') && !d2.sources[0].excerpt.includes('含税价漏列'), [w2, d2])

  // ---------- review decides ----------
  const rej = await knowledge('POST', '/kn_sample/reject', ww.token, {})
  step('会话不经评审不会出现在知识里 (3): 王五 rejects the suggestion\'s revision and knowledge still has nothing', rej.status === 200 && (await targets()).length === 0, [rej.json, await targets()])
  const app = await knowledge('POST', '/kn_quote/approve', ww.token, {})
  const after = await targets()
  step('only after 王五 approves does the reviewed revision become knowledge — the revision\'s content, nothing taken from the session itself',
    app.status === 200 && after.length === 1 && after[0].target === 'faq/报价' && after[0].content === CONTENT &&
    !after.some(t => t.content.includes(SUMMARY) || t.content.includes('仓库三楼')), [app.json, after])
  const proposals = await audits('knowledge.propose')
  step('the proposals name their sources in the audit (session and range)', proposals.some(r => String(r.reason).includes(`session ${onIssue} 1-5`)) && proposals.some(r => String(r.reason).includes(`session ${onIssue} 2-3`)), proposals)
  await sleep(10)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  eng.close()
  await browser?.close().catch(() => {})
  await db.end().catch(() => {})
  await env.stop()
}

const failed = writeReport('session-knowledge.md', 'ADR 0013 S4 会话作为知识来源：Issue 完成后总 bot 从摘要起草带来源的待评审修订、无会话权限的评审人只见摘录、「提为知识」、会话不经评审不进知识',
  '真实的 access、sync、project、bothost 服务，假企微，Postgres，无头 Chrome。总 bot 的引擎是替身，以 org:bot 直连 bothost 的 daily 宿主端口，扮演模型按 Trigger 调 `knowledge.write`；编排器是替身。' +
  'Issue 经真实派工链路完成（李四设备上的外部接收端认领、回报，答复不需评审，交付即被接受）。截图在 `e2e/report/session-knowledge/`：' + pictures.map(p => `\`${p}\``).join('、'))
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'SESSION-KNOWLEDGE FAILED' : 'SESSION-KNOWLEDGE passed'} — report: e2e/report/session-knowledge.md`)
process.exit(failed ? 1 : 0)
