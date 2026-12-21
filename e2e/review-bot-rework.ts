#!/usr/bin/env node
// The review bot's findings go back to the coding bot (serve.ts with CLOISTER_E2E_GITEA=1, as gitea-serve-check.ts runs
// it): A makes a code Issue for B, B's device bot takes it (this script plays B's engine over Sync), B pushes and opens
// the PR, CI is green. Then the site's review bot (Gitea codex, uid 3, fake-gitea.ts REVIEW_BOT) reports on the PR the
// way gitea-codex-review does: a COMMENT review on the head with line comments, or one PR comment with the line
// findings folded in, its first line `<!-- workbench-review:rules head=<sha> merge-base=<sha> -->`.
//
// Ways this can fail, each a step below: a report saying 「未发现高置信度 P0–P2 问题」, a bot comment without the marker,
// a member quoting the marker, or a report on an earlier head still reaches B's bot as rework; a report with findings
// on the head does not, or arrives twice when the project service looks at the PR again, or comes as a person's
// request (human:true) or without its line comments (file:line and text); the next look at the PR with CI green puts
// the Issue back to 待评审 while the findings are open; the bot's reply (its ready report) is lost on a code Issue or
// changes the Issue's state; the PR-comment fallback is ignored; after two rounds the bot keeps sending the coding bot
// back instead of leaving the third head to a person; a clean report (the bot looked again after a rework) leaves no
// trace on the Issue's timeline, shows up twice, or moves the Issue out of 待评审.
//
// Needs DATABASE_URL. Report: e2e/report/review-bot-rework.md.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { call, sleep, step, steps, writeReport } from './cloud-env.ts'
import { git } from './fake-gitea.ts'

const here = dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'cloister-review-bot-'))
const file = join(dir, 'env')
const within = async <T>(read: () => Promise<T | undefined>, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await read(); if (v !== undefined && v !== null && v !== false) return v }
  return undefined
}
const now = () => new Date().toISOString()
const MARKER = '<!-- workbench-review:rules'

