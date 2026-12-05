// Postgres-backed property tests for project dispatch end to end: the project service (its own buildApp, through
// inject, and its startJobs outbox loop) sends its commands over HTTP to the real bot host (bothost's buildApp,
// listening on a port), on one throwaway database built from the services' own migrations; skipped without
// DATABASE_URL (services/access/test/pg-harness.ts). Issues, reassignments, the outbox and the bot host's dispatch
// records are made by the services' own APIs; members, their devices and the devices' bot instances are seeded rows.
// Fixes covered (docs/property-tests.md):
//   B128 a generation dispatched straight to the assignee's device (no offer, a dispatch_device event) was judged
//        superseded both by the project outbox and by the bot host, so the device never got the Issue
//   B136 project changes were not handed to the org bot: every project command the bot host takes (other than
//        issue.notify and plan.update) is also a human:false project Trigger of the org bot, once
import '../../bothost/test/ws-fallback.ts'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org1', SVC = 'svc-token-for-tests'
let t: TestDb, project: any, bothost: any, stub: Server, stopJobs: () => Promise<void>
const org = orgSigner()

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  await ensureEdition(t.db)
  // Sync and the orchestrator are not reached by these flows; a stub answers anything.
  stub = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{}') })
  await new Promise<void>(r => stub.listen(0, '127.0.0.1', r))
  const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
  const { buildApp: buildBothost } = await import('../../bothost/src/app.ts')
  const biz = generateKeyPairSync('ed25519')
  ;({ app: bothost } = buildBothost({ cfg: {
    port: 0, host: '127.0.0.1', databaseUrl: t.url, orgId: ORG, tokenKeyPem: org.publicPem,
    bizPublicKeyPem: biz.publicKey.export({ type: 'spki', format: 'pem' }).toString(), serviceToken: SVC,
    orchestratorUrl: stubUrl, syncUrl: stubUrl, dshVersion: '1.0.0', businessTokenTtlS: 600, presenceWindowS: 90, dailyHostPort: 0,
    dailyIdleS: 600, handOverS: 1, scheduleTickMs: 60_000, scheduleLateS: 600, localTasks: 'off', localTaskAnswerS: 600, timezone: 'Asia/Shanghai'
  } as any, db: t.db, events: new EventHub(t.db, t.url) }))
  await bothost.listen({ port: 0, host: '127.0.0.1' })
  const bothostUrl = `http://127.0.0.1:${(bothost.server.address() as AddressInfo).port}`
  const { buildApp } = await import('../src/app.ts')
  const { Flow } = await import('../src/flow.ts')
  const { startJobs } = await import('../src/jobs.ts')
  const cfg = { orgId: ORG, tokenKeyPem: org.publicPem, serviceToken: SVC, bothostUrl, syncUrl: stubUrl, orchestratorUrl: stubUrl,
    cloudDispatchEnabled: false, accessPublicUrl: '' }
  const flow = new Flow(new EventHub(t.db, t.url))
  project = buildApp(t.db, cfg as any, flow)
  await project.ready()
  stopJobs = startJobs(t.db, cfg as any, flow)
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('owner', 'owner')")
  await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ('d_owner', 'owner', 'pc', 'linux', 'approved')")
  await t.db.query("INSERT INTO projects(id, name, owner_id) VALUES ('p1', 'p1', 'owner')")
  await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ('p1', 'owner', 'owner')")
})
after(async () => {
  if (skipWithoutPg) return
  await stopJobs?.(); await project?.close(); await bothost?.close(); stub?.close(); await t?.drop()
})

const as = (user: string) => {
  const now = Math.floor(Date.now() / 1000)
  return { authorization: `Bearer ${org.signer.sign({ iss: 'cloister', sub: user, org_id: ORG, device_id: `d_${user}`, policy_version: 1, iat: now, exp: now + 600, jti: randomUUID() })}` }
}
let n = 0
/** A project member; with `device`, an approved device that runs their bot and was seen just now. */
async function memberWith(device: boolean) {
  const u = `m${++n}`
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1)', [u])
  await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [`d_${u}`, u])
  await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ('p1', $1, 'member')", [u])
  if (device) await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state, last_seen) VALUES ($1, $2, 'device', $3, 'standby', now())", [`bi_${u}`, u, `d_${u}`])
  return u
}
/** Waits until the outbox has sent (or given up on) everything queued for the Issue. */
async function drained(issue: string) {
  for (const end = Date.now() + 10_000; ; await new Promise(r => setTimeout(r, 25))) {
    const left = (await t.db.query('SELECT seq, payload->>\'kind\' AS kind, last_error FROM project_outbox WHERE issue_id = $1 AND sent_at IS NULL', [issue])).rows
    if (!left.length) return
    assert.ok(Date.now() < end, `outbox still holds ${JSON.stringify(left)}`)
  }
}
const triggerOf = (event: string) => 'trg_project_' + createHash('sha256').update(event).digest('hex').slice(0, 32)

