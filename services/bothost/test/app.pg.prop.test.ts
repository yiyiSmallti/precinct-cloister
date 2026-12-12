// Postgres-backed property tests for the bot host's HTTP API (app.ts, bot.ts) through the service's own buildApp,
// against a throwaway database built from the services' own migrations. Skipped without DATABASE_URL
// (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B66 the switch-to-cloud action of an offline notice took effect each time it was pressed (or WeCom repeated the
//       callback), so an old card could take the bot away from a device the member chose afterwards
//   B30 the active device could post the outbox of a turn that a switch had cancelled (and requeued), or of a turn
//       given to another instance: only an open (or already closed) turn of this instance is answered
//   B28 a transaction that published to the active device and then to all of the member's devices (a turn, then the
//       offline notice) took the per-device publish locks out of device order, so it deadlocked with a concurrent
//       publish to all devices: every publisher now takes all of the member's device locks in device order first
//   B29 while a turn was already out to the active device, a new message produced no offline notice for a device that
//       had gone offline meanwhile
//   B65 a business token outlives its sandbox by up to an hour and still launched tasks and posted deliveries for a
//       member who had left; and a task created while the departure was committing kept running
//   B114 resuming a member's project task from its public task card took the device-lease path; it must resume the
//        recorded run through the orchestrator's project endpoint, and only while the dispatch is still current
//   B135 (1) a dispatch for a project Issue moved the workspace lease to the task before checking the Issue, so a
//        refused dispatch left the device without its lease; (2) a member whose cloud bot was active and had already
//        run lost it to the first device they registered (it became primary)
// Sync and the orchestrator are one in-test HTTP stub server: it confirms the revision, hands over the lease, creates
// the task and records cancels. The departure "commits while the task is being created" by setting left_at from the
// stub while bothost waits on the revision check.
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { freshDb, orgSigner, skipWithoutPg, waitForLockWaiters, type TestDb } from '../../access/test/pg-harness.ts'

let t: TestDb, app: any, bot: any, project: any, server: Server
const org = orgSigner()
const biz = generateKeyPairSync('ed25519')
let leases = 0
const stub = { cancels: [] as string[], created: [] as string[], calls: [] as { method: string; url: string; body: any }[], duringRevision: async (_user: string) => {},
  beforeCreate: async (_taskId: string) => {} }

function bizToken(sub: string, scope: string) {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const head = `${enc({ alg: 'EdDSA', typ: 'JWT' })}.${enc({ iss: 'cloister-orchestrator', sub, org_id: 'org1', scope, iat: now, exp: now + 600 })}`
  return `${head}.${sign(null, Buffer.from(head), biz.privateKey).toString('base64url')}`
}

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', async () => {
      const send = (code: number, body?: unknown) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(body === undefined ? '' : JSON.stringify(body)) }
      const url = req.url ?? ''
      stub.calls.push({ method: req.method ?? '', url, body: raw ? JSON.parse(raw) : undefined })
      if (/\/revisions\/\d+$/.test(url)) { await stub.duringRevision(String(req.headers['x-cloister-on-behalf-of'])); return send(200, { revision: 1 }) }
      if (url.endsWith('/transfer') || url.endsWith('/reclaim')) return send(200, { lease_token: `lt_${++leases}`, generation: leases, state: 'held' })
      if (url.startsWith('/v1/leases/')) return send(404, { error: 'not_found' })
      if (req.method === 'POST' && url === '/internal/v1/tasks') { const id = JSON.parse(raw).spec.task_id; await stub.beforeCreate(id); stub.created.push(id); return send(200, { task_id: id, state: 'pending' }) }
      const m = /^\/internal\/v1\/tasks\/([^/]+)\/cancel$/.exec(url)
      // A task the orchestrator has not created yet is not found, like the real one.
      if (m) { if (!stub.created.includes(m[1])) return send(404, { error: 'not_found' }); stub.cancels.push(m[1]); return send(200, {}) }
      return send(200, {})
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('@precinct/cloister-access/events')
  const cfg = {
    port: 0, host: '127.0.0.1', databaseUrl: t.url, orgId: 'org1', tokenKeyPem: org.publicPem,
    bizPublicKeyPem: biz.publicKey.export({ type: 'spki', format: 'pem' }).toString(), serviceToken: 'svc-token-for-tests',
    orchestratorUrl: base, syncUrl: base, dshVersion: '1.0.0', businessTokenTtlS: 600, presenceWindowS: 90, dailyHostPort: 0,
    dailyIdleS: 600, handOverS: 1, scheduleTickMs: 60_000, scheduleLateS: 600, localTasks: 'off', localTaskAnswerS: 600, timezone: 'Asia/Shanghai'
  }
  const { ensureEdition } = await import('@precinct/cloister-access/policy')
  await ensureEdition(t.db)
  ;({ app, bot, project } = buildApp({ cfg: cfg as any, db: t.db, events: new EventHub(t.db, t.url) }))
  await app.ready()
})
after(async () => { if (skipWithoutPg) return; await app?.close(); server?.close(); await t?.drop() })

