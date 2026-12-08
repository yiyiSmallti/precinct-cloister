#!/usr/bin/env node
// ADR 0013 S3 · the session repository on the web board, in a real browser (headless Chrome over the DevTools
// protocol) against the real access, sync, project and bot host services, the fake WeCom and Postgres. Sessions are
// written the way a device's cloister plugin writes them (manifest, JSONL segments, end) with each member's org_token;
// the members then sign in to the board through WeCom and look.
//
// What could go wrong, each checked below with a screenshot:
// - a project member does not see the session on the Issue they share (Issue panel 「会话」 section, 「会话」 page);
// - a project member sees someone else's session that hangs on no project, in the list, by search, or by opening its
//   address directly (that refusal must also be audited);
// - search misses a two-character Chinese name: the member's own name (张三) or one in a message (王芳) — both shorter
//   than a trigram;
// - 「我的会话」 leaves out the member's own sessions that hang on no project, or shows someone else's;
// - the session view loses a diff (added and removed lines), shows a placeholder as raw {{KIND_xxxxxxxx}} or
//   «secret:…» text instead of a mark, or drops the approval, the PR or the summary.
// Needs DATABASE_URL (a Postgres where the user may CREATE DATABASE) and Chrome or Chromium (CHROME_BIN, or found in
// the usual places). Report: e2e/report/sessions-board.md, screenshots in e2e/report/sessions-board/.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { call, reportDir, sleep, startCloud, step, writeReport } from './cloud-env.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const shots = join(reportDir, 'sessions-board')
mkdirSync(shots, { recursive: true })

const members = [
  { userid: 'zhangsan', name: '张三', department: [2] },
  { userid: 'lisi', name: '李四', department: [2] },
  { userid: 'wangwu', name: '王五', department: [2] },
  { userid: 'zhaoliu', name: '赵六', department: [3] }
]

