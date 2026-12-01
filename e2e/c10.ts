// Run through e2e/c10/run.sh in a private compose project. All identifiers are per run.
import assert from 'node:assert/strict'
import { randomUUID, generateKeyPairSync } from 'node:crypto'
import { writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { applyGiteaEvent } from '../services/project/src/code-deliveries.ts'
import { Flow } from '../services/project/src/flow.ts'
import { EventHub } from '../services/access/src/events.ts'
import { buildApp } from '../services/project/src/app.ts'
import { device } from '../services/project/src/access.ts'
import { TokenSigner } from '../services/access/src/crypto.ts'
import { projectChanges } from '../services/project/src/projection.ts'
import pg from 'pg'
import { migrate } from '../services/access/src/db.ts'
import { GiteaClient } from '../services/project/src/gitea-client.ts'
import { registerGitea } from '../services/project/src/gitea.ts'
import { setupGitea } from './c10/setup.ts'

let project: string, issue: string, branch: string
const root = '/work',
  repo = 'reviewer/product'
const task = randomUUID(),
  ticket = randomUUID(),
  assignment = randomUUID()
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const flow = new Flow(new EventHub(db, process.env.DATABASE_URL!))
const cfg = {
  orgId: 'org',
  tokenKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  databaseUrl: process.env.DATABASE_URL!,
  port: 8080,
  host: '0.0.0.0',
  serviceToken: randomUUID(),
  bothostUrl: 'http://unused',
  orchestratorUrl: 'http://unused',
  syncUrl: 'http://unused',
  bizPublicKeyPem: undefined
}
const app = buildApp(db, cfg, flow)
const signer = new TokenSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
function deviceAuth(user: string) {
  const iat = Math.floor(Date.now() / 1000)
  return (
    'Bearer ' +
    signer.sign({
      iss: 'cloister',
      org_id: 'org',
      sub: user,
      device_id: user + '-device',
      iat,
      exp: iat + 600,
      policy_version: 1,
      jti: randomUUID()
    })
  )
}
async function post(path: string, payload: object) {
  const r = await app.inject({
    method: 'POST',
    url: path,
    headers: { authorization: deviceAuth('reviewer') },
    payload
  })
  assert(r.statusCode < 300, r.body)
  return r.json()
}
const timeline: any[] = [],
  hooks: any[] = []
let dropComment = false,
  dropped = false,
  replay: { headers: Record<string, string>; payload: Buffer } | undefined
app.addHook('preHandler', async (req, reply) => {
  if (!req.url.endsWith('/webhook')) return
  const event = req.headers['x-gitea-event-type'],
    delivery = req.headers['x-gitea-delivery']
  hooks.push({ event, delivery })
  if (event === 'status' && !replay)
    replay = {
      headers: {
        'content-type': 'application/json',
        'x-gitea-signature': String(req.headers['x-gitea-signature']),
        'x-gitea-event-type': 'status',
        'x-gitea-delivery': String(delivery)
      },
      payload: Buffer.from(req.body as Buffer)
    }
  if (dropComment && ['issue_comment', 'pull_request_comment'].includes(String(event))) {
    dropped = true
    return reply.code(204).send()
  }
})
async function until(check: () => Promise<any>, label: string) {
  for (let i = 0; i < 160; i++) {
    const result = await check()
    if (result) return result
    await delay(250)
  }
  throw Error('timeout: ' + label + '; observed ' + JSON.stringify(timeline.map((e) => [e.type, e.ci])))
}
async function command(path: string, data: unknown = {}) {
  return new Promise<any>((resolve, reject) => {
    const req = request({ socketPath: '/bus/worker.sock', path, method: 'POST' }, (res) => {
      let text = ''
      res.on('data', (chunk) => (text += chunk))
      res.on('end', () => (res.statusCode === 200 ? resolve(JSON.parse(text)) : reject(Error(text))))
    })
    req.on('error', reject)
    req.end(JSON.stringify(data))
  })
}
const control = await setupGitea()
try {
  for (const service of ['access', 'sync', 'orchestrator', 'bothost', 'project'])
    await migrate(db, root + '/services/' + service + '/migrations')
  await db.query("INSERT INTO users(org_user_id,display_name) VALUES ('reviewer','owner'),('worker','assignee')")
  for (const u of ['reviewer', 'worker'])
    await db.query(
      "INSERT INTO devices(device_id,org_user_id,name,platform,client_version,state) VALUES ($1,$2,'C10','linux','1','approved')",
      [u + '-device', u]
    )
  const config = {
    ...control.config,
    businessKey: publicKey,
    orgId: 'org',
    publicUrl: 'http://driver:8080',
    hookUrl: 'http://driver:8080/v1/project/gitea/webhook'
  }
  const integration = await registerGitea(app, {
    db,
    config,
    authenticate: (req) => device(db, req, publicKey, 'org'),
    onEvent: async (q, e) => {
      await applyGiteaEvent(q, flow, e)
      timeline.push(e)
    }
  })
  await db.query(
    "INSERT INTO policy_layers(level,target,version,rules,updated_by) VALUES ('edition','org',1,$1,'reviewer')",
    [{ projects: { code: { auto_merge: true } } }]
  )
  await app.listen({ host: '0.0.0.0', port: 8080 })
  await control.authorize(app, deviceAuth('reviewer'))
  const credentials = new GiteaClient(db, config)
  const encrypted = (await db.query('SELECT ciphertext FROM gitea_oauth')).rows[0].ciphertext
  const grant = credentials.unseal(encrypted)
  assert(!encrypted.includes(grant.refresh_token) && !encrypted.includes(grant.access_token))
  control.secrets.push(grant.refresh_token, grant.access_token)
  grant.expires = 0
  await db.query('UPDATE gitea_oauth SET ciphertext=$1', [credentials.seal(grant)])
  await credentials.token()
  const rotated = credentials.unseal((await db.query('SELECT ciphertext FROM gitea_oauth')).rows[0].ciphertext)
  assert(rotated.expires > Date.now())
  control.secrets.push(rotated.access_token, rotated.refresh_token)
  project = (await post('/v1/projects', { name: 'C10' })).id
  await post('/v1/projects/' + project + '/members', { user_id: 'worker' })
  assert.equal(
    (
      await app.inject({
        method: 'PATCH',
        url: '/v1/projects/' + project,
        headers: { authorization: deviceAuth('reviewer') },
        payload: { auto_merge: true }
      })
    ).statusCode,
    200
  )
  await control.gateway(task)
  const bind = async (actor: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/projects/' + project + '/repos',
      headers: { authorization: deviceAuth(actor === 'owner' ? 'reviewer' : 'worker') },
      payload: { owner: 'reviewer', repo: 'product' }
    })
  assert.equal((await bind('worker')).statusCode, 403)
  const unprotected = await bind('owner')
  assert.equal(unprotected.statusCode, 409, unprotected.body)
  await control.protect()
  const result = await bind('owner')
  assert.equal(result.statusCode, 201, result.body)
  const created = await post('/v1/projects/' + project + '/issues', {
    title: 'C10',
    body: 'Implement',
    kind: 'code',
    repo,
    assignee: 'worker'
  })
  issue = created.id
  branch = 'issue-' + issue
  const context = {
    project_id: project,
    issue_id: issue,
    generation: 1,
    assignment_id: assignment,
    kind: 'code',
    repo
  }
  const ticketValue = {
    id: ticket,
    origin: { triggerId: created.trigger_id },
    assignments: [{ id: assignment, state: 'running' }]
  }
  const change = (table: string, pk: string, val: object) => ({
    table,
    pk,
    op: 'insert',
    row: { value: JSON.stringify(val) }
  })
  await db.query("INSERT INTO bot_change_heads VALUES ('worker',2)")
  await db.query("INSERT INTO bot_changes VALUES ('worker',1,$1),('worker',2,$2)", [
    change('thread', 'org:issue:' + issue, { key: 'org:issue:' + issue, subscriptions: [ticket] }),
    change('ticket', ticket, ticketValue)
  ])
  await projectChanges(db, flow)
  await db.query(
    "INSERT INTO tasks(task_id,org_user_id,workspace_id,spec,state,session_id,run) VALUES ($1,'worker',$2,$3,'running','session',1)",
    [task, project, { ticket_id: ticket, org_id: 'org', project: context, executor: { kind: 'cloud' } }]
  )
  const workerTokens: Record<string, string> = {}
  for (const op of ['push', 'pr']) {
    const scope = 'repo.' + op + ':' + project + '/' + repo
    const claims = { sub: 'worker', org_id: 'org', task_id: task, scope, run: 1, ...context }
    workerTokens[scope] = execFileSync('/tmp/c10-gateway', [], {
      input: JSON.stringify({ PEM: privateKey.export({ format: 'pem', type: 'pkcs8' }), Claims: claims }),
      encoding: 'utf8'
    })
  }
  const gitUrl = '/cloister/git/' + project + '/' + repo + '.git/info/refs?service=git-upload-pack'
  const probe = (token: string, url = gitUrl) =>
    app.inject({ method: 'GET', url, headers: { authorization: 'Bearer ' + token } })
  const push = workerTokens['repo.push:' + project + '/' + repo]
  assert.equal((await probe(workerTokens['repo.pr:' + project + '/' + repo])).statusCode, 403)
  assert.equal((await probe(push, gitUrl.replace('/product.git', '/another.git'))).statusCode, 403)
  await db.query('UPDATE issues SET generation=2 WHERE id=$1', [issue])
  assert.equal((await probe(push)).statusCode, 403)
  await db.query('UPDATE issues SET generation=1 WHERE id=$1', [issue])
  await db.query('UPDATE tasks SET run=2 WHERE task_id=$1', [task])
  assert.equal((await probe(push)).statusCode, 403)
  await db.query('UPDATE tasks SET run=1 WHERE task_id=$1', [task])
  const inventory = await command('/init', { project, repo, tokens: workerTokens })
  for (const secret of control.secrets) assert(!JSON.stringify(inventory).includes(secret))
  assert.deepEqual(
    inventory.files.sort(),
    Object.keys(workerTokens)
      .map((s) => s.replace(/[^A-Za-z0-9._-]/g, '_') + '.token')
      .sort()
  )
  assert.deepEqual(inventory.interfaces, ['lo'])
  await command('/commit', { branch, contents: '{' })
  assert.match((await command('/deny', { ref: 'main' })).error, /403|denied|forbidden/i)
  assert.match((await command('/deny', { ref: 'issue-' + randomUUID() })).error, /403|denied|forbidden/i)
  await command('/push', { branch })
  const pr = await command('/pr')
  assert.equal(pr.branch, branch)
  assert.equal(pr.repo, repo)
  const event = (type: string, extra = (e: any) => true) =>
    until(async () => timeline.find((e) => e.type === type && extra(e)), type)
  await event('opened')
  await event('ci', (e) => e.ci === 'failure')
  await db.query("INSERT INTO bot_changes VALUES ('worker',3,$1)", [
    change('ticket', ticket, {
      ...ticketValue,
      assignments: [
        {
          id: assignment,
          state: 'waiting',
          report: { at: new Date().toISOString(), state: 'ready', deliverable: pr }
        }
      ]
    })
  ])
  await db.query("UPDATE bot_change_heads SET last_seq=3 WHERE org_user_id='worker'")
  await projectChanges(db, flow)
  assert.equal((await db.query('SELECT * FROM deliveries WHERE issue_id=$1', [issue])).rowCount, 1)
  const denied = await control.merge(pr.pr)
  assert(denied >= 400, 'unapproved/failed merge')
  const direct = await control.directPush(branch)
  assert.match(direct, /protected/i)
  const fixed = await command('/commit', { branch, contents: '{}' })
  await command('/push', { branch })
  await event('sync', (e) => e.sha === fixed.sha)
  await event('ci', (e) => e.sha === fixed.sha && e.ci === 'success')
  await control.review(pr.pr, 'REQUEST_CHANGES', 'Please add a version')
  await event('rejected', (e) => e.body.includes('version'))
  dropComment = true
  await control.comment(pr.pr, 'Version is required')
  await until(async () => dropped, 'dropped comment webhook')
  await integration.reconcile()
  dropComment = false
  await event('comment', (e) => e.body === 'Version is required')
  const final = await command('/commit', { branch, contents: '{"version":1}' })
  await command('/push', { branch })
  await event('sync', (e) => e.sha === final.sha)
  await event('ci', (e) => e.sha === final.sha && e.ci === 'success')
  assert(replay)
  const hookRoute = '/v1/project/gitea/webhook'
  const before = timeline.length
  assert.equal((await app.inject({ method: 'POST', url: hookRoute, ...replay })).statusCode, 204)
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: hookRoute,
        ...replay,
        headers: { ...replay.headers, 'x-gitea-delivery': randomUUID() }
      })
    ).statusCode,
    204
  )
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: hookRoute,
        ...replay,
        headers: { ...replay.headers, 'x-gitea-signature': '0'.repeat(64) }
      })
    ).statusCode,
    401
  )
  assert.equal(timeline.length, before, 'replayed old-head status must have no effect')
  await control.review(pr.pr, 'APPROVED', 'Reviewed')
  await event('approved', (e) => e.sha === final.sha)
  await event('merged')
  await until(async () => await control.branchGone(branch), 'merged branch cleanup')
  assert.equal((await db.query('SELECT state FROM issues WHERE id=$1', [issue])).rows[0].state, 'completed')
  await integration.reconcile()
  assert.equal(timeline.filter((e) => e.type === 'merged').length, 1)
  const board = await app.inject({
    method: 'GET',
    url: '/v1/projects/' + project + '/board',
    headers: { authorization: deviceAuth('reviewer') }
  })
  assert.equal(board.json().issues[0].state, 'completed')
  assert.equal(board.json().deliveries.at(-1).state, 'merged')
  assert.equal(
    (
      await db.query(
        "SELECT * FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='thread.closed' AND payload->>'expected_ticket_id'=$2",
        [issue, ticket]
      )
    ).rowCount,
    1
  )
  const artifact = {
    gitea: await control.version(),
    issue,
    pr: pr.pr,
    hooks,
    worker: { interfaces: inventory.interfaces, credentialFiles: inventory.files },
    checks: [
      'encrypted bearer and refresh rotation',
      'wrong repository/scope/generation/run denied',
      'protected main rejects bot push',
      'CI failure returned to same Ticket',
      'reconciliation restored dropped comment',
      'stale signed delivery replay ignored',
      'invalid signature rejected'
    ],
    deliveries: board.json().deliveries,
    timeline: (
      await db.query('SELECT event,state,actor,detail FROM issue_events WHERE issue_id=$1 ORDER BY id', [issue])
    ).rows
  }
  mkdirSync('/report', { recursive: true })
  writeFileSync('/report/c10.json', JSON.stringify(artifact, null, 2) + '\n')
  console.log(
    'C10 PASS',
    artifact.gitea,
    'PR',
    pr.pr,
    'webhooks',
    hooks.length,
    'events',
    artifact.timeline.length
  )
} finally {
  await app.close()
  await db.end()
  await control.close()
}