let n = 0
async function user(left: boolean) {
  const u = `u${++n}`
  await t.db.query('INSERT INTO users(org_user_id, display_name, left_at) VALUES ($1, $1, $2)', [u, left ? new Date() : null])
  return u
}
const taskBody = (ws: string) => ({ workspace_id: ws, revision: 1, lease_token: 'lt_device', prompt: 'p', tier: 'standard',
  mandate_ref: { mandate_id: 'mdt_1', policy_version: 1, strength: 'explicit' }, data_class: 'internal' })
const LEFT = 'the member left the organization'

test('a business token acts for no one who has left: no task launch, no delivery; a current member is not refused for it (B65)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.constantFrom('task', 'delivery'), async (senderLeft, what) => {
    stub.duringRevision = async () => {}
    const sender = await user(senderLeft), to = await user(false)
    const before = stub.created.length
    const r = what === 'task'
      ? await app.inject({ method: 'POST', url: '/v1/tasks', headers: { authorization: `Bearer ${bizToken(sender, 'task.launch')}` }, payload: taskBody(`ws${n}`) })
      : await app.inject({ method: 'POST', url: '/v1/deliveries', headers: { authorization: `Bearer ${bizToken(sender, `inbox.post:${to}`)}` }, payload: { to_org_user_id: to, text: 'hello' } })
    const audited = (await t.db.query("SELECT count(*)::int AS n FROM audit WHERE actor = $1 AND action IN ('delivery.post', 'task.create')", [sender])).rows[0].n
    if (senderLeft) {
      assert.equal(r.statusCode, 403, `${what} for a departed member: ${r.body}`)
      assert.equal(r.json().message, LEFT)
      assert.equal(stub.created.length, before, 'no task was created on the orchestrator')
      assert.equal(audited, 0, 'nothing was done in their name')
    } else {
      assert.equal(r.statusCode, what === 'task' ? 201 : 202, `${what} for a current member: ${r.body}`)
      assert.equal(audited, 1)
    }
  }), { numRuns: 30 })
})

test('a task created while its member\'s departure commits is cancelled and refused (B65)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), async leavesMeanwhile => {
    const u = await user(false)
    stub.duringRevision = async who => { if (leavesMeanwhile && who === u) await t.db.query('UPDATE users SET left_at = now() WHERE org_user_id = $1', [u]) }
    const before = { created: stub.created.length, cancels: stub.cancels.length }
    const r = await app.inject({ method: 'POST', url: '/v1/tasks', headers: { authorization: `Bearer ${bizToken(u, 'task.launch')}` }, payload: taskBody(`ws${n}`) })
    const created = stub.created.slice(before.created), cancelled = stub.cancels.slice(before.cancels)
    if (leavesMeanwhile) {
      assert.equal(r.statusCode, 403, r.body)
      assert.deepEqual(cancelled, created, 'every task created for the departing member was cancelled')
    } else {
      assert.equal(r.statusCode, 201, r.body)
      assert.deepEqual(cancelled, [], 'nothing cancelled')
    }
  }), { numRuns: 20 })
})

test('the active device posts outbox only for an open or closed turn of its own instance, never a cancelled or foreign one (B30)', { skip: skipWithoutPg }, async () => {
  const turn = fc.record({ state: fc.constantFrom('open', 'done', 'cancelled'), mine: fc.boolean() })
  await fc.assert(fc.asyncProperty(fc.array(turn, { minLength: 1, maxLength: 4 }), fc.nat(4), async (turns, pick) => {
    const u = await user(false)
    const dev = `dev_${u}`, other = `dev_${u}_old`
    for (const d of [dev, other]) await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [d, u])
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state) VALUES ($1, $2, 'device', $3, 'active'), ($4, $2, 'device', $5, 'standby')",
      [`bi_${dev}`, u, dev, `bi_${other}`, other])
    // At most one open turn per member (bot_turns_one_open): later open ones count as done.
    let open = false
    const ids = []
    for (const [i, tu] of turns.entries()) {
      const state = tu.state === 'open' && open ? 'done' : tu.state; if (state === 'open') open = true
      const id = `turn_${u}_${i}`; ids.push({ id, state, mine: tu.mine })
      await t.db.query('INSERT INTO bot_turns(turn_id, org_user_id, instance_id, state) VALUES ($1, $2, $3, $4)', [id, u, tu.mine ? `bi_${dev}` : `bi_${other}`, state])
    }
    const target = pick < ids.length ? ids[pick] : { id: `turn_${u}_unknown`, state: 'none', mine: false }
    const now = Math.floor(Date.now() / 1000)
    const tok = org.signer.sign({ iss: 'cloister', sub: u, org_id: 'org1', device_id: dev, policy_version: 1, iat: now, exp: now + 600, jti: `j${n}` })
    const message = { id: `out_${u}`, channel: { source: 'client', thread: 'main', address: {} }, text: 'answer', kind: 'acknowledgement', at: new Date().toISOString() }
    const r = await app.inject({ method: 'POST', url: '/v1/bot/outbox', headers: { authorization: `Bearer ${tok}` }, payload: { turn_id: target.id, messages: [message] } })
    const ok = target.mine && (target.state === 'open' || target.state === 'done')
    const stored = (await t.db.query('SELECT count(*)::int AS n FROM bot_outbox WHERE org_user_id = $1', [u])).rows[0].n
    assert.equal(r.statusCode, ok ? 200 : 409, `turn ${target.state} of ${target.mine ? 'this' : 'another'} instance: ${r.body}`)
    assert.equal(stored, ok ? 1 : 0, 'the outbox holds the message exactly when it was accepted')
  }), { numRuns: 40 })
})

