// Postgres-backed property tests for the project service's queued file checkpoints (jobs.ts checkpoint loop, run
// through the service's own startJobs), on a throwaway database built from the services' own migrations; skipped
// without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B108 (jobs.ts half) a checkpoint queued by an older allocator kept a round an earlier generation, a delivery or a
//        retired checkpoint had already reserved: the loop repairs it to the next free round when it claims it
//   B109 after that repair, a revision proposal this task had already persisted (its HTTP reply lost) stayed attached
//        only when it sat on the checkpoint's own round; a proposal on another round of this generation was dropped
//        and the checkpoint moved past it
//   B112 a checkpoint pinned to a run its task had left (resumed into a later run, failed or cancelled) stayed queued
//        for good, and the ticket's latest ready file report, already seen by the projector, got no checkpoint: the
//        loop retires the obsolete one and reserves the latest report again
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop'
let t: TestDb, flow: any, startJobs: any
const cfg = { orgId: ORG, serviceToken: 'svc', bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1', orchestratorUrl: 'http://127.0.0.1:1',
  cloudDispatchEnabled: false, accessPublicUrl: '' }

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  const { Flow } = await import('../src/flow.ts')
  ;({ startJobs } = await import('../src/jobs.ts'))
  await ensureEdition(t.db)
  flow = new Flow(new EventHub(t.db, t.url))
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('owner', 'owner'), ('dev', 'dev')")
  await t.db.query("INSERT INTO projects(id, name, owner_id) VALUES ('p1', 'p1', 'owner')")
  await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ('p1', 'owner', 'owner'), ('p1', 'dev', 'member')")
})
after(async () => { if (!skipWithoutPg) await t?.drop() })

