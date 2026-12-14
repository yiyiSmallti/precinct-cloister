// End-to-end verification for pre-merge PR preview gate, cloud session preview
// isolation, single-origin cookie-switch gateway, scale-to-zero runner, and
// optional auth_hook role switching.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../services/access/test/pg-harness.ts'
import { sha256 } from '../services/access/src/crypto.ts'
import { until } from './instance-forge/runtime.mjs'
import { createPreviewGateway } from '../services/preview-gateway/src/server.ts'

const ORG = 'org_preview_e2e'
const SERVICE_TOKEN = 'svc_preview_e2e_secret'
const REPO = 'acme/webapp'

let t: TestDb
let projectApp: any
let projectBase: string
let gw: ReturnType<typeof createPreviewGateway>
let gwBase: string
let defaultAppServer: Server
let prAppServer: Server
let runnerServer: Server
let authHookServer: Server
let orchStubServer: Server

const runnerCalls: Array<{ action: string; target_id: string }> = []
let prAppUrl = ''
let upstreamSseClosed = false
const org = orgSigner()

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${addr.port}`)
    })
  })
}

async function seedMember(userId: string, displayName: string) {
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, displayName])
  await t.db.query(
    `INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1,$2,'pc','linux','approved') ON CONFLICT DO NOTHING`,
    ['dev_' + userId, userId]
  )
  const sessionCookie = 'wbs_' + randomBytes(16).toString('hex')
  await t.db.query(
    `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, web_auth_method)
     VALUES ($1, $2, now() + interval '1 hour', 'wecom')`,
    [sha256(sessionCookie), userId]
  )
  return sessionCookie
}

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { ensureEdition } = await import('../services/access/src/policy.ts')
  const { EventHub } = await import('../services/access/src/events.ts')
  const { buildApp } = await import('../services/project/src/app.ts')
  const { Flow } = await import('../services/project/src/flow.ts')
  await ensureEdition(t.db)

  defaultAppServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<html><body><h1>DEFAULT MAIN</h1><p>path=${req.url}</p></body></html>`)
  })
  const defaultUrl = await listen(defaultAppServer)

  prAppServer = createServer((req, res) => {
    if (req.url === '/app/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: hello\n\n')
      req.on('close', () => {
        upstreamSseClosed = true
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<html><body><h1>PR PREVIEW APP</h1><p>path=${req.url}</p><p>cookie=${req.headers.cookie ?? ''}</p></body></html>`)
  })
  prAppUrl = await listen(prAppServer)

  runnerServer = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const action = (req.url ?? '').replace(/^\//, '')
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      runnerCalls.push({ action, target_id: body.target_id })
      res.writeHead(200, { 'content-type': 'application/json' })
      if (action === 'start') return res.end(JSON.stringify({ upstream_url: prAppUrl }))
      res.end(JSON.stringify({ ok: true }))
    })
  })
  const runnerUrl = await listen(runnerServer)

  authHookServer = createServer((req, res) => {
    if (req.url === '/roles') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ roles: [{ id: 'counselor', label: '辅导员' }, { id: 'dean', label: '学办领导' }] }))
    }
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        role: body.role,
        set_cookies: [`preview_sso_id=role_${body.role}; Path=/; HttpOnly; SameSite=Lax`]
      }))
    })
  })
  const authHookUrl = await listen(authHookServer)

  orchStubServer = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + SERVICE_TOKEN)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<html><body><h1>CLOUD SESSION SANDBOX</h1><p>url=${req.url}</p></body></html>`)
  })
  const orchUrl = await listen(orchStubServer)

  const flow = new Flow(new EventHub(t.db, t.url))
  projectApp = buildApp(
    t.db,
    {
      host: '127.0.0.1',
      port: 0,
      databaseUrl: t.url,
      orgId: ORG,
      tokenKeyPem: org.publicPem,
      serviceToken: SERVICE_TOKEN,
      bothostUrl: 'http://127.0.0.1:1',
      syncUrl: 'http://127.0.0.1:1',
      orchestratorUrl: orchUrl,
      webBoardUrl: 'http://127.0.0.1',
      cloudDispatchEnabled: true,
      accessPublicUrl: 'http://127.0.0.1'
    } as any,
    flow
  )
  projectBase = await projectApp.listen({ host: '127.0.0.1', port: 0 })

  gw = createPreviewGateway({
    host: '127.0.0.1',
    port: 0,
    mode: 'cookie-switch',
    projectUrl: projectBase,
    serviceToken: SERVICE_TOKEN,
    defaultUpstream: defaultUrl,
    runnerUrl,
    authHookUrl,
    idleTimeoutMs: 150,
    authCacheTtlMs: 0,
    clearCookies: ['JSESSIONID'],
    loginUrl: '/board/',
    injectBanner: true,
    secureCookie: false
  })
  gwBase = await listen(gw.server)
})

