// Postgres-backed property tests for the project service's projection of a member's bot changes (projection.ts
// projectChanges, the function the jobs loop runs), on a throwaway database built from the services' own migrations;
// skipped without DATABASE_URL (services/access/test/pg-harness.ts). The bot changes (ticket and decision rows) are
// put in the member's change stream past the projector's cursor, as the bot host's replica writes them; a device's
// revision proposal is submitted and a delivery reviewed through the service's own buildApp (inject).
// Fixes covered (docs/property-tests.md):
//   B132 a device's file delivery naming the revision proposal it submitted kept the proposal's own round and a
//        reference without the proposal's task, assignment and run, so approving it could not promote the revision;
//        and a late return decision (return-<ticket>) unassigned whatever dispatch the Issue had by then, not only the
//        Ticket and Trigger it was made for
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop'
let t: TestDb, flow: any, projectChanges: any, app: any
const org = orgSigner()
const as = (user: string) => {
  const now = Math.floor(Date.now() / 1000)
  return { authorization: `Bearer ${org.signer.sign({ iss: 'cloister', sub: user, org_id: ORG, device_id: `d_${user}`, policy_version: 1, iat: now, exp: now + 600, jti: randomUUID() })}` }
}
const SHA = 'a'.repeat(64)

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  const { Flow } = await import('../src/flow.ts')
  ;({ projectChanges } = await import('../src/projection.ts'))
  await ensureEdition(t.db)
  flow = new Flow(new EventHub(t.db, t.url))
  const { buildApp } = await import('../src/app.ts')
  app = buildApp(t.db, { orgId: ORG, tokenKeyPem: org.publicPem, serviceToken: 'svc', bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1',
    orchestratorUrl: 'http://127.0.0.1:1', cloudDispatchEnabled: false, accessPublicUrl: '' } as any, flow)
  await app.ready()
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('owner', 'owner'), ('dev', 'dev')")
  for (const u of ['owner', 'dev']) await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [`d_${u}`, u])
  // The device uploaded the file's blob to dev's own sync namespace.
  await t.db.query('INSERT INTO blobs(sha256, size) VALUES ($1, 1)', [SHA])
  await t.db.query("INSERT INTO blob_refs(org_user_id, sha256) VALUES ('dev', $1)", [SHA])
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop() })

/** Appends a change to the member's bot stream, past the projector's cursor, and runs the projection. */
async function project(user: string, change: unknown) {
  const seq = Number((await t.db.query('INSERT INTO bot_change_heads(org_user_id, last_seq) VALUES ($1, 1) ON CONFLICT (org_user_id) DO UPDATE SET last_seq = bot_change_heads.last_seq + 1 RETURNING last_seq', [user])).rows[0].last_seq)
  await t.db.query('INSERT INTO bot_changes(org_user_id, seq, change) VALUES ($1, $2, $3)', [user, seq, change])
  await t.db.query('INSERT INTO project_bot_cursor(org_user_id, last_seq) VALUES ($1, $2) ON CONFLICT (org_user_id) DO UPDATE SET last_seq = EXCLUDED.last_seq', [user, seq - 1])
  return await projectChanges(t.db, flow).then(() => undefined, (e: Error) => e)
}
/** A project of its own (its workspace's revision history starts empty) with a file Issue dispatched to dev. */
async function issue(state: string, review: boolean, generation = 1) {
  const id = randomUUID(), p = `p_${id}`
  await t.db.query("INSERT INTO projects(id, name, owner_id) VALUES ($1, $1, 'owner')", [p])
  await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ($1, 'owner', 'owner'), ($1, 'dev', 'member')", [p])
  await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, repo, state, generation, ticket_id, trigger_id)
    VALUES ($1, $2, 'owner', 'dev', 't', 'b', 'file', $3, NULL, $4, $5, $6, $7)`, [id, p, review, state, generation, `tkt_${id}`, `trg_${id}`])
  return { id, p, ticket: `tkt_${id}`, trigger: `trg_${id}` }
}

/** The device submits its worktree manifest for the Issue as a pending revision (the project's own endpoint). */
async function submit(i: { id: string, p: string }, path: string) {
  return app.inject({ method: 'POST', url: `/v1/projects/${i.p}/issues/${i.id}/file-delivery`, headers: as('dev'), payload: { entries: [{ path, sha256: SHA, size: 1 }] } })
}

test('a device file delivery takes its proposal onto the delivery\'s round with the proposal\'s identity, so approval promotes it (B132)', { skip: skipWithoutPg }, async () => {
  // delivered: rounds an earlier generation already delivered on; review: the Issue is reviewed or not (approved at
  // once); rounds: with review, how many deliveries the device makes, the creator asking for changes on each but the
  // last, which is approved.
  await fc.assert(fc.asyncProperty(fc.nat(2), fc.boolean(), fc.integer({ min: 1, max: 3 }), async (delivered, review, rounds) => {
    if (!review) rounds = 1
    const i = await issue('running', review, 2)
    for (let r = 1; r <= delivered; r++)
      await t.db.query("INSERT INTO deliveries(id, issue_id, generation, round, kind, reference, state, report_key) VALUES ($1, $2, 1, $3, 'file', '{}', 'closed', $4)", [randomUUID(), i.id, r, `rk_${r}`])
    const what = JSON.stringify({ delivered, review, rounds })
    for (let k = 1; k <= rounds; k++) {
      const s = await submit(i, `out/${k}.txt`)
      assert.equal(s.statusCode, 201, `${what}: submit ${k}: ${s.body}`)
      const proposal = s.json().revision
      const report = { at: `2026-01-01T02:0${k}:00Z`, state: 'ready', summary: 'done', deliverable: { kind: 'file', revision: proposal } }
      const err = await project('dev', { table: 'ticket', op: 'upsert', pk: i.ticket,
        row: { value: JSON.stringify({ id: i.ticket, origin: { triggerId: i.trigger }, assignments: [{ id: 'asg_1', state: 'running', report }] }) } })
      const at = `${what} round ${k}${err ? ` (projection failed: ${err.message})` : ''}`
      const d = (await t.db.query('SELECT id, round, state, reference FROM deliveries WHERE issue_id = $1 AND generation = 2 ORDER BY round DESC', [i.id])).rows
      assert.equal(d.length, k, `${at}: the report is delivered`)
      assert.equal(d[0].round, delivered + k, `${at}: on the next free round`)
      const pp = async () => (await t.db.query('SELECT round, state, revision, task_id, assignment_id, run FROM project_revision_proposals WHERE proposal_id = $1', [proposal])).rows[0]
      const p0 = await pp()
      assert.equal(p0.round, d[0].round, `${at}: the proposal takes the delivery's round`)
      const ref = d[0].reference
      assert.deepEqual([ref.proposal_id, ref.task_id, ref.assignment_id, ref.run, ref.device, ref.paths],
        [proposal, p0.task_id, p0.assignment_id, p0.run, true, [`out/${k}.txt`]], `${at}: the reference carries the proposal's identity`)
      if (review) {
        const action = k < rounds ? { action: 'changes_requested', text: 'again' } : { action: 'approve' }
        const r = await app.inject({ method: 'POST', url: `/v1/projects/${i.p}/issues/${i.id}/reviews`, headers: as('owner'), payload: { ...action, delivery_id: d[0].id } })
        assert.ok(r.statusCode < 300, `${at}: ${action.action} -> ${r.statusCode} ${r.body}`)
      }
      if (k < rounds) continue
      const p1 = await pp()
      const after = (await t.db.query('SELECT d.state, d.reference->>\'revision\' AS revision, i.state AS issue FROM deliveries d JOIN issues i ON i.id = d.issue_id WHERE d.id = $1', [d[0].id])).rows[0]
      assert.deepEqual([after.state, p1.state, p1.revision, Number(after.revision), after.issue], ['merged', 'promoted', 1, 1, 'completed'], `${at}: approving the delivery promotes the device's revision`)
    }
  }), { numRuns: 30 })
})

