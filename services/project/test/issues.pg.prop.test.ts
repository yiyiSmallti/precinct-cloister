// Postgres-backed property tests for the project service's Issue lifecycle and delivery rounds (app.ts routes through
// the project's own buildApp and fastify inject, deliveries.ts nextRound), on a throwaway database built from the
// services' own migrations; skipped without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B108 a file Issue's next delivery round counted only recorded deliveries, so after a reassignment the new
//        generation took a round an earlier dispatch had already reserved (its checkpoint or its revision proposal)
//   B133 (1) the CI board view paged gitea_pulls by an `id` it does not have (it is keyed by issue and generation);
//        (2) a sub-Issue an engine proposed lost the dispatch's repository, and its confirmer did not become its
//        creator; (3) confirming or reassigning an Issue whose blockers were unfinished offered it anyway
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop', REPO = 'acme/app', SVC = 'svc-token-for-tests'
let t: TestDb, app: any
const org = orgSigner()

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  const { buildApp } = await import('../src/app.ts')
  const { Flow } = await import('../src/flow.ts')
  await ensureEdition(t.db)
  const cfg = { orgId: ORG, tokenKeyPem: org.publicPem, serviceToken: SVC, bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1',
    orchestratorUrl: 'http://127.0.0.1:1', cloudDispatchEnabled: false, accessPublicUrl: '', webBoardUrl: 'https://board.example.test' }
  app = buildApp(t.db, cfg as any, new Flow(new EventHub(t.db, t.url)))
  await app.ready()
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('owner', 'owner'), ('dev', 'dev'), ('qa', 'qa')")
  for (const u of ['owner', 'dev', 'qa']) await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [`d_${u}`, u])
  for (const p of ['p1', 'p2']) {
    await t.db.query("INSERT INTO projects(id, name, owner_id) VALUES ($1, $1, 'owner')", [p])
    await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ($1, 'owner', 'owner'), ($1, 'dev', 'member'), ($1, 'qa', 'member')", [p])
    await t.db.query('INSERT INTO project_repos(project_id, repo, upstream_id) VALUES ($1, $2, $3)', [p, REPO, p === 'p1' ? 1 : 2])
  }
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop() })

