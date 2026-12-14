// Run from the repository root with DATABASE_URL pointing at disposable loopback Postgres.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { boardSignIn, startChrome } from './board-browser.ts'
import { call, startCloud } from './cloud-env.ts'
import { listen, until } from './instance-forge/runtime.mjs'

const dbUrl = new URL(process.env.DATABASE_URL ?? '')
assert.ok(['127.0.0.1', 'localhost'].includes(dbUrl.hostname), 'use disposable loopback Postgres')
const report = mkdtempSync(join(tmpdir(), 'cloister-releases-board-'))
const steps: string[] = []
const cleanups: (() => Promise<void>)[] = []
let failure: string | undefined
const pat = randomBytes(32).toString('hex')
const repo = 'owner/releases'
const repoPath = '/api/v1/repos/' + repo
const sourcesPath = '/v1/project/release-sources'
const versionsPath = sourcesPath + '/71/versions'
const publicForge = 'https://forge.example.invalid/gitea'
const member = { userid: 'release-member', name: 'Release Member', department: [2] }
const outsider = { userid: 'release-outsider', name: 'Release Outsider', department: [3] }
const release = (tag: string, draft = false, prerelease = false) => ({
  tag_name: tag, draft, prerelease, name: tag, published_at: '2026-12-13T10:00:00Z'
})
const rows = [release('draft-private', true), ...Array.from({ length: 21 }, (_, i) => release('v' + (21 - i), false, !i))]
const requests: { path: string; method?: string; authorized: boolean }[] = []
const pages = () => requests.filter(r => r.path.startsWith(repoPath + '/releases?'))
let identity = 71
let swapIdentity = false
let pagination: 'link' | 'total' | 'has-more' = 'link'
let hold: { resume: Promise<void>; started: boolean } | undefined

const forge = createServer(async (req, res) => {
  const send = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  const url = new URL(req.url!, 'http://127.0.0.1')
  const authorized = req.headers.authorization === 'token ' + pat
  requests.push({ path: req.url!, method: req.method, authorized })
  if (!authorized || req.method !== 'GET') return send(403, {})
  if (url.pathname === '/api/v1/user') return send(200, { id: 7, login: 'release-reader', is_admin: false })
  if (url.pathname === repoPath) return send(200, { id: identity, full_name: repo, html_url: publicForge + '/' + repo })
  if (url.pathname !== repoPath + '/releases') return send(404, {})
  if (url.searchParams.get('draft') !== 'false' || url.searchParams.get('limit') !== '20') return send(400, {})
  const page = Number(url.searchParams.get('page'))
  if (hold && page === 1) {
    hold.started = true
    await hold.resume
  }
  // Include draft data even when the client filters upstream, to exercise the board API's own boundary.
  const more = page * 20 < rows.length
  if (pagination === 'link' && more) res.setHeader('link', '<' + repoPath + '/releases?page=' + (page + 1) + '>; rel="next"')
  if (pagination === 'total') res.setHeader('x-total-count', rows.length)
  if (pagination === 'has-more') res.setHeader('x-hasmore', String(more))
  if (swapIdentity) identity = 72
  return send(200, rows.slice((page - 1) * 20, page * 20))
})

function passed(label: string) {
  steps.push(label)
  console.log('ok ' + label)
}

