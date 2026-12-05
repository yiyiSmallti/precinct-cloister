// Postgres-backed property tests for the bot host's HTTP API (app.ts, bot.ts) through the service's own buildApp,
// against a throwaway database built from the services' own migrations. Skipped without DATABASE_URL
// (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B66 the switch-to-cloud action of an offline notice took effect each time it was pressed (or WeCom repeated the
//       callback), so an old card could take the bot away from a device the member chose afterwards
//   B30 the active device could post the outbox of a turn that a switch had cancelled (and requeued), or of a turn
//       given to another instance: only an open (or already closed) turn of this instance is answered
//   B65 a business token outlives its sandbox by up to an hour and still launched tasks and posted deliveries for a
//       member who had left; and a task created while the departure was committing kept running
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
import { freshDb, orgSigner, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

let t: TestDb, app: any, bot: any, server: Server
const org = orgSigner()
const biz = generateKeyPairSync('ed25519')
let leases = 0
const stub = { cancels: [] as string[], created: [] as string[], duringRevision: async (_user: string) => {} }

function bizToken(sub: string, scope: string) {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const head = `${enc({ alg: 'EdDSA', typ: 'JWT' })}.${enc({ iss: 'cloister-orchestrator', sub, org_id: 'org1', scope, iat: now, exp: now + 600 })}`
  return `${head}.${sign(null, Buffer.from(head), biz.privateKey).toString('base64url')}`
}

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', async () => {
      const send = (code: number, body?: unknown) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(body === undefined ? '' : JSON.stringify(body)) }
      const url = req.url ?? ''
      if (/\/revisions\/\d+$/.test(url)) { await stub.duringRevision(String(req.headers['x-cloister-on-behalf-of'])); return send(200, { revision: 1 }) }
      if (url.endsWith('/transfer') || url.endsWith('/reclaim')) return send(200, { lease_token: `lt_${++leases}`, generation: leases, state: 'held' })
      if (url.startsWith('/v1/leases/')) return send(404, { error: 'not_found' })
      if (req.method === 'POST' && url === '/internal/v1/tasks') { const id = JSON.parse(raw).spec.task_id; stub.created.push(id); return send(200, { task_id: id, state: 'pending' }) }
      const m = /^\/internal\/v1\/tasks\/([^/]+)\/cancel$/.exec(url)
      if (m) { stub.cancels.push(m[1]); return send(200, {}) }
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
  ;({ app, bot } = buildApp({ cfg: cfg as any, db: t.db, events: new EventHub(t.db, t.url) }))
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