function as(user: string) {
  const now = Math.floor(Date.now() / 1000)
  return `Bearer ${org.signer.sign({ iss: 'cloister', sub: user, org_id: ORG, device_id: `d_${user}`, policy_version: 1, iat: now, exp: now + 600, jti: randomUUID() })}`
}
async function issue(o: { kind?: string; state?: string; project?: string; ticket?: boolean; blockedBy?: string[] } = {}) {
  const id = randomUUID(), kind = o.kind ?? 'code'
  await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, repo, state, generation, ticket_id, trigger_id, blocked_by)
    VALUES ($1, $2, 'owner', 'dev', 't', 'b', $3, true, $4, $5, 1, $6, $7, $8)`,
  [id, o.project ?? 'p1', kind, kind === 'code' ? REPO : null, o.state ?? 'running', o.ticket ? `tkt_${id}` : null, o.ticket ? `trg_${id}` : null, JSON.stringify(o.blockedBy ?? [])])
  return id
}
const row = async (id: string) => (await t.db.query('SELECT * FROM issues WHERE id = $1', [id])).rows[0]
const offers = async (id: string) => (await t.db.query('SELECT generation, assignee FROM project_assignment_offers WHERE issue_id = $1', [id])).rows

// ---------- B108 ----------
// What a dispatch's round reservation left behind when the Issue was reassigned: its checkpoint, its revision
// proposal (in either order), both, a delivery, or nothing.
const kept = fc.constantFrom('checkpoint', 'proposal', 'checkpoint+proposal', 'proposal+checkpoint', 'delivery', 'nothing')

test('a file Issue\'s next round never takes a round an earlier dispatch reserved, and the checkpoint and proposal of one round agree (B108)', { skip: skipWithoutPg }, async () => {
  const { nextRound } = await import('../src/deliveries.ts')
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ delivered: fc.nat(2), last: kept }), { minLength: 1, maxLength: 4 }), async gens => {
    const id = await issue({ kind: 'file' })
    const taken = new Set<number>()
    let n = 0
    const ckpt = (g: number, r: number) => t.db.query("INSERT INTO project_checkpoints(issue_id, generation, round, assignment_id, report_key, paths) VALUES ($1, $2, $3, $4, $5, '[]')", [id, g, r, `asg_${g}`, `rk_${g}_${r}`])
    const prop = (g: number, r: number) => t.db.query(`INSERT INTO project_revision_proposals(proposal_id, project_id, workspace_id, issue_id, task_id, assignment_id, run, round, generation, ticket_id, org_user_id, parent, entries)
      VALUES ($1, 'p1', 'p1', $2, $3, $4, 1, $5, $6, $7, 'dev', 0, '[]')`, [`pp_${id}_${++n}`, id, `task_${g}_${r}`, `asg_${g}`, r, g, `tkt_${g}`])
    const deliver = (g: number, r: number) => t.db.query("INSERT INTO deliveries(id, issue_id, generation, round, kind, reference, state, report_key) VALUES ($1, $2, $3, $4, 'file', '{}', 'open', $5)", [`dl_${id}_${++n}`, id, g, r, `rk_${g}_${r}`])
    for (const [k, { delivered, last }] of gens.entries()) {
      const g = k + 1
      await t.db.query('UPDATE issues SET generation = $2 WHERE id = $1', [id, g])
      const next = async () => nextRound(t.db as any, await row(id))
      for (let d = 0; d <= delivered; d++) {
        const r = await next()
        assert.ok(!taken.has(r), `generation ${g} took round ${r}, already reserved (${[...taken]})`)
        assert.equal(r, Math.max(0, ...taken) + 1, 'the next round is the one after every reservation')
        const what = d < delivered ? 'delivery' : last
        if (what === 'delivery') await deliver(g, r)
        for (const [i, part] of what.split('+').entries()) {
          if (part !== 'checkpoint' && part !== 'proposal') continue
          // The second of the pair allocates again: it must land on the same round as the first.
          if (i > 0) assert.equal(await next(), r, `${part} after its pair names the same round`)
          await (part === 'checkpoint' ? ckpt(g, r) : prop(g, r))
        }
        if (what !== 'nothing') taken.add(r)
      }
    }
  }), { numRuns: 40 })
})

// ---------- B133 ----------
test('the CI board view pages through every PR record exactly once, by issue and generation (B133)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ gens: fc.integer({ min: 1, max: 3 }), p2: fc.boolean() }), { minLength: 0, maxLength: 5 }), fc.integer({ min: 1, max: 4 }), fc.boolean(),
    async (issues, limit, filter) => {
      await t.db.query('DELETE FROM gitea_pulls')
      const all: string[] = []
      let pr = 0
      for (const x of issues) {
        const project = x.p2 ? 'p2' : 'p1'
        const id = await issue({ project })
        for (let g = 1; g <= x.gens; g++) {
          await t.db.query("INSERT INTO gitea_pulls(issue_id, generation, ticket_id, project_id, repo, branch, pr) VALUES ($1, $2, $3, $4, $5, $6, $7)", [id, g, `tkt_${g}`, project, REPO, `issue-${id}-g${g}`, ++pr])
          if (!filter || project === 'p1') all.push(`${id}:${g}`)
        }
      }
      const seen: string[] = []
      let cursor: string | undefined
      for (let pages = 0; ; pages++) {
        assert.ok(pages <= all.length + 1, 'paging ends')
        const qs = new URLSearchParams({ limit: String(limit), ...(filter ? { project: 'p1' } : {}), ...(cursor ? { cursor } : {}) })
        const r = await app.inject({ method: 'GET', url: `/internal/v1/project/views/ci?${qs}`, headers: { authorization: `Bearer ${SVC}` } })
        assert.equal(r.statusCode, 200, r.body)
        const body = r.json()
        seen.push(...body.items.map((i: any) => `${i.issue_id}:${i.generation}`))
        if (!body.cursor) break
        cursor = body.cursor
      }
      assert.deepEqual([...seen].sort(), [...all].sort(), 'every record once')
      assert.equal(new Set(seen).size, seen.length)
    }), { numRuns: 30 })
})

test('a sub-Issue an engine proposes keeps the dispatch\'s repository, and the authorized confirmer becomes its creator (B133)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('code', 'file'), fc.constantFrom('owner', 'dev', 'qa'), async (kind, confirmer) => {
    const parent = await issue({ kind, ticket: true })
    const r = await app.inject({ method: 'POST', url: '/internal/v1/project/propose', headers: { authorization: `Bearer ${SVC}` },
      payload: { ticket_id: `tkt_${parent}`, title: 'split this', body: 'part two', proposed_by: 'engine:dev' } })
    assert.equal(r.statusCode, 201, r.body)
    const child = r.json().proposalId
    assert.equal((await row(child)).repo, kind === 'code' ? REPO : null, 'the sub-Issue delivers into the same repository')
    const confirm = (user: string) => app.inject({ method: 'POST', url: `/v1/projects/p1/issues/${child}/confirm`, headers: { authorization: as(user) }, payload: {} })
    if (confirmer !== 'owner') {
      assert.equal((await confirm(confirmer)).statusCode, 403)
      assert.equal((await row(child)).state, 'proposed')
      assert.deepEqual(await offers(child), [])
    }
    const c = await confirm('owner')
    assert.ok(c.statusCode < 300, c.body)
    const after = await row(child)
    assert.equal(after.creator, 'owner', 'the confirming member owns it')
    assert.equal(after.proposed_by, 'engine:dev', 'who proposed it is kept')
  }), { numRuns: 12 })
})

test('confirming or reassigning an Issue whose blockers are unfinished keeps it blocked and offers it to no one (B133)', { skip: skipWithoutPg }, async () => {
  const settled = fc.constantFrom('completed', 'running', 'pending', 'blocked', 'review')
  await fc.assert(fc.asyncProperty(fc.array(settled, { minLength: 1, maxLength: 3 }), fc.constantFrom('confirm', 'assign'), async (states, action) => {
    const blockers = []
    for (const s of states) blockers.push(await issue({ state: s }))
    const open = blockers.filter((_, k) => states[k] !== 'completed')
    const id = await issue({ state: action === 'confirm' ? 'proposed' : 'blocked', blockedBy: blockers })
    const r = await app.inject({ method: 'POST', url: `/v1/projects/p1/issues/${id}/${action}`, headers: { authorization: as('owner') }, payload: action === 'assign' ? { assignee: 'qa' } : {} })
    assert.ok(r.statusCode < 300, r.body)
    const i = await row(id)
    assert.equal(i.state, open.length ? 'blocked' : 'pending', `blockers ${JSON.stringify(states)}`)
    assert.equal((await offers(id)).length, open.length ? 0 : 1, 'offered only once nothing blocks it')
  }), { numRuns: 30 })
})

test('database preserves Index proposal ownership even with legacy confirm SQL', { skip: skipWithoutPg }, async () => {
  const id = await issue({ state: 'proposed' })
  await t.db.query("UPDATE issues SET index_origin=true, proposed_by='bot:owner' WHERE id=$1", [id])
  await assert.rejects(t.db.query("UPDATE issues SET creator='qa' WHERE id=$1", [id]),
    (err: any) => err.code === '23514' && err.constraint === 'issues_index_origin_creator')
  await t.db.query("UPDATE issues SET creator='owner' WHERE id=$1", [id])
  assert.equal((await row(id)).creator, 'owner')
  const legacy = await issue({ state: 'proposed' })
  await t.db.query("UPDATE issues SET creator='qa' WHERE id=$1", [legacy])
  assert.equal((await row(legacy)).creator, 'qa')
})

test('Index drafts a standalone Issue exactly once, only its author can dispatch it, and ordinary assignment checks still apply', { skip: skipWithoutPg }, async () => {
  const draft = { trigger_id: 'index-' + randomUUID(), project: 'p1', title: 'Propose a health endpoint', body: 'Return HTTP 200.', assignee: 'dev' }
  const send = (payload: any, who = 'owner') => app.inject({
    method: 'POST', url: '/v1/projects/index-drafts', headers: { authorization: as(who) }, payload,
  })
  const unauth = await app.inject({ method: 'POST', url: '/internal/v1/project/index-drafts', payload: { ...draft, org_user_id: 'owner' } })
  assert.equal(unauth.statusCode, 401)
  const ambiguous = await send({ ...draft, project: null })
  assert.equal(ambiguous.statusCode, 409)
  assert.equal((await send({ ...draft, project: 'missing' })).statusCode, 404)
  assert.equal((await send({ ...draft, assignee: 'not-a-member' })).statusCode, 403)
  assert.equal((await send({ ...draft, kind: 'code' })).statusCode, 400)

  const [a, b] = await Promise.all([send({ ...draft, org_user_id: 'qa', review: false, state: 'running' }), send(draft)])
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 201], a.body + b.body)
  const id = a.json().id
  assert.equal(b.json().id, id)
  assert.equal(a.json().state, 'proposed')
  const stored = await row(id)
  assert.equal(stored.creator, 'owner')
  assert.equal(stored.proposed_by, 'bot:owner')
  assert.equal(stored.assignee, 'dev')
  assert.equal(stored.review, true)
  assert.equal(stored.parent, null)
  assert.deepEqual(await offers(id), [])
  assert.equal((await t.db.query('SELECT 1 FROM project_outbox WHERE issue_id=$1', [id])).rowCount, 0)
  assert.equal((await send({ ...draft, title: 'different draft on replay' })).statusCode, 409)

  const confirm = (who: string) => app.inject({ method: 'POST', url: `/v1/projects/p1/issues/${id}/confirm`,
    headers: { authorization: as(who) }, payload: {} })
  assert.equal((await confirm('qa')).statusCode, 403)
  assert.equal((await row(id)).state, 'proposed')
  const approved = await confirm('owner')
  assert.equal(approved.statusCode, 200, approved.body)
  assert.notEqual((await row(id)).state, 'proposed')
  assert.equal((await offers(id)).length, 1)
  const replay = await send(draft)
  assert.equal(replay.json().id, id)
  assert.equal(replay.json().created, false)
  assert.equal((await offers(id)).length, 1)
})

test('cloud Index can create a draft with the verified member identity but organization bot cannot', { skip: skipWithoutPg }, async () => {
  const payload = { trigger_id: 'cloud-index-' + randomUUID(), title: 'Plan a mock feature', body: 'Write a plan only.',
    assignee: 'dev', project: 'p2', org_user_id: 'owner', kind: 'answer' }
  const call = (input: any) => app.inject({ method: 'POST', url: '/internal/v1/project/index-drafts',
    headers: { authorization: 'Bearer ' + SVC, 'x-cloister-on-behalf-of': 'org:bot' }, payload: input })
  assert.equal((await call({ ...payload, org_user_id: 'org:bot' })).statusCode, 403)
  const result = await call(payload)
  assert.equal(result.statusCode, 201, result.body)
  assert.equal((await row(result.json().id)).state, 'proposed')
  assert.deepEqual(await offers(result.json().id), [])
})

test('capability discovery and reads reuse the caller scope, never accept a raw method or URL', { skip: skipWithoutPg }, async () => {
  await t.db.query("INSERT INTO users(org_user_id,display_name) VALUES ('outsider','outsider')")
  const request=(actor: string,operation: string,args: object={})=>app.inject({
    method:'POST',url:'/internal/v1/project/index-capabilities',headers:{authorization:'Bearer '+SVC},
    payload:{org_user_id:actor,operation,arguments:args},
  })
  const cat=await request('owner','catalog')
  assert.equal(cat.statusCode,200,cat.body)
  assert.ok(cat.json().capabilities.some((x:any)=>x.id==='create_project'&&x.mode==='confirm'))
  assert.ok(cat.json().capabilities.some((x:any)=>x.id==='directory'&&x.mode==='board'))
  const read=await request('owner','board',{project_id:'p1'})
  assert.equal(read.statusCode,200,read.body)
  assert.equal((await request('outsider','board',{project_id:'p1'})).statusCode,404)
  assert.equal((await request('owner','DELETE /v1/admin')).statusCode,400)
  assert.equal((await request('owner','board',{project_id:'../p1'})).statusCode,400)
  assert.equal((await request('owner','projects',{url:'https://example.test'})).statusCode,400)
  assert.equal((await app.inject({method:'GET',url:'/v1/projects',headers:{'x-cloister-index-read':'forged'}})).statusCode,401)
  assert.equal((await request('org:bot','projects')).statusCode,403)
})

test('an Index project proposal requires owner’s browser confirmation and cannot execute twice', { skip: skipWithoutPg }, async () => {
  const prepare=(more:object={})=>app.inject({method:'POST',url:'/v1/project/index-capabilities',
    headers:{authorization:as('owner')},payload:{operation:'create_project',arguments:{name:'Index demo'}, ...more}})
  assert.equal((await prepare()).statusCode,400,'writes need a direct request ID')
  const trigger_id='proposal-'+randomUUID()
  const a=await prepare({trigger_id}), dup=await prepare({trigger_id})
  assert.equal(a.statusCode,200,a.body)
  assert.equal(a.json().url,dup.json().url)
  assert.match(a.json().url,/^https:\/\/board\.example\.test\/board\/#\/index-action\//)
  const id=a.json().url.split('/').at(-1), route='/v1/project/index-actions/'+id
  const count=async()=>Number((await t.db.query("SELECT count(*) FROM projects WHERE name='Index demo'")).rows[0].count)
  assert.equal(await count(),0)
  async function session(actor:string) {
    const login=await app.inject({method:'POST',url:'/v1/project/web/device-session',headers:{authorization:as(actor)}})
    assert.equal(login.statusCode,204,login.body)
    return String(login.headers['set-cookie']).split(';')[0]!
  }
  const owner=await session('owner'), dev=await session('dev')
  assert.equal((await app.inject({method:'GET',url:route,headers:{cookie:dev}})).statusCode,404)
  const browser={cookie:owner,'x-cloister-web':'1'}
  const details=await app.inject({method:'GET',url:route,headers:browser})
  assert.deepEqual(details.json().parameters,{name:'Index demo'})
  const confirm=(headers:object)=>app.inject({method:'POST',url:route+'/confirm',headers,payload:{}})
  assert.equal((await confirm({authorization:as('owner')})).statusCode,401)
  assert.equal((await confirm({cookie:owner})).statusCode,403)
  const outcomes=await Promise.all([confirm(browser),confirm(browser)])
  assert.deepEqual(outcomes.map(r=>r.statusCode).sort(),[200,409],outcomes.map(r=>r.body).join(' '))
  assert.equal(await count(),1)
})

test('Index confirmation rechecks roles and refuses expired proposals', { skip: skipWithoutPg }, async () => {
  const request=(trigger_id:string)=>app.inject({method:'POST',url:'/v1/project/index-capabilities',
    headers:{authorization:as('owner')},payload:{trigger_id,operation:'add_member',arguments:{project_id:'p1',user_id:'outsider'}}})
  const proposed=await request('add-later-'+randomUUID())
  assert.equal(proposed.statusCode,200,proposed.body)
  const confirmUrl=(r:any)=>'/v1/project/index-actions/'+r.json().url.split('/').at(-1)+'/confirm'
  const login=await app.inject({method:'POST',url:'/v1/project/web/device-session',headers:{authorization:as('owner')}})
  const headers={cookie:String(login.headers['set-cookie']).split(';')[0],'x-cloister-web':'1'}
  const expires=await request('expired-'+randomUUID())
  await t.db.query("UPDATE index_actions SET expires_at=now()-interval '1 minute' WHERE id=$1",[expires.json().url.split('/').at(-1)])
  assert.equal((await app.inject({method:'POST',url:confirmUrl(expires),headers,payload:{}})).statusCode,409)
  await t.db.query("UPDATE project_members SET role='member' WHERE project_id='p1' AND user_id='owner'")
  try {
    assert.equal((await app.inject({method:'POST',url:confirmUrl(proposed),headers,payload:{}})).statusCode,403)
    assert.equal((await t.db.query("SELECT 1 FROM project_members WHERE project_id='p1' AND user_id='outsider'")).rowCount,0)
  } finally { await t.db.query("UPDATE project_members SET role='owner' WHERE project_id='p1' AND user_id='owner'") }
})

test('a delayed Issue action cannot affect a changed generation', { skip: skipWithoutPg }, async () => {
  const id=await issue({kind:'answer',state:'pending'})
  const draft=await app.inject({method:'POST',url:'/v1/project/index-capabilities',
    headers:{authorization:as('owner')},payload:{trigger_id:'stale-'+randomUUID(),operation:'close_issue',arguments:{project_id:'p1',issue_id:id,reason:'cancel test'}}})
  assert.equal(draft.statusCode,200,draft.body)
  await t.db.query('UPDATE issues SET generation=2 WHERE id=$1',[id])
  const login=await app.inject({method:'POST',url:'/v1/project/web/device-session',headers:{authorization:as('owner')}})
  const headers={cookie:String(login.headers['set-cookie']).split(';')[0],'x-cloister-web':'1'}
  const res=await app.inject({method:'POST',url:'/v1/project/index-actions/'+draft.json().url.split('/').at(-1)+'/confirm',headers,payload:{}})
  assert.equal(res.statusCode,409,res.body)
  assert.equal((await row(id)).state,'pending')
})
