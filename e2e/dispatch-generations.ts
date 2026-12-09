// Independent migration / Bothost checks in the disposable PostgreSQL fixture.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withFixture, boardHeaders, http, expect } from './dispatch-approval-fixture.ts'
import { migrate, tx } from '../services/access/src/db.ts'
import { EventHub } from '../services/access/src/events.ts'
import { decideOffer } from '../services/project/src/assignments.ts'
import { Flow } from '../services/project/src/flow.ts'
import { buildApp } from '../services/bothost/src/app.ts'
import { loadConfig } from '../services/bothost/src/config.ts'

await withFixture(async (f) => {
  const { db } = f,
    owner = 'upgrade-owner',
    worker = 'upgrade-worker'
  await f.enroll(owner)
  await f.enroll(worker)
  const migrations = join(import.meta.dirname, '../services/project/migrations')
  await migrate(db, join(import.meta.dirname, '../services/bothost/migrations'))
  await tx(db, async (c) => {
    // Rebuild the original schema in this fixture's own namespace to test a real upgrade.
    await c.query('CREATE SCHEMA before_dispatch; SET LOCAL search_path=before_dispatch,public')
    await c.query(readFileSync(join(migrations, '500_projects.sql'), 'utf8'))
    await c.query("INSERT INTO projects(id,name,owner_id) VALUES('old','QA',$1)", [owner])
    const stages = ['closed', 'completed', 'pending', 'assigned', 'running']
    for (const stage of stages)
      await c.query(
        `INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,state,trigger_id)
        VALUES($1,'old',$2,$3,'QA','','answer',false,$1,'qatrigger_'||$1)`,
        [stage, owner, worker]
      )
    await c.query(readFileSync(join(migrations, '513_assignment_offers.sql'), 'utf8'))
    const { rows } = await c.query(`SELECT i.id,i.generation,i.trigger_id,o.status,o.mode FROM issues i
      LEFT JOIN project_assignment_offers o ON o.issue_id=i.id ORDER BY i.id`)
    for (const r of rows) {
      if (['closed', 'completed'].includes(r.id)) assert(r.generation === 1 && !r.status && r.trigger_id)
      else if (r.id === 'running') assert(r.generation === 1 && r.mode === 'cloud' && r.status === 'running')
      else assert(r.generation === 2 && r.trigger_id === null && r.mode === null && r.status === 'pending')
    }
    assert.equal(
      (await c.query("SELECT FROM project_outbox WHERE payload->>'kind'='thread.stop'")).rowCount,
      2
    )
  })
  console.log(
    'PASS real migration keeps settled and running legacy generations; unstarted old triggers are fenced and re-offered'
  )

  const session = await f.boardSession(owner),
    headers = boardHeaders(session)
  const post = (path: string, body: object, status = 200) =>
    expect(http(f.project, 'POST', path, { headers, body }), status, 'project operation')
  const p = (await post('/v1/projects', { name: 'QA' }, 201)).json.id
  await post('/v1/projects/' + p + '/members', { user_id: worker })
  const decision = randomUUID()
  await db.query(
    "INSERT INTO org_bot_decisions(decision_id,trigger_id,kind,would_accept,decision,at) VALUES($1,'qa','ignore',true,'{}',now())",
    [decision]
  )
  const i = (
    await post(
      '/v1/projects/' + p + '/issues',
      { title: 'QA', kind: 'answer', assignee: worker, decision_id: decision },
      201
    )
  ).json
  const offers = () =>
    db.query('SELECT * FROM project_assignment_offers WHERE issue_id=$1 ORDER BY generation DESC', [i.id])
  assert.equal((await offers()).rowCount, 0)
  await post('/v1/projects/' + p + '/issues/' + i.id + '/confirm', {})
  let o = (await offers()).rows[0]
  const cmd = () =>
    db.query("SELECT payload FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='issue.assigned'", [
      i.id
    ])
  assert.equal((await cmd()).rowCount, 0)
  const service = randomUUID(),
    pair = generateKeyPairSync('ed25519')
  const host = buildApp({
    db,
    events: new EventHub(db, ''),
    cfg: loadConfig({
      DATABASE_URL: 'unused',
      CLOISTER_SIGNING_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      CLOISTER_SERVICE_TOKEN: service,
      CLOISTER_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
      CLOISTER_SYNC_URL: 'http://127.0.0.1:1'
    })
  }).app
  const send = (payload: object) =>
    host.inject({
      method: 'POST',
      url: '/internal/v1/bot/project',
      headers: { authorization: 'Bearer ' + service },
      payload
    })
  const flow = new Flow(new EventHub(db, ''))
  try {
    const ignored = await send({
      kind: 'issue.assigned',
      event_id: randomUUID(),
      actor: owner,
      org_user_id: worker,
      project_id: p,
      issue_id: i.id,
      generation: 1,
      expected_ticket_id: null,
      title: 'QA',
      text: 'QA',
      deliverable: 'answer',
      review: true
    })
    assert.equal(ignored.statusCode, 202)
    assert.equal((await db.query('SELECT FROM bot_project_dispatches WHERE issue_id=$1', [i.id])).rowCount, 0)
    await db.query("UPDATE project_assignment_offers SET expires_at=now()-interval '1 minute' WHERE id=$1", [
      o.id
    ])
    await assert.rejects(decideOffer(db, flow, o.id, worker, 'cloud', 'start'), /no longer/)
    await post('/v1/projects/' + p + '/issues/' + i.id + '/assign', { assignee: worker })
    o = (await offers()).rows[0]
    await decideOffer(db, flow, o.id, worker, 'cloud', 'start')
    await decideOffer(db, flow, o.id, worker, 'cloud', 'start')
    const commands = await cmd()
    assert.equal(commands.rowCount, 1)
    const b = commands.rows[0].payload
    assert.equal((await send({ ...b, text: 'wrong' })).statusCode, 409)
    assert.equal((await send(b)).statusCode, 202)
    assert.equal((await send(b)).statusCode, 202)
    assert.equal(
      (await db.query('SELECT FROM bot_project_dispatches WHERE issue_id=$1 AND generation=2', [i.id]))
        .rowCount,
      1
    )
    const triggers = (await db.query(
      `SELECT org_user_id, trigger->'meta'->>'cloisterSource' AS observer
       FROM bot_triggers WHERE trigger->'meta'->>'issue_id'=$1 AND trigger->'meta'->>'kind'='issue.assigned'`,
      [i.id]
    )).rows
    assert.equal(triggers.filter(row => row.org_user_id === worker && row.observer === null).length, 1)
    assert.equal(triggers.filter(row => row.observer === 'project').length, 1)
    assert.equal(triggers.length, 2)
    await post('/v1/projects/' + p + '/issues/' + i.id + '/close', { reason: 'QA' })
    assert.equal((await db.query('SELECT FROM bot_project_tasks')).rowCount, 0)
    console.log(
      'PASS proposal approval creates only offer; expired consent and unsolicited/altered cloud commands rejected; explicit cloud generation creates one real Bothost trigger'
    )
  } finally {
    await host.close()
  }
})
