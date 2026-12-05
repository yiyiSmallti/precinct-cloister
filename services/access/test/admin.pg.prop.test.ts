// Postgres-backed property tests for access's device decisions, policy writes, gateway policy and leave exports
// (app.ts), against a throwaway database built from the services' own migrations. Failures in the middle of a
// transaction are injected from the database (a temporary trigger that raises), not by changing the service.
// Skipped without DATABASE_URL (see pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B22 approve/reject/revoke wrote the device state, its audit record and its events separately: a failure left a
//       half-applied decision (e.g. revoked with no wipe on record)
//   B24 a policy update, its audit record and its policy.updated events were not one transaction
//   B49 models.data_class_routing did not narrow the allowed model groups
//   B52 /v1/gateway/resolve used the class the workspace had when the token was issued, and ignored a policy that
//       turned local execution off after issue
//   B62 the leave export: a device the departure revoked could not fetch it, and administrators could read it
//       whatever memory.admin_access said
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { V1_DIR } from '@precinct/cloister-contracts'
import { freshDb, skipWithoutPg, type TestDb } from './pg-harness.ts'

const ORG = 'org_prop'
const ADMIN = 'admin-token-for-tests', GW = 'gateway-secret-for-tests'
const admin = { authorization: `Bearer ${ADMIN}` }
const BASE = JSON.parse(readFileSync(`${V1_DIR}/examples/valid/policy.snapshot.json`, 'utf8')).rules
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
let t: TestDb, app: any, signer: any

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync'])
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('../src/events.ts')
  const { ensureEdition } = await import('../src/policy.ts')
  const { TokenSigner } = await import('../src/crypto.ts')
  await ensureEdition(t.db)
  const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  signer = new TokenSigner(signingKeyPem)
  app = buildApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: ORG, signingKeyPem, kek: randomBytes(32),
    adminToken: ADMIN, gatewaySecret: GW, clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db: t.db, events: new EventHub(t.db, t.url) })
  await app.ready()
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop() })

