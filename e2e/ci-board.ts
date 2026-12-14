// DATABASE_URL must point at a test Postgres whose role can create and drop databases.
// Run from the repository root: node e2e/ci-board.ts [--chrome]
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { boardSignIn, startChrome } from './board-browser.ts'
import { listen, until } from './instance-forge/runtime.mjs'
import { call, startCloud, type CloudEnv } from './cloud-env.ts'
import { logText, operationRows, publicForge, repositories, startCiFixture } from './ci-board-fixture.ts'

const chrome = process.argv.includes('--chrome')
if (process.argv.slice(2).some(arg => arg !== '--chrome')) throw new Error('usage: node e2e/ci-board.ts [--chrome]')
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required (disposable test Postgres)')
const report = mkdtempSync(join(process.env.GITHUB_ACTIONS ? join(import.meta.dirname, 'report') : tmpdir(), 'cloister-ci-board-report-'))
const results: { name: string; passed: boolean; detail?: string }[] = []
const screenshots: string[] = []
const recordings: { path: string; status: number }[] = []
const members = [
  { userid: 'ci-owner', name: 'CI Board Owner', department: [2] },
  { userid: 'ci-member', name: 'CI Board Member', department: [2] },
  { userid: 'ci-outsider', name: 'CI Board Outsider', department: [3] }
]
const [owner, member, outsider] = members
const [active, unconfigured] = repositories
const [build, ready] = active.pages
const previewRequests: string[] = []
const cleanups: (() => Promise<void>)[] = []
const sourcesPath = '/v1/project/release-sources'
const ci = (repo: { id: string }) => sourcesPath + '/' + repo.id + '/ci'
const buildPath = (repo: { id: string }, sha: string) => ci(repo) + '/main/' + sha

function expectStatus(response: Awaited<ReturnType<typeof call>>, expected: number | number[], label: string) {
  assert.ok([expected].flat().includes(response.status),
    label + ' returned HTTP ' + response.status + ' (expected ' + expected + ')' +
    (response.json?.message ? ': ' + response.json.message : ''))
  return response.json
}

async function check(name: string, run: () => Promise<void>) {
  try {
    await run()
    results.push({ name, passed: true })
    console.log('ok   ' + name)
  } catch (error) {
    const detail = String(error)
    results.push({ name, passed: false, detail })
    console.error('FAIL ' + name + '\n' + detail)
  }
}