after(async () => {
  await gw?.close()
  await projectApp?.close()
  for (const s of [defaultAppServer, prAppServer, runnerServer, authHookServer, orchStubServer]) {
    if (s) await new Promise<void>((r) => s.close(() => r()))
  }
  await t?.drop()
})

test('PR preview opens on successful CI before review, switches via cookie, idles, and revokes on new commit/merge', { skip: skipWithoutPg }, async () => {
  const { Flow } = await import('../services/project/src/flow.ts')
  const { EventHub } = await import('../services/access/src/events.ts')
  const { applyGiteaEvent } = await import('../services/project/src/code-deliveries.ts')
  const { tx } = await import('../services/access/src/db.ts')

  const flow = new Flow(new EventHub(t.db, t.url))
  const aliceCookie = await seedMember('alice', 'Alice')
  const bobCookie = await seedMember('bob', 'Bob')
  const outsiderCookie = await seedMember('outsider', 'Outsider')

  const projectId = randomUUID()
  const issueId = randomUUID()
  const ticketId = 'tk_' + randomUUID()
  await t.db.query('INSERT INTO projects(id,name,owner_id) VALUES ($1,$2,$3)', [projectId, 'WebApp', 'alice'])
  await t.db.query('INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,$3),($1,$4,$5)', [
    projectId, 'alice', 'owner', 'bob', 'member'
  ])
  await t.db.query(
    `INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,generation,ticket_id)
     VALUES ($1,$2,'alice','alice','Add feature','','code',true,$3,'running',1,$4)`,
    [issueId, projectId, REPO, ticketId]
  )

  const previewCfg = {
    mode: 'cookie-switch' as const,
    controllerUrl: gwBase,
    publicOrigin: gwBase,
    enterPath: '/__preview/enter',
    defaultAppPath: '/app/'
  }
  const sha1 = 'a1b2c3d4e5f60011223344556677889900aabbcc'
  const baseEv = { project_id: projectId, issue_id: issueId, generation: 1, ticket_id: ticketId, repo: REPO, branch: 'feat/x', pr: 12, sha: sha1, actor: 'alice' }

  // 1) PR opened + CI success -> available before review
  await tx(t.db, async (c) => {
    await applyGiteaEvent(c, flow, { ...baseEv, id: 'e1', type: 'opened' } as any, 'https://git.local', previewCfg)
    await applyGiteaEvent(c, flow, { ...baseEv, id: 'e2', type: 'ci', ci: 'success' } as any, 'https://git.local', previewCfg)
  })
  const d1 = (await t.db.query('SELECT id FROM deliveries WHERE issue_id=$1 AND round=1', [issueId])).rows[0]
  const { buildPrPreviewTarget } = await import('../services/project/src/previews.ts')
  const target1 = buildPrPreviewTarget(12, sha1, 1, d1.id)
  let enter = await fetch(`${gwBase}/__preview/enter?target=${target1}&next=/app/`, {
    headers: { cookie: `cloister_board=${aliceCookie}` },
    redirect: 'manual'
  })
  assert.equal(enter.status, 302, 'a successful build is previewable without approving the PR')
  assert.equal((await t.db.query('SELECT state FROM deliveries WHERE id=$1', [d1.id])).rows[0].state, 'open')

  // 2) Review approved on same SHA -> same preview stays ready
  await tx(t.db, async (c) => {
    await applyGiteaEvent(c, flow, { ...baseEv, id: 'e3', type: 'approved', actor: 'bob' } as any, 'https://git.local', previewCfg)
  })
  const previewRow = (await t.db.query('SELECT * FROM delivery_previews WHERE target_id=$1', [target1])).rows[0]
  assert.equal(previewRow.state, 'ready')
  assert.ok(previewRow.preview_url.includes(`target=${target1}`))

  // Non-member is denied
  const outsiderRes = await fetch(`${gwBase}/__preview/enter?target=${target1}&next=/app/`, {
    headers: { cookie: `cloister_board=${outsiderCookie}` },
    redirect: 'manual'
  })
  assert.equal(outsiderRes.status, 404)

  // Project member enters preview -> receives preview_target cookie + clears JSESSIONID
  enter = await fetch(`${gwBase}/__preview/enter?target=${target1}&next=/app/`, {
    headers: { cookie: `cloister_board=${bobCookie}; JSESSIONID=old_sess` },
    redirect: 'manual'
  })
  assert.equal(enter.status, 302)
  assert.equal(enter.headers.get('location'), '/app/')
  const enterCookies = enter.headers.getSetCookie()
  assert.ok(enterCookies.some((c) => c.startsWith(`preview_target=${target1};`)))
  assert.ok(enterCookies.some((c) => c.startsWith('JSESSIONID=;')))

  // Traffic with preview_target cookie triggers on-demand start, strips cloister_board, tolerates raw '%' cookies, and injects preview banner
  const page = await fetch(`${gwBase}/app/home`, {
    headers: { cookie: `cloister_board=${bobCookie}; preview_target=${target1}; app_pref=50%`, accept: 'text/html' }
  })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes('PR PREVIEW APP'))
  assert.ok(html.includes('__precinct_preview_banner'))
  assert.ok(html.includes('PR #12'))
  assert.ok(!html.includes(bobCookie), 'cloister_board must never be forwarded to preview application')
  assert.ok(html.includes('app_pref=50%'), 'non-URI-encoded application cookies must be forwarded intact')
  assert.ok(runnerCalls.some((c) => c.action === 'start' && c.target_id === target1))

  // Role switch via optional auth_hook
  const rolesRes = await fetch(`${gwBase}/__preview/roles`, { headers: { cookie: `cloister_board=${bobCookie}` } })
  assert.equal(rolesRes.status, 200)
  const rolesData = (await rolesRes.json()) as { roles: Array<{ id: string }> }
  assert.equal(rolesData.roles.length, 2)

  const switchRes = await fetch(`${gwBase}/__preview/switch-role`, {
    method: 'POST',
    headers: { cookie: `cloister_board=${bobCookie}; preview_target=${target1}`, 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'counselor' })
  })
  assert.equal(switchRes.status, 200)
  assert.ok(switchRes.headers.getSetCookie().some((c) => c.startsWith('preview_sso_id=role_counselor;')))

  // Idle timeout triggers scale-to-zero stop, next request restarts it
  await new Promise((r) => setTimeout(r, 260))
  await gw.runtime.reapIdle()
  assert.ok(runnerCalls.some((c) => c.action === 'stop' && c.target_id === target1))

  // 3) New commit SHA pushed -> old preview revoked
  const sha2 = 'ffeeddccbbaa0011223344556677889900112233'
  await tx(t.db, async (c) => {
    await applyGiteaEvent(c, flow, { ...baseEv, sha: sha2, id: 'e4', type: 'sync' } as any, 'https://git.local', previewCfg)
  })
  const oldRow = (await t.db.query('SELECT state FROM delivery_previews WHERE target_id=$1', [target1])).rows[0]
  assert.equal(oldRow.state, 'revoked')

  const afterRevoke = await fetch(`${gwBase}/app/home`, {
    headers: { cookie: `cloister_board=${bobCookie}; preview_target=${target1}`, accept: 'text/html' }
  })
  assert.equal(afterRevoke.status, 404)

  // Force-pushing back to previously previewed sha1 creates a new round target without unique-key collision
  await tx(t.db, async (c) => {
    await applyGiteaEvent(c, flow, { ...baseEv, sha: sha1, id: 'e5', type: 'sync' } as any, 'https://git.local', previewCfg)
    await applyGiteaEvent(c, flow, { ...baseEv, sha: sha1, id: 'e6', type: 'ci', ci: 'success' } as any, 'https://git.local', previewCfg)
    await applyGiteaEvent(c, flow, { ...baseEv, sha: sha1, id: 'e7', type: 'approved', actor: 'bob' } as any, 'https://git.local', previewCfg)
  })
  const d3 = (await t.db.query('SELECT id FROM deliveries WHERE issue_id=$1 AND round=3', [issueId])).rows[0]
  const target3 = buildPrPreviewTarget(12, sha1, 3, d3.id)
  const reapprovedRow = (await t.db.query('SELECT state FROM delivery_previews WHERE target_id=$1', [target3])).rows[0]
  assert.equal(reapprovedRow.state, 'ready')

  // Closing an SSE stream on the browser side cancels the upstream connection
  upstreamSseClosed = false
  const ac = new AbortController()
  const sseRes = await fetch(`${gwBase}/app/events`, {
    headers: { cookie: `cloister_board=${bobCookie}; preview_target=${target3}`, accept: 'text/event-stream' },
    signal: ac.signal
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.getReader()
  const firstChunk = await reader.read()
  assert.ok(Buffer.from(firstChunk.value ?? []).toString('utf8').includes('data: hello'))
  ac.abort()
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(upstreamSseClosed, true, 'upstream SSE connection must close when client disconnects')

  // Disabling projects in edition policy blocks PR preview authorization (403)
  await t.db.query(`UPDATE policy_layers SET rules = rules || '{"projects":{"enabled":false}}'::jsonb WHERE level='edition'`)
  const disabledRes = await fetch(`${gwBase}/__preview/enter?target=${target3}&next=/app/`, {
    headers: { cookie: `cloister_board=${bobCookie}` },
    redirect: 'manual'
  })
  assert.equal(disabledRes.status, 403)
  await t.db.query(`UPDATE policy_layers SET rules = rules || '{"projects":{"enabled":true}}'::jsonb WHERE level='edition'`)

  // Default traffic without preview_target cookie falls through to main test environment
  const mainPage = await fetch(`${gwBase}/app/home`, { headers: { accept: 'text/html' } })
  assert.equal(mainPage.status, 200)
  assert.ok((await mainPage.text()).includes('DEFAULT MAIN'))
})