test('each offline notice switches the bot back to the cloud once; a repeated or old press never takes it from a device chosen later (B66)', { skip: skipWithoutPg }, async () => {
  // notice i: a new offline notice (its own message id); press i: the switch button of notice i is pressed (or WeCom
  // repeats that callback); device: the member makes their device the bot's primary again, from the device.
  const op = fc.oneof(fc.constant({ op: 'notice' as const, i: 0 }), fc.record({ op: fc.constant('press' as const), i: fc.nat(3) }), fc.constant({ op: 'device' as const, i: 0 }))
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 8 }), async ops => {
    const u = await user(false)
    const dev = `dev_${u}`
    await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [dev, u])
    await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state) VALUES ($1, $2, 'device', $3, 'active')", [`bi_${dev}`, u, dev])
    const now = Math.floor(Date.now() / 1000)
    const tok = org.signer.sign({ iss: 'cloister', sub: u, org_id: 'org1', device_id: dev, policy_version: 1, iat: now, exp: now + 600, jti: `j${n}` })
    const notices: string[] = [`out_offline_${u}_0`]
    const pressed = new Set<string>()
    let model: 'cloud' | 'device' = 'device'
    for (const o of ops) {
      if (o.op === 'notice') { notices.push(`out_offline_${u}_${notices.length}`); continue }
      if (o.op === 'device') {
        const r = await app.inject({ method: 'POST', url: `/v1/bot/instances/bi_${dev}/activate`, headers: { authorization: `Bearer ${tok}` }, payload: {} })
        assert.equal(r.statusCode, 200, r.body)
        model = 'device'
      } else {
        const m = notices[o.i % notices.length]
        const res = await bot.wecomAction(u, m, 'switch_to_cloud', 'deeplink')
        assert.equal(res.ok, true, res.label)
        if (!pressed.has(m)) { pressed.add(m); model = 'cloud' }
      }
      const active = (await t.db.query("SELECT kind FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [u])).rows[0]?.kind
      assert.equal(active, model, `after ${o.op} ${o.op === 'press' ? notices[o.i % notices.length] : ''}`)
    }
  }), { numRuns: 30 })
})

// ---------- device publishes and the offline notice (B28, B29) ----------
const PUBLISH_LOCK = 727003
async function withDevices(count: number, active: number) {
  const u = await user(false)
  const devs = Array.from({ length: count }, (_, i) => `${u}-d${i}`)
  for (const d of devs) await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [d, u])
  await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state) VALUES ($1, $2, 'device', $3, 'active')", [`bi_${devs[active]}`, u, devs[active]])
  return { u, devs }
}
const delivered = async (dev: string) => (await t.db.query('SELECT event FROM device_events WHERE device_id = $1 ORDER BY id', [dev])).rows.map(r => r.event)
const trig = (u: string, k: number) => ({ id: `trg_${u}_${k}`, source: 'client', threads: [{ source: 'client', id: 'main' }], actor: { source: 'client', id: u }, human: true, at: new Date().toISOString(), text: `m${k}` })

test('publishes to a member\'s devices never deadlock, and every device gets every event, however a turn and broadcasts interleave (B28)', { skip: skipWithoutPg }, async () => {
  const { tx } = await import('@precinct/cloister-access/db')
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.nat(), fc.integer({ min: 1, max: 2 }), async (count, a, casts) => {
    const active = 1 + (a % (count - 1)) // not the first device in device order
    const { u, devs } = await withDevices(count, active)
    // Hold the first device's publish lock so every publisher queues on it, broadcasts first, then the turn.
    const holder = await t.db.connect()
    await holder.query('BEGIN')
    await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [PUBLISH_LOCK, devs[0]])
    const runs: Promise<unknown>[] = []
    try {
      for (let i = 0; i < casts; i++) {
        runs.push(tx(t.db, c => bot.toUser(c, u, { type: 'outbox.message', message: { id: `cast_${u}_${i}` } })))
        await waitForLockWaiters(t.db, i + 1)
      }
      // A message for the member: a turn to the active (offline) device, then the offline notice to all devices.
      runs.push(tx(t.db, c => bot.route(c, u, trig(u, 0))))
      await waitForLockWaiters(t.db, casts + 1)
    } finally { await holder.query('COMMIT'); holder.release() }
    const results = await Promise.allSettled(runs)
    assert.deepEqual(results.map(r => r.status === 'rejected' ? String((r.reason as Error).message) : 'ok'), runs.map(() => 'ok'), 'no publisher failed')
    for (const [i, d] of devs.entries()) {
      const evs = await delivered(d)
      const casted = evs.filter(e => e.type === 'outbox.message' && String(e.message?.id).startsWith('cast_')).map(e => e.message.id).sort()
      assert.deepEqual(casted, Array.from({ length: casts }, (_, k) => `cast_${u}_${k}`), `device ${i} got every broadcast`)
      assert.equal(evs.filter(e => e.type === 'outbox.message' && String(e.message?.id).startsWith('out_offline')).length, 1, `device ${i} got the offline notice`)
      assert.equal(evs.filter(e => e.type === 'bot.turn').length, i === active ? 1 : 0, 'the turn went to the active device only')
    }
  }), { numRuns: 15 })
})

