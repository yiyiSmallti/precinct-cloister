// Run with DATABASE_URL pointing at a disposable local Postgres: node e2e/ci-previews.ts
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { boardSignIn } from './board-browser.ts'
import { repositories, startCiFixture } from './ci-board-fixture.ts'
import { call, startCloud, type CloudEnv } from './cloud-env.ts'
import { listen, until } from './instance-forge/runtime.mjs'
import { createPreviewGateway } from '../services/preview-gateway/src/server.ts'

if (!process.env.DATABASE_URL) throw new Error('A disposable test Postgres is required')
const results: string[] = []
const passed = (name: string) => { results.push(name); console.log('ok  ' + name) }
const [source, other] = repositories
const { repo, id } = source
const sha = 'a'.repeat(40), replacement = 'a'.repeat(39) + 'b'
const pr = 41
const state = {
  sha, open: true, merged: false, repoId: Number(id), headId: Number(id), base: 'main',
  required: ['ci/build', 'test/*'], latest: 'success', partial: false, duringCheck: false
}
const users = ['owner', 'member', 'outsider'].map(userid => ({ userid, name: 'Preview ' + userid, department: [2] }))
const cleanup: (() => Promise<void>)[] = []
const fixture = await startCiFixture()
let env: CloudEnv | undefined
try {
  // The real project process talks to a loopback Gitea whose PR can change during a single request.
  let statusOutage = false
  let unavailableReads = 0
  let onStatus: (() => Promise<void>) | undefined
  const forge = createServer(async (req, res) => {
    const send = (value: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    }
    if (req.method !== 'GET' || req.headers.authorization !== 'token ' + fixture.projectEnv.GITEA_READONLY_PAT)
      return send({}, 403)
    const path = new URL(req.url!, 'http://localhost').pathname
    if (path === '/api/v1/user') return send({ id: 7, login: fixture.projectEnv.GITEA_BOT, is_admin: false })
    const match = /^\/api\/v1\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path)
    const bound = repositories.find(r => r.repo === match?.[1])
    if (!bound) return send({}, 404)
    const tail = match![2]
    const identity = { id: bound === source ? state.repoId : Number(bound.id), full_name: bound.repo }
    const pull = {
      number: pr, title: 'Preview', updated_at: new Date().toISOString(),
      state: state.open ? 'open' : 'closed', merged: state.merged,
      head: { sha: state.sha, ref: 'feature', repo: { ...identity, id: bound === source ? state.headId : identity.id } },
      base: { ref: state.base, repo: identity }
    }
    if (!tail) return send({ ...identity, default_branch: 'main', empty: false, has_pull_requests: true })
    if (tail === '/pulls') return send([pull])
    if (tail === '/pulls/' + pr) return send(pull)
    if (tail === '/commits') return send([{ sha: state.sha }])
    if (tail === '/branches/deleted') return send({}, 404)
    if (tail.startsWith('/branches/')) return send({
      name: tail.slice(10), protected: true, required_approvals: 2, enable_status_check: true,
      status_check_contexts: tail === '/branches/main' ? state.required : ['release/verify']
    })
    if (tail === '/commits/' + state.sha + '/status') {
      if (statusOutage) {
        unavailableReads++
        return send({}, 503)
      }
      const statuses = [
        { id: 1, context: 'ci/build', status: 'success' },
        { id: 2, context: 'test/api', status: 'success' },
        { id: 4, context: 'test/web', status: state.latest },
        { id: 3, context: 'test/web', status: 'failure' }
      ]
      if (state.latest === 'none') return send({ sha: state.sha, repository: identity, statuses: [] })
      if (state.partial) res.setHeader('x-hasmore', 'true')
      const current = state.sha
      if (state.duringCheck) state.sha = replacement
      await onStatus?.()
      return send({ sha: current, repository: identity, state: state.latest, statuses })
    }
    return send({}, 404)
  })
  const origin = 'http://127.0.0.1:' + await listen(forge, cleanup)
  env = await startCloud('ci-previews', { project: true, sandbox: false, fakeOrch: true, members: users,
    projectEnv: { ...fixture.projectEnv, GITEA_URL: origin, CLOISTER_PREVIEW_CONTROLLER_URL: origin,
      CLOISTER_PREVIEW_PUBLIC_ORIGIN: origin, CLOISTER_PREVIEW_MODE: 'subdomain', CLOISTER_PREVIEW_DEFAULT_APP_PATH: '/workbench/' } })
  const board = env.project!
  const cookies = new Map<string, string>()
  for (const { userid, name } of users) {
    await env.enroll(userid, name)
    cookies.set(userid, await boardSignIn(env, userid))
  }
  const create = async (path: string, body: unknown) => {
    const r = await call('POST', board + path, { body, headers: { cookie: cookies.get('owner')!, 'x-cloister-web': '1' } })
    assert.ok([200, 201].includes(r.status), 'project setup ' + r.status)
    return r.json
  }
  const project = (await create('/v1/projects', { name: 'Preview' })).id
  await create('/v1/projects/' + project + '/members', { user_id: 'member' })
  const db = new pg.Client({ connectionString: env.databaseUrl })
  await db.connect()
  try {
    for (const r of repositories) await db.query('INSERT INTO project_repos(project_id,repo,upstream_id) VALUES ($1,$2,$3)',
      [project, r.repo, r.id])
    const read = async (repoId = id, actor = 'member', status = 200) => {
      const r = await call('GET', board + '/v1/project/release-sources/' + repoId + '/ci',
        { headers: { cookie: cookies.get(actor)! } })
      assert.equal(r.status, status, 'CI history')
      return r.json
    }
    const link = async (repoId = id) => {
      const data = await read(repoId)
      assert.ok(!('previewHeads' in data))
      const rows = data.builds.filter((b: any) => b.pr === pr)
      assert.ok(rows.length)
      assert.ok(data.builds.filter((b: any) => b.pr === null).every((b: any) => b.preview_url === null))
      assert.ok(rows.every((b: any) => b.preview_url === rows[0].preview_url))
      return rows[0].preview_url
    }
    const authorize = async (target: string, expected: number, actor = 'member', service = true) => {
      const r = await call('POST', board + '/internal/v1/project/preview/authorize', {
        token: service ? env!.serviceToken : undefined,
        body: { cookie: cookies.get(actor)!.slice('cloister_board='.length), target }
      })
      assert.equal(r.status, expected, 'preview authorization')
      return r.json
    }
    const url = new URL(await link())
    assert.equal(url.origin, origin)
    assert.equal(url.pathname, '/__preview/handoff')
    assert.equal(url.searchParams.get('next'), '/workbench/')
    const target = url.searchParams.get('target')!
    assert.match(target, /^pr-ci-[a-z0-9-]+$/)
    assert.ok(target.length <= 60)
    const validate = async (expected: boolean | number, value = target, service = true) => {
      const r = await call('POST', board + '/internal/v1/project/preview/validate', {
        token: service ? env!.serviceToken : undefined, body: { target: value }
      })
      assert.equal(r.status, typeof expected === 'number' ? expected : 200)
      if (typeof expected === 'boolean') assert.deepEqual(r.json, { target_id: value, valid: expected })
    }
    await validate(401, target, false)
    await validate(400, 'pr-41-r1-12345678-aaaaaaaa')
    await validate(true)
    const allowed = await authorize(target, 200)
    assert.deepEqual([allowed.allowed, allowed.kind, allowed.member, allowed.project_id, allowed.repo, allowed.pr, allowed.sha],
      [true, 'pr', 'member', project, repo, pr, sha])
    assert.equal(await link(other.id), null)
    await read(id, 'outsider', 404)
    await authorize(target, 404, 'outsider')
    await authorize(target, 401, 'member', false)
    await authorize(target.slice(0, -1) + (target.endsWith('0') ? '1' : '0'), 404)
    passed('Unapproved PR, scoped source, member session, service authentication and target identity')

    const denied = async () => {
      assert.equal(await link(), null)
      await authorize(target, 404)
    }
    for (const latest of ['failure', 'pending', 'skipped']) {
      state.latest = latest
      await denied()
      await validate(false)
    }
    state.latest = 'none'
    await denied()
    await validate(503)
    state.latest = 'success'
    state.partial = true
    await denied()
    await validate(503)
    state.partial = false
    state.required = []
    await denied()
    state.required = ['ci/build', 'missing']
    await denied()
    state.required = ['ci/build', 'test/*']
    state.base = 'stable'
    await denied()
    state.base = 'deleted'
    await denied()
    state.base = 'main'
    passed('Latest checks, all glob matches, missing requirements, incomplete status page and actual PR base')

    state.open = false
    await denied()
    await validate(false)
    state.open = true
    state.merged = true
    await denied()
    await validate(false)
    state.merged = false
    state.headId++
    await denied()
    state.headId--
    state.repoId++
    await authorize(target, 409)
    await read(id, 'member', 409)
    state.repoId--
    state.duringCheck = true
    await authorize(target, 404)
    state.duringCheck = false
    await authorize(target, 404)
    await validate(false)
    assert.notEqual(new URL(await link()).searchParams.get('target'), target)
    state.sha = sha.slice(0, 12)
    await authorize(target, 404)
    state.sha = 'b'.repeat(64)
    const long = new URL(await link()).searchParams.get('target')!
    assert.equal((await authorize(long, 200)).sha, state.sha)
    state.sha = sha
    passed('Closed, merged, fork, replacement repository, concurrent head change and 40/64-digit SHA binding')

    onStatus = async () => {
      await db.query("DELETE FROM project_members WHERE project_id=$1 AND user_id='member'", [project])
    }
    await authorize(target, 404)
    onStatus = undefined
    await read(id, 'member', 404)
    await validate(true)
    await create('/v1/projects/' + project + '/members', { user_id: 'member' })
    await authorize(target, 200)
    passed('Project membership rechecked after upstream requests')

    // Exercise the actual timer without browser traffic. Only the runner and forge are loopback doubles.
    const actions: string[] = []
    const runner = createServer(async (req, res) => {
      if (req.method === 'GET') return res.end('preview')
      if (req.headers.authorization !== 'Bearer ' + env!.serviceToken) return res.writeHead(401).end()
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const spec = JSON.parse(Buffer.concat(chunks).toString())
      if (spec.target_id !== target || spec.sha !== sha || spec.repo !== repo || spec.pr !== pr)
        return res.writeHead(400).end()
      actions.push(req.url!)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ upstream_url: runnerUrl }))
    })
    const runnerUrl = 'http://127.0.0.1:' + await listen(runner, cleanup)
    const gateway = createPreviewGateway({
      host: '127.0.0.1', port: 0, mode: 'cookie-switch', projectUrl: board,
      serviceToken: env.serviceToken, runnerUrl, idleTimeoutMs: 60_000, authCacheTtlMs: 60_000,
      clearCookies: [], loginUrl: '/board/', injectBanner: false, secureCookie: false
    })
    try {
      const gatewayUrl = 'http://127.0.0.1:' + await listen(gateway.server, [])
      const visit = () => call('GET', gatewayUrl + '/app', {
        headers: { cookie: cookies.get('member')! + '; preview_target=' + target }
      })
      assert.equal((await visit()).status, 200)
      await gateway.runtime.stopReaper()
      statusOutage = true
      gateway.runtime.startReaper(50)
      await until('repeated upstream outage', () => unavailableReads >= 2)
      assert.deepEqual(actions, ['/prepare', '/start'])
      statusOutage = false
      state.sha = replacement
      await until('active target destroyed after head change', () => !gateway.runtime.get(target))
      assert.deepEqual(actions, ['/prepare', '/start', '/destroy'])
      assert.equal((await visit()).status, 404, 'old cached authorization must not recreate the target')

      state.sha = sha
      assert.equal((await visit()).status, 200)
      await gateway.runtime.reapIdle(Date.now() + 61_000)
      assert.equal(gateway.runtime.get(target)?.state, 'sleeping')
      state.merged = true
      await until('sleeping target destroyed after merge', () => !gateway.runtime.get(target))
      assert.deepEqual(actions.slice(-4), ['/prepare', '/start', '/stop', '/destroy'])
      state.merged = false
      assert.equal((await visit()).status, 200)
      state.open = false
      await until('closed target destroyed without another visit', () => !gateway.runtime.get(target))
      assert.equal(actions.filter(a => a === '/destroy').length, 3)
      state.open = true
      passed('Service validation and timer reclaim live and sleeping targets on head change, merge and close, not outage')
    } finally {
      await gateway.close()
    }

    await db.query(`INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state)
      VALUES ('issue',$1,'owner','member','Preview','','code',true,$2,'review')`, [project, repo])
    await db.query(`INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch,pr,terminal)
      VALUES ('issue',1,'ticket',$1,$2,'feature',$3,'superseded')`, [project, repo, pr])
    await denied()
    await validate(false)
    const ref = { repo, pr, sha, branch: 'feature' }
    await db.query(`INSERT INTO deliveries(id,issue_id,generation,round,kind,reference,state,ci,report_key)
      VALUES ('delivery','issue',1,1,'code',$1,'open','success','report')`, [ref])
    const delivery = 'pr-41-r1-12345678-aaaaaaaa'
    await db.query(`INSERT INTO delivery_previews(delivery_id,project_id,issue_id,repo,pr,sha,target_id,state)
      VALUES ('delivery',$1,'issue',$2,$3,$4,$5,'ready')`, [project, repo, pr, sha, delivery])
    for (const phase of ['open', 'approved', 'changes_requested', 'closed', 'merged']) {
      await db.query("UPDATE deliveries SET state=$1 WHERE id='delivery'", [phase])
      if (['open', 'approved'].includes(phase)) {
        assert.equal(new URL(await link()).searchParams.get('target'), delivery)
        assert.equal((await authorize(delivery, 200)).delivery_id, 'delivery')
        await authorize(delivery, 404, 'outsider')
      } else {
        assert.equal(await link(), null)
        await authorize(delivery, 404)
      }
      await authorize(target, 404)
    }
    await db.query("UPDATE deliveries SET state='open',ci='pending' WHERE id='delivery'")
    await denied()
    await authorize(delivery, 404)
    await db.query("UPDATE deliveries SET ci='success' WHERE id='delivery'")
    state.sha = replacement
    assert.equal(await link(), null)
    state.sha = sha
    await db.query("UPDATE issues SET generation=2 WHERE id='issue'")
    await denied()
    await authorize(delivery, 404)
    await db.query("UPDATE issues SET generation=1,state='closed' WHERE id='issue'")
    await denied()
    await authorize(delivery, 404)
    await db.query("UPDATE issues SET state='review' WHERE id='issue'")
    await db.query("UPDATE delivery_previews SET state='revoked' WHERE delivery_id='delivery'")
    await denied()
    await authorize(delivery, 404)
    passed('Issue claim blocks standalone preview, current ready delivery reused only for open or approved successful CI')

    await db.query("UPDATE web_sessions SET revoked_at=now() WHERE org_user_id='owner'")
    await authorize(target, 401, 'owner')
    passed('Session revocation')
  } finally {
    await db.end()
  }
} finally {
  await env?.stop()
  for (const close of cleanup) await close()
  await fixture.close()
}
const report = join(mkdtempSync(join(tmpdir(), 'cloister-ci-previews-')), 'result.json')
writeFileSync(report, JSON.stringify({ command: 'node e2e/ci-previews.ts', passed: true, results }, null, 2) + '\n')
console.log('CI preview evidence: ' + report)
