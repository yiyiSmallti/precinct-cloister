// Run through e2e/c10/run.sh in a private compose project. All identifiers are per run.
// Current model (#36, ADR 0008): Cloister holds only a read-only Gitea PAT. The assignee's device takes the
// dispatch, the assignee starts it, pushes issue-<id> with their own Gitea token and opens the PR as themself.
import assert from 'node:assert/strict'
import { randomUUID, randomBytes, generateKeyPairSync, createHmac } from 'node:crypto'
import { writeFileSync, mkdirSync } from 'node:fs'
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
import { ciContexts, GiteaClient } from '../services/project/src/gitea-client.ts'
import { registerGitea } from '../services/project/src/gitea.ts'
import { setupGitea } from './c10/setup.ts'

const root = '/work',
  repo = 'reviewer/product',
  hookRoute = '/v1/project/gitea/webhook'
const ticket = randomUUID(),
  assignment = randomUUID()
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const flow = new Flow(new EventHub(db, process.env.DATABASE_URL!))
const key = randomBytes(32)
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
const as = (who: string, method: string, url: string, payload?: object) =>
  app.inject({ method: method as any, url, headers: { authorization: deviceAuth(who) }, payload })
async function post(path: string, payload: object, who = 'reviewer') {
  const r = await as(who, 'POST', path, payload)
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
app.addHook('onSend', async (req, reply, payload) => {
  if (!req.url.endsWith('/webhook')) return payload
  const hook = hooks.findLast((h) => h.delivery === req.headers['x-gitea-delivery'])
  if (hook) {
    hook.status = reply.statusCode
    if (reply.statusCode >= 300) hook.error = String(payload).slice(0, 200)
  }
  return payload
})
async function until(check: () => Promise<any>, label: string) {
  for (let i = 0; i < 160; i++) {
    const result = await check()
    if (result) return result
    await delay(250)
  }
  throw Error('timeout: ' + label + '; observed ' + JSON.stringify(timeline.map((e) => [e.type, e.ci])) + '; webhooks ' + JSON.stringify(hooks.slice(-8)))
}
const control = await setupGitea('http://driver:8080' + hookRoute, (id) =>
  createHmac('sha256', key).update('webhook/' + id).digest('hex')
)
try {
  for (const service of ['access', 'sync', 'orchestrator', 'bothost', 'project'])
    await migrate(db, root + '/services/' + service + '/migrations')
  await db.query("INSERT INTO users(org_user_id,display_name) VALUES ('reviewer','owner'),('worker','assignee'),('reader','nonmember')")
  for (const u of ['reviewer', 'worker', 'reader'])
    await db.query(
      "INSERT INTO devices(device_id,org_user_id,name,platform,client_version,state) VALUES ($1,$2,'C10','linux','1','approved')",
      [u + '-device', u]
    )
  // The assignee's approved device runs a bot instance, so project dispatch goes to the device (ADR 0008 决定 6).
  await db.query(
    "INSERT INTO bot_instances(instance_id,org_user_id,kind,device_id,state) VALUES ('bi_worker','worker','device','worker-device','active')"
  )
  const config = { ...control.config, key, businessKey: publicKey, orgId: 'org', publicUrl: 'http://driver:8080' }
  const integration = await registerGitea(app, {
    db,
    config,
    authenticate: (req) => device(db, req, publicKey, 'org'),
    onEvent: async (q, e) => {
      await applyGiteaEvent(q, flow, e)
      timeline.push(e)
    }
  })
  await app.listen({ host: '0.0.0.0', port: 8080 })

  // Cloister's only Gitea credential reads. Every write path is the human's, in Gitea.
  const readonly = new GiteaClient(db, config)
  await assert.rejects(readonly.request('/repos/' + repo + '/pulls', { method: 'POST', body: '{}' }), /human account/)
  const mainHead = await control.mainSha()
  const patWrite = await fetch('http://gitea:3000/api/v1/repos/' + repo + '/statuses/' + mainHead, {
    method: 'POST',
    headers: { authorization: 'token ' + control.config.readonlyPat, 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'success', context: 'manifest-json' })
  })
  assert(patWrite.status === 403 || patWrite.status === 404, 'read-only PAT wrote to Gitea: ' + patWrite.status)
  const project = (await post('/v1/projects', { name: 'C10' })).id as string
  await post('/v1/projects/' + project + '/members', { user_id: 'worker' })
  const machineWrites = {
    oauth: (await as('reviewer', 'POST', '/v1/project/gitea/oauth/start')).statusCode,
    bind: (await as('reviewer', 'POST', '/v1/projects/' + project + '/repos', { owner: 'reviewer', repo: 'product' })).statusCode,
    pulls: (await as('worker', 'POST', '/v1/projects/' + project + '/repos/reviewer/product/pulls', {})).statusCode,
    workerPush: (await app.inject({ method: 'POST', url: '/cloister/git/' + project + '/' + repo + '.git/git-receive-pack' })).statusCode
  }
  assert.deepEqual(
    { oauth: machineWrites.oauth, bind: machineWrites.bind, pulls: machineWrites.pulls },
    { oauth: 403, bind: 403, pulls: 403 }
  )
  assert(machineWrites.workerPush >= 400, 'worker receive-pack must be refused')
  // The operator binds the repository (the webhook and branch protection were set up in Gitea).
  await db.query("INSERT INTO project_repos(project_id,repo,upstream_id,reviewer) VALUES ($1,$2,$3,'reviewer')", [
    project,
    repo,
    control.upstreamId
  ])
  const read = (path: string, who: string) => as(who, 'GET', path)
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
  assert.equal(new Set(versions.map((v) => v.tag)).size, 21)
  assert(!versions.some((v) => v.tag === 'board-draft'))
  assert(versions.some((v) => v.tag === 'board-v21' && v.prerelease && v.url.endsWith('/releases/tag/board-v21')))

  // Code Issue assigned to the member -> device dispatch.
  const created = await post('/v1/projects/' + project + '/issues', {
    title: 'C10',
    body: 'Implement',
    kind: 'code',
    repo,
    assignee: 'worker'
  })
  const issue = created.id as string,
    branch = 'issue-' + issue,
    issuePath = '/v1/projects/' + project + '/issues/' + issue
  const issueRow = async () => (await db.query('SELECT * FROM issues WHERE id=$1', [issue])).rows[0]
  const outbox = async (kind: string) =>
    (await db.query("SELECT payload FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'=$2 ORDER BY seq", [issue, kind]))
      .rows.map((r) => r.payload)
  const assigned = (await outbox('issue.assigned'))[0]
  assert.equal(assigned?.primary, 'device')
  assert.equal(assigned.org_user_id, 'worker')
  assert.equal(assigned.repo, repo)
  assert.equal(
    (await db.query('SELECT count(*)::int AS n FROM project_assignment_offers WHERE issue_id=$1', [issue])).rows[0].n,
    0,
    'device dispatch has no inbox offer'
  )
  const trigger = (await issueRow()).trigger_id
  assert(trigger)
  const branchFor = (who: string) => as(who, 'GET', issuePath + '/branch')
  assert.equal((await branchFor('worker')).statusCode, 409, 'no branch before the dispatch is accepted')

  // The member's engine accepts and holds the Ticket for 开工 (ticket rows through the bot change stream).
  let seq = 0
  const change = (table: string, pk: string, val: object) => ({ table, pk, op: seq > 2 ? 'update' : 'insert', row: { value: JSON.stringify(val) } })
  const ticketValue = (extra: object) => ({ id: ticket, origin: { triggerId: trigger }, ...extra })
  const push = async (...rows: [string, string, object][]) => {
    for (const [table, pk, val] of rows) {
      seq++
      await db.query("INSERT INTO bot_changes VALUES ('worker',$1,$2)", [seq, change(table, pk, val)])
    }
    await db.query(
      "INSERT INTO bot_change_heads VALUES ('worker',$1) ON CONFLICT (org_user_id) DO UPDATE SET last_seq=excluded.last_seq",
      [seq]
    )
    await projectChanges(db, flow)
  }
  await push(
    ['thread', 'org:issue:' + issue, { key: 'org:issue:' + issue, subscriptions: [ticket] }],
    ['ticket', ticket, ticketValue({ awaitingStart: true, assignments: [{ id: assignment, state: 'pending' }] })]
  )
  assert.equal((await issueRow()).state, 'awaiting', '待确认')
  assert.equal((await branchFor('worker')).statusCode, 409, 'no branch while 待确认')
  assert.equal((await branchFor('reviewer')).statusCode, 403, 'only the assignee gets the branch')

  // Only the assignee starts; the start reaches the engine as plan.update.
  const startBy = (who: string) => as(who, 'POST', issuePath + '/start', {})
  const startDenied = { owner: (await startBy('reviewer')).statusCode, reader: (await startBy('reader')).statusCode }
  assert.equal(startDenied.owner, 403)
  assert(startDenied.reader >= 403, 'nonmember start must be refused')
  assert.deepEqual(await outbox('plan.update'), [])
  const started = await startBy('worker')
  assert.equal(started.statusCode, 200, started.body)
  const plan = (await outbox('plan.update'))[0]
  assert.deepEqual(plan.change, { kind: 'start' })
  assert.equal(plan.expected_ticket_id, ticket)
  assert.equal(plan.actor, 'worker')
  assert.equal((await branchFor('worker')).statusCode, 409, 'still 待确认 until the engine runs the Ticket')
  await push(['ticket', ticket, ticketValue({ assignments: [{ id: assignment, state: 'running' }] })])
  assert.equal((await issueRow()).state, 'running')

  // After start, the assignee alone learns where to push.
  const coordinates = await branchFor('worker')
  assert.equal(coordinates.statusCode, 200, coordinates.body)
  assert.deepEqual(coordinates.json(), {
    branch,
    base: 'main',
    repo: {
      owner: 'reviewer',
      name: 'product',
      clone_url: 'http://gitea:3000/' + repo + '.git',
      web_url: 'http://gitea:3000/' + repo
    }
  })
  for (const who of ['reviewer', 'reader']) assert.equal((await branchFor(who)).statusCode, 403, who + ' must not get the branch')
  const member = control.worker
  member.clone(coordinates.json().repo.clone_url)
  const initial = member.commit(branch, '{')
  assert.match(member.denied('main'), /protected|denied|forbidden|403/i, 'protected main rejects the member push')
  member.push(branch)
  const opened = await member.open(branch, coordinates.json().base)
  assert.equal(opened.user.login, 'worker', 'the PR is opened by the member')
  const pr = opened.number as number
  const event = (type: string, extra = (e: any) => true) =>
    until(async () => timeline.find((e) => e.issue_id === issue && e.type === type && extra(e)), type)
  await event('opened', (e) => e.pr === pr && e.sha === initial)
  const pull = async () => (await db.query('SELECT * FROM gitea_pulls WHERE issue_id=$1', [issue])).rows
  const discovered = await pull()
  assert.equal(discovered.length, 1)
  assert.equal(discovered[0].opened_by_human, true)
  assert.equal(discovered[0].base, 'main')
  assert.equal(discovered[0].branch, branch)
  assert.equal(discovered[0].pr, pr)
  const service = (method: string, url: string, payload?: object) =>
    app.inject({ method: method as any, url, headers: { authorization: 'Bearer ' + cfg.serviceToken }, payload })
  // The org bot's project.read view ci: gitea_pulls is keyed by (issue_id, generation).
  const ciView = await service('GET', '/internal/v1/project/views/ci?project=' + project)
  assert.equal(ciView.statusCode, 200, ciView.body)
  assert.deepEqual(ciView.json().items.map((p: any) => [p.issue_id, p.pr, p.base]), [[issue, pr, 'main']])
  // An engine's issue.propose from this code dispatch proposes a code sub-Issue on the same repository.
  const proposed = await service('POST', '/internal/v1/project/propose', { ticket_id: ticket, title: 'C10 sub-issue', body: 'split', proposed_by: 'bot:worker' })
  assert.equal(proposed.statusCode, 201, proposed.body)
  const sub = (await db.query('SELECT kind,repo,state,parent,proposed_by FROM issues WHERE id=$1', [proposed.json().proposalId])).rows[0]
  assert.deepEqual(sub, { kind: 'code', repo, state: 'proposed', parent: issue, proposed_by: 'bot:worker' })
  const rounds = async () =>
    (await db.query('SELECT * FROM deliveries WHERE issue_id=$1 ORDER BY round', [issue])).rows
  const firstRound = (await rounds())[0]
  assert.equal(firstRound.kind, 'code')
  assert.equal(firstRound.reference.pr, pr)
  assert.equal(firstRound.reference.sha, initial)
  await event('ci', (e) => e.ci === 'failure')
  assert.equal((await issueRow()).state, 'running', 'CI failure returns the Issue to the same Ticket')
  // The device's ready report alone cannot add a delivery; Gitea owns the PR head.
  await push([
    'ticket',
    ticket,
    ticketValue({
      assignments: [
        {
          id: assignment,
          state: 'waiting',
          report: {
            at: new Date().toISOString(),
            state: 'ready',
            deliverable: { kind: 'code', repo, branch, url: 'http://gitea:3000/' + repo + '/compare/main...' + branch }
          }
        }
      ]
    })
  ])
  assert.equal((await rounds()).length, 1)
  assert((await control.merge(pr)) >= 400, 'unapproved/failed merge')
  const fixed = member.commit(branch, '{}')
  member.push(branch)
  await event('sync', (e) => e.sha === fixed)
  await event('ci', (e) => e.sha === fixed && e.ci === 'success')
  await control.review(pr, 'REQUEST_CHANGES', 'Please add a version')
  await event('rejected', (e) => e.body.includes('version'))
  dropComment = true
  await control.comment(pr, 'Version is required')
  await until(async () => dropped, 'dropped comment webhook')
  await integration.reconcile()
  dropComment = false
  await event('comment', (e) => e.body === 'Version is required')
  const final = member.commit(branch, '{"version":1}')
  member.push(branch)
  await event('sync', (e) => e.sha === final)
  await event('ci', (e) => e.sha === final && e.ci === 'success')
  assert(replay)
  const before = timeline.length
  assert.equal((await app.inject({ method: 'POST', url: hookRoute, ...replay })).statusCode, 204)
  assert.equal(
    (await app.inject({ method: 'POST', url: hookRoute, ...replay, headers: { ...replay.headers, 'x-gitea-delivery': randomUUID() } }))
      .statusCode,
    204
  )
  assert.equal(
    (await app.inject({ method: 'POST', url: hookRoute, ...replay, headers: { ...replay.headers, 'x-gitea-signature': '0'.repeat(64) } }))
      .statusCode,
    401
  )
  assert.equal(timeline.length, before, 'replayed old-head status must have no effect')

  // Same-head CI reruns and reviews, as before.
  const headBoard = async () => {
    const response = await as('reviewer', 'GET', '/v1/projects/' + project + '/board')
    assert.equal(response.statusCode, 200)
    const board = response.json()
    const current = board.issues.find((item: any) => item.id === issue)
    const delivery = board.deliveries.findLast((item: any) => item.issue_id === issue && item.reference.sha === final)
    return {
      issue: current.state,
      delivery: delivery.state,
      ci: delivery.ci,
      load: board.load.find((entry: any) => entry.user_id === current.assignee).count
    }
  }
  const rerun = async (state: string) => {
    await control.status(final, state)
    await integration.reconcile()
    const board = await headBoard()
    assert.equal(board.ci, state)
    return board
  }
  const waitingForReview = await headBoard()
  assert.equal(waitingForReview.issue, 'review')
  assert.equal(waitingForReview.delivery, 'open')
  const failedReview = { issue: 'running', delivery: 'changes_requested', ci: 'failure', load: waitingForReview.load + 1 }
  assert.deepEqual(await rerun('failure'), failedReview)
  await rerun('pending')
  assert.deepEqual(await rerun('success'), waitingForReview, 'CI recovery returns the same head to review')
  await control.review(pr, 'REQUEST_CHANGES', 'Keep this human objection across CI reruns')
  await integration.reconcile()
  assert.deepEqual(await rerun('failure'), failedReview)
  assert.deepEqual(await rerun('success'), { ...failedReview, ci: 'success' }, 'green CI preserves human objections')

  // Retargeting the PR to another base: it is no longer this Issue's delivery.
  await control.branch('release')
  // A PR's required CI is its base branch's protection, not main's.
  await control.protect('release', ['release-ci'])
  assert.deepEqual(await ciContexts(readonly, repo, 'release'), ['release-ci'])
  assert.deepEqual(await ciContexts(readonly, repo), ['manifest-json'])
  const retargeted = await member.retarget(pr, 'release')
  assert.equal(retargeted.base.ref, 'release')
  await assert.rejects(integration.reconcile(), 'a retargeted PR fails the identity check')
  const frozen = { board: await headBoard(), events: timeline.length, rounds: (await rounds()).length }
  await control.review(pr, 'APPROVED', 'Approved against release')
  await until(async () => hooks.some((h) => h.event === 'pull_request_review_approved' && h.status), 'approval webhook answered')
  assert.equal(hooks.findLast((h) => h.event === 'pull_request_review_approved').status, 409)
  await assert.rejects(integration.reconcile())
  assert.deepEqual(
    { board: await headBoard(), events: timeline.length, rounds: (await rounds()).length },
    frozen,
    'approval on a retargeted PR is not counted'
  )
  assert.equal((await pull())[0].terminal, null)
  const restored = await member.retarget(pr, 'main')
  assert.equal(restored.base.ref, 'main')
  await integration.reconcile()
  if (!timeline.some((e) => e.issue_id === issue && e.type === 'approved' && e.sha === final))
    await control.review(pr, 'APPROVED', 'Reviewed head on main')
  await event('approved', (e) => e.sha === final)
  const approvedReview = { ...waitingForReview, delivery: 'approved' }
  assert.deepEqual(await headBoard(), approvedReview, 'approval clears the last outstanding objection')
  assert.deepEqual(await rerun('failure'), failedReview)
  assert.deepEqual(await rerun('success'), approvedReview, 'an existing approval survives a CI rerun')
  const restoredEvents = timeline.length
  await integration.reconcile()
  assert.equal(timeline.length, restoredEvents, 'an unchanged review state produces no duplicate events')

  // The owner merges in Gitea; that completes the Issue.
  const mainBefore = await control.mainSha()
  await until(async () => (await control.pull(pr)).mergeable, 'PR mergeability')
  assert.equal(await control.merge(pr), 200)
  await event('merged')
  assert.notEqual(await control.mainSha(), mainBefore)
  assert.equal((await issueRow()).state, 'completed')
  await integration.reconcile()
  assert.equal(timeline.filter((e) => e.type === 'merged').length, 1)
  const board = (await as('reviewer', 'GET', '/v1/projects/' + project + '/board')).json()
  assert.equal(board.issues.find((i: any) => i.id === issue).state, 'completed')
  assert.equal(board.deliveries.at(-1).state, 'merged')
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
    pr,
    branch: coordinates.json(),
    pull: (await pull()).map(({ opened_by_human, base, branch, pr, terminal }) => ({ opened_by_human, base, branch, pr, terminal })),
    machineWrites,
    startDenied,
    plan: plan.change,
    retarget: { base: retargeted.base.ref, approvalWebhook: 409, restored: restored.base.ref },
    sameHeadReruns: { sha: final, pendingReview: waitingForReview, ciFailed: failedReview, approvedReview, humanObjectionKept: true },
    heads: (await rounds()).map((r) => r.reference.sha),
    hooks,
    checks: [
      'Cloister holds a read-only PAT; Gitea writes and worker receive-pack refused',
      'code Issue dispatched to the assignee device without an inbox offer',
      'awaitingStart ticket put the Issue in 待确认; only the assignee started it (plan.update)',
      'branch endpoint answered only the assignee and only after start',
      'protected main rejects the member push',
      'member pushed issue-<id> with their own token and opened the PR as themself',
      'webhook discovered the human PR (opened_by_human) and recorded a delivery',
      'CI failure returned to same Ticket',
      'device ready report did not add a delivery',
      'reconciliation restored dropped comment',
      'stale signed delivery replay ignored',
      'invalid signature rejected',
      'PR retargeted to another base not counted; counted again on the default branch',
      'owner merge in Gitea completed the Issue'
    ],
    deliveries: board.deliveries.filter((d: any) => d.issue_id === issue),
    timeline: (await db.query('SELECT event,state,actor,detail FROM issue_events WHERE issue_id=$1 ORDER BY id', [issue])).rows
  }
  for (const secret of control.secrets) assert(!JSON.stringify(artifact).includes(secret))
  mkdirSync('/report', { recursive: true })
  writeFileSync('/report/c10.json', JSON.stringify(artifact, null, 2) + '\n')
  console.log('C10 PASS', artifact.gitea, 'PR', artifact.pr, 'webhooks', hooks.length, 'events', artifact.timeline.length)
} finally {
  await app.close()
  await db.end()
  await control.close()
}