test('every generation dispatched to a device reaches the bot host, and every command it takes is a human:false Trigger of the org bot, once (B128, B136)', { skip: skipWithoutPg }, async () => {
  // The Issue's assignees in turn (created for the first, reassigned to each next), each with or without a device that
  // runs their bot: with one, the generation goes straight to it; without, it waits on an offer and nothing is sent.
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }), async devices => {
    const members: string[] = []
    for (const d of devices) members.push(await memberWith(d))
    const r = await project.inject({ method: 'POST', url: '/v1/projects/p1/issues', headers: as('owner'), payload: { title: 'write it up', body: 'notes', assignee: members[0], kind: 'file' } })
    assert.equal(r.statusCode, 201, r.body)
    const issue = r.json().id
    await drained(issue)
    for (const m of members.slice(1)) {
      const a = await project.inject({ method: 'POST', url: `/v1/projects/p1/issues/${issue}/assign`, headers: as('owner'), payload: { assignee: m } })
      assert.ok(a.statusCode < 300, a.body)
      await drained(issue)
    }
    const what = `devices ${JSON.stringify(devices)}`
    const sent = (await t.db.query('SELECT payload, last_error FROM project_outbox WHERE issue_id = $1 ORDER BY seq', [issue])).rows
    const assigned = sent.filter(s => s.payload.kind === 'issue.assigned')
    // B128: a dispatch to a device is live, never superseded, and the bot host takes it for that generation.
    assert.deepEqual(assigned.map(s => s.payload.generation), devices.flatMap((d, g) => d ? [g + 1] : []), `${what}: one dispatch per generation that went to a device`)
    for (const s of sent) assert.equal(s.last_error, null, `${what}: ${s.payload.kind} of generation ${s.payload.generation} went out (${s.last_error})`)
    const dispatches = (await t.db.query('SELECT generation, org_user_id, trigger_id FROM bot_project_dispatches WHERE issue_id = $1 ORDER BY generation', [issue])).rows
    assert.deepEqual(dispatches.map(d => [d.generation, d.org_user_id, d.trigger_id]), assigned.map(s => [s.payload.generation, s.payload.org_user_id, triggerOf(s.payload.event_id)]),
      `${what}: the bot host records each dispatch`)
    for (const s of assigned) {
      const own = (await t.db.query('SELECT 1 FROM bot_triggers WHERE org_user_id = $1 AND trigger_id = $2', [s.payload.org_user_id, triggerOf(s.payload.event_id)])).rowCount
      assert.equal(own, 1, `${what}: the assignee's bot got generation ${s.payload.generation}`)
    }
    // B136: each command the bot host took is one machine-made Trigger of the org bot naming the Issue.
    const taken = (await t.db.query("SELECT event_id, command->>'kind' AS kind FROM bot_project_events WHERE command->>'issue_id' = $1", [issue])).rows
      .filter(e => e.kind !== 'issue.notify' && e.kind !== 'plan.update')
    assert.ok(taken.length >= assigned.length, `${what}: the bot host took the dispatches`)
    const org = (await t.db.query("SELECT trigger FROM bot_triggers WHERE org_user_id = 'org:bot' AND trigger->'meta'->>'issue_id' = $1", [issue])).rows.map(r => r.trigger)
    assert.deepEqual(org.map(g => g.meta.event_id).sort(), taken.map(e => e.event_id).sort(), `${what}: one org bot Trigger per command taken (${taken.map(e => e.kind)})`)
    for (const g of org) {
      assert.equal(g.human, false, 'machine-made, not a person\'s request')
      assert.equal(g.source, 'project')
      assert.equal(g.meta.issue_id, issue)
    }
  }), { numRuns: 15 })
})