try {
  const forgePort = await listen(forge, cleanups)
  const env = await startCloud('releases-board', { project: true, sandbox: false, fakeOrch: true,
    members: [member, outsider],
    projectEnv: { GITEA_URL: 'http://127.0.0.1:' + forgePort, GITEA_PUBLIC_URL: publicForge,
      GITEA_BOT: 'release-reader', GITEA_BOT_UID: '7', GITEA_READONLY_PAT: pat, GITEA_TOKEN_KEY: randomBytes(32).toString('base64') }
  })
  cleanups.push(() => env.stop())
  const board = env.project!
  for (const actor of [member, outsider]) await env.enroll(actor.userid, actor.name + ' device')
  const cookie = await boardSignIn(env, member.userid)
  const outsiderCookie = await boardSignIn(env, outsider.userid)
  const read = (path: string, session = cookie) => call('GET', board + path, { headers: { cookie: session } })
  const view = (await read('/v1/project/web/me')).headers.get('x-cloister-view')
  assert.ok(view)
  const stale = { cookie: outsiderCookie, 'x-cloister-view': view, 'x-cloister-web': '1' }
  for (const path of ['/v1/projects', '/v1/project/web/agents', sourcesPath]) {
    assert.equal((await call('GET', board + path, { headers: stale })).status, 412)
  }
  assert.equal((await call('POST', board + '/v1/project/web/logout', { headers: stale })).status, 412)
  assert.equal((await read('/v1/project/web/me', outsiderCookie)).status, 200)
  passed('a previous tab cannot read or sign out the next account')
  const created = await call('POST', board + '/v1/projects', {
    headers: { cookie, 'x-cloister-web': '1' }, body: { name: 'Release fixture' }
  })
  assert.ok(created.status === 200 || created.status === 201)
  const bound = new pg.Client({ connectionString: env.databaseUrl })
  await bound.connect()
  try {
    await bound.query('INSERT INTO project_repos(project_id,repo,upstream_id) VALUES ($1,$2,71)', [created.json.id, repo])
  } finally {
    await bound.end()
  }

  assert.deepEqual((await read(sourcesPath, outsiderCookie)).json.sources, [])
  const beforeDenied = requests.length
  assert.equal((await read(versionsPath, outsiderCookie)).status, 404)
  assert.equal((await read(sourcesPath + '/72/versions')).status, 404)
  assert.equal(requests.length, beforeDenied, 'denied repository lookups reached Gitea')
  passed('only the bound repository is visible to its project member')
  for (const mode of ['link', 'total', 'has-more'] as const) {
    pagination = mode
    const first = await read(versionsPath)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('cache-control'), 'private, no-store')
    assert.equal(first.json.next_page, 2)
    assert.equal(first.json.versions[0].prerelease, true)
    const second = await read(versionsPath + '?page=2')
    assert.equal(second.status, 200)
    assert.equal(second.json.next_page, null)
    const versions = [...first.json.versions, ...second.json.versions]
    assert.deepEqual(versions.map(v => v.tag), rows.filter(r => !r.draft).map(r => r.tag_name))
    assert.equal(versions.at(-1).url, publicForge + '/' + repo + '/releases/tag/v1')
  }
  passed('Gitea pagination, canonical release URLs, prereleases and draft isolation')
  swapIdentity = true
  assert.equal((await read(versionsPath)).status, 409)
  swapIdentity = false
  const beforeMismatch = pages().length
  assert.equal((await read(versionsPath)).status, 409)
  assert.equal(pages().length, beforeMismatch)
  identity = 71
  passed('repository ID is verified before and after the release read')

  const browser = await startChrome(report)
  cleanups.push(() => browser.close())
  await browser.signedInAs(board, cookie)
  await browser.open(board + '/board/')
  const q = JSON.stringify
  const see = (tag: string) => 'Array.from(document.querySelectorAll(".version-list a")).some(a => a.textContent === ' + q(tag) + ')'
  const button = (label: string) => 'Array.from(document.querySelectorAll(".release-catalog button")).find(b => b.textContent === ' + q(label) + ')'
  const click = async (label: string) => {
    await browser.until('Boolean(' + button(label) + ' && !' + button(label) + '.disabled)')
    await browser.evaluate(button(label) + '.click()')
  }
  await browser.until('Boolean(document.querySelector(\'#side a[href="#/releases"]\'))')
  await browser.evaluate('document.querySelector(\'#side a[href="#/releases"]\').click()')
  await browser.until(see('v21'))
  await click('更多版本')
  await browser.until(see('v1'))
  assert.equal(await browser.evaluate(see('draft-private')), false)
  assert.equal(await browser.evaluate('document.querySelector(".version-list .chip").textContent'), '预发布')
  passed('Chrome opens the release tab and loads the next page on demand')

  rows.unshift(release('v22'))
  rows.splice(rows.findIndex(r => r.tag_name === 'v2'), 1)
  rows.find(r => r.tag_name === 'v21')!.draft = true
  rows.find(r => r.tag_name === 'v1')!.name = 'Edited on the second page'
  rows.find(r => r.tag_name === 'v1')!.prerelease = true
  await browser.until(see('v22') + ' && !(' + see('v2') + ') && !(' + see('v21') +
    ') && document.querySelector(".version-list").innerText.includes("Edited on the second page")', 25000)
  assert.equal(await browser.evaluate('document.querySelectorAll(".version-list .chip").length'), 1)
  passed('automatic sync adds a publication and removes deleted or draft releases, and refreshes edited older releases')

  rows.find(r => r.tag_name === 'draft-private')!.draft = false
  await click('刷新')
  await browser.until(see('draft-private'), 5000)
  passed('manual refresh reads current Gitea data immediately')

  // Keep the real fetch and count aborts while the loopback forge holds a response.
  await browser.evaluate(`(() => {
    const fetchFromBoard = window.fetch;
    window.releaseAbortCount = 0;
    window.fetch = (...args) => fetchFromBoard(...args).catch(error => {
      if (String(args[0]).includes('/versions?') && args[1]?.signal?.aborted) window.releaseAbortCount++;
      throw error;
    });
  })()`)
  const gate = Promise.withResolvers<void>()
  hold = { resume: gate.promise, started: false }
  const pageCount = pages().length
  try {
    await click('刷新')
    await until('slow Gitea request', () => hold!.started)
    await browser.evaluate('location.hash = "#/members"')
    await browser.until('window.releaseAbortCount === 1', 5000)
    await browser.until('!document.querySelector(".release-catalog")', 5000)
  } finally {
    hold = undefined
    gate.resolve()
  }
  await delay(16000)
  assert.equal(pages().length, pageCount + 1, 'release polling continued after leaving the tab')
  rows.unshift(release('v24'))
  await browser.evaluate('location.hash = "#/releases"')
  await browser.until(see('v24'), 5000)
  passed('leaving aborts the in-flight request and stops polling, and returning rereads Gitea')

  assert.ok(requests.every(r => r.method === 'GET' && r.authorized))
  passed('all forge traffic used the read-only credential and GET')
} catch (error) {
  failure = error instanceof Error ? error.stack ?? error.message : String(error)
  console.error(failure)
  process.exitCode = 1
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup()
    } catch (error) {
      failure ??= String(error)
      console.error(error)
      process.exitCode = 1
    }
  }
  const evidence = join(report, 'result.json')
  writeFileSync(evidence, JSON.stringify({ passed: !failure, command: 'node e2e/releases-board.ts', steps, failure, upstreamRequests: requests.length }, null, 2) + '\n')
  console.log('Release board evidence ' + evidence)
}