test('every offline spell of the active device gets one notice when messages wait on it, whether or not a turn is already out (B29)', { skip: skipWithoutPg }, async () => {
  const { tx } = await import('@precinct/cloister-access/db')
  const op = fc.constantFrom('message', 'offline', 'online', 'answer')
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 8 }), async ops => {
    const { u, devs: [dev] } = await withDevices(1, 0)
    const now = Math.floor(Date.now() / 1000)
    const auth = { authorization: `Bearer ${org.signer.sign({ iss: 'cloister', sub: u, org_id: 'org1', device_id: dev, policy_version: 1, iat: now, exp: now + 600, jti: `j${u}` })}` }
    await t.db.query('INSERT INTO device_presence(device_id, seen_at) VALUES ($1, now())', [dev])
    // The model: one notice per offline spell in which a message waits; the device answering ends the spell.
    let online = true, noticed = false, expected = 0, k = 0
    for (const o of ops) {
      if (o === 'offline' || o === 'online') {
        online = o === 'online'
        await t.db.query(`UPDATE device_presence SET seen_at = now() - interval '${online ? 0 : 1} hour' WHERE device_id = $1`, [dev])
      } else if (o === 'message') {
        await tx(t.db, c => bot.route(c, u, trig(u, ++k)))
        if (!online && !noticed) { noticed = true; expected++ }
      } else {
        const turn = (await t.db.query("SELECT turn_id FROM bot_turns WHERE org_user_id = $1 AND state = 'open'", [u])).rows[0]?.turn_id
        if (!turn) continue
        const r = await app.inject({ method: 'POST', url: '/v1/bot/outbox', headers: auth,
          payload: { turn_id: turn, messages: [{ id: `ans_${u}_${k}_${turn}`, channel: { source: 'client', thread: 'main', address: {} }, text: 'done', kind: 'acknowledgement', at: new Date().toISOString() }] } })
        assert.equal(r.statusCode, 200, r.body)
        // The answer ends the spell; the next turn (if messages wait) goes out in the same request.
        noticed = false
        const waiting = (await t.db.query('SELECT count(*)::int AS n FROM bot_triggers WHERE org_user_id = $1 AND NOT done', [u])).rows[0].n
        if (!online && waiting) { noticed = true; expected++ }
      }
    }
    const notices = (await t.db.query("SELECT count(*)::int AS n FROM bot_outbox WHERE org_user_id = $1 AND message_id LIKE 'out_offline%'", [u])).rows[0].n
    assert.equal(notices, expected, `ops ${JSON.stringify(ops)}`)
  }), { numRuns: 60, examples: [[['message', 'offline', 'message']]] })
})

const orgAuth = (u: string, dev: string) => {
  const now = Math.floor(Date.now() / 1000)
  return { authorization: `Bearer ${org.signer.sign({ iss: 'cloister', sub: u, org_id: 'org1', device_id: dev, policy_version: 1, iat: now, exp: now + 600, jti: `j${u}${++n}` })}` }
}

/** A dispatch through POST /v1/tasks for an Issue of the caller (own) or of someone else, in the given state.
 *  The Issue went to the assignee's device: its dispatch is live and their engine's Ticket for it was reassigned
 *  once, so the Ticket's current assignment is not its first one and not the Ticket id.
 *  `change` makes one part of an otherwise good project dispatch wrong. */
type DispatchChange = 'none' | 'device workspace' | 'lease token' | 'not a member' | 'other ticket' | 'no ticket'
  | 'ticket of another dispatch' | 'ticket not replicated' | 'dispatch stopped'