test('cloud session preview is strictly restricted to the owning member and stops when task ends', { skip: skipWithoutPg }, async () => {
  const ownerCookie = await seedMember('session_owner', 'Owner')
  const peerCookie = await seedMember('session_peer', 'Peer')
  const taskId = 'task_' + randomUUID().replace(/-/g, '').slice(0, 12)
  const target = `session-${taskId}`

  await t.db.query(
    `INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id)
     VALUES ($1, 'session_owner', 'ws_1', '{}'::jsonb, 'running', $2)`,
    [taskId, 'sess_' + taskId]
  )

  // Peer member is forbidden (403)
  const peerEnter = await fetch(`${gwBase}/__preview/enter?target=${target}&next=/app/`, {
    headers: { cookie: `cloister_board=${peerCookie}` },
    redirect: 'manual'
  })
  assert.equal(peerEnter.status, 403, 'another member must never access a cloud session preview')

  // Owner succeeds and traffic proxies through orchestrator preview endpoint
  const ownerEnter = await fetch(`${gwBase}/__preview/enter?target=${target}&next=/app/`, {
    headers: { cookie: `cloister_board=${ownerCookie}` },
    redirect: 'manual'
  })
  assert.equal(ownerEnter.status, 302)

  const page = await fetch(`${gwBase}/app/debug`, {
    headers: { cookie: `cloister_board=${ownerCookie}; preview_target=${target}`, accept: 'text/html' }
  })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.ok(html.includes('CLOUD SESSION SANDBOX'))
  assert.ok(html.includes(`/internal/v1/tasks/${taskId}/preview/app/debug`))
  assert.ok(html.includes('__precinct_preview_banner'))

  // Once task is paused/finished, preview immediately closes (404)
  await t.db.query(`UPDATE tasks SET state='paused' WHERE task_id=$1`, [taskId])
  const afterPause = await fetch(`${gwBase}/app/debug`, {
    headers: { cookie: `cloister_board=${ownerCookie}; preview_target=${target}`, accept: 'text/html' }
  })
  assert.equal(afterPause.status, 404)
})