async function verifyChrome(env: CloudEnv, board: string, projectId: string, previewUrl: string,
  fixture: Awaited<ReturnType<typeof startCiFixture>>) {
  const browser = await startChrome(report)
  const q = JSON.stringify
  const query = (selector: string) => 'document.querySelector(' + q(selector) + ')'
  const text = (selector: string, value: string) => query(selector) + '?.innerText.includes(' + q(value) + ')'
  const button = (selector: string, label: string) =>
    'Array.from(document.querySelectorAll(' + q(selector + ' button') + ')).find(button => button.textContent.trim() === ' + q(label) + ')'
  const click = async (element: string) => {
    await browser.until('Boolean(' + element + ')')
    await browser.evaluate('(' + element + ').click()')
  }
  const screenshot = async (file: string) => {
    await browser.shot(file)
    screenshots.push(file)
  }
  const ciPage = '#main .ci-page'
  const history = '#main .ci-history'
  const repoPicker = query('#ci-repo')
  const ciNav = query('#side a[href="#/ci"]')
  const relNav = query('#side a[href="#/releases"]')
  const projectNav = query('#side nav.projects a[href="#/p/' + projectId + '"]')
  const open = async (user: typeof owner) => {
    await browser.send('Network.clearBrowserCookies')
    env.wecom.setLogin(user.userid)
    await browser.open(board + '/v1/project/web/login?return=%2Fboard%2F')
    await browser.until(text('#side .who b', user.name))
    await click(ciNav)
    await browser.until('location.hash === "#/ci" && ' + text(history, build.title))
  }
  const choose = async (repo: typeof active, previous: typeof active) => {
    await browser.until('Boolean(' + repoPicker + '?.querySelector(' + q('option[value="' + repo.id + '"]') + '))')
    await browser.evaluate(`(() => {
      const picker = ${repoPicker};
      picker.value = ${q(repo.id)};
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    })()`)
    await browser.until(repoPicker + '?.value === ' + q(repo.id) + ' && ' + text(history, repo.pages[0].title))
    assert.equal(await browser.evaluate(text(history, previous.pages[0].title)), false, 'previous repository result is still visible')
  }
  const recordCiResponses = async () => {
    const rows = await browser.evaluate('performance.getEntriesByType("resource").map(entry => ' +
      '({ path: new URL(entry.name).pathname, status: entry.responseStatus })).filter(entry => ' +
      'entry.path.startsWith(' + q(sourcesPath + '/') + ') && entry.path.includes("/ci"))')
    recordings.push(...rows)
    return rows
  }
  const operationRequests = (operation: string) =>
    fixture.operationRequests.filter(request => request.path === '/v1/repos/' + active.id + '/builds/main/' + build.sha + '/' + operation)
  const showLog = async () => {
    const before = operationRequests('log').length
    await click(button(history, '查看日志'))
    const log = query('dialog[open].ci-log pre')
    await browser.until(log + '?.textContent === ' + q(logText))
    assert.equal(operationRequests('log').length, before + 1)
    assert.ok(operationRequests('log').at(-1)?.authorized)
  }
  const preview = query(history + ' .ci-preview')
  const filter = (id: string, value: string) => browser.evaluate(`(() => {
    const picker = ${query('#ci-' + id)}
    picker.value = ${q(value)}
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  const previewPage = async () => {
    assert.equal(await browser.evaluate('Boolean(' + preview + ')'), false, 'failed build offers a preview')
    await click(button('.ci-pager', '下一页'))
    await browser.until(text(history, ready.title))
    assert.equal(await browser.evaluate(text(history, build.title)), false, 'page one remains after paging forward')
    assert.equal(await browser.evaluate('document.querySelectorAll(".ci-build .ci-preview").length'), 1)
    assert.ok(await browser.evaluate(text('.ci-preview', '打开预览')))
    assert.equal(await browser.evaluate(preview + '.href'), previewUrl)
    assert.equal(await browser.evaluate(preview + '.target'), '_blank')
    assert.equal(await browser.evaluate(preview + '.rel'), 'noopener noreferrer')
    assert.ok(await browser.evaluate(text(history, '默认分支')))
    await filter('scope', 'preview')
    assert.equal(await browser.evaluate(query('#ci-scope') + '.selectedOptions[0].text'), '待合并预览')
    assert.equal(await browser.evaluate('document.querySelectorAll(".ci-build").length'), 1)
    assert.ok(await browser.evaluate(text(history, 'PR #' + ready.pr)))
    assert.equal(await browser.evaluate(text(history, '默认分支')), false)
    assert.ok(await browser.evaluate(text('.ci-facts', active.approvals + ' 人')))
  }

  try {
    await open(owner)
    await browser.until(text('.ci-facts', active.checks[0]))
    const [runner] = operationRows.runners
    const [queued] = operationRows.queue
    const [artifact] = operationRows.artifacts
    const [deployment] = operationRows.deployments
    const panels = {
      runners: [runner.name, '在线'],
      queue: [queued.ref, queued.sha.slice(0, 8), '排队中'],
      artifacts: [artifact.name, new Intl.NumberFormat('zh-CN').format(artifact.size) + ' B', artifact.sha, artifact.sha256],
      deployments: [deployment.environment, deployment.version, '已部署']
    }
    for (const [key, fields] of Object.entries(panels)) {
      const selector = '.ci-operation[aria-labelledby="ci-op-' + key + '"]'
      for (const field of fields) await browser.until(text(selector, field))
    }
    for (const [id, date] of [['runners', runner.updated_at], ['deployments', deployment.updated_at]]) {
      const time = query('.ci-operation[aria-labelledby="ci-op-' + id + '"] time')
      assert.equal(await browser.evaluate(time + '?.getAttribute("datetime")'), date)
    }
    await screenshot('ci-owner-dashboard.png')
    await showLog()
    await screenshot('ci-owner-log.png')
    await click(button('dialog[open].ci-log', '关闭'))

    const retriesBefore = operationRequests('retry').length
    const retry = button(history, '重跑')
    const confirm = 'dialog[open].ci-retry'
    await click(retry)
    await browser.until(text(confirm, '确认重跑构建'))
    assert.equal(operationRequests('retry').length, retriesBefore, 'displaying confirmation already sent a retry')
    await screenshot('ci-owner-retry-confirmation.png')
    await click(button(confirm, '取消'))
    await browser.until('!' + query(confirm))
    assert.equal(operationRequests('retry').length, retriesBefore, 'cancelling confirmation sent a retry')
    await click(retry)
    await click(button(confirm, '确认重跑'))
    await browser.until(text('body', '重跑状态：排队中'))
    const retried = operationRequests('retry')
    assert.equal(retried.length, retriesBefore + 1, 'confirming sends one retry')
    assert.ok(retried.at(-1)?.authorized, 'browser retry uses the configured operations token')
    const submitted = retried.at(-1)?.body as { request_id: string; actor: string }
    assert.equal(submitted.actor, owner.userid)
    assert.match(submitted.request_id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i)

    await previewPage()
    assert.ok(await browser.evaluate('Boolean(' + retry + ')'))
    await screenshot('ci-owner-preview.png')
    await filter('status', 'danger')
    assert.ok(await browser.evaluate(text(history, '当前页没有符合筛选条件的构建')))
    await filter('status', 'all')
    // A new tab needs a user gesture, unlike the in-page controls exercised with HTMLElement.click().
    const point = await browser.evaluate(`(() => {
      const { left, top, width, height } = ${preview}.getBoundingClientRect()
      return { x: left + width / 2, y: top + height / 2 }
    })()`)
    for (const type of ['mousePressed', 'mouseReleased'])
      await browser.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    const tab = await until('Chrome opened the CI preview in a new tab', async () => {
      const { targetInfos } = await browser.send('Target.getTargets')
      return targetInfos.find((target: { url: string }) => target.url === previewUrl)
    }, 5000)
    assert.ok(previewRequests.includes(previewUrl), 'the loopback destination received the preview request')
    await browser.send('Target.closeTarget', { targetId: tab.targetId })
    await click(button('.ci-pager', '上一页'))
    await browser.until(text(history, '当前页暂无可打开的待合并预览'))
    await filter('scope', 'all')
    await browser.until(text(history, build.title))
    await choose(unconfigured, active)
    assert.equal(await browser.evaluate('Boolean(' + button(history, '查看日志') + ' || ' + retry + ')'), false,
      'unconfigured repository shows operation controls')
    assert.equal(await browser.evaluate(query('.ci-operations') + '.childElementCount'), 0)
    await screenshot('ci-repository-without-operations.png')
    await choose(active, unconfigured)

    // A slow sidebar must not block the target page or overwrite the next navigation.
    await browser.evaluate(`(() => {
      const original = window.fetch
      window.fetch = async (...args) => {
        if (args[0] === '/v1/projects') await new Promise(resolve => setTimeout(resolve, 1500))
        return original(...args)
      }
      window.restoreFetch = () => { window.fetch = original }
      window.navStart = performance.now()
      document.querySelector('#side a[href="#/agents"]').click()
    })()`)
    await browser.until('Boolean(document.querySelector("#agents-title"))')
    const elapsed = Number(await browser.evaluate('performance.now() - window.navStart'))
    await browser.evaluate('window.restoreFetch()')
    console.log('Agent tab with 1500ms project-list delay: ' + elapsed + ' ms')
    assert.ok(elapsed < 1500, 'Agent tab waited for the project list')
    await browser.evaluate('history.back()')
    await browser.until('location.hash === "#/ci" && ' + text(history, build.title))
    await click(relNav)
    await browser.until('location.hash === "#/releases" && ' + text('#main', '发布版本'))
    await browser.evaluate('history.back()')
    await browser.until('location.hash === "#/ci" && ' + text(history, build.title))
    await click(projectNav)
    await browser.until('location.hash === ' + q('#/p/' + projectId) + ' && !' + query(ciPage))
    const ownerResponses = await recordCiResponses()
    for (const path of [ci(active), ci(unconfigured), buildPath(active, build.sha) + '/log', buildPath(active, build.sha) + '/retry']) {
      assert.ok(ownerResponses.some((entry: { path: string; status: number }) =>
        entry.path === path && entry.status >= 200 && entry.status < 300), 'Chrome did not receive a successful response for ' + path)
    }

    await open(member)
    await browser.until('Boolean(' + button(history, '查看日志') + ')')
    assert.equal(await browser.evaluate('Boolean(' + retry + ')'), false, 'non-owner sees the retry control')
    await screenshot('ci-member-no-retry.png')
    await showLog()
    await click(button('dialog[open].ci-log', '关闭'))
    await previewPage()
    assert.equal(await browser.evaluate('Boolean(' + retry + ')'), false)
    assert.ok(await browser.evaluate('Boolean(' + button(history, '查看日志') + ')'))
    await screenshot('ci-member-preview.png')
    await recordCiResponses()
  } finally {
    await browser.close()
  }
}

let fixture: Awaited<ReturnType<typeof startCiFixture>> | undefined
let env: CloudEnv | undefined
try {
  fixture = await startCiFixture()
  // Only the preview destination is a loopback listener. The project service decides eligibility and builds the URL.
  const destination = createServer((req, res) => {
    previewRequests.push(new URL(req.url!, previewOrigin).href)
    res.writeHead(200, { 'content-type': 'text/plain' }).end('CI preview destination')
  })
  const previewOrigin = 'http://127.0.0.1:' + await listen(destination, cleanups)
  const projectEnv = { ...fixture.projectEnv, CLOISTER_PREVIEW_CONTROLLER_URL: previewOrigin,
    CLOISTER_PREVIEW_PUBLIC_ORIGIN: previewOrigin, CLOISTER_PREVIEW_MODE: 'cookie-switch' }
  env = await startCloud('ci-board', { project: true, sandbox: false, fakeOrch: true, members, projectEnv })
  const board = env.project!
  const sessions = new Map<string, string>()
  for (const user of members) {
    await env.enroll(user.userid, user.name + ' test device')
    const cookie = await boardSignIn(env, user.userid)
    sessions.set(user.userid, cookie)
    const identity = expectStatus(await call('GET', board + '/v1/project/web/me', { headers: { cookie } }), 200, 'board identity')
    assert.equal(identity.user_id, user.userid)
  }
  const as = (user: typeof owner | null, method: string, path: string, body?: unknown, web = true) => {
    const cookie = user && sessions.get(user.userid)
    return call(method, board + path, { body, headers: { ...(cookie ? { cookie } : {}),
      ...(web ? { 'x-cloister-web': '1' } : {}) } })
  }
  const project = expectStatus(await as(owner, 'POST', '/v1/projects', { name: 'CI fixture project' }), [200, 201], 'project creation')
  assert.equal(typeof project.id, 'string')
  expectStatus(await as(owner, 'POST', '/v1/projects/' + project.id + '/members', { user_id: member.userid }), [200, 201],
    'project membership')
  const db = new pg.Client({ connectionString: env.databaseUrl })
  await db.connect()
  try {
    // Binding normally depends on a mapped Gitea owner and its private repository.
    // Seed only the bindings. The service still reads and authorizes them in Postgres.
    for (const source of repositories) {
      await db.query('INSERT INTO project_repos(project_id,repo,upstream_id) VALUES ($1,$2,$3)',
        [project.id, source.repo, source.id])
    }
  } finally {
    await db.end()
  }

  await check('real sessions resolve only their project repository bindings', async () => {
    for (const user of [owner, member]) {
      const data = expectStatus(await as(user, 'GET', sourcesPath), 200, 'release sources')
      assert.deepEqual(data.sources.map((source: any) => [String(source.upstream_id), source.repo]),
        repositories.map(source => [source.id, source.repo]))
      assert.ok(data.sources.every((source: any) => source.project_id === project.id))
    }
    assert.deepEqual(expectStatus(await as(outsider, 'GET', sourcesPath), 200, 'outsider sources').sources, [])
    const versions = expectStatus(await as(member, 'GET', sourcesPath + '/' + active.id + '/versions?page=1'), 200, 'versions')
    assert.deepEqual(versions, { versions: [], next_page: null })
  })

  let previewUrl = ''
  await check('CI page maps repository, pull and check status fields and paginates', async () => {
    for (const [index, entry] of active.pages.entries()) {
      const page = index + 1
      const data = expectStatus(await as(member, 'GET', ci(active) + '?page=' + page), 200, 'CI page ' + page)
      assert.equal(data.repo, active.repo)
      assert.equal(data.default_branch, active.branch)
      assert.equal(data.repo_url, publicForge + '/' + active.repo)
      assert.equal(data.required_approvals, active.approvals)
      assert.deepEqual(data.required_checks, active.checks)
      assert.equal(data.next_page, page < active.pages.length ? page + 1 : null)
      assert.ok(Array.isArray(data.builds))
      const row = data.builds.find((row: any) => row.sha === entry.sha && row.pr === entry.pr && row.context === entry.context)
      assert.ok(row, 'missing check on PR ' + entry.pr + ' at ' + entry.sha)
      for (const key of ['sha', 'ref', 'pr', 'title', 'state', 'context', 'description'] as const) assert.equal(row[key], entry[key], key)
      assert.equal(typeof row.updated_at, 'string')
      assert.ok(Number.isFinite(Date.parse(row.updated_at)), 'updated_at is a timestamp')
      const url = new URL(row.url)
      assert.equal(url.href, publicForge + '/' + active.repo + '/pulls/' + entry.pr)
      const branch = data.builds.find((row: any) => row.sha === entry.sha && row.pr === null)
      assert.ok(branch, 'default branch commit is displayed independently of the pull request')
      assert.equal(branch.ref, active.branch)
      assert.equal(branch.preview_url ?? null, null, 'the default branch shares the PR SHA but has no preview')
      if (entry === ready) {
        const preview = new URL(row.preview_url)
        assert.equal(preview.origin, previewOrigin)
        assert.equal(preview.pathname, '/__preview/enter')
        assert.ok(preview.searchParams.get('target'))
        previewUrl = preview.href
      } else assert.equal(row.preview_url ?? null, null, 'failed PR must not be previewable')
      assert.equal(branch.url, publicForge + '/' + active.repo + '/commit/' + entry.sha)
    }
    const unknown = await as(member, 'GET', ci({ id: '99999' }) + '?page=1')
    expectStatus(unknown, 404, 'unknown upstream repository ID')
  })

  await check('operations capabilities are scoped to the configured repository and current role', async () => {
    for (const [user, canRetry] of [[owner, true], [member, false]] as const) {
      const data = expectStatus(await as(user, 'GET', ci(active) + '?page=1'), 200, 'configured CI')
      const operations = data.operations
      assert.ok(operations, 'configured repository has an operations payload')
      assert.equal(operations.can_retry, canRetry)
      assert.equal(operations.logs, true)
      for (const [key, rows] of Object.entries(operationRows)) assert.deepEqual(operations[key], rows, key)
    }
    const data = expectStatus(await as(owner, 'GET', ci(unconfigured) + '?page=1'), 200, 'unconfigured CI')
    assert.equal(data.repo, unconfigured.repo)
    assert.equal(data.default_branch, unconfigured.branch)
    assert.equal(data.repo_url, publicForge + '/' + unconfigured.repo)
    assert.equal(data.required_approvals, null)
    assert.deepEqual(data.required_checks, [])
    assert.equal(data.next_page, null)
    assert.equal(data.operations ?? null, null)
    assert.ok(data.builds.some((row: any) => row.sha === unconfigured.pages[0].sha), 'second repository build')
    assert.ok(data.builds.every((row: any) => !active.pages.some(entry => entry.sha === row.sha)), 'no first repository rows')
  })

  await check('anonymous and authenticated nonmembers cannot reach CI data or operations', async () => {
    const before = fixture!.operationRequests.length
    const forgeBefore = fixture!.forgeRequests.length
    for (const [user, code] of [[null, 401], [outsider, 404]] as const) {
      expectStatus(await as(user, 'GET', ci(active) + '?page=1'), code, 'CI read denial')
      expectStatus(await as(user, 'GET', buildPath(active, build.sha) + '/log'), code, 'CI log denial')
      expectStatus(await as(user, 'POST', buildPath(active, build.sha) + '/retry', { request_id: randomUUID() }), code, 'CI retry denial')
    }
    assert.equal(fixture!.operationRequests.length, before, 'request reached operations for a caller without repository access')
    assert.equal(fixture!.forgeRequests.length, forgeBefore, 'request reached Gitea for a caller without repository access')
  })

  await check('owner and member can read logs with the configured Bearer credential', async () => {
    const path = buildPath(active, build.sha) + '/log'
    for (const user of [owner, member]) {
      const data = expectStatus(await as(user, 'GET', path), 200, 'CI log')
      assert.deepEqual(data, { text: logText, truncated: false })
    }
    const requests = fixture!.operationRequests.filter(request => request.method === 'GET' &&
      request.path === '/v1/repos/' + active.id + '/builds/main/' + build.sha + '/log')
    assert.equal(requests.length, 2)
    assert.ok(requests.every(request => request.authorized), 'logs use the configured operations token')
  })

  await check('PR builds use a separate log path even when main points at the same SHA', async () => {
    const path = ci(active) + '/pr/' + build.sha + '/log'
    expectStatus(await as(member, 'GET', path), 200, 'PR build')
    assert.equal(fixture!.operationRequests.at(-1)?.path, '/v1/repos/' + active.id + '/builds/pr/' + build.sha + '/log')
    expectStatus(await as(member, 'GET', ci(active) + '/other/' + build.sha + '/log'), 400, 'invalid build kind')
  })

  await check('retry requires a project owner, a UUID and the board write header', async () => {
    const upstreamPath = '/v1/repos/' + active.id + '/builds/main/' + build.sha + '/retry'
    const requests = () => fixture!.operationRequests.filter(request => request.method === 'POST' && request.path === upstreamPath)
    const before = requests().length
    const path = buildPath(active, build.sha) + '/retry'
    const request = { request_id: randomUUID() }
    expectStatus(await as(member, 'POST', path, request), 403, 'member retry')
    expectStatus(await as(owner, 'POST', path, request, false), 403, 'retry without board header')
    expectStatus(await as(owner, 'POST', path, { request_id: 'not-a-uuid' }), 400, 'retry with malformed UUID')
    assert.equal(requests().length, before, 'rejected retry reached operations')
    const answer = expectStatus(await as(owner, 'POST', path, request), [200, 202], 'owner retry')
    assert.deepEqual(answer, { status: 'queued', request_id: request.request_id })
    assert.equal(requests().length, before + 1)
    assert.ok(requests().at(-1)?.authorized, 'retry uses the configured operations token')
    assert.deepEqual(requests().at(-1)?.body, { ...request, actor: owner.userid })
  })

  await check('an unconfigured repository cannot reuse another repository’s operations', async () => {
    const before = fixture!.operationRequests.length
    for (const sha of [unconfigured.pages[0].sha, build.sha]) {
      const path = buildPath(unconfigured, sha)
      expectStatus(await as(owner, 'GET', path + '/log'), 404, 'unconfigured log')
      expectStatus(await as(owner, 'POST', path + '/retry', { request_id: randomUUID() }), 404, 'unconfigured retry')
    }
    assert.equal(fixture!.operationRequests.length, before, 'unconfigured repository used another repository’s operations')
  })

  if (chrome) await check('Chrome verifies repository switching, PR previews, navigation, logs, retry confirmation and member controls', async () => {
    await verifyChrome(env!, board, project.id, previewUrl, fixture!)
  })
} catch (error) {
  await check('fixture and real board login', async () => { throw error })
} finally {
  if (env) await check('dispose of the local services and PostgreSQL database', () => env!.stop())
  for (const close of cleanups) await check('dispose of the local preview destination', close)
  if (fixture) await check('dispose of upstream fixtures and their local credentials', () => fixture!.close())
  const passed = results.length > 0 && results.every(result => result.passed)
  writeFileSync(join(report, 'result.json'), JSON.stringify({
    passed, command: 'node e2e/ci-board.ts' + (chrome ? ' --chrome' : ''),
    generated_at: new Date().toISOString(), chrome, results, screenshots, recordings
  }, null, 2) + '\n')
  console.log('CI board evidence: ' + join(report, 'result.json'))
  if (!passed) process.exitCode = 1
}
