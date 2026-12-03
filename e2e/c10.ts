// Run through e2e/c10/run.sh in a private compose project. All identifiers are per run.
import { decideOffer } from '../services/project/src/assignments.ts'
import assert from 'node:assert/strict'
import { randomUUID, generateKeyPairSync, createHash } from 'node:crypto'
import { writeFileSync, mkdirSync, mkdtempSync, copyFileSync } from 'node:fs'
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
async function confirmCloud(issueId: string, actor: string) {
  const current = (await db.query(`SELECT o.id FROM project_assignment_offers o JOIN issues i
    ON i.id=o.issue_id AND i.generation=o.generation WHERE i.id=$1`, [issueId])).rows[0]
  await decideOffer(db, flow, current.id, actor, 'cloud', 'start')
  return (await db.query('SELECT trigger_id FROM issues WHERE id=$1', [issueId])).rows[0].trigger_id
}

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
let withdrawingPr: number | undefined
let previousApproval: { headers: Record<string, string>; payload: Buffer } | undefined
const timeline: any[] = [],
  hooks: any[] = []
let upgrading = true,
  dropComment = false,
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
  if (
    withdrawingPr &&
    event === 'pull_request_review_approved' &&
    JSON.parse((req.body as Buffer).toString()).pull_request?.number === withdrawingPr
  ) {
    previousApproval = {
      headers: {
        'content-type': 'application/json',
        'x-gitea-signature': String(req.headers['x-gitea-signature']),
        'x-gitea-event-type': String(event),
        'x-gitea-delivery': String(delivery)
      },
      payload: Buffer.from(req.body as Buffer)
    }
  }
  if (upgrading) return reply.code(503).send()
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
  for (const service of ['access', 'sync', 'orchestrator', 'bothost'])
    await migrate(db, root + '/services/' + service + '/migrations')
  const migrationDir = root + '/services/project/migrations'
  const baseline = mkdtempSync('/tmp/c10-510-')
  for (const file of ['500_projects.sql', '510_gitea.sql'])
    copyFileSync(migrationDir + '/' + file, baseline + '/' + file)
  await migrate(db, baseline)
  await db.query("INSERT INTO users(org_user_id,display_name) VALUES ('reviewer','owner'),('worker','assignee'),('reader','nonmember')")
  for (const u of ['reviewer', 'worker', 'reader'])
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
  const read = (path: string, who: string) =>
    app.inject({ method: 'GET', url: path, headers: { authorization: deviceAuth(who) } })
  const sources = '/v1/project/release-sources'
  const source = (await read(sources, 'worker')).json().sources[0]
  assert.equal(source.project_id, project)
  assert.equal(source.repo, repo)
  const versionsPath = sources + '/' + source.upstream_id + '/versions'
  assert.deepEqual((await read(sources, 'reader')).json().sources, [])
  assert.equal((await read(versionsPath, 'reader')).statusCode, 404)
  assert.deepEqual((await read(versionsPath, 'worker')).json().versions, [])
  for (let i = 1; i <= 21; i++) await control.release('board-v' + i, false, i === 21)
  await control.release('board-draft', true)
  const first = (await read(versionsPath, 'worker')).json()
  assert.equal(first.next_page, 2)
  const second = (await read(versionsPath + '?page=2', 'worker')).json()
  const versions = [...first.versions, ...second.versions]
  assert.equal(second.next_page, null)
  assert.equal(new Set(versions.map(v => v.tag)).size, 21)
  assert(!versions.some(v => v.tag === 'board-draft'))
  assert(versions.some(v => v.tag === 'board-v21' && v.prerelease && v.url.endsWith('/releases/tag/board-v21')))

  const created = await post('/v1/projects/' + project + '/issues', {
    title: 'C10',
    body: 'Implement',
    kind: 'code',
    repo,
    assignee: 'worker'
  })
  created.trigger_id = await confirmCloud(created.id,'worker')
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
  function issueTokens(taskId: string, sub: string, context: Record<string, unknown>) {
    const workerTokens: Record<string, string> = {}
    for (const op of ['push', 'pr']) {
      const scope = 'repo.' + op + ':' + project + '/' + repo
      const claims = { sub, org_id: 'org', task_id: taskId, scope, run: 1, ...context }
      workerTokens[scope] = execFileSync('/tmp/c10-gateway', [], {
        input: JSON.stringify({ PEM: privateKey.export({ format: 'pem', type: 'pkcs8' }), Claims: claims }),
        encoding: 'utf8'
      })
    }
    return workerTokens
  }
  const workerTokens = issueTokens(task, 'worker', context)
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
  assert.equal((await command('/branch')).branch, branch)
  const initial = await command('/commit', { branch, contents: '{' })
  assert.match((await command('/deny', { ref: 'main' })).error, /403|denied|forbidden/i)
  assert.match((await command('/deny', { ref: 'issue-' + randomUUID() })).error, /403|denied|forbidden/i)
  await command('/push', { branch })
  // Rehearse an upgrade with a real open PR and a 510 projection whose latest
  // delivery still points at a previous head. Another in-flight task has no PR yet.
  const upstream = await credentials.request('/repos/' + repo + '/pulls', {
    method: 'POST',
    body: JSON.stringify({
      title: 'Pre-upgrade C10',
      base: 'main',
      head: branch,
      body:
        '<!-- cloister:' +
        createHash('sha256')
          .update(JSON.stringify([issue, 1, ticket]))
          .digest('hex') +
        ' -->'
    })
  })
  assert.equal(upstream.head.sha, initial.sha)
  await db.query(
    'INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch,pr,sha,ci) VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8)',
    [issue, ticket, project, repo, branch, upstream.number, initial.sha, 'failure']
  )
  await db.query(
    "INSERT INTO deliveries(id,issue_id,generation,round,kind,reference,state,report_key) VALUES ($1,$2,1,1,'code',$3,'open',$4)",
    [
      randomUUID(),
      issue,
      { kind: 'code', repo, branch, pr: upstream.number, sha: upstream.base.sha },
      'gitea:' + upstream.number + ':' + upstream.base.sha
    ]
  )
  const legacyIssue = randomUUID(),
    legacyTicket = randomUUID(),
    legacyTask = randomUUID(),
    legacyAssignment = randomUUID(),
    legacyTrigger = randomUUID()
  const legacyContext = { ...context, issue_id: legacyIssue, generation: 2, assignment_id: legacyAssignment }
  await db.query(
    "INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,generation,ticket_id,trigger_id) VALUES ($1,$2,'reviewer','worker','Legacy task','','code',true,$3,'running',2,$4,$5)",
    [legacyIssue, project, repo, legacyTicket, legacyTrigger]
  )
  await db.query(
    "INSERT INTO tasks(task_id,org_user_id,workspace_id,spec,state,session_id,run) VALUES ($1,'worker',$2,$3,'running','legacy-session',1)",
    [
      legacyTask,
      project,
      { ticket_id: legacyTicket, org_id: 'org', project: legacyContext, executor: { kind: 'cloud' } }
    ]
  )
  await db.query("INSERT INTO bot_changes VALUES ('worker',3,$1)", [
    change('ticket', legacyTicket, {
      id: legacyTicket,
      origin: { triggerId: legacyTrigger },
      assignments: [{ id: legacyAssignment, state: 'running' }]
    })
  ])
  await db.query("UPDATE bot_change_heads SET last_seq=3 WHERE org_user_id='worker'")
  const legacyBranch = 'issue-' + legacyIssue
  const oldTicket = randomUUID()
  await credentials.request('/repos/' + repo + '/branches', {
    method: 'POST',
    body: JSON.stringify({ new_branch_name: legacyBranch, old_ref_name: initial.sha })
  })
  const oldPr = await credentials.request('/repos/' + repo + '/pulls', {
    method: 'POST',
    body: JSON.stringify({
      head: legacyBranch,
      base: 'main',
      title: 'Legacy PR before reassignment',
      body:
        '<!-- cloister:' +
        createHash('sha256')
          .update(JSON.stringify([legacyIssue, 1, oldTicket]))
          .digest('hex') +
        ' -->'
    })
  })
  await db.query(
    'INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch,pr,sha) VALUES ($1,1,$2,$3,$4,$5,$6,$7)',
    [legacyIssue, oldTicket, project, repo, legacyBranch, oldPr.number, oldPr.head.sha]
  )
  await migrate(db, migrationDir)
  const legacyTokens = issueTokens(legacyTask, 'worker', legacyContext)
  const lookup = await app.inject({
    method: 'GET',
    url: '/v1/projects/' + project + '/repos/' + repo + '/branch',
    headers: { authorization: 'Bearer ' + legacyTokens['repo.push:' + project + '/' + repo] }
  })
  assert.equal(lookup.json().branch, legacyBranch)
  await control.gateway(legacyTask)
  await command('/rotate', { project, repo, tokens: legacyTokens })
  const legacyCommit = await command('/commit', { branch: legacyBranch, contents: '{"legacy":true}' })
  assert.equal((await control.pull(oldPr.number)).state, 'open')
  await command('/push', { branch: legacyBranch })
  assert.equal((await control.pull(oldPr.number)).state, 'closed', 'close legacy PR before its ref is reused')
  upgrading = false
  const incumbent = await command('/pr')
  assert.equal(incumbent.branch, legacyBranch)
  assert.notEqual(incumbent.pr, oldPr.number)
  assert.equal((await control.pull(incumbent.pr)).head.sha, legacyCommit.sha)
  await integration.reconcile()
  assert.equal(await control.branchGone(legacyBranch), false)
  // Withdrawal while a real Gitea auto-merge is queued, with the project service temporarily disconnected.
  const upstreamPath = '/repos/' + repo + '/pulls/' + incumbent.pr
  const issuePath = '/v1/projects/' + project + '/issues/' + legacyIssue
  const ci = async (state: string) =>
    credentials.request('/repos/' + repo + '/statuses/' + legacyCommit.sha, {
      method: 'POST',
      body: JSON.stringify({ state, context: 'manifest-json', description: 'C10 withdrawal check' })
    })
  const pullRow = async () =>
    (
      await db.query('SELECT terminal,ci,approval_key FROM gitea_pulls WHERE issue_id=$1 AND generation=2', [
        legacyIssue
      ])
    ).rows[0]
  await until(async () => (await pullRow()).ci === 'success', 'initial withdrawal PR CI')
  await ci('pending')
  await until(async () => (await pullRow()).ci === 'pending', 'pending withdrawal PR CI')
  // Gitea checks for conflicts asynchronously and rejects scheduling while that check is running.
  await until(async () => (await control.pull(incumbent.pr)).mergeable, 'withdrawal PR mergeability')
  const mainSha = async () => (await credentials.request('/repos/' + repo + '/branches/main')).commit.id
  const mainBefore = await mainSha()
  withdrawingPr = incumbent.pr
  await control.review(incumbent.pr, 'APPROVED', 'Approved pending checks')
  await until(async () => {
    const delivery = previousApproval?.headers['x-gitea-delivery']
    if (!delivery) return false
    const accepted = await db.query(
      "SELECT 1 FROM gitea_deliveries WHERE delivery=$1 AND event='pull_request_review_approved'",
      [delivery]
    )
    return accepted.rowCount === 1
  }, 'signed withdrawal approval accepted by project')
  assert(previousApproval)
  const savedApproval = previousApproval
  await until(async () => (await pullRow()).approval_key, 'withdrawal PR scheduled merge recorded')
  const duplicateSchedule = await credentials.response(upstreamPath + '/merge', {
    method: 'POST',
    body: JSON.stringify({
      Do: 'merge',
      head_commit_id: legacyCommit.sha,
      merge_when_checks_succeed: true
    })
  })
  assert.equal(duplicateSchedule.status, 409, 'Gitea already has a scheduled merge')
  let withdrawalStatus: number
  try {
    control.disconnect()
    const closed = await app.inject({
      method: 'POST',
      url: issuePath + '/close',
      headers: { authorization: deviceAuth('reviewer') },
      payload: { reason: 'Withdraw queued code PR' }
    })
    withdrawalStatus = closed.statusCode
    assert.equal(withdrawalStatus, 202, closed.body)
    assert.equal(closed.json().state, 'closed')
    assert.equal(closed.json().anomaly, 'gitea_retirement_pending')
    assert.equal(closed.json().ticket_id, legacyTicket)
    assert.equal(closed.json().generation, 2)
    await assert.rejects(integration.reconcile())
    assert.equal((await pullRow()).terminal, null)
    assert.equal((await control.pull(incumbent.pr)).state, 'open')
  } finally {
    control.reconnect()
  }
  await integration.reconcile()
  const retiredPull = await control.pull(incumbent.pr)
  assert.equal(retiredPull.state, 'closed')
  assert.equal(retiredPull.merged, false)
  assert.equal((await pullRow()).terminal, 'withdrawn')
  const cancelled = await credentials.response(upstreamPath + '/merge', { method: 'DELETE' })
  assert.equal(cancelled.status, 404, 'no scheduled merge remains')
  const settled = async () => ({
    issue: (await db.query('SELECT state,anomaly FROM issues WHERE id=$1', [legacyIssue])).rows[0],
    deliveries: (await db.query('SELECT state FROM deliveries WHERE issue_id=$1 ORDER BY round', [legacyIssue]))
      .rows,
    events: (await db.query('SELECT event FROM issue_events WHERE issue_id=$1 ORDER BY id', [legacyIssue])).rows,
    commands: (await db.query('SELECT seq FROM project_outbox WHERE issue_id=$1 ORDER BY seq', [legacyIssue])).rows
  })
  const beforeReplay = await settled()
  assert.deepEqual(beforeReplay.issue, { state: 'closed', anomaly: null })
  assert.equal(beforeReplay.deliveries.at(-1).state, 'closed')
  for (const delivery of [savedApproval.headers['x-gitea-delivery'], randomUUID()]) {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/project/gitea/webhook',
      payload: savedApproval.payload,
      headers: { ...savedApproval.headers, 'x-gitea-delivery': delivery }
    })
    assert.equal(r.statusCode, 204, r.body)
  }
  await ci('success')
  await integration.reconcile()
  assert.deepEqual(await settled(), beforeReplay)
  assert.equal((await control.pull(incumbent.pr)).merged, false)
  assert.equal(await mainSha(), mainBefore)
  const withdrawal = {
    pr: incumbent.pr,
    duplicateSchedule: duplicateSchedule.status,
    offlineClose: withdrawalStatus,
    terminal: (await pullRow()).terminal,
    queueAfterCancel: cancelled.status,
    mainBefore,
    mainAfter: await mainSha(),
    issue: beforeReplay.issue,
    previousApprovalReplayed: true
  }
  console.log('C10 withdrawal PASS')
  await control.gateway(task)
  await command('/rotate', { project, repo, tokens: workerTokens })
  await command('/switch', { branch })
  const pr = await command('/pr')
  assert.equal(pr.pr, upstream.number)
  assert.equal(pr.branch, branch)
  assert.equal(pr.repo, repo)
  const event = (type: string, extra = (e: any) => true) =>
    until(async () => timeline.find((e) => e.issue_id === issue && e.type === type && extra(e)), type)
  await event('opened')
  await event('ci', (e) => e.ci === 'failure')
  await db.query("INSERT INTO bot_changes VALUES ('worker',4,$1)", [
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
  await db.query("UPDATE bot_change_heads SET last_seq=4 WHERE org_user_id='worker'")
  await projectChanges(db, flow)
  assert.equal((await db.query('SELECT * FROM deliveries WHERE issue_id=$1', [issue])).rowCount, 2)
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
  // Reassign a real open PR. Old credentials and late callbacks cannot claim its replacement.
  const reassigned = await post('/v1/projects/' + project + '/issues/' + issue + '/assign', {
    assignee: 'reviewer'
  })
  reassigned.trigger_id = await confirmCloud(issue,'reviewer')
  assert.equal(reassigned.generation, 2)
  assert.equal((await probe(push)).statusCode, 403)
  const nextTicket = randomUUID(),
    nextTask = randomUUID(),
    nextAssignment = randomUUID()
  await db.query("INSERT INTO bot_change_heads VALUES ('reviewer',2)")
  await db.query("INSERT INTO bot_changes VALUES ('reviewer',1,$1),('reviewer',2,$2)", [
    change('thread', 'org:issue:' + issue, { key: 'org:issue:' + issue, subscriptions: [nextTicket] }),
    change('ticket', nextTicket, {
      id: nextTicket,
      origin: { triggerId: reassigned.trigger_id },
      assignments: [{ id: nextAssignment, state: 'running' }]
    })
  ])
  await projectChanges(db, flow)
  const nextContext = { ...context, generation: 2, assignment_id: nextAssignment }
  await db.query(
    "INSERT INTO tasks(task_id,org_user_id,workspace_id,spec,state,session_id,run) VALUES ($1,'reviewer',$2,$3,'running','session',1)",
    [
      nextTask,
      project,
      { ticket_id: nextTicket, org_id: 'org', project: nextContext, executor: { kind: 'cloud' } }
    ]
  )
  await control.gateway(nextTask)
  await command('/rotate', { project, repo, tokens: issueTokens(nextTask, 'reviewer', nextContext) })
  const nextBranch = (await command('/branch')).branch
  assert.equal(nextBranch, branch + '-g2')
  const a = await command('/commit', { branch: nextBranch, contents: '{"version":2}', base: 'origin/main' })
  assert.match((await command('/deny', { ref: branch })).error, /403|denied|forbidden/i)
  await command('/push', { branch: nextBranch })
  const nextPr = await command('/pr')
  assert.equal(nextPr.branch, nextBranch)
  assert.notEqual(nextPr.pr, pr.pr)
  assert.deepEqual(await command('/pr'), nextPr)
  assert.deepEqual((await command('/report', { context: nextContext, delivery: nextPr })).deliverable, nextPr)
  await assert.rejects(command('/report', { context: nextContext, delivery: pr }), /positive PR number/)
  assert.equal((await control.pull(pr.pr)).state, 'closed')
  await integration.reconcile()
  const retired = await control.pull(pr.pr)
  assert.equal(retired.state, 'closed')
  assert.equal(retired.merged, false)
  assert(await control.branchGone(branch))
  assert.equal((await control.pull(nextPr.pr)).state, 'open')
  await event('ci', (e) => e.generation === 2 && e.sha === a.sha && e.ci === 'success')

  const autoMerge = async (enabled: boolean) =>
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: '/v1/projects/' + project,
          headers: { authorization: deviceAuth('reviewer') },
          payload: { auto_merge: enabled }
        })
      ).statusCode,
      200
    )
  await autoMerge(false)
  const headBoard = async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/projects/' + project + '/board',
      headers: { authorization: deviceAuth('reviewer') }
    })
    assert.equal(response.statusCode, 200)
    const board = response.json()
    const current = board.issues.find((item: any) => item.id === issue)
    const delivery = board.deliveries.find(
      (item: any) => item.issue_id === issue && item.generation === 2 && item.reference.sha === a.sha
    )
    return {
      issue: current.state,
      delivery: delivery.state,
      ci: delivery.ci,
      load: board.load.find((entry: any) => entry.user_id === current.assignee).count
    }
  }
  const rerun = async (state: string) => {
    await credentials.request('/repos/' + repo + '/statuses/' + a.sha, {
      method: 'POST',
      body: JSON.stringify({ state, context: 'manifest-json', description: 'C10 rerun on head A' })
    })
    await integration.reconcile()
    const board = await headBoard()
    assert.equal(board.ci, state)
    return board
  }
  const waitingForReview = await headBoard()
  assert.equal(waitingForReview.issue, 'review')
  assert.equal(waitingForReview.delivery, 'open')
  const failedReview = {
    issue: 'running',
    delivery: 'changes_requested',
    ci: 'failure',
    load: waitingForReview.load + 1
  }
  assert.deepEqual(await rerun('failure'), failedReview)
  await rerun('pending')
  assert.deepEqual(await rerun('success'), waitingForReview, 'CI recovery returns the same head to review')
  await control.review(nextPr.pr, 'REQUEST_CHANGES', 'Keep this human objection across CI reruns')
  await integration.reconcile()
  assert.deepEqual(await rerun('failure'), failedReview)
  assert.deepEqual(
    await rerun('success'),
    { ...failedReview, ci: 'success' },
    'green CI preserves human objections'
  )
  await control.review(nextPr.pr, 'APPROVED', 'Reviewed head A')
  await event('approved', (e) => e.generation === 2 && e.sha === a.sha)
  const approvedReview = { ...waitingForReview, delivery: 'approved' }
  assert.deepEqual(await headBoard(), approvedReview, 'approval clears the last outstanding objection')
  assert.deepEqual(await rerun('failure'), failedReview)
  assert.deepEqual(await rerun('success'), approvedReview, 'an existing approval survives a CI rerun')
  // Older projectors consumed these same green checks and approval while leaving the board running.
  await db.query("UPDATE issues SET state='running' WHERE id=$1", [issue])
  await db.query("UPDATE deliveries SET state='changes_requested' WHERE issue_id=$1 AND generation=2", [issue])
  await integration.reconcile()
  assert.deepEqual(await headBoard(), approvedReview, 'reconciliation repairs an already consumed CI recovery')
  const restoredEvents = timeline.length
  await integration.reconcile()
  assert.equal(timeline.length, restoredEvents, 'an unchanged review state produces no duplicate events')
  const b = await command('/commit', { branch: nextBranch, contents: '{"version":3}' })
  await command('/push', { branch: nextBranch })
  const rounds = async () =>
    (await db.query('SELECT * FROM deliveries WHERE issue_id=$1 AND generation=2 ORDER BY round', [issue])).rows
  const current = async (sha: string, count: number) => {
    await until(
      async () => {
        const r = await rounds()
        return r.length === count && r.at(-1).reference.sha === sha && r.at(-1).ci === 'success'
      },
      'delivery ' + count + ' with CI for ' + sha
    )
  }
  await current(b.sha, 2)
  for (const [sha, count] of [
    [a.sha, 3],
    [b.sha, 4],
    [a.sha, 5]
  ] as const) {
    await command('/repush', { sha, branch: nextBranch })
    await current(sha, count)
  }
  assert.deepEqual(
    (await rounds()).map((r) => r.reference.sha),
    [a.sha, b.sha, a.sha, b.sha, a.sha]
  )
  const currentReviews = await control.reviews(nextPr.pr)
  const originalApproval = currentReviews.find((r: any) => r.state === 'APPROVED' && r.commit_id === a.sha)
  assert(originalApproval)
  const approvalStillValid = originalApproval.official && !originalApproval.dismissed && !originalApproval.stale
  if (approvalStillValid) assert.equal((await rounds()).at(-1).state, 'approved')
  else assert.equal((await rounds()).at(-1).state, 'open')
  const checkpoint = timeline.length
  const duplicate = await app.inject({
    method: 'POST',
    url: hookRoute,
    ...replay,
    headers: { ...replay.headers, 'x-gitea-delivery': randomUUID() }
  })
  assert.equal(duplicate.statusCode, 204)
  await integration.reconcile()
  await integration.reconcile()
  assert.deepEqual(timeline.slice(checkpoint).map((e) => [e.type, e.sha, e.ci, e.reviewState]), [],
    'old webhook replay and reconciliation must not produce new events for the current head')
  assert.equal((await rounds()).length, 5)
  await autoMerge(true)
  if (approvalStillValid) await integration.reconcile()
  else await control.review(nextPr.pr, 'APPROVED', 'Reviewed again')
  await event('approved', (e) => e.generation === 2 && e.sha === a.sha)
  await event('merged')
  await until(async () => await control.branchGone(nextBranch), 'merged branch cleanup')
  assert.equal((await db.query('SELECT state FROM issues WHERE id=$1', [issue])).rows[0].state, 'completed')
  await integration.reconcile()
  assert.equal(timeline.filter((e) => e.type === 'merged').length, 1)
  const board = await app.inject({
    method: 'GET',
    url: '/v1/projects/' + project + '/board',
    headers: { authorization: deviceAuth('reviewer') }
  })
  assert.equal(board.json().issues.find((i: any) => i.id === issue).state, 'completed')
  assert.equal(board.json().deliveries.at(-1).state, 'merged')
  assert.equal(
    (
      await db.query(
        "SELECT * FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='thread.closed' AND payload->>'expected_ticket_id'=$2",
        [issue, nextTicket]
      )
    ).rowCount,
    1
  )
  const artifact = {
    gitea: await control.version(),
    issue,
    pr: nextPr.pr,
    retiredPr: pr.pr,
    upgradedPr: upstream.number,
    withdrawal,
    legacyBranch: lookup.json().branch,
    legacyRetirement: { retired: oldPr.number, retainedBranchPr: incumbent.pr },
    repeatedHeadApproval: { id: originalApproval.id, reused: approvalStillValid },
    sameHeadReruns: {
      sha: a.sha,
      pendingReview: waitingForReview,
      ciFailed: failedReview,
      approvedReview,
      humanObjectionKept: true
    },
    generationHeads: (await rounds()).map((r) => r.reference.sha),
    hooks,
    worker: { interfaces: inventory.interfaces, credentialFiles: inventory.files },
    checks: [
      'encrypted bearer and refresh rotation',
      'wrong repository/scope/generation/run denied',
      'protected main rejects bot push',
      'CI failure returned to same Ticket',
      'reconciliation restored dropped comment',
      'stale signed delivery replay ignored',
      'invalid signature rejected',
      '510 migration repaired a mismatched latest delivery and preserved an existing upstream PR',
      'in-flight legacy branch retained, older PR closed before its next push',
      'new generation opened a distinct PR and rejected the retired branch',
      'A -> B -> A -> B -> A created five rounds with the upstream CI and review state',
      'duplicate webhook and reconciliation did not add rounds or timeline events'
    ],
    deliveries: board.json().deliveries.filter((d: any) => d.issue_id === issue),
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
    artifact.pr,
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