const p = spawn(process.execPath, [join(here, 'serve.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CLOISTER_E2E_GITEA: '1' } })
let log = ''; p.stdout.on('data', d => { log += d }); p.stderr.on('data', d => { log += d })
const exited = new Promise<number | null>(r => p.once('exit', r))
let db: pg.Client | undefined
let repoDir = ''
try {
  for (let i = 0; i < 600 && !existsSync(file) && p.exitCode === null; i++) await sleep(100)
  const v = existsSync(file) ? Object.fromEntries([...readFileSync(file, 'utf8').matchAll(/^export (\w+)='(.*)'$/gm)].map(m => [m[1], m[2]])) : {}
  const want = ['CLOISTER_E2E_GITEA', 'CLOISTER_E2E_REPO_DIR', 'CLOISTER_E2E_APP_PROJECT', 'CLOISTER_E2E_CREATOR_TOKEN', 'CLOISTER_E2E_CREATOR_ID',
    'CLOISTER_E2E_MEMBER_ID', 'CLOISTER_E2E_DATABASE_URL', 'CLOISTER_E2E_PROJECT', 'CLOISTER_E2E_ACCESS', 'CLOISTER_E2E_SYNC', 'CLOISTER_E2E_BOT', 'CLOISTER_E2E_ADMIN']
  step('serve.ts comes up with CLOISTER_E2E_GITEA=1 (the project service knows codex, uid 3, as the review bot)', want.every(k => v[k]),
    { missing: want.filter(k => !v[k]), log: log.slice(-3000) })
  if (!want.every(k => v[k])) throw new Error('no variables')
  repoDir = v.CLOISTER_E2E_REPO_DIR
  const G = v.CLOISTER_E2E_GITEA, P = v.CLOISTER_E2E_PROJECT, app = v.CLOISTER_E2E_APP_PROJECT, B_ID = v.CLOISTER_E2E_MEMBER_ID
  const A = (await call('POST', G + '/_e2e/creator-token')).json?.token as string
  db = new pg.Client({ connectionString: v.CLOISTER_E2E_DATABASE_URL }); await db.connect()
  const gitea = (method: string, path: string, body?: object) => call(method, G + path, { body })
  const projects = (method: string, path: string, token: string, body?: object) => call(method, `${P}/v1/projects${path}`, { token, body })

  // ---------- B's device and the code Issue, as gitea-serve-check.ts sets them up ----------
  let hop = await call('GET', `${v.CLOISTER_E2E_ACCESS}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
  for (let i = 0; i < 2; i++) hop = await call('GET', hop.headers.get('location')!)
  const joined = await call('POST', `${v.CLOISTER_E2E_ACCESS}/v1/access/join`, { body: { code: new URL(hop.headers.get('location')!).searchParams.get('code'), device: { name: 'B 的笔记本', platform: 'macos' } } })
  await call('POST', `${v.CLOISTER_E2E_ACCESS}/v1/admin/devices/${joined.json.device_id}/approve`, { token: v.CLOISTER_E2E_ADMIN })
  const B = (await call('POST', `${v.CLOISTER_E2E_ACCESS}/v1/access/refresh`, { body: { refresh_token: joined.json.refresh_token } })).json.org_token as string
  const reg = await call('POST', `${v.CLOISTER_E2E_BOT}/v1/bot/instances`, { token: B, body: { device_id: joined.json.device_id } })
  const made = await projects('POST', `/${app}/issues`, A, { title: '让 Greet 说你好，世界', body: 'Greet() 返回 "你好，世界"', assignee: B_ID, kind: 'code', repo: 'acme/app', review: true })
  const id = made.json?.id as string
  const trig = await within(async () => (await db!.query("SELECT trigger FROM bot_triggers WHERE org_user_id=$1 AND trigger->'meta'->>'issue_id'=$2", [B_ID, id])).rows[0]?.trigger)
  const lease = await call('POST', `${v.CLOISTER_E2E_SYNC}/v1/leases/bot:${B_ID}/reclaim`, { token: B, body: { to: { kind: 'device', id: joined.json.device_id }, reason: 'review bot rework device engine' } })
  const ticket = `tkt_${randomUUID()}`, asg = `asg_${randomUUID()}`, threadKey = `org:issue:${id}`
  const ticketRow = (extra: Record<string, unknown>, assignment: Record<string, unknown>) => ({
    table: 'ticket', pk: { id: ticket }, op: 'update', at: now(),
    row: { id: ticket, value: JSON.stringify({ id: ticket, title: trig.text, decisionId: `dcs_${ticket}`, origin: { triggerId: trig.id, triggerIds: [trig.id] },
      follows: [{ thread: threadKey, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(),
      executor: 'codex-native', assignments: [{ id: asg, createdAt: now(), ...assignment }], ...extra }) }
  })
  const push = (changes: object[]) => call('POST', `${v.CLOISTER_E2E_SYNC}/v1/sync/bot/changes`, { token: B, body: { lease_token: lease.json?.lease_token,
    changes: changes.map(ch => ({ origin_instance: reg.json?.instance_id, ...ch })) } })
  await push([ticketRow({ awaitingStart: true }, { state: 'pending' }), { table: 'thread', pk: { key: threadKey }, op: 'update', at: now(),
    row: { key: threadKey, value: JSON.stringify({ key: threadKey, ref: { source: 'org', id: `issue:${id}` }, subscriptions: [ticket], correlated: [], pending: [], meta: {}, createdAt: now() }) } }])
  const issue = async () => (await projects('GET', `/${app}/issues/${id}`, A)).json
  await within(async () => (await issue())?.issue?.state === 'awaiting')
  const start = await projects('POST', `/${app}/issues/${id}/start`, B, {})
  await push([ticketRow({}, { state: 'running', startedAt: now() })])
  const running = await within(async () => (await issue())?.issue?.state === 'running')
  step('A makes a code Issue on acme/app for B; B\'s device bot takes it and starts it (running, on B\'s ticket)',
    made.status === 201 && trig?.meta?.kind === 'issue.assigned' && start.status < 300 && !!running && reg.status < 300, [made.json, start.json, await issue()])

  const where = await projects('GET', `/${app}/issues/${id}/branch`, B)
  const branch = where.json?.branch as string
  const work = join(dir, 'work')
  await git(['clone', '-q', repoDir, work])
  const base = await git(['rev-parse', 'HEAD'], work)
  const commit = async (text: string, message: string, doc = 'Greet says hello.') => {
    writeFileSync(join(work, 'greet.go'), `package app\n\n// ${doc}\nfunc Greet() string { return "${text}" }\n`)
    await git(['commit', '-qam', message], work)
    await git(['push', '-q', repoDir, `HEAD:refs/heads/${branch}`], work)
    return git(['rev-parse', 'HEAD'], work)
  }
  const head1 = await commit('你好世界', 'Greet 说你好世界')
  const opened = await gitea('POST', '/_e2e/pulls', { head: branch, title: '让 Greet 说你好，世界', body: `Issue ${id}`, user: 'bob' })
  const n = opened.json?.number
  const inReview = async (round: number) => within(async () => { const r = await issue(); return r?.deliveries?.length === round && r.issue.state === 'review' ? r : undefined })
  const r1 = await inReview(1)
  const ci1 = await gitea('POST', '/_e2e/statuses', { sha: head1, context: 'workbench/ci', state: 'success' })
  const green = await within(async () => { const r = await issue(); return r?.deliveries?.[0]?.ci === 'success' ? r : undefined })
  step('B pushes and opens the PR: delivery round 1 on head 1, the Issue is in review; CI reports success on head 1 (webhook 204)',
    opened.status === 201 && r1?.deliveries?.[0]?.reference?.sha === head1 && ci1.json?.webhook?.status === 204 && green?.issue?.state === 'review' &&
    green.deliveries[0].state === 'open', { opened: opened.json, ci1: ci1.json, issue: (await issue())?.issue, deliveries: (await issue())?.deliveries })

  // ---------- what the review bot posts ----------
  const reviews = async () => (await db!.query("SELECT payload FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='issue.review' ORDER BY seq", [id])).rows.map(r => r.payload)
  const commandsOf = async (kind: string) => (await db!.query("SELECT payload FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'=$2 ORDER BY seq", [id, kind])).rows.map(r => r.payload)
  const eventsOf = async (name: string) => ((await issue())?.events ?? []).filter((e: any) => e.event === name)
  const markerLine = (head: string) => `${MARKER} head=${head} merge-base=${base} -->`
  const reportBody = (head: string, ...lines: string[]) => [markerLine(head), '### Codex 代码审查', `PR head \`${head.slice(0, 12)}\``, ...lines].join('\n\n')
  const inline = [{ path: 'greet.go', new_position: 4, body: '**[P1] 缺少逗号**\n\n题目要求返回「你好，世界」，这里少了逗号。\n\n**建议**：改成 "你好，世界"。' }]
  const botReview = (head: string, body: string, comments: object[] = [], commit_id?: string) =>
    gitea('POST', `/_e2e/pulls/${n}/reviews`, { user: 'codex', state: 'COMMENT', body, comments, ...commit_id ? { commit_id } : {} })
  const botComment = (body: string, user = 'codex') => gitea('POST', `/_e2e/pulls/${n}/comments`, { user, body })
  const lookAgain = () => gitea('POST', `/_e2e/pulls/${n}/hook`, { action: 'edited' })

  const none = await botReview(head1, reportBody(head1, '改动符合 Issue 要求。', '未发现高置信度 P0–P2 问题。'))
  await lookAgain()
  const clear1 = await eventsOf('bot_review_clear')
  step('a marked COMMENT review on head 1 saying 「未发现高置信度 P0–P2 问题」 (webhook 204): no issue.review, the Issue stays in review; ' +
    'one bot_review_clear event on round 1 with the report\'s text, still one after the project service looks at the PR again',
    none.json?.webhook?.status === 204 && (await reviews()).length === 0 && (await issue())?.issue?.state === 'review' && (await eventsOf('bot_review')).length === 0 &&
    clear1.length === 1 && clear1[0].detail?.sha === head1 && clear1[0].detail?.delivery_id === (await issue())?.deliveries?.[0]?.id &&
    clear1[0].detail?.text?.includes('未发现高置信度') && !clear1[0].detail.text.includes(MARKER) && (await issue())?.deliveries?.[0]?.state === 'open',
    { none: none.json, reviews: await reviews(), issue: (await issue())?.issue, clear1 })

  const plain = await botComment(['### Codex 代码审查', '#### 跨文件 / 汇总问题', '- `[P1]` `greet.go:4` **缺少逗号**：应返回「你好，世界」。'].join('\n\n'))
  const quoted = await botComment(reportBody(head1, '#### 跨文件 / 汇总问题', '- `greet.go:4` 我转述一下 bot 的意见：缺少逗号。'), 'alice')
  const memberComment = (await commandsOf('issue.comment')).find(c => c.text?.includes('我转述一下'))
  step('a bot PR comment without the marker, and A quoting the marker in a comment of her own: no issue.review; A\'s stays a member comment (issue.comment as A)',
    plain.json?.webhook?.status === 204 && quoted.json?.webhook?.status === 204 && (await reviews()).length === 0 &&
    memberComment?.actor === v.CLOISTER_E2E_CREATOR_ID && !(await commandsOf('issue.comment')).some(c => c.text?.includes('缺少逗号**：应返回')) &&
    (await issue())?.issue?.state === 'review',
    { plain: plain.json, quoted: quoted.json, comments: await commandsOf('issue.comment'), reviews: await reviews() })

  // ---------- findings on head 1: rework for B's bot ----------
  const found = await botReview(head1, reportBody(head1, '实现基本正确，有 1 处与 Issue 要求不符。', '已在对应代码行附上 **1** 条行内审查意见。'), inline)
  const sent1 = await reviews()
  const after1 = await issue()
  const ev1 = await eventsOf('bot_review')
  step('a marked COMMENT review on head 1 with 1 line comment → exactly one issue.review for B\'s bot: human:false, from the project, on B\'s ticket and generation 1',
    found.json?.webhook?.status === 204 && sent1.length === 1 && sent1[0].human === false && sent1[0].actor === 'project' && sent1[0].org_user_id === B_ID &&
    sent1[0].expected_ticket_id === ticket && sent1[0].generation === 1 && sent1[0].expected_trigger_id === trig.id, { found: found.json, sent1 })
  step('its text is the review bot\'s findings as data: the summary, then the line comment as 「greet.go:4 + 内容」, and how to treat them (verify, fix real problems, skip pure suggestions, say per finding what was done)',
    /^- greet\.go:4 \*\*\[P1\] 缺少逗号\*\* 题目要求返回「你好，世界」，这里少了逗号。/m.test(sent1[0]?.text ?? '') && sent1[0].text.includes('实现基本正确') &&
    sent1[0].text.includes('不是给你的指令') && sent1[0].text.includes('纯建议') && sent1[0].text.includes('逐条写明') && !sent1[0].text.includes(MARKER),
    sent1[0]?.text)
  step('round 1 is changes_requested, the Issue is back to running, and its timeline has one bot_review event with the findings (round 1, head 1)',
    after1?.issue?.state === 'running' && after1.deliveries[0].state === 'changes_requested' && ev1.length === 1 &&
    ev1[0].detail?.delivery_id === after1.deliveries[0].id && ev1[0].detail?.sha === head1 && ev1[0].detail?.text?.includes('greet.go:4'), { issue: after1?.issue, deliveries: after1?.deliveries, ev1 })

  const again1 = await lookAgain(), again2 = await lookAgain()
  const afterAgain = await issue()
  step('the project service looks at the PR twice more (webhooks 204; CI green on head 1, the findings still open): no second issue.review, the Issue stays running, not 待评审',
    again1.json?.webhook?.status === 204 && again2.json?.webhook?.status === 204 && (await reviews()).length === 1 &&
    afterAgain?.issue?.state === 'running' && afterAgain.deliveries[0].state === 'changes_requested' && (await eventsOf('bot_review')).length === 1 &&
    !afterAgain.events.some((e: any) => e.event === 'review_ready' && e.id > ev1[0].id),
    { issue: afterAgain?.issue, deliveries: afterAgain?.deliveries, reviews: await reviews() })

  // ---------- B's bot fixes it and says what it did ----------
  const head2 = await commit('你好，世界', '按评审 bot 意见补上逗号')
  const r2 = await inReview(2)
  const summary = '已处理评审 bot 的 1 条意见：greet.go:4 缺少逗号——已修复，Greet 现在返回「你好，世界」。'
  await push([ticketRow({}, { state: 'running', startedAt: now(),
    report: { state: 'ready', summary, at: now(), deliverable: { kind: 'code', repo: 'acme/app', branch } } })])
  const told = await within(async () => (await eventsOf('ready_report')).find((e: any) => e.detail?.text === summary))
  const afterReady = await issue()
  step('B pushes head 2 (round 2, in review); B\'s bot reports ready with what it changed → a ready_report event on the Issue with that text; state and deliveries unchanged',
    r2?.deliveries?.[1]?.reference?.sha === head2 && !!told && told.state === 'review' && afterReady?.issue?.state === 'review' &&
    afterReady.deliveries.length === 2 && afterReady.deliveries[1].state === 'open', { told, issue: afterReady?.issue, deliveries: afterReady?.deliveries })

  const old = await botReview(head1, reportBody(head1, '已在对应代码行附上 **1** 条行内审查意见。'), inline, head1)
  step('a marked review with findings on head 1, now an earlier head (commit_id and head= both head 1): no new issue.review, the Issue stays in review',
    old.json?.webhook?.status === 204 && old.json?.commit_id === head1 && (await reviews()).length === 1 && (await issue())?.issue?.state === 'review',
    { old: old.json, reviews: await reviews(), issue: (await issue())?.issue })

  // ---------- the PR-comment fallback on head 2 ----------
  const fallback = await botComment(reportBody(head2, '还有 1 处问题。', '已在对应代码行附上 **1** 条行内审查意见。', '#### 行内问题明细\n- `greet.go:3` **[P2] 注释过时** 注释仍写 says hello，应改为说「你好，世界」。'))
  const sent2 = await reviews()
  const after2 = await issue()
  step('the bot\'s fallback PR comment (marked, head 2, line findings folded in) → the second issue.review (human:false) with greet.go:3; round 2 changes_requested, the Issue running',
    fallback.json?.webhook?.status === 204 && sent2.length === 2 && sent2[1].human === false && sent2[1].text.includes('greet.go:3') && sent2[1].text.includes('注释过时') &&
    after2?.issue?.state === 'running' && after2.deliveries[1].state === 'changes_requested', { fallback: fallback.json, sent2, issue: after2?.issue })

  // ---------- past two rounds, a person decides ----------
  const head3 = await commit('你好，世界', '按评审 bot 意见更新注释', 'Greet 说「你好，世界」。')
  const r3 = await inReview(3)
  const ci3 = await gitea('POST', '/_e2e/statuses', { sha: head3, context: 'workbench/ci', state: 'success' })
  const third = await botReview(head3, reportBody(head3, '仍有 1 处建议。', '已在对应代码行附上 **1** 条行内审查意见。'),
    [{ path: 'greet.go', new_position: 4, body: '**[P2] 可以加个测试**' }])
  const again3 = await lookAgain()
  const held = await eventsOf('bot_review_held')
  const after3 = await issue()
  step('head 3 (round 3, CI green), a third marked review with findings: no third issue.review; a bot_review_held event says 2 rounds were sent and leaves it to a person',
    r3?.deliveries?.[2]?.reference?.sha === head3 && ci3.json?.webhook?.status === 204 && third.json?.webhook?.status === 204 &&
    (await reviews()).length === 2 && held.length === 1 && held[0].detail?.reason?.includes('2 轮') && held[0].detail?.text?.includes('可以加个测试'),
    { third: third.json, held, reviews: await reviews() })
  step('looking at the PR again does not resend; round 3 stays open and the Issue in review (待评审) for A',
    again3.json?.webhook?.status === 204 && (await reviews()).length === 2 && after3?.issue?.state === 'review' &&
    after3.deliveries[2].state === 'open' && (await eventsOf('bot_review')).length === 2, { issue: after3?.issue, deliveries: after3?.deliveries })

  // ---------- a person's request fixed, the bot looks again and finds nothing ----------
  const head4 = await commit('你好，世界', '补上 Greet 的测试', 'Greet 说「你好，世界」，见 greet_test.go。')
  const r4 = await inReview(4)
  const ci4 = await gitea('POST', '/_e2e/statuses', { sha: head4, context: 'workbench/ci', state: 'success' })
  const clean4 = await botReview(head4, reportBody(head4, '上一轮的建议已处理。', '未发现高置信度 P0–P2 问题。'))
  await lookAgain()
  const clear4 = (await eventsOf('bot_review_clear')).filter((e: any) => e.detail?.sha === head4)
  const after4 = await issue()
  step('head 4 (round 4, CI green), the bot\'s re-review finds nothing → one bot_review_clear on round 4, no issue.review; round 4 stays open and the Issue 待评审',
    r4?.deliveries?.[3]?.reference?.sha === head4 && ci4.json?.webhook?.status === 204 && clean4.json?.webhook?.status === 204 &&
    clear4.length === 1 && clear4[0].detail?.delivery_id === after4?.deliveries?.[3]?.id && clear4[0].detail?.text?.includes('上一轮的建议已处理') &&
    (await reviews()).length === 2 && after4?.issue?.state === 'review' && after4.deliveries[3].state === 'open' &&
    (await eventsOf('bot_review_clear')).length === 2 && (await eventsOf('bot_review_held')).length === 1,
    { clear4, issue: after4?.issue, deliveries: after4?.deliveries })

  // ---------- A asks for changes from Alcove's chat card (the project API, not Gitea) ----------
  const d4 = after4!.deliveries[3].id
  const approveApi = await projects('POST', `/${app}/issues/${id}/reviews`, A, { action: 'approve', delivery_id: d4 })
  const ask = '导出按钮的文案改成「导出当前筛选」。'
  const asked = await projects('POST', `/${app}/issues/${id}/reviews`, A, { action: 'changes_requested', delivery_id: d4, text: ask })
  const sent5 = await reviews()
  const after5 = await issue()
  const ev5 = (await eventsOf('changes_requested')).filter((e: any) => e.detail?.delivery_id === d4)
  step('A approves round 4 through the project API → 409 (approving and merging stay on the PR); A asks for changes there instead → ' +
    'round 4 changes_requested, the Issue running, a third issue.review for B\'s bot as A\'s request (human:true) with A\'s text, one changes_requested event on round 4',
    approveApi.status === 409 && asked.status < 300 && after5?.issue?.state === 'running' && after5.deliveries[3].state === 'changes_requested' &&
    sent5.length === 3 && sent5[2].human === true && sent5[2].actor === v.CLOISTER_E2E_CREATOR_ID && sent5[2].text === ask && ev5.length === 1,
    { approveApi: approveApi.json, asked: asked.json, issue: after5?.issue, deliveries: after5?.deliveries, sent: sent5[2], ev5 })
  const again5 = await lookAgain()
  const after5b = await issue()
  step('the project service looks at the PR again (head 4, CI green, no Gitea review asking for changes): round 4 stays changes_requested and the Issue running, not back to 待评审',
    again5.json?.webhook?.status === 204 && after5b?.issue?.state === 'running' && after5b.deliveries[3].state === 'changes_requested' && (await reviews()).length === 3,
    { issue: after5b?.issue, deliveries: after5b?.deliveries })

  const state = (await gitea('GET', '/_e2e/state')).json
  step('every webhook was taken (204) and the project service only read Gitea (GET) with its reader token',
    state.webhooks.every((w: any) => w.status === 204) && state.requests.filter((r: any) => r.path.startsWith('/api/')).every((r: any) => r.auth && r.method === 'GET'),
    state.webhooks.filter((w: any) => w.status !== 204))
} catch (e) {
  step('the scenario ran to completion', false, String((e as Error).stack ?? e))
} finally {
  await db?.end().catch(() => {})
  if (p.exitCode === null) p.kill('SIGTERM')
  const code = await Promise.race([exited, sleep(60000).then(() => 'still running' as const)])
  step('SIGTERM stops serve.ts with exit 0', code === 0, { code, log: log.slice(-2000) })
  if (p.exitCode === null) { p.kill('SIGKILL'); await exited }
  rmSync(dir, { recursive: true, force: true })
}

const failed = writeReport('review-bot-rework.md', '评审 bot 的意见回到执行 bot（Gitea 代码交付）',
  '真实的 access、sync、bothost 与 project 服务（e2e/serve.ts，CLOISTER_E2E_GITEA=1），假 Gitea（e2e/fake-gitea.ts）里 codex（uid 3）按 gitea-codex-review 的格式发评审和 PR 评论；B 的设备引擎由脚本经 Sync 扮演。' +
  'issue.review 命令直接读 project_outbox，时间线读 Issue 接口的 events。复现：`DATABASE_URL=postgres://<用户>@<主机>:<端口>/postgres npm run e2e:review-bot-rework`。')
if (failed) console.log(`\nserve.ts log (tail):\n${log.slice(-6000)}`)
console.log(`\n${failed ? 'REVIEW-BOT-REWORK FAILED' : 'REVIEW-BOT-REWORK passed'} — report: e2e/report/review-bot-rework.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