async function dispatchFor(state: string, own: boolean, change: DispatchChange = 'none') {
  stub.duringRevision = async () => {}
  const u = await user(false), other = await user(false)
  const issue = `iss_${n}`, pj = `pj_${u}`, ticket = `tkt_${n}`, trigger = `trg_${n}`, assignment = `asg_${n}_2`, assignee = own ? u : other
  await t.db.query('INSERT INTO projects(id, name, owner_id) VALUES ($1, $1, $2) ON CONFLICT DO NOTHING', [pj, u])
  if (change !== 'not a member') await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [pj, assignee])
  await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, state, generation, ticket_id, trigger_id)
    VALUES ($1, $2, $3, $4, 't', 'b', 'file', true, $5, 1, $6, $7)`, [issue, pj, u, assignee, state, change === 'other ticket' ? `tkt_other_${n}` : ticket, trigger])
  await t.db.query(`INSERT INTO bot_project_dispatches(project_id, issue_id, generation, org_user_id, trigger_id, after_seq, ticket_id, terminal_event_id, assignment)
    VALUES ($1, $2, 1, $3, $4, 0, $5, $6, '{}')`, [pj, issue, assignee, trigger, ticket, change === 'dispatch stopped' ? `evt_stop_${n}` : null])
  if (change !== 'ticket not replicated') await t.db.query('INSERT INTO bot_changes(org_user_id, seq, change) VALUES ($1, 1, $2)', [assignee,
    { table: 'ticket', op: 'upsert', pk: ticket, row: { value: JSON.stringify({ id: ticket,
      origin: { triggerId: change === 'ticket of another dispatch' ? `trg_other_${n}` : trigger },
      assignments: [{ id: `asg_${n}_1` }, { id: assignment }] }) } }])
  const from = stub.calls.length
  const { lease_token: _, ...rest } = taskBody(change === 'device workspace' ? `ws${n}` : pj)
  const payload = { ...rest, ...(change === 'lease token' ? { lease_token: 'lt_device' } : {}), ...(change === 'no ticket' ? {} : { ticket_id: ticket }), issue_id: issue }
  const r = await app.inject({ method: 'POST', url: '/v1/tasks', headers: { authorization: `Bearer ${bizToken(u, 'task.launch')}` }, payload })
  const calls = stub.calls.slice(from)
  return { r, u, other, pj, issue, ticket, trigger, assignment, moved: calls.filter(c => c.url.endsWith('/transfer') || c.url.endsWith('/reclaim')).length,
    created: calls.filter(c => c.method === 'POST' && c.url === '/internal/v1/tasks').map(c => c.body) }
}

test('a dispatch for a project Issue that is refused leaves the workspace lease with the device: the Issue is checked before the lease moves (B135)', { skip: skipWithoutPg }, async () => {
  const refusedCase = fc.oneof(
    fc.tuple(fc.constantFrom('pending', 'awaiting', 'assigned', 'closed', 'completed'), fc.boolean()),
    fc.tuple(fc.constantFrom('running', 'waiting', 'blocked', 'review'), fc.constant(false)))
  await fc.assert(fc.asyncProperty(refusedCase, async ([state, own]) => {
    const { r, moved } = await dispatchFor(state, own)
    const what = `issue ${state}, ${own ? 'own' : 'someone else\'s'}: ${r.statusCode} ${r.body}`
    assert.equal(r.statusCode, own ? 409 : 403, what)
    assert.equal(moved, 0, `${what}: the lease moved`)
  }), { numRuns: 30 })
})

test('a dispatch for a started Issue of the caller launches a project task in the project workspace, and no workspace lease moves', { skip: skipWithoutPg }, async () => {
  const started = fc.constantFrom('running', 'waiting', 'blocked', 'review')
  const change = fc.constantFrom<DispatchChange>('none', 'none', 'device workspace', 'lease token', 'not a member', 'other ticket', 'no ticket',
    'ticket of another dispatch', 'ticket not replicated', 'dispatch stopped')
  const expected: Record<DispatchChange, number> = { 'none': 201, 'device workspace': 400, 'lease token': 400, 'not a member': 403, 'other ticket': 409,
    'no ticket': 409, 'ticket of another dispatch': 409, 'ticket not replicated': 409, 'dispatch stopped': 409 }
  await fc.assert(fc.asyncProperty(started, change, async (state, what) => {
    const { r, moved, created, pj, issue, ticket, assignment } = await dispatchFor(state, true, what)
    const label = `issue ${state}, ${what}: ${r.statusCode} ${r.body}`
    assert.equal(r.statusCode, expected[what], label)
    assert.equal(moved, 0, `${label}: a workspace lease moved`)
    if (what !== 'none') return assert.equal(created.length, 0, `${label}: a task was created`)
    assert.equal(created.length, 1, label)
    const { spec, return_to } = created[0]
    assert.equal(return_to, null)
    assert.equal(spec.workspace_id, pj)
    assert.equal(spec.lease_token, '')
    assert.deepEqual(spec.workspace_source, { kind: 'sync', workspace_id: pj, revision: 0 })
    // The engine's current assignment of the Ticket: repository access and file deliveries match the task by it.
    assert.deepEqual(spec.project, { project_id: pj, issue_id: issue, generation: 1, assignment_id: assignment, kind: 'file' })
    assert.equal(spec.ticket_id, ticket)
  }), { numRuns: 50 })
})

test('a task dispatched from the device for an Issue is cancelled when the Issue is stopped, reassigned, withdrawn, settled or loses its member', { skip: skipWithoutPg }, async () => {
  const change = fc.constantFrom('none', 'none', 'stop', 'reassigned', 'withdrawn', 'closed', 'left the project', 'left the organization')
  await fc.assert(fc.asyncProperty(change, async what => {
    const { r, created, u, other, pj, issue, ticket, trigger } = await dispatchFor('running', true)
    assert.equal(r.statusCode, 201, r.body)
    const task = created[0].spec.task_id
    if (what === 'stop') {
      const stop = await app.inject({ method: 'POST', url: '/internal/v1/bot/project', headers: { authorization: 'Bearer svc-token-for-tests' },
        payload: { event_id: `evt_stop_${task}`, project_id: pj, issue_id: issue, org_user_id: u, actor: u, generation: 1,
          expected_trigger_id: trigger, expected_ticket_id: ticket, kind: 'thread.stop', reason: 'withdrawn' } })
      assert.equal(stop.statusCode, 202, stop.body)
    }
    if (what === 'reassigned') await t.db.query('UPDATE issues SET assignee = $2, generation = 2, ticket_id = NULL, trigger_id = NULL WHERE id = $1', [issue, other])
    if (what === 'withdrawn') await t.db.query("UPDATE issues SET state = 'pending', generation = 2, ticket_id = NULL, trigger_id = NULL WHERE id = $1", [issue])
    if (what === 'closed') await t.db.query("UPDATE issues SET state = 'closed' WHERE id = $1", [issue])
    if (what === 'left the project') await t.db.query('DELETE FROM project_members WHERE project_id = $1 AND user_id = $2', [pj, u])
    if (what === 'left the organization') await t.db.query('UPDATE users SET left_at = now() WHERE org_user_id = $1', [u])
    await project.cancelPending(u)
    // A stop also starts a cancel pass of its own, which may hold the row while this one skips it.
    for (let i = 0; i < 50 && what !== 'none' && !stub.cancels.includes(task); i++) await new Promise(r => setTimeout(r, 100))
    const cancelled = stub.cancels.includes(task)
    assert.equal(cancelled, what !== 'none', `${what}: the task was ${cancelled ? '' : 'not '}cancelled`)
    // Once ended, the task does not resume either.
    if (what === 'stop' || what === 'none') {
      const dev = `${u}-d1`
      await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved') ON CONFLICT DO NOTHING", [dev, u])
      await t.db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run, snapshot_id) VALUES ($1, $2, $3, $4, 'paused', 's', 1, 'snap_1')",
        [task, u, pj, created[0].spec])
      const resumed = await app.inject({ method: 'POST', url: `/v1/tasks/${task}/resume`, headers: orgAuth(u, dev), payload: {} })
      assert.equal(resumed.statusCode < 300, what === 'none', `${what}: resume ${resumed.statusCode} ${resumed.body}`)
    }
  }), { numRuns: 30 })
})

test('a device-dispatched task whose cancel found nothing while its creation was slow is cancelled once the creation lands', { skip: skipWithoutPg }, async () => {
  // The Issue is withdrawn while the orchestrator is still creating the task, long enough that the cancel sweep takes
  // the orchestrator's 404 as "never started" and marks the record cancelled. The creation then succeeds anyway.
  const change = fc.constantFrom('withdrawn', 'reassigned', 'closed')
  await fc.assert(fc.asyncProperty(change, async what => {
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(r => { release = r }), inCreate = new Promise<void>(r => { entered = r })
    stub.beforeCreate = async () => { entered(); await gate }
    try {
      const pending = dispatchFor('running', true)
      await inCreate
      const row = (await t.db.query('SELECT task_id, org_user_id, issue_id FROM bot_device_project_tasks ORDER BY created_at DESC LIMIT 1')).rows[0]
      const other = await user(false)
      if (what === 'withdrawn') await t.db.query("UPDATE issues SET state = 'pending', generation = 2, ticket_id = NULL, trigger_id = NULL WHERE id = $1", [row.issue_id])
      if (what === 'reassigned') await t.db.query('UPDATE issues SET assignee = $2, generation = 2, ticket_id = NULL, trigger_id = NULL WHERE id = $1', [row.issue_id, other])
      if (what === 'closed') await t.db.query("UPDATE issues SET state = 'closed' WHERE id = $1", [row.issue_id])
      await t.db.query("UPDATE bot_device_project_tasks SET created_at = now() - interval '2 minutes' WHERE task_id = $1", [row.task_id])
      await project.cancelPending(row.org_user_id)
      const marked = (await t.db.query('SELECT cancelled FROM bot_device_project_tasks WHERE task_id = $1', [row.task_id])).rows[0]
      assert.equal(marked.cancelled, true, `${what}: the sweep took the 404 as never started`)
      release()
      const { r } = await pending
      assert.equal(r.statusCode, 409, `${what}: ${r.statusCode} ${r.body}`)
      for (let i = 0; i < 50 && !stub.cancels.includes(row.task_id); i++) await new Promise(res => setTimeout(res, 100))
      assert.ok(stub.cancels.includes(row.task_id), `${what}: the task created after its cancel was never cancelled`)
    } finally {
      stub.beforeCreate = async () => {}
      release?.()
    }
  }), { numRuns: 6 })
})

test('a member\'s first device becomes primary only when their cloud bot has not run yet (B135)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('none', 'unused', 'runner', 'turn'), async cloud => {
    const u = await user(false), dev = `${u}-d1`
    await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [dev, u])
    if (cloud !== 'none') await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active')", [`bi_cloud_${u}`, u])
    if (cloud === 'runner') await t.db.query("INSERT INTO bot_daily_runners(org_user_id, runner_id) VALUES ($1, 'run_1')", [u])
    if (cloud === 'turn') await t.db.query("INSERT INTO bot_turns(turn_id, org_user_id, instance_id, state, closed_at) VALUES ($1, $2, $3, 'done', now())", [`turn_${u}`, u, `bi_cloud_${u}`])
    const r = await app.inject({ method: 'POST', url: '/v1/bot/instances', headers: orgAuth(u, dev), payload: { device_id: dev, display_name: 'pc' } })
    assert.equal(r.statusCode, 201, r.body)
    const active = (await t.db.query("SELECT kind FROM bot_instances WHERE org_user_id = $1 AND state = 'active'", [u])).rows.map(x => x.kind)
    assert.deepEqual(active, [cloud === 'runner' || cloud === 'turn' ? 'cloud' : 'device'], `cloud bot ${cloud}`)
  }), { numRuns: 12 })
})

test('a project task resumes from its task card through the project endpoint, and only while its dispatch is current (B114)', { skip: skipWithoutPg }, async () => {
  // What changed since the task paused: nothing, or one thing that makes its dispatch no longer current.
  const change = fc.constantFrom('none', 'cancelled', 'stopped', 'reassigned', 'closed', 'not a member', 'offer withdrawn')
  await fc.assert(fc.asyncProperty(change, async what => {
    const u = await user(false), dev = `${u}-d1`, pj = `pj_${u}`, issue = `iss_${u}`, tkt = `tkt_${u}`, trg = `trg_${u}`, task = `task_${u}`
    await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [dev, u])
    await t.db.query('INSERT INTO projects(id, name, owner_id) VALUES ($1, $1, $2)', [pj, u])
    if (what !== 'not a member') await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ($1, $2, 'owner')", [pj, u])
    await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, state, generation, ticket_id, trigger_id)
      VALUES ($1, $2, $3, $3, 't', 'b', 'file', true, $4, 1, $5, $6)`, [issue, pj, u, what === 'closed' ? 'closed' : 'running', tkt, trg])
    // The cloud offer the assignee accepted (a project task runs in the cloud for an accepted cloud offer).
    await t.db.query("INSERT INTO project_assignment_offers(issue_id, generation, assignee, status, mode) VALUES ($1, 1, $2, $3, 'cloud')", [issue, u, what === 'offer withdrawn' ? 'cancelled' : 'running'])
    await t.db.query('INSERT INTO bot_change_heads(org_user_id, last_seq) VALUES ($1, 1)', [u])
    await t.db.query('INSERT INTO bot_changes(org_user_id, seq, change) VALUES ($1, 1, $2)', [u,
      { table: 'ticket', op: 'upsert', pk: tkt, row: { value: JSON.stringify({ id: tkt, origin: { triggerId: trg }, assignments: [{ id: 'asg_1' }, ...(what === 'reassigned' ? [{ id: 'asg_2' }] : [])] }) } }])
    await t.db.query(`INSERT INTO bot_project_dispatches(project_id, issue_id, generation, org_user_id, trigger_id, after_seq, ticket_id, terminal_event_id, assignment)
      VALUES ($1, $2, 1, $3, $4, 0, $5, $6, '{}')`, [pj, issue, u, trg, tkt, what === 'stopped' ? 'evt_stop' : null])
    await t.db.query(`INSERT INTO bot_project_tasks(org_user_id, assignment_id, ticket_id, trigger_id, task_id, spec, launched, cancel_requested)
      VALUES ($1, 'asg_1', $2, $3, $4, '{}', true, $5)`, [u, tkt, trg, task, what === 'cancelled'])
    const spec = { task_id: task, org_id: 'org1', org_user_id: u, workspace_id: pj, ticket_id: tkt, executor: { kind: 'cloud', tier: 'standard' },
      project: { project_id: pj, issue_id: issue, generation: 1, kind: 'file', assignment_id: 'asg_1' } }
    await t.db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run, snapshot_id) VALUES ($1, $2, $3, $4, 'paused', 's', 2, 'snap_1')", [task, u, pj, spec])
    const from = stub.calls.length
    const r = await app.inject({ method: 'POST', url: `/v1/tasks/${task}/resume`, headers: orgAuth(u, dev), payload: {} })
    const calls = stub.calls.slice(from)
    const resumed = calls.filter(c => c.url === `/internal/v1/tasks/${task}/project/resume`)
    if (what === 'none') {
      assert.ok(r.statusCode < 300, r.body)
      assert.deepEqual(resumed.map(c => c.body), [{ project_id: pj, issue_id: issue, assignment_id: 'asg_1', expected_run: 2 }], 'the recorded run resumes through the project endpoint')
    } else {
      assert.equal(r.statusCode, 404, `${what}: ${r.body}`)
      assert.equal(resumed.length, 0, what)
    }
    assert.deepEqual(calls.filter(c => c.url.startsWith('/v1/leases/')).map(c => c.url), [], `${what}: no workspace lease is touched`)
  }), { numRuns: 18 })
})