test('gateway requires an explicit matching invalidation and retries failed standalone destruction', async () => {
  const token = randomBytes(32).toString('hex')
  const target = 'pr-ci-2-41-'.padEnd(60, 'a')
  const delivery = 'pr-41-r1-12345678-aaaaaaaa'
  const checks: string[] = [], destroyed: string[] = []
  let confirmed = false
  const control = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end()
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const send = (code: number, value: unknown) =>
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (req.url === '/prepare') return send(200, {})
    if (req.url === '/destroy') {
      destroyed.push(body.target_id)
      return send(destroyed.length === 1 ? 503 : 200, {})
    }
    if (req.url !== '/internal/v1/project/preview/validate' || Object.keys(body).join() !== 'target')
      return send(400, {})
    checks.push(body.target)
    if (checks.length === 1) return res.destroy()
    if (checks.length === 2) return send(404, { target_id: target, valid: false })
    if (checks.length === 3) return send(200, { target_id: delivery, valid: false })
    if (checks.length === 4) return send(200, { target_id: target, valid: 'false' })
    if (checks.length === 5) return res.writeHead(200).end('{')
    return send(200, { target_id: target, valid: !confirmed })
  })
  const url = await listen(control)
  const gateway = createPreviewGateway({
    host: '127.0.0.1', port: 0, mode: 'cookie-switch', projectUrl: url, runnerUrl: url,
    serviceToken: token, idleTimeoutMs: 60_000, authCacheTtlMs: 0,
    clearCookies: [], loginUrl: '/board/', injectBanner: false, secureCookie: false
  })
  try {
    const endpoint = await listen(gateway.server)
    for (const target_id of [delivery, target]) {
      const response = await fetch(endpoint + '/internal/v1/previews/open', {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ target_id, repo: REPO, pr: 41, sha: 'a'.repeat(40) })
      })
      assert.equal(response.status, 200)
      await response.body?.cancel()
    }
    await gateway.runtime.stopReaper()
    gateway.runtime.startReaper(40)
    await until('gateway kept target after uncertain validation', () => checks.length >= 7, 5000)
    assert.deepEqual(destroyed, [])
    confirmed = true
    await until('retry after runner failure', () => !gateway.runtime.get(target), 5000)
    assert.ok(checks.every(id => id === target))
    assert.deepEqual(destroyed, [target, target])
    assert.ok(gateway.runtime.get(delivery))
  } finally {
    await gateway.close()
    await new Promise<void>(resolve => control.close(() => resolve()))
  }
})
