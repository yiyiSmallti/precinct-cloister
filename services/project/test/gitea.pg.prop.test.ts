// Postgres-backed property tests for the project service's Gitea integration (gitea.ts webhook and discovery,
// gitea-sync.ts snapshot, code-deliveries.ts applyGiteaEvent), wired the way main.ts wires it: the project's own
// buildApp, registerGitea on it, and applyGiteaEvent with the real Flow as its callback. Gitea is an in-test HTTP stub
// server holding the repository, its PRs, reviews and commit statuses; webhooks are signed with the integration key
// as Gitea would sign them. Throwaway database from the services' own migrations; skipped without DATABASE_URL
// (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B130 a PR a member opened was discovered with its head already filled in, so its first sync saw no change: no
//        `opened`, no delivery recorded for it
//   B111 a delivery round was keyed by PR and commit, so a branch head that came back to an earlier commit
//        (A → B → A) recorded no round; and on reassignment the previous generation's PR was never retired
//   B115 withdrawing a code Issue did not persist the withdrawal: its PR record stayed live and nothing marked the
//        Issue as waiting on the upstream PR; the closure Gitea later reports must retire it (and surface a merge)
//   B116 a CI rerun that turned the same commit green left the board in rework: it must go back to review with the
//        state the current reviews give
import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop', REPO = 'acme/app', REPO_ID = 4242, BOT = 'cloister-bot'
const KEY = randomBytes(32)
let t: TestDb, app: any, gitea: Server, reconcile: () => Promise<void>
const org = orgSigner()
const events: any[] = []

// ---------- the Gitea stand-in ----------
interface Pr { number: number; state: 'open' | 'closed'; merged: boolean; head: { ref: string; sha: string; repo: { id: number } }; base: { ref: string; repo: { id: number; default_branch: string } }; user: { login: string }; body: string }
const G = {
  pulls: new Map<number, Pr>(),
  reviews: new Map<number, any[]>(),
  statuses: new Map<string, any[]>(),
  contexts: [] as string[],
  nextPr: 1, nextId: 1
}
const configOverride: { reviewAuthors?: Map<number, {member: string; login: string}> } = {}
function giteaServer() {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const p = url.pathname.replace(/^\/api\/v1/, '')
    const send = (body: unknown, code = 200) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)) }
    // Listings are one page (no Link: rel="next"); a later page is empty.
    const list = (rows: unknown[]) => send(Number(url.searchParams.get('page') ?? 1) > 1 ? [] : rows)
    let m
    if (p === '/repos/owner/demo' && req.method === 'GET') return send({
      id: 4243, owner: { id: 123, login: 'owner' }, full_name: 'owner/demo', private: true,
      archived: false, mirror: false, permissions: { pull: true }
    })
    if (p === '/user') return send({ login: BOT, is_admin: false, id: 7 })
    if (p === `/repos/${REPO}`) return send({ id: REPO_ID, full_name: REPO, default_branch: 'main' })
    if ((m = new RegExp(`^/repos/${REPO}/branches/(.+)$`).exec(p)))
      return send(G.contexts.length ? { name: decodeURIComponent(m[1]), protected: true, enable_status_check: true, status_check_contexts: G.contexts } : { name: m[1], protected: false })
    if (p === `/repos/${REPO}/pulls`) return list([...G.pulls.values()])
    if ((m = new RegExp(`^/repos/${REPO}/pulls/(\\d+)$`).exec(p))) { const pr = G.pulls.get(Number(m[1])); return pr ? send(pr) : send({ message: 'not found' }, 404) }
    if ((m = new RegExp(`^/repos/${REPO}/pulls/(\\d+)/reviews$`).exec(p))) return list(G.reviews.get(Number(m[1])) ?? [])
    if ((m = new RegExp(`^/repos/${REPO}/issues/(\\d+)/comments$`).exec(p))) return list([])
    if ((m = new RegExp(`^/repos/${REPO}/commits/([0-9a-f]{40})/statuses$`).exec(p))) return list(G.statuses.get(m[1]) ?? [])
    return send({ message: `stub has no ${p}` }, 404)
  })
}
const sha = () => randomBytes(20).toString('hex')

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  const { orgTokenPublicKey } = await import('../../access/src/crypto.ts')
  const { buildApp } = await import('../src/app.ts')
  const { Flow } = await import('../src/flow.ts')
  const { device } = await import('../src/access.ts')
  const { applyGiteaEvent } = await import('../src/code-deliveries.ts')
  const { registerGitea } = await import('../src/gitea.ts')
  await ensureEdition(t.db)
  gitea = giteaServer()
  await new Promise<void>(r => gitea.listen(0, '127.0.0.1', r))
  const flow = new Flow(new EventHub(t.db, t.url))
  const cfg = { orgId: ORG, tokenKeyPem: org.publicPem, serviceToken: 'svc', bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1',
    orchestratorUrl: 'http://127.0.0.1:1', cloudDispatchEnabled: false, accessPublicUrl: '' }
  app = buildApp(t.db, cfg as any, flow)
  const key = orgTokenPublicKey(org.publicPem)
  ;({ reconcile } = await registerGitea(app, {
    db: t.db,
    config: { get reviewAuthors() { return configOverride.reviewAuthors }, url: `http://127.0.0.1:${(gitea.address() as AddressInfo).port}`, publicUrl: 'http://project.test', browserUrl:'https://git.test/gitea', bot: BOT, readonlyPat: 'readonly-pat-for-tests-0123456789',
      key: KEY, businessKey: generateKeyPairSync('ed25519').publicKey, orgId: ORG, logins: {} },
    authenticate: req => device(t.db, req, key, ORG, false),
    onEvent: async (c, e) => { events.push(e); await applyGiteaEvent(c, flow, e) }
  }))
  await app.ready()
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('owner', 'owner'), ('dev', 'dev')")
  for (const u of ['owner', 'dev']) await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [`d_${u}`, u])
  await t.db.query("INSERT INTO projects(id, name, owner_id) VALUES ('p1', 'p1', 'owner')")
  await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ('p1', 'owner', 'owner'), ('p1', 'dev', 'member')")
  await t.db.query('INSERT INTO project_repos(project_id, repo, upstream_id) VALUES ($1, $2, $3)', ['p1', REPO, REPO_ID])
})
after(async () => { if (skipWithoutPg) return; await app?.close(); gitea?.close(); await t?.drop() })

