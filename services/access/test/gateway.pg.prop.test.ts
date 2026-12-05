// Postgres-backed property test for /v1/gateway/resolve with a cloud daily runner's gateway.token (access app.ts,
// crypto.ts verifyRunnerToken), through the access layer's own buildApp and fastify inject, on a throwaway database
// built from the services' own migrations; skipped without DATABASE_URL (pg-harness.ts).
// Fix covered (docs/property-tests.md):
//   B145 the orchestrator signs the cloud daily runner's gateway.token (scope gateway, task dr_*), but resolve only knew
//        device-bound tokens, so the cloud bot was refused with 401 under any policy. It must resolve to the member's
//        active cloud BotInstance, whatever the local-execution switch says, and only for a genuine, current token of a
//        member who has not left
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { V1_DIR } from '@precinct/cloister-contracts'
import { freshDb, skipWithoutPg, type TestDb } from './pg-harness.ts'

const ORG = 'org_prop', ADMIN = 'admin-token-for-tests', GW = 'gateway-secret-for-tests'
const BASE = JSON.parse(readFileSync(`${V1_DIR}/examples/valid/policy.snapshot.json`, 'utf8')).rules
const biz = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519')
let t: TestDb, app: any

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('../src/events.ts')
  const { ensureEdition } = await import('../src/policy.ts')
  await ensureEdition(t.db)
  const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  app = buildApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: ORG, signingKeyPem, kek: randomBytes(32),
    adminToken: ADMIN, gatewaySecret: GW, bizPublicKeyPem: biz.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db: t.db, events: new EventHub(t.db, t.url) })
  await app.ready()
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop() })

/** A gateway.token as the orchestrator signs it for a runner (EdDSA JWT). */
function runnerToken(key: KeyObject, claims: Record<string, unknown>) {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = b({ alg: 'EdDSA', typ: 'JWT' }), body = b(claims)
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), key).toString('base64url')}`
}
let n = 0

test('a cloud daily runner\'s gateway.token resolves to the member\'s active cloud bot, and nothing else does (B145)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(
    fc.record({
      signedBy: fc.constantFrom('biz', 'other'), scope: fc.constantFrom('gateway', 'task'), sameOrg: fc.boolean(), task: fc.constantFrom('dr_', 'task_'),
      expired: fc.boolean(), left: fc.boolean(), instance: fc.constantFrom('cloud-active', 'cloud-standby', 'device-active', 'none'), localOff: fc.boolean()
    }, { requiredKeys: [] }),
    async x => {
      const v = { signedBy: 'biz', scope: 'gateway', sameOrg: true, task: 'dr_', expired: false, left: false, instance: 'cloud-active', localOff: false, ...x }
      const pol = await app.inject({ method: 'PUT', url: '/v1/admin/policy/layers/edition/default', headers: { authorization: `Bearer ${ADMIN}` },
        payload: { rules: { ...BASE, executors: { ...BASE.executors, local: { ...BASE.executors.local, enabled: !v.localOff } } } } })
      assert.equal(pol.statusCode, 200, pol.body)
      const u = `m${++n}`
      await t.db.query('INSERT INTO users(org_user_id, display_name, left_at) VALUES ($1, $1, $2)', [u, v.left ? new Date() : null])
      const cloudId = `bi_cloud_${u}`
      if (v.instance.startsWith('cloud')) await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', $3)", [cloudId, u, v.instance === 'cloud-active' ? 'active' : 'standby'])
      if (v.instance === 'device-active') await t.db.query("INSERT INTO bot_instances(instance_id, org_user_id, kind, device_id, state) VALUES ($1, $2, 'device', 'dev1', 'active')", [`bi_dev_${u}`, u])
      const now = Math.floor(Date.now() / 1000)
      const token = runnerToken((v.signedBy === 'biz' ? biz : other).privateKey, { iss: 'cloister-orchestrator', sub: u, org_id: v.sameOrg ? ORG : 'org_else', scope: v.scope,
        task_id: `${v.task}${n}`, iat: now - 60, exp: v.expired ? now - 1 : now + 600 })
      const r = await app.inject({ method: 'POST', url: '/v1/gateway/resolve', headers: { authorization: `Bearer ${GW}` }, payload: { token } })
      const genuine = v.signedBy === 'biz' && v.scope === 'gateway' && v.sameOrg && v.task === 'dr_' && !v.expired
      if (!genuine || v.left || v.instance !== 'cloud-active') return assert.equal(r.statusCode, 401, `${JSON.stringify(v)}: ${r.body}`)
      assert.equal(r.statusCode, 200, `${JSON.stringify(v)}: ${r.body}`)
      const out = JSON.parse(r.body)
      assert.deepEqual([out.tenant, out.user, out.on_behalf_of, out.instance_id, out.data_class], [ORG, u, u, cloudId, 'internal'])
    }), { numRuns: 60, examples: [[{}], [{ localOff: true }]] })
})