/** A checkpoint queued for generation 2, claimed by the jobs loop; asserts where it landed. */
// earlier: rounds 1..earlier reserved by generation 1 checkpoints; delivered: deliveries on the rounds after them;
// queued: the round an older allocator queued generation 2's checkpoint on; proposal: a round on which this task's
// proposal of generation 2 was already persisted, or none.
async function queuedCheckpoint(earlier: number, delivered: number, queued: number, proposal: number | undefined) {
  const id = randomUUID(), ticket = `tkt_${id}`, task = `task_${id}`
  await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, repo, state, generation, ticket_id, trigger_id)
    VALUES ($1, 'p1', 'owner', 'dev', 't', 'b', 'file', true, NULL, 'running', 2, $2, $3)`, [id, ticket, `trg_${id}`])
  for (let r = 1; r <= earlier; r++)
    await t.db.query("INSERT INTO project_checkpoints(issue_id, generation, round, assignment_id, report_key, paths, due) VALUES ($1, 1, $2, 'asg_1', $3, '[]', now() + interval '1 day')", [id, r, `rk1_${r}`])
  for (let r = earlier + 1; r <= earlier + delivered; r++)
    await t.db.query("INSERT INTO deliveries(id, issue_id, generation, round, kind, reference, state, report_key) VALUES ($1, $2, 1, $3, 'file', '{}', 'closed', $4)", [randomUUID(), id, r, `rkd_${r}`])
  await t.db.query(`INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run) VALUES ($1, 'dev', 'p1', $2, 'running', 's', 1)`,
    [task, { ticket_id: ticket, project: { issue_id: id, project_id: 'p1', generation: 2, kind: 'file', assignment_id: 'asg_2' } }])
  if (proposal !== undefined)
    await t.db.query(`INSERT INTO project_revision_proposals(proposal_id, project_id, workspace_id, issue_id, task_id, assignment_id, run, round, generation, ticket_id, org_user_id, parent, entries)
      VALUES ($1, 'p1', 'p1', $2, $3, 'asg_2', 1, $4, 2, $5, 'dev', 0, '[]')`, [`pp_${id}`, id, task, proposal, ticket])
  await t.db.query("INSERT INTO project_checkpoints(issue_id, generation, round, assignment_id, report_key, paths) VALUES ($1, 2, $2, 'asg_2', 'rk2', '[]')", [id, queued])

  const stop = startJobs(t.db, cfg, flow)
  let landed: number | undefined
  try {
    for (const end = Date.now() + 8000; Date.now() < end && landed === undefined; await new Promise(r => setTimeout(r, 20))) {
      const k = (await t.db.query('SELECT round, task_id FROM project_checkpoints WHERE issue_id = $1 AND generation = 2', [id])).rows[0]
      if (k?.task_id) landed = k.round
      else if (!k) landed = (await t.db.query('SELECT round FROM deliveries WHERE issue_id = $1 AND generation = 2', [id])).rows[0]?.round ?? -1
    }
  } finally { await stop() }

  const reserved = earlier + delivered // every round up to here is taken by generation 1
  const free = Math.max(queued, reserved + 1)
  // The task's own proposal keeps its round when it is not past where the checkpoint would land and nothing was delivered on or after it.
  const own = proposal !== undefined && proposal <= free && !(delivered > 0 && reserved >= proposal) ? proposal : undefined
  const what = JSON.stringify({ earlier, delivered, queued, proposal })
  assert.notEqual(landed, undefined, `${what}: the checkpoint was claimed`)
  if (own !== undefined) assert.equal(landed, own, `${what}: the checkpoint stays with the proposal its task already persisted`)
  else {
    assert.ok(landed! > reserved, `${what}: round ${landed} was already reserved by generation 1 (up to ${reserved})`)
    assert.equal(landed, free, `${what}: the checkpoint moves only as far as the first free round`)
  }
}

test('a queued file checkpoint is repaired onto a round no earlier generation or delivery reserved (B108)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.nat(3), fc.nat(2), fc.integer({ min: 1, max: 6 }), (earlier, delivered, queued) => queuedCheckpoint(earlier, delivered, queued, undefined)), { numRuns: 30 })
})

test('a queued file checkpoint stays with the proposal its task already persisted this generation, on whatever round (B109)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.nat(3), fc.nat(2), fc.integer({ min: 1, max: 6 }), fc.integer({ min: 1, max: 6 }), queuedCheckpoint), { numRuns: 30 })
})

let seq = 0
/** Puts the member's ticket in the bot stream and marks it seen by the projector (the cursor is past it). */
async function ticketSeen(user: string, ticket: unknown, id: string) {
  seq = Number((await t.db.query('INSERT INTO bot_change_heads(org_user_id, last_seq) VALUES ($1, 1) ON CONFLICT (org_user_id) DO UPDATE SET last_seq = bot_change_heads.last_seq + 1 RETURNING last_seq', [user])).rows[0].last_seq)
  await t.db.query('INSERT INTO bot_changes(org_user_id, seq, change) VALUES ($1, $2, $3)', [user, seq, { table: 'ticket', op: 'upsert', pk: id, row: { value: JSON.stringify(ticket) } }])
  await t.db.query('INSERT INTO project_bot_cursor(org_user_id, last_seq) VALUES ($1, $2) ON CONFLICT (org_user_id) DO UPDATE SET last_seq = EXCLUDED.last_seq', [user, seq])
}

test('a checkpoint pinned to a run its task left is retired, and the ticket\'s latest ready file report is reserved again (B112)', { skip: skipWithoutPg }, async () => {
  // moved: what became of the task since the checkpoint was pinned to its run 1; ready: the ticket's latest report is
  // a ready file deliverable the projector already saw.
  await fc.assert(fc.asyncProperty(fc.constantFrom('same', 'resumed', 'failed', 'cancelled'), fc.boolean(), async (moved, ready) => {
    const id = randomUUID(), ticket = `tkt_${id}`, trigger = `trg_${id}`, task = `task_${id}`
    await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, repo, state, generation, ticket_id, trigger_id)
      VALUES ($1, 'p1', 'owner', 'dev', 't', 'b', 'file', true, NULL, 'running', 1, $2, $3)`, [id, ticket, trigger])
    await t.db.query('INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run) VALUES ($1, \'dev\', \'p1\', $2, $3, \'s\', $4)',
      [task, { ticket_id: ticket, project: { issue_id: id, project_id: 'p1', generation: 1, kind: 'file', assignment_id: 'asg_1' } },
        moved === 'same' || moved === 'resumed' ? 'running' : moved, moved === 'resumed' ? 2 : 1])
    const report = { at: '2026-01-01T02:00:00Z', state: ready ? 'ready' : 'working', ...(ready ? { deliverable: { kind: 'file', paths: ['out/a.txt'] } } : {}) }
    await ticketSeen('dev', { id: ticket, origin: { triggerId: trigger }, assignments: [{ id: 'asg_1', state: 'running', report }] }, ticket)
    await t.db.query("INSERT INTO project_checkpoints(issue_id, generation, round, assignment_id, report_key, paths, task_id, run) VALUES ($1, 1, 1, 'asg_1', 'rk_old', '[]', $2, 1)", [id, task])

    const key = JSON.stringify(['asg_1', report.at, 'ready'])
    const rows = async () => (await t.db.query('SELECT round, retired, report_key, due > now() + interval \'1 second\' AS claimed FROM project_checkpoints WHERE issue_id = $1 ORDER BY round', [id])).rows
    const settled = (ks: any[]) => moved === 'same' ? ks[0]?.claimed
      : ks[0]?.retired && (!ready || moved !== 'resumed' || ks.some(k => !k.retired && k.report_key === key))
    const stop = startJobs(t.db, cfg, flow)
    let ks: any[] = []
    try {
      for (const end = Date.now() + 8000; Date.now() < end && !settled(ks = await rows()); ) await new Promise(r => setTimeout(r, 20))
    } finally { await stop() }
    const what = `task ${moved}, latest report ${ready ? 'ready' : 'working'}: ${JSON.stringify(ks)}`
    assert.equal(ks[0]?.round, 1, `${what}: the old checkpoint is kept in the round history`)
    assert.equal(ks[0].retired, moved !== 'same', `${what}: the checkpoint is retired exactly when its run is over`)
    if (moved === 'resumed' && ready) assert.ok(ks.some(k => !k.retired && k.report_key === key && k.round === 2), `${what}: the latest ready report is reserved on the next round`)
    if (moved === 'same' || !ready) assert.equal(ks.length, 1, `${what}: nothing else is reserved`)
    assert.equal((await t.db.query('SELECT 1 FROM deliveries WHERE issue_id = $1', [id])).rowCount, 0, `${what}: nothing was delivered`)
  }), { numRuns: 24 })
})