test('a device may submit its manifest again before the first one was delivered', { skip: skipWithoutPg }, async () => {
  // times: submissions for one dispatch before any ready report; same: each is the same manifest again (a retry
  // after a lost reply) or a different one. A retry answers the first revision; a different manifest is refused
  // with 409 while the first waits. Never a server error.
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 3 }), fc.boolean(), async (times, same) => {
    const i = await issue('running', true, 1)
    let first: string | undefined
    for (let k = 0; k < times; k++) {
      const s = await submit(i, same ? 'out/0.txt' : `out/${k}.txt`)
      assert.ok(s.statusCode < 500, `submit ${k + 1} of ${times}: ${s.statusCode} ${s.body}`)
      if (k === 0) {
        assert.equal(s.statusCode, 201, s.body)
        first = JSON.parse(s.body).revision
      } else if (same) {
        assert.equal(s.statusCode, 201, s.body)
        assert.equal(JSON.parse(s.body).revision, first, 'a retried manifest answers the revision it already got')
      } else {
        assert.equal(s.statusCode, 409, s.body)
      }
    }
  }), { numRuns: 8 })
})

test('a late return decision unassigns the Issue only for the Ticket and Trigger it was made for (B132)', { skip: skipWithoutPg }, async () => {
  // ticket/trigger: the decision's return-<ticket> and triggerIds name the Issue's current dispatch or an older one.
  await fc.assert(fc.asyncProperty(fc.constantFrom('awaiting', 'assigned', 'running', 'waiting', 'blocked'), fc.boolean(), fc.boolean(),
    async (state, currentTicket, currentTrigger) => {
      const i = await issue(state, true, 2)
      const err = await project('dev', { table: 'decision', op: 'upsert', pk: `dec_${i.id}`, row: { value: JSON.stringify({
        kind: 'ignore', evalId: 'return-' + (currentTicket ? i.ticket : `tkt_old_${i.id}`), threadKey: `org:issue:${i.id}`,
        triggerIds: [currentTrigger ? i.trigger : `trg_old_${i.id}`], reason: 'not mine' }) } })
      const after = (await t.db.query('SELECT state, generation, ticket_id FROM issues WHERE id = $1', [i.id])).rows[0]
      const returned = currentTicket && currentTrigger
      assert.deepEqual([after.state, after.generation, after.ticket_id], returned ? ['pending', 3, null] : [state, 2, i.ticket],
        `issue ${state}, decision for the ${currentTicket ? 'current' : 'old'} Ticket and the ${currentTrigger ? 'current' : 'old'} Trigger${err ? ` (projection failed: ${err.message})` : ''}`)
    }), { numRuns: 30 })
})