// ---------- helpers ----------
async function issue(state = 'running') {
  const id = randomUUID()
  await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, repo, state, generation, ticket_id, trigger_id)
    VALUES ($1, 'p1', 'owner', 'dev', 't', 'b', 'code', true, $2, $3, 1, $4, $5)`, [id, REPO, state, `tkt_${id}`, `trg_${id}`])
  return id
}
const branchOf = (id: string, gen: number) => gen === 1 ? `issue-${id}` : `issue-${id}-g${gen}`
let deliveryNo = 0
async function hook(event: string, payload: any) {
  const raw = Buffer.from(JSON.stringify({ ...payload, repository: { id: REPO_ID, full_name: REPO } }))
  const sig = createHmac('sha256', createHmac('sha256', KEY).update('webhook/' + REPO_ID).digest('hex')).update(raw).digest('hex')
  const r = await app.inject({ method: 'POST', url: '/v1/project/gitea/webhook', payload: raw,
    headers: { 'content-type': 'application/json', 'x-gitea-signature': sig, 'x-gitea-delivery': `dl-${++deliveryNo}`, 'x-gitea-event-type': event } })
  assert.equal(r.statusCode, 204, r.body)
}
/** A member opens a PR from the issue's branch (as they do: Cloister holds no write credential) and Gitea says so. */
async function openPr(id: string, gen = 1, head = sha(), notify = true) {
  const pr: Pr = { number: G.nextPr++, state: 'open', merged: false, head: { ref: branchOf(id, gen), sha: head, repo: { id: REPO_ID } },
    base: { ref: 'main', repo: { id: REPO_ID, default_branch: 'main' } }, user: { login: 'dev' }, body: 'please review' }
  G.pulls.set(pr.number, pr)
  if (notify) await hook('pull_request', { action: 'opened', number: pr.number, pull_request: pr })
  return pr
}
async function push(pr: Pr, head: string) {
  pr.head.sha = head
  await hook('pull_request_sync', { action: 'synchronized', number: pr.number, pull_request: pr })
}
const rounds = async (id: string) => (await t.db.query('SELECT round, generation, reference, state FROM deliveries WHERE issue_id = $1 ORDER BY round', [id])).rows
const issueRow = async (id: string) => (await t.db.query('SELECT state, anomaly, generation FROM issues WHERE id = $1', [id])).rows[0]
const pulls = async (id: string) => (await t.db.query('SELECT generation, terminal, sha, pr FROM gitea_pulls WHERE issue_id = $1 ORDER BY generation', [id])).rows
const ofIssue = (id: string, type?: string) => events.filter(e => e.issue_id === id && (!type || e.type === type))

// ---------- properties ----------
test('a PR a member opens is discovered and its first sync announces it (opened, once) and records its delivery (B130)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), async resyncs => {
    const id = await issue()
    const pr = await openPr(id)
    // Gitea repeats itself (a status, a reopened view, the periodic reconcile) without the head moving.
    for (let i = 0; i < resyncs; i++) { if (i % 2) await reconcile(); else await hook('status', { sha: pr.head.sha, state: 'pending' }) }
    assert.deepEqual(ofIssue(id, 'opened').map(e => [e.pr, e.sha]), [[pr.number, pr.head.sha]], 'announced as opened exactly once, with its head')
    assert.equal(ofIssue(id, 'sync').length, 0)
    const d = await rounds(id)
    assert.deepEqual(d.map(r => [r.round, r.reference.sha, r.reference.pr]), [[1, pr.head.sha, pr.number]], 'one delivery for that head')
  }), { numRuns: 15 })
})

test('every change of the PR head records a new delivery round, also when the head returns to an earlier commit (B111)', { skip: skipWithoutPg }, async () => {
  // heads[k]: which of a few commits the branch points at after push k.
  await fc.assert(fc.asyncProperty(fc.array(fc.nat(2), { minLength: 1, maxLength: 6 }), async heads => {
    const commits = [sha(), sha(), sha()]
    const id = await issue()
    const pr = await openPr(id, 1, commits[0])
    let at = 0, changes = 1
    for (const h of heads) { if (h !== at) changes++; at = h; await push(pr, commits[h]) }
    const d = await rounds(id)
    assert.equal(d.length, changes, `heads 0,${heads.join(',')}: ${changes} head(s) seen, rounds ${d.map(r => commits.indexOf(r.reference.sha)).join(',')}`)
    assert.equal(d.at(-1).reference.sha, commits[at], 'the latest round is the current head')
  }), { numRuns: 25 })
})

test('on reassignment the previous generation\'s PR is retired once Gitea shows it is no longer open, and none of it reaches the new generation (B111)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('open', 'closed', 'merged'), fc.boolean(), async (upstream, pushAfter) => {
    const id = await issue()
    const old = await openPr(id)
    // The Issue is reassigned: a new generation and ticket (the board's reassignment moves both).
    await t.db.query("UPDATE issues SET generation = 2, ticket_id = $2, state = 'running' WHERE id = $1", [id, `tkt2_${id}`])
    if (upstream !== 'open') { old.state = 'closed'; old.merged = upstream === 'merged' }
    if (pushAfter) old.head.sha = sha()
    await reconcile().catch(() => {})
    const row = (await pulls(id)).find(p => p.generation === 1)
    assert.equal(row.terminal, upstream === 'open' ? null : 'superseded', `old PR ${upstream}: ${row.terminal}`)
    assert.ok((await rounds(id)).every(r => r.generation === 1), 'nothing of the old PR became a delivery of generation 2')
  }), { numRuns: 20 })
})

test('withdrawing a code Issue persists: its PR waits for Gitea to close it, then retires (a merge that won the race is shown) (B115)', { skip: skipWithoutPg }, async () => {
  // After withdrawal, Gitea reports the PR still open a few times, then closed or merged (or nothing more).
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 2 }), fc.constantFrom('closed', 'merged', 'still open'), async (stillOpen, end) => {
    const id = await issue()
    const pr = await openPr(id)
    const now = Math.floor(Date.now() / 1000)
    const tok = org.signer.sign({ iss: 'cloister', sub: 'owner', org_id: ORG, device_id: 'd_owner', policy_version: 1, iat: now, exp: now + 600, jti: randomUUID() })
    const r = await app.inject({ method: 'POST', url: `/v1/projects/p1/issues/${id}/close`, headers: { authorization: `Bearer ${tok}` }, payload: { reason: 'not needed' } })
    assert.ok([200, 202].includes(r.statusCode), r.body)
    assert.equal(r.statusCode, 202, 'the withdrawal waits on the upstream PR')
    for (let i = 0; i < stillOpen; i++) {
      await reconcile().catch(() => {})
      assert.deepEqual([(await issueRow(id)).anomaly, (await pulls(id))[0].terminal], ['gitea_retirement_pending', null], 'still waiting on Gitea')
    }
    if (end !== 'still open') { pr.state = 'closed'; pr.merged = end === 'merged' }
    await reconcile().catch(() => {})
    const i = await issueRow(id), p = (await pulls(id))[0]
    assert.equal(i.state, 'closed')
    if (end === 'still open') assert.deepEqual([i.anomaly, p.terminal], ['gitea_retirement_pending', null])
    else assert.deepEqual([i.anomaly, p.terminal], end === 'merged' ? ['gitea_withdrawn_pr_merged', 'withdrawn_merged'] : [null, 'withdrawn'])
  }), { numRuns: 20 })
})

test('when CI on the same commit turns green again, the board returns to review with the state the current reviews give (B116)', { skip: skipWithoutPg }, async () => {
  // runs: the CI results reported for the same head, in order; approved: a member approved that head.
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('failure', 'success', 'pending'), { minLength: 1, maxLength: 5 }), fc.boolean(), async (runs, approved) => {
    G.contexts = ['ci/build']
    try {
      const id = await issue()
      const pr = await openPr(id)
      if (approved) G.reviews.set(pr.number, [{ id: G.nextId++, state: 'APPROVED', official: true, commit_id: pr.head.sha, user: { login: 'owner', id: 50 }, body: 'lgtm' }])
      for (const ci of runs) {
        G.statuses.set(pr.head.sha, [...(G.statuses.get(pr.head.sha) ?? []), { id: G.nextId++, context: 'ci/build', status: ci }])
        await hook('status', { sha: pr.head.sha, state: ci })
      }
      const last = runs.at(-1)
      const i = await issueRow(id), d = (await rounds(id)).at(-1)
      if (last === 'success') {
        assert.equal(i.state, 'review', `after CI ${runs.join(' → ')} the issue is in review`)
        assert.equal(d.state, approved ? 'approved' : 'open', 'its delivery shows the current reviews')
      } else if (last === 'failure') assert.equal(i.state, 'running', 'a failing head goes back to rework')
    } finally { G.contexts = [] }
  }), { numRuns: 25 })
})

test('a base branch without required checks shows what every reported check says; with required checks only those count', { skip: skipWithoutPg }, async () => {
  // Ways this goes wrong: CI finished but the board says pending for ever (no required checks); a check
  // still running is read as success; a re-run that passed is shadowed by its older failure; no check at
  // all reads as success; with required checks, a failing optional check sends the work back.
  const report = fc.record({ context: fc.constantFrom('ci/build', 'ci/lint'), status: fc.constantFrom('success', 'failure', 'error', 'pending') })
  await fc.assert(fc.asyncProperty(fc.array(report, { maxLength: 6 }), fc.boolean(), async (runs, protectedBase) => {
    G.contexts = protectedBase ? ['ci/build'] : []
    try {
      const id = await issue()
      const pr = await openPr(id)
      for (const r of runs) {
        G.statuses.set(pr.head.sha, [...(G.statuses.get(pr.head.sha) ?? []), { id: G.nextId++, ...r }])
        await hook('status', { sha: pr.head.sha, state: r.status })
      }
      const latest = new Map<string, string>()
      for (const r of runs) latest.set(r.context, r.status)
      const counted = [...latest].filter(([context]) => !protectedBase || context === 'ci/build').map(([, status]) => status)
      const want = counted.some(s => s === 'failure' || s === 'error') ? 'failure'
        : counted.length && counted.every(s => s === 'success') ? 'success' : 'pending'
      const got = (await t.db.query('SELECT ci FROM gitea_pulls WHERE issue_id = $1', [id])).rows[0].ci
      assert.equal(got ?? 'pending', want, `${protectedBase ? 'required ci/build' : 'no required checks'}: ${runs.map(r => r.context + '=' + r.status).join(', ')}`)
      const state = (await issueRow(id)).state
      if (want === 'success') assert.equal(state, 'review', 'a passing head is in review')
      if (want === 'failure') assert.equal(state, 'running', 'a failing head goes back to rework')
    } finally { G.contexts = []; G.statuses.clear() }
  }), { numRuns: 40 })
})

test('only the mapped repository owner and project owner can link a readable private repo', { skip: skipWithoutPg }, async () => {
  const link = (user: string, owner = 'owner', setup = false) => {
    const now = Math.floor(Date.now()/1000)
    const tok = org.signer.sign({ iss: 'cloister', sub: user, org_id: ORG, device_id: 'd_'+user, policy_version: 1, iat: now, exp: now + 600, jti: randomUUID() })
    if (setup) return app.inject({method:'GET',url:'/v1/projects/p1/repo-setup',headers:{authorization:'Bearer '+tok}})
    return app.inject({method:'POST', url:'/v1/projects/p1/repos', headers:{authorization:'Bearer '+tok}, payload:{owner,repo:'demo'}})
  }
  try {
    assert.equal((await link('owner')).statusCode,403)
    await t.db.query("INSERT INTO forge_member_mappings(forge_uid, org_user_id, gitea_login) VALUES ('123','owner','dynamic')")
    try {
      assert.deepEqual((await link('owner','owner',true)).json().owner, {id:123, login:'dynamic'})
      assert.equal((await link('owner')).statusCode,403)
    } finally { await t.db.query("DELETE FROM forge_member_mappings WHERE org_user_id='owner'") }
    configOverride.reviewAuthors = new Map([[999,{member:'owner',login:'owner'}]])
    assert.equal((await link('owner')).statusCode,403)
    configOverride.reviewAuthors = new Map([[123,{member:'owner',login:'owner'}]])
    assert.equal((await link('dev','dev',true)).statusCode,403)
    assert.deepEqual((await link('owner','owner',true)).json(),{
      base_url:'https://git.test/gitea',owner:{id:123,login:'owner'},reader:{id:7,login:BOT}
    })
    assert.equal((await link('dev')).statusCode,403)
    assert.equal((await link('owner','dev')).statusCode,403)
    assert.equal((await link('owner')).statusCode,200)
    assert.equal((await link('owner')).statusCode,409)
    assert.equal((await t.db.query('SELECT repo FROM project_repos WHERE upstream_id=4243')).rows[0].repo,'owner/demo')
  } finally { delete configOverride.reviewAuthors }
})

test('recover a blocked member PR without a webhook, once, only for the bound generation and repo', { skip: skipWithoutPg }, async () => {
  const id = await issue('blocked')
  const pr = await openPr(id, 1, sha(), false)
  pr.head.repo.id++
  await reconcile()
  pr.head.repo.id = REPO_ID
  pr.base.ref = 'other'
  await reconcile()
  pr.base.ref = 'main'
  pr.head.ref = branchOf(id, 2)
  await reconcile()
  assert.deepEqual(await pulls(id), [])
  pr.head.ref = branchOf(id, 1)
  await Promise.all([reconcile(), reconcile()])
  await hook('pull_request', { action: 'opened', number: pr.number, pull_request: pr })
  assert.equal(ofIssue(id, 'opened').length, 1)
  assert.deepEqual((await rounds(id)).map(d => [d.reference.pr,d.reference.sha]), [[pr.number,pr.head.sha]])
})