test('a project task dispatched from the device resumes through the project endpoint while its Issue is still the caller\'s and started', { skip: skipWithoutPg }, async () => {
  const change = fc.constantFrom('none', 'closed', 'awaiting', 'reassigned', 'not a member', 'left', 'other ticket', 'next generation',
    'stopped', 'dispatch ended', 'assignment superseded')
  await fc.assert(fc.asyncProperty(change, async what => {
    const u = await user(false), other = await user(false), dev = `${u}-d1`, pj = `pj_${u}`, issue = `iss_${u}`, tkt = `tkt_${u}`, task = `task_${u}`, trg = `trg_${u}`
    await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [dev, u])
    await t.db.query('INSERT INTO projects(id, name, owner_id) VALUES ($1, $1, $2)', [pj, u])
    if (what !== 'not a member') await t.db.query("INSERT INTO project_members(project_id, user_id, role) VALUES ($1, $2, 'owner')", [pj, u])
    const state = what === 'closed' ? 'closed' : what === 'awaiting' ? 'awaiting' : 'running'
    await t.db.query(`INSERT INTO issues(id, project_id, creator, assignee, title, body, kind, review, state, generation, ticket_id, trigger_id)
      VALUES ($1, $2, $3, $4, 't', 'b', 'file', true, $5, $6, $7, $8)`,
    [issue, pj, u, what === 'reassigned' ? other : u, state, what === 'next generation' ? 2 : 1, what === 'other ticket' ? `${tkt}_b` : tkt, trg])
    await t.db.query(`INSERT INTO bot_project_dispatches(project_id, issue_id, generation, org_user_id, trigger_id, after_seq, ticket_id, terminal_event_id, assignment)
      VALUES ($1, $2, 1, $3, $4, 0, $5, $6, '{}')`, [pj, issue, u, trg, tkt, what === 'dispatch ended' ? `evt_${u}` : null])
    await t.db.query('INSERT INTO bot_changes(org_user_id, seq, change) VALUES ($1, 1, $2)', [u,
      { table: 'ticket', op: 'upsert', pk: tkt, row: { value: JSON.stringify({ id: tkt, origin: { triggerId: trg },
        assignments: [{ id: 'asg_1' }, ...(what === 'assignment superseded' ? [{ id: 'asg_2' }] : [])] }) } }])
    await t.db.query(`INSERT INTO bot_device_project_tasks(task_id, org_user_id, trigger_id, project_id, issue_id, generation, ticket_id, assignment_id, launched, cancel_requested)
      VALUES ($1, $2, $3, $4, $5, 1, $6, 'asg_1', true, $7)`, [task, u, trg, pj, issue, tkt, what === 'stopped'])
    const spec = { task_id: task, org_id: 'org1', org_user_id: u, workspace_id: pj, ticket_id: tkt, executor: { kind: 'cloud', tier: 'standard' },
      project: { project_id: pj, issue_id: issue, generation: 1, kind: 'file', assignment_id: 'asg_1' } }
    await t.db.query("INSERT INTO tasks(task_id, org_user_id, workspace_id, spec, state, session_id, run, snapshot_id) VALUES ($1, $2, $3, $4, 'paused', 's', 2, 'snap_1')", [task, u, pj, spec])
    if (what === 'left') await t.db.query('UPDATE users SET left_at = now() WHERE org_user_id = $1', [u])
    const from = stub.calls.length
    const r = await app.inject({ method: 'POST', url: `/v1/tasks/${task}/resume`, headers: orgAuth(u, dev), payload: {} })
    const calls = stub.calls.slice(from)
    const resumed = calls.filter(c => c.url === `/internal/v1/tasks/${task}/project/resume`)
    if (what === 'none') {
      assert.ok(r.statusCode < 300, r.body)
      assert.deepEqual(resumed.map(c => c.body), [{ project_id: pj, issue_id: issue, assignment_id: 'asg_1', expected_run: 2 }])
    } else {
      assert.ok(r.statusCode >= 400, `${what}: ${r.statusCode} ${r.body}`)
      assert.equal(resumed.length, 0, what)
    }
    assert.deepEqual(calls.filter(c => c.url.startsWith('/v1/leases/')).map(c => c.url), [], `${what}: no workspace lease is touched`)
  }), { numRuns: 33 })
})