// ---------- Chrome over the DevTools protocol ----------
function chromeBin() {
  const found = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(p => p && existsSync(p))
  if (!found) { console.error('sessions-board needs Chrome or Chromium: set CHROME_BIN'); process.exit(2) }
  return found
}
async function startChrome() {
  const dir = mkdtempSync(join(tmpdir(), 'sessions-board-chrome-'))
  const proc: ChildProcess = spawn(chromeBin(), ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--lang=zh-CN', '--force-color-profile=srgb', '--hide-scrollbars',
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'], { stdio: 'ignore' })
  const portFile = join(dir, 'DevToolsActivePort')
  for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(100)
  const port = readFileSync(portFile, 'utf8').split('\n')[0]
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl: string }[]
  const ws = new WebSocket(targets.find(t => t.type === 'page')!.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data))
    const w = msg.id && waiting.get(msg.id)
    if (!w) return
    waiting.delete(msg.id)
    msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result)
  }
  const send = (method: string, params: object = {}) => new Promise<any>((res, rej) => {
    const n = ++id
    waiting.set(n, { res, rej })
    ws.send(JSON.stringify({ id: n, method, params }))
  })
  await send('Page.enable')
  await send('Runtime.enable')
  const size = (height: number) => send('Emulation.setDeviceMetricsOverride', { width: 1440, height, deviceScaleFactor: 1, mobile: false })
  await size(900)
  const evaluate = async (expr: string) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    return r.result.value
  }
  return {
    send, evaluate, size,
    async signedInAs(origin: string, cookie: string) {
      await send('Network.clearBrowserCookies')
      const [name, value] = cookie.split('=')
      await send('Network.setCookie', { name, value, url: origin + '/', httpOnly: true, sameSite: 'Lax' })
    },
    /** A fresh load every time: a hash change alone would keep the page (and the member) of the last one. */
    async open(url: string) {
      await send('Page.navigate', { url: 'about:blank' })
      await this.until('document.readyState === "complete" && location.href === "about:blank"')
      await send('Page.navigate', { url })
      await this.until('document.readyState === "complete"')
    },
    /** Waits until expr is truthy in the page; returns its value. */
    async until(expr: string, ms = 10000) {
      const end = Date.now() + ms
      let last: unknown
      while (Date.now() < end) {
        try { last = await evaluate(expr); if (last) return last } catch (e) { last = String(e) }
        await sleep(100)
      }
      throw new Error(`timed out waiting for ${expr} (last: ${JSON.stringify(last)})`)
    },
    /** A screenshot of the whole board: the stage scrolls inside the window, so the window grows to fit it. */
    async shot(file: string) {
      const h = await evaluate(`Math.min(6000, Math.max(900, document.getElementById('stage').scrollHeight, document.getElementById('peek').hidden ? 0 : document.querySelector('#peek .scroll').scrollHeight + 120))`)
      await size(h)
      await sleep(400)
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(shots, file), Buffer.from(data, 'base64'))
      await size(900)
      return `sessions-board/${file}`
    },
    async close() {
      ws.close()
      proc.kill('SIGTERM')
      await new Promise(r => (proc.exitCode !== null ? r(null) : proc.once('exit', r)))
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// ---------- the run ----------
const env = await startCloud('sessions-board', { bothost: true, project: true, sandbox: false, fakeOrch: true, members })
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
let browser: Awaited<ReturnType<typeof startChrome>> | undefined
const pictures: string[] = []
let failed = true
try {
  const board = env.project!
  const sync = env.sync
  const zs = await env.enroll('zhangsan', '张三的笔记本')
  const ls = await env.enroll('lisi', '李四的笔记本')
  const ww = await env.enroll('wangwu', '王五的笔记本')
  const zl = await env.enroll('zhaoliu', '赵六的笔记本')

  // The project 账单 (owner 王五; 张三, 李四 members) and an Issue assigned to 张三, through the project API.
  const p = await call('POST', `${board}/v1/projects`, { token: ww.token, body: { name: '账单' } })
  const project = p.json?.id
  const added = await Promise.all(['zhangsan', 'lisi'].map(u => call('POST', `${board}/v1/projects/${project}/members`, { token: ww.token, body: { user_id: u } })))
  const i = await call('POST', `${board}/v1/projects/${project}/issues`, { token: ww.token, body: { title: '账单导出改成分页', body: '导出超过一万行会超时，改成按游标分页。', assignee: 'zhangsan', kind: 'file', review: true } })
  const issue = i.json?.id
  step('project 账单 (owner 王五; members 张三, 李四) with an Issue for 张三, made through the project API; 赵六 is in no project',
    p.status === 201 && added.every(r => r.status === 200) && i.status === 201, [p.status, p.json, added.map(r => r.status), i.status, i.json])

  // ---------- sessions, as the plugin writes them ----------
  const at = (min: number) => new Date(Date.now() - min * 60e3).toISOString()
  const manifest = (over: Record<string, unknown>) => ({
    tasks: [`task_${randomUUID().slice(0, 6)}`], agent_sessions: [randomUUID()], kind: 'task', runtime: 'claude-code', executor: 'claude-code',
    mode: 'local', model: 'claude-sonnet', status: 'running', started_at: at(90), redaction: { version: '2026-12-07', hits: { PHONE: 2, SECRET: 2 } }, ...over
  })
  async function write(dev: { token: string }, m: Record<string, unknown>, events: Record<string, unknown>[], end?: { status: string; ended_at: string }) {
    const id = randomUUID()
    const put = await call('PUT', `${sync}/v1/sessions/${id}`, { token: dev.token, body: m })
    const lines = events.map((e, n) => ({ seq: n + 1, at: at(80 - n), ...e }))
    const body = lines.map(e => JSON.stringify(e)).join('\n') + '\n'
    const sid = `${id}:1-${lines.length}:${sha(body)}`
    const app = await fetch(`${sync}/v1/sessions/${id}/events?offset=0&segment_id=${encodeURIComponent(sid)}`,
      { method: 'POST', headers: { authorization: `Bearer ${dev.token}`, 'content-type': 'application/x-ndjson' }, body })
    const done = end ? await call('PUT', `${sync}/v1/sessions/${id}/end`, { token: dev.token, body: end }) : { status: 200 }
    if (put.status !== 201 || app.status !== 200 || done.status !== 200) throw new Error(`write ${id}: ${put.status} ${app.status} ${await app.text()} ${done.status}`)
    return id
  }
  const diffText = [
    'diff --git a/src/export.ts b/src/export.ts', '--- a/src/export.ts', '+++ b/src/export.ts',
    '@@ -1,5 +1,7 @@', ' export const PAGE = 2000', '-const token = {{SECRET_p4n7c2rd}}', '+const token = process.env.BILLING_TOKEN',
    '+// 出问题找值班：{{PHONE_k3m2x7qa}}', ' export async function exportBills(cursor?: string) {', '-  return fetchAll()', '+  const rows = await fetchPage(cursor, PAGE)',
    '+  return { rows, next: rows.at(-1)?.id }', ' }', ''
  ].join('\n')
  const onIssue = await write(zs, manifest({ workspace_id: project, project_id: project, issue_id: issue, generation: 1, kind: 'issue-run', title: '账单导出改成分页' }), [
    { type: 'message', role: 'user', text: '把账单导出改成按游标分页，改完发给王芳确认。有问题打 {{PHONE_k3m2x7qa}}。' },
    { type: 'reasoning', omitted: true },
    { type: 'message', role: 'assistant', text: '好的，先看导出的实现。' },
    { type: 'tool', tool: 'read_file', args: { path: 'src/export.ts' }, result: 'export const PAGE = 2000\nconst token = {{SECRET_p4n7c2rd}}\n…', isError: false },
    { type: 'tool', tool: 'bash', args: { command: 'curl -H "Authorization: Bearer «secret:BILLING_TOKEN»" https://billing.internal/api/export?limit=1' }, result: 'curl: (6) Could not resolve host', isError: true },
    { type: 'approval', tool: 'worktree.commit', callId: 'c1', reason: '提交「账单导出改成分页」', outcome: 'allow', answeredIn: 'alcove', device: zs.device },
    { type: 'artifact', kind: 'diff', reason: 'end', base: '3f2c9a1b7e', branch: 'issue/billing-paging', uncommitted: false,
      files: [{ path: 'src/export.ts', status: 'modified', added: 4, removed: 2, binary: false, tooBig: false, text: diffText }] },
    { type: 'artifact', kind: 'pr', url: 'https://gitea.example/acme/billing/pulls/17', branch: 'issue/billing-paging', state: 'open' },
    { type: 'compaction', text: '把账单导出从一次读完改成按游标分页（每页 2000 行），去掉了写死的令牌，改用环境变量；已开 PR #17 等评审。' },
    { type: 'message', role: 'assistant', text: '改好了，PR #17 已开，请王芳确认。' }
  ], { status: 'done', ended_at: at(20) })
  const zsAlone = await write(zs, manifest({ workspace_id: 'ws_zhangsan_notes', title: '张三自己的调研：发票 OCR 选型' }), [
    { type: 'message', role: 'user', text: '比较三家发票 OCR 的报价。' }, { type: 'message', role: 'assistant', text: '列了三家的价格与准确率。' }
  ], { status: 'done', ended_at: at(60) })
  const zlAlone = await write(zl, manifest({ workspace_id: 'ws_zhaoliu', title: '赵六的周报整理' }), [
    { type: 'message', role: 'user', text: '整理本周周报，张三那部分先空着。' }
  ])
  const lsAlone = await write(ls, manifest({ workspace_id: 'ws_lisi', title: '李四试一下新的提示词', kind: 'terminal', executor: 'codex', model: 'gpt-5' }), [
    { type: 'message', role: 'user', text: '试试新的系统提示词。' }
  ], { status: 'cancelled', ended_at: at(40) })
  step('the plugin path writes four sessions: 张三\'s on the Issue (ten events: messages, a tool call, a failed one, an approval, a diff, a PR, a summary), 张三\'s and 赵六\'s and 李四\'s on no project',
    [onIssue, zsAlone, zlAlone, lsAlone].every(Boolean))

  // ---------- sign-in, as web-board.ts does it ----------
  async function signIn(userid: string) {
    env.wecom.setLogin(userid)
    const begin = await call('GET', `${board}/v1/project/web/login?return=${encodeURIComponent('/board/')}`)
    const nonce = (begin.headers.get('set-cookie') ?? '').split(';')[0]
    const startAt = await call('GET', begin.headers.get('location')!)
    const wecom = await call('GET', startAt.headers.get('location')!)
    const callback = await call('GET', wecom.headers.get('location')!)
    const session = await fetch(callback.headers.get('location')!, { redirect: 'manual', headers: { cookie: nonce } })
    const cookie = (session.headers.getSetCookie().find(c => c.startsWith('cloister_board=')) ?? '').split(';')[0]
    if (!cookie) throw new Error(`${userid} did not get a board session`)
    return cookie
  }
  const cookies = { lisi: await signIn('lisi'), zhangsan: await signIn('zhangsan'), zhaoliu: await signIn('zhaoliu') }
  browser = await startChrome()
  const b = browser
  const rows = `[...document.querySelectorAll('#main [data-session]')].map(e => e.dataset.session)`
  const page = (hash: string) => `${board}/board/${hash}`

  // ---------- 李四: the Issue they share with 张三 ----------
  await b.signedInAs(board, cookies.lisi)
  await b.open(page(`#/p/${encodeURIComponent(project)}/i/${encodeURIComponent(issue)}`))
  await b.until(`document.querySelector('#peek .issue-sessions [data-session]')`)
  const inPanel = await b.evaluate(`[...document.querySelectorAll('#peek .issue-sessions [data-session]')].map(e => ({ id: e.dataset.session, text: e.textContent }))`)
  pictures.push(await b.shot('1-issue-panel-lisi.png'))
  step('李四 (same project) opens the Issue: its 「会话」 section lists 张三\'s session on it, with 张三, the executor, 已完成 and the PR',
    inPanel.length === 1 && inPanel[0].id === onIssue && /张三/.test(inPanel[0].text) && /claude-code/.test(inPanel[0].text) && /已完成/.test(inPanel[0].text) && /PR/.test(inPanel[0].text), inPanel)

  await b.open(page('#/sessions'))
  await b.until(`document.querySelector('.session-results [data-session]')`)
  const lisiSees = await b.evaluate(rows) as string[]
  const groups = await b.evaluate(`[...document.querySelectorAll('.session-group h2')].map(e => e.textContent)`)
  pictures.push(await b.shot('2-sessions-page-lisi.png'))
  step('李四\'s 「会话」 page: 张三\'s session on the shared Issue (under 账单) and 李四\'s own (under 未挂项目); not 张三\'s or 赵六\'s sessions that hang on no project',
    lisiSees.includes(onIssue) && lisiSees.includes(lsAlone) && !lisiSees.includes(zsAlone) && !lisiSees.includes(zlAlone) && lisiSees.length === 2 &&
    groups.some((g: string) => g.startsWith('账单')) && groups.some((g: string) => g.startsWith('未挂项目')), { lisiSees, groups })

  const search = async (q: string) => {
    await b.evaluate(`(() => { const i = document.getElementById('session-q'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await sleep(350)
    await b.until(`!document.querySelector('.session-results')?.textContent.includes('正在读取')`)
    return await b.evaluate(rows) as string[]
  }
  const byMember = await search('张三')
  pictures.push(await b.shot('3-search-zhangsan-lisi.png'))
  const byText = await search('王芳')
  pictures.push(await b.shot('4-search-wangfang-lisi.png'))
  const byOther = await search('发票')
  step('search by a two-character Chinese name finds it: 「张三」 (the member) and 「王芳」 (in a message) both find 张三\'s session on the Issue, and only it; 「发票」, in 张三\'s session on no project, finds nothing for 李四',
    byMember.length === 1 && byMember[0] === onIssue && byText.length === 1 && byText[0] === onIssue && byOther.length === 0, { byMember, byText, byOther })

  // Straight to the address of 张三's session on no project.
  const before = (await db.query(`SELECT count(*)::int AS n FROM audit WHERE action = 'session.read' AND record->>'actor' = 'lisi' AND record->>'result' = 'denied' AND record->>'resource' = $1`, ['session:' + zsAlone])).rows[0].n
  await b.open(page('#/s/' + zsAlone))
  await b.until(`document.querySelector('.center h1')?.textContent`)
  const refused = await b.evaluate(`document.querySelector('.center h1').textContent + ' / ' + document.querySelector('#main').textContent`)
  pictures.push(await b.shot('5-other-session-refused-lisi.png'))
  const after = (await db.query(`SELECT count(*)::int AS n FROM audit WHERE action = 'session.read' AND record->>'actor' = 'lisi' AND record->>'result' = 'denied' AND record->>'resource' = $1`, ['session:' + zsAlone])).rows[0].n
  step('李四 opening the address of 张三\'s session on no project gets 「没有权限查看这个会话」 and nothing of it; the refusal is audited session.read denied',
    /没有权限查看这个会话/.test(refused) && !refused.includes('发票') && after === before + 1, { refused, before, after })

  // ---------- the session view ----------
  await b.open(page('#/s/' + onIssue))
  await b.until(`document.querySelector('.end-note')`)
  await b.evaluate(`document.querySelectorAll('.ev.tool details').forEach(d => d.open = true)`)
  const v = await b.evaluate(`(() => {
    const main = document.querySelector('.session-main'), side = document.querySelector('.session-side')
    // Each mark once: the folded line of a tool call repeats its arguments.
    const kinds = (root) => [...root.querySelectorAll('.redact')].filter(e => !e.closest('summary')).map(e => e.dataset.kind + ':' + e.textContent)
    return {
      head: document.querySelector('.session-head').textContent,
      events: main.querySelectorAll('.ev').length,
      add: [...main.querySelectorAll('.session-diff pre span.add')].map(e => e.textContent),
      remove: [...main.querySelectorAll('.session-diff pre span.remove')].map(e => e.textContent),
      diffMarks: kinds(main.querySelector('.session-diff')),
      marks: kinds(main),
      raw: main.textContent.includes('{{') || main.textContent.includes('«secret:') || side.textContent.includes('{{'),
      toolFolded: [...document.querySelectorAll('.ev.tool summary b')].map(e => e.textContent),
      toolError: !!main.querySelector('.ev.tool.error'),
      approval: main.querySelector('.approval-card')?.textContent ?? '',
      pr: document.querySelector('.session-head a[href^="https://gitea.example/"]')?.getAttribute('href'),
      summary: side.querySelector('.side-card .prose')?.textContent ?? '',
      reasoning: main.textContent.includes('思考内容未上传')
    }
  })()`)
  pictures.push(await b.shot('6-session-view-lisi.png'))
  step('the session view reads as a conversation: manifest on top (张三, claude-code, 已完成, the Issue), all ten events, tool calls folded under their names (the failed one marked), the approval 允许, the PR link, the summary beside',
    v.events === 10 && /张三/.test(v.head) && /claude-code/.test(v.head) && /已完成/.test(v.head) && /账单导出改成分页/.test(v.head) &&
    v.toolFolded.join() === 'read_file,bash' && v.toolError && /允许/.test(v.approval) && /worktree\.commit/.test(v.approval) &&
    v.pr === 'https://gitea.example/acme/billing/pulls/17' && /游标分页/.test(v.summary) && v.reasoning, v)
  step('the diff shows its added and removed lines (headers dropped) and the masked lines as masked: the removed token line carries a 密钥 mark, an added line a 手机号 mark',
    v.add.length === 4 && v.remove.length === 2 && v.remove.some((l: string) => l.startsWith('-const token = 密钥')) && v.add.some((l: string) => l.includes('手机号')) &&
    v.diffMarks.includes('SECRET:密钥 p4n7') && v.diffMarks.includes('PHONE:手机号 k3m2'), v)
  step('placeholders show as marks that say what was hidden, never as raw text: {{PHONE_…}} in the message and the diff, {{SECRET_…}} in a tool result and the diff, «secret:BILLING_TOKEN» in a tool argument',
    !v.raw && v.marks.filter((m: string) => m.startsWith('PHONE:')).length === 2 && v.marks.filter((m: string) => m.startsWith('SECRET:')).length === 3 &&
    v.marks.includes('SECRET:密钥 BILLING_TOKEN'), v.marks)

  // ---------- 张三: 我的会话 ----------
  await b.signedInAs(board, cookies.zhangsan)
  await b.open(page('#/sessions/mine'))
  await b.until(`document.querySelector('.session-results [data-session]')`)
  const zsMine = await b.evaluate(rows) as string[]
  pictures.push(await b.shot('7-my-sessions-zhangsan.png'))
  step('张三\'s 「我的会话」: both of 张三\'s sessions, the one on the Issue and the one on no project; nobody else\'s (not 李四\'s, though 张三 shares a project with 李四)',
    zsMine.length === 2 && zsMine.includes(onIssue) && zsMine.includes(zsAlone), zsMine)

  // ---------- 赵六: in no project ----------
  await b.signedInAs(board, cookies.zhaoliu)
  await b.open(page('#/sessions'))
  await b.until(`document.querySelector('.session-results [data-session]')`)
  const zlSees = await b.evaluate(rows) as string[]
  await b.open(page('#/s/' + onIssue))
  await b.until(`document.querySelector('.center h1')?.textContent`)
  const zlRefused = await b.evaluate(`document.querySelector('.center h1').textContent`)
  step('赵六 (in no project) sees only their own session, and opening 张三\'s session on the Issue is refused',
    zlSees.length === 1 && zlSees[0] === zlAlone && /没有权限/.test(zlRefused), { zlSees, zlRefused })

  // A session's links are whatever its writer put in the manifest: 赵六 hangs one of theirs on the 账单 Issue by its id.
  const probe = await write(zl, manifest({ workspace_id: 'ws_zhaoliu', project_id: project, issue_id: issue, title: '赵六挂到别人 Issue 上的会话' }), [
    { type: 'message', role: 'user', text: '看看能不能读到这条 Issue 的标题。' }
  ])
  const asZl = (path: string) => fetch(board + path, { headers: { cookie: cookies.zhaoliu } }).then(r => r.json())
  const one = await asZl('/v1/org/sessions/' + probe)
  const listed = await asZl('/v1/org/sessions?mine=1')
  step('赵六 can hang their own session on 账单\'s Issue by its id and read the session, but the board does not hand them the project\'s name or the Issue\'s title',
    one.session?.id === probe && Object.keys(one.projects ?? {}).length === 0 && Object.keys(one.issues ?? {}).length === 0 &&
    Object.keys(listed.projects ?? {}).length === 0 && Object.keys(listed.issues ?? {}).length === 0 && !JSON.stringify([one, listed]).includes('账单导出改成分页'), { one, listed })
  failed = false
} catch (e) {
  step('scenario ran to the end', false, String((e as Error).stack ?? e))
} finally {
  await browser?.close().catch(() => {})
  await db.end().catch(() => {})
  await env.stop()
}
const bad = writeReport('sessions-board.md', '看板上的会话（ADR 0013 S3）：Issue 的「会话」一节、「会话」页签、「我的会话」、会话视图与检索',
  [
    '复现：`DATABASE_URL=postgres://<用户>@<主机>:<端口>/postgres npm run e2e:sessions-board`（该用户能 CREATE DATABASE；需要 Chrome 或 Chromium，可用 `CHROME_BIN` 指定）。',
    '',
    '真实的 access、sync、project 与 bot host（子进程）、假企微、Postgres；会话按插件的方式用各成员设备的 org_token 写入 sync（清单、JSONL 段、结束），成员经企微登录看板，在无头 Chrome（DevTools 协议）里打开页面、断言 DOM 并截图。',
    '',
    '截图：', '', ...pictures.map(p => `- [${p}](${p})`)
  ].join('\n'))
process.exit(bad || failed ? 1 : 0)