const json = (r: any) => JSON.parse(r.body)
const putPolicy = async (rules: unknown) => {
  const r = await app.inject({ method: 'PUT', url: '/v1/admin/policy/layers/edition/default', headers: admin, payload: { rules } })
  assert.equal(r.statusCode, 200, r.body)
}
let n = 0
async function member(states: string[]) {
  const u = `m${++n}`
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1)', [u])
  const devs = []
  for (const [i, st] of states.entries()) {
    const d = `dev_${u}_${i}`, rt = `rt_${randomBytes(8).toString('hex')}`
    await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', $3)", [d, u, st])
    await t.db.query('INSERT INTO refresh_tokens(token_hash, device_id) VALUES ($1, $2)', [sha(rt), d])
    const now = Math.floor(Date.now() / 1000)
    devs.push({ d, rt, auth: { authorization: `Bearer ${signer.sign({ iss: 'cloister', sub: u, org_id: ORG, device_id: d, policy_version: 1, iat: now, exp: now + 900, jti: randomBytes(6).toString('hex') })}` } })
  }
  return { u, devs }
}
/** Makes the next audit records of these actions fail inside their transaction, until the returned function is called. */
async function failAudit(actionPrefix: string) {
  const fn = `prop_fail_${randomBytes(4).toString('hex')}`
  await t.db.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.action LIKE '${actionPrefix}%' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`)
  await t.db.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON audit FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
  return async () => { await t.db.query(`DROP TRIGGER ${fn} ON audit`); await t.db.query(`DROP FUNCTION ${fn}()`) }
}
const eventsOf = async (d: string) => (await t.db.query('SELECT event->>\'type\' AS type FROM device_events WHERE device_id = $1 ORDER BY id', [d])).rows.map(r => r.type)

test('a device decision lands whole or not at all: state, audit record and events together (B22)', { skip: skipWithoutPg }, async () => {
  const NEXT: Record<string, Record<string, string>> = { pending: { approve: 'approved', reject: 'rejected', revoke: 'revoked' }, approved: { revoke: 'revoked', approve: '', reject: '' } }
  await fc.assert(fc.asyncProperty(fc.constantFrom('pending', 'approved'), fc.constantFrom('approve', 'reject', 'revoke'), fc.boolean(), async (state, action, fails) => {
    const { devs: [dev] } = await member([state])
    const auditBefore = Number((await t.db.query('SELECT count(*) AS n FROM audit WHERE record->>\'resource\' = $1', [`device:${dev.d}`])).rows[0].n)
    const undo = fails ? await failAudit('device.') : async () => {}
    let r
    try { r = await app.inject({ method: 'POST', url: `/v1/admin/devices/${dev.d}/${action}`, headers: admin }) } finally { await undo() }
    const next = NEXT[state][action]
    const now = (await t.db.query('SELECT state FROM devices WHERE device_id = $1', [dev.d])).rows[0].state
    const audits = Number((await t.db.query('SELECT count(*) AS n FROM audit WHERE record->>\'resource\' = $1', [`device:${dev.d}`])).rows[0].n) - auditBefore
    if (!next || fails) {
      assert.equal(r.statusCode, next ? 500 : 409, r.body)
      assert.equal(now, state, 'state unchanged'); assert.equal(audits, 0); assert.deepEqual(await eventsOf(dev.d), [], 'no events')
    } else {
      assert.equal(r.statusCode, 200, r.body)
      assert.equal(now, next); assert.equal(audits, 1)
      assert.deepEqual(await eventsOf(dev.d), next === 'revoked' ? ['device.state', 'wipe'] : ['device.state'])
    }
  }), { numRuns: 40 })
})

test('a policy update lands whole or not at all: the layer, its audit record and policy.updated (B24)', { skip: skipWithoutPg }, async () => {
  const { devs: [dev] } = await member(['approved'])
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 9 }), fc.boolean(), async (max, fails) => {
    const before = (await t.db.query("SELECT version, rules FROM policy_layers WHERE level = 'edition'")).rows[0]
    const evBefore = (await eventsOf(dev.d)).length
    const undo = fails ? await failAudit('policy.') : async () => {}
    let r
    try { r = await app.inject({ method: 'PUT', url: '/v1/admin/policy/layers/edition/default', headers: admin, payload: { rules: { ...BASE, devices: { ...BASE.devices, max_devices_per_user: max } } } }) }
    finally { await undo() }
    const after = (await t.db.query("SELECT version, rules FROM policy_layers WHERE level = 'edition'")).rows[0]
    const evs = (await eventsOf(dev.d)).slice(evBefore)
    if (fails) {
      assert.equal(r.statusCode, 500)
      assert.deepEqual(after, before, 'the served layer is unchanged'); assert.deepEqual(evs, [])
    } else {
      assert.equal(r.statusCode, 200, r.body)
      assert.equal(after.rules.devices.max_devices_per_user, max); assert.deepEqual(evs, ['policy.updated'])
    }
  }), { numRuns: 30 })
})

const CLASSES = ['public', 'internal', 'confidential']
const GROUPS = ['local-daily', 'local-general', 'external-strong', 'external-fast', 'byo-x']
const glob = (p: string) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
test('resolve answers with the workspace\'s class now, its routed model groups, and the policy now (B49, B52)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(
    fc.subarray(GROUPS), fc.dictionary(fc.constantFrom(...CLASSES), fc.array(fc.constantFrom('local-*', 'external-*', '*', 'byo-x', 'none'), { maxLength: 2 })),
    fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 2 }), fc.boolean(), fc.boolean(),
    async (groups, routing, c0, raise, localOff, revoked) => {
      await putPolicy({ ...BASE, models: { allowed_groups: groups, data_class_routing: routing }, executors: { ...BASE.executors, local: { ...BASE.executors.local, enabled: true } } })
      const { u, devs: [dev] } = await member(['approved'])
      const ws = `ws_${n}`, cls0 = CLASSES[c0], cls1 = CLASSES[Math.min(2, c0 + raise)]
      await t.db.query("INSERT INTO org_workspaces(org_user_id, workspace_id, name, data_class) VALUES ($1, $2, 'w', $3)", [u, ws, cls0])
      const g = await app.inject({ method: 'POST', url: '/v1/access/gateway-token', headers: dev.auth, payload: { workspace_id: ws } })
      assert.equal(g.statusCode, 200, g.body)
      // After issue: the workspace's class may be raised, the policy may turn local execution off, the device may be revoked.
      await t.db.query('UPDATE org_workspaces SET data_class = $3 WHERE org_user_id = $1 AND workspace_id = $2', [u, ws, cls1])
      if (localOff) await putPolicy({ ...BASE, models: { allowed_groups: groups, data_class_routing: routing }, executors: { ...BASE.executors, local: { ...BASE.executors.local, enabled: false } } })
      if (revoked) await t.db.query("UPDATE devices SET state = 'revoked' WHERE device_id = $1", [dev.d])
      const r = await app.inject({ method: 'POST', url: '/v1/gateway/resolve', headers: { authorization: `Bearer ${GW}` }, payload: { token: json(g).gateway_token } })
      if (revoked) return assert.equal(r.statusCode, 401, r.body)
      if (localOff) return assert.equal(r.statusCode, 403, r.body)
      assert.equal(r.statusCode, 200, r.body)
      const out = json(r)
      assert.equal(out.data_class, cls1, 'the class the workspace has now')
      const pats = routing[cls1]
      assert.deepEqual(out.allowed_groups, pats ? groups.filter(x => pats.some(p => glob(p).test(x))) : groups, `routing ${JSON.stringify(routing)} for ${cls1}`)
    }), { numRuns: 60 })
  await putPolicy(BASE)
})

test('a leave export goes to the devices the departure revoked, and to administrators only as policy allows (B62)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('none', 'read'), fc.array(fc.constantFrom('approved', 'revoked_before', 'pending'), { minLength: 1, maxLength: 4 }), fc.boolean(),
    async (access, states, usedOne) => {
      await putPolicy({ ...BASE, memory: { ...BASE.memory, admin_access: access } })
      const { u, devs } = await member(states.map(s => s === 'revoked_before' ? 'revoked' : s))
      if (usedOne) await t.db.query('UPDATE refresh_tokens SET used_at = now() WHERE device_id = $1', [devs[0].d])
      const rm = await app.inject({ method: 'POST', url: `/v1/admin/users/${u}/remove`, headers: admin })
      assert.equal(rm.statusCode, 200, rm.body)
      const job = (await t.db.query('SELECT job_id FROM leave_jobs WHERE org_user_id = $1', [u])).rows[0].job_id
      await t.db.query("INSERT INTO leave_exports(org_user_id, job_id, export) VALUES ($1, $2, $3)", [u, job, { bot: { triggers: [], outbox: [], schedules: [] }, bot_workspace_changes: [] }])
      for (const [i, dev] of devs.entries()) {
        const r = await app.inject({ method: 'POST', url: '/v1/access/export', payload: { refresh_token: dev.rt } })
        const used = usedOne && i === 0
        const byDeparture = states[i] !== 'revoked_before'
        assert.equal(r.statusCode, used ? 401 : byDeparture ? 200 : 404, `${states[i]}${used ? ' (token used)' : ''}: ${r.body}`)
      }
      assert.equal((await app.inject({ method: 'GET', url: `/v1/admin/users/${u}/export`, headers: admin })).statusCode, 200, 'an administrator always sees that it exists')
      const denied0 = Number((await t.db.query("SELECT count(*) AS n FROM audit WHERE action = 'memory.read' AND record->>'result' = 'denied' AND record->>'on_behalf_of' = $1", [u])).rows[0].n)
      const rec = await app.inject({ method: 'GET', url: `/v1/admin/users/${u}/export/records`, headers: admin })
      assert.equal(rec.statusCode, access === 'read' ? 200 : 403, rec.body)
      const denied = Number((await t.db.query("SELECT count(*) AS n FROM audit WHERE action = 'memory.read' AND record->>'result' = 'denied' AND record->>'on_behalf_of' = $1", [u])).rows[0].n)
      assert.equal(denied - denied0, access === 'read' ? 0 : 1, 'a refused read is on record')
    }), { numRuns: 30 })
  await putPolicy(BASE)
})