test('a plan button reports once without sending a second human message; other ticket buttons still follow up', { skip: skipWithoutPg }, async () => {
  const { u, devs } = await withDevices(1, 0)
  for (const kind of ['confirm', 'reject', 'later', 'ordinary']) {
    const message = { id: 'out_' + kind, ticketId: 't1', channel: { source: 'client', thread: 'main', address: {} },
      settlement: 'report', meta: kind === 'ordinary' ? {} : { plan: 't1' },
      actions: [{ id: 'choice', kind: kind === 'ordinary' ? 'confirm' : kind, label: 'choice' }] }
    await t.db.query('INSERT INTO bot_outbox(org_user_id, message_id, message) VALUES ($1, $2, $3)', [u, message.id, message])
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({ method: 'POST', url: '/v1/bot/actions/choice', headers: orgAuth(u, devs[0]),
        payload: { message_id: message.id, kind: message.actions[0].kind } })
      assert.equal(res.statusCode, 204, res.body)
    }
    assert.equal((await t.db.query('SELECT 1 FROM bot_actions WHERE org_user_id = $1 AND message_id = $2 AND report', [u, message.id])).rowCount, 1)
    assert.equal((await t.db.query('SELECT 1 FROM bot_triggers WHERE org_user_id = $1', [u])).rowCount, kind === 'ordinary' ? 1 : 0)
  }
})
