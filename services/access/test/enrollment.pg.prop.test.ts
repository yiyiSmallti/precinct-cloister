// Postgres-backed tests for API 1.15.0 in access: Gitea accounts for invited members (a job that never fails the
// join and is retried), per-device Gitea tokens (POST /v1/access/forge-credential), and device enrollment codes
// (POST /v1/access/device-enrollments, then /v1/access/join with enrollment_code). Skipped without DATABASE_URL.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { V1_DIR } from '@precinct/cloister-contracts'
import { freshDb, skipWithoutPg, type TestDb } from './pg-harness.ts'
import { fakeGitea, type FakeGitea } from './fake-gitea.ts'

const ADMIN = 'admin-token-for-tests'
const admin = { authorization: `Bearer ${ADMIN}` }
const BASE_RULES = JSON.parse(readFileSync(`${V1_DIR}/examples/valid/policy.snapshot.json`, 'utf8')).rules
let t: TestDb, app: any, events: any, g: FakeGitea, kek: Buffer
let forgeMod: typeof import('../src/forge.ts')

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb([])
  g = await fakeGitea()
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('../src/events.ts')
  const { ensureEdition } = await import('../src/policy.ts')
  forgeMod = await import('../src/forge.ts')
  await ensureEdition(t.db)
  events = new EventHub(t.db, t.url)
  kek = randomBytes(32)
  const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  app = buildApp({
    cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: 'org_prop', signingKeyPem, kek,
      adminToken: ADMIN, clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\//,
      forge: { apiUrl: g.url, publicUrl: 'https://git.example.test', adminToken: g.adminToken, emailDomain: 'example.test', autoProvision: true } } as any,
    db: t.db, events
  })
  await app.ready()
  const r = await app.inject({ method: 'GET', url: '/v1/admin/policy/layers', headers: admin })
  const layer = JSON.parse(r.body).find((l: any) => l.level === 'edition')
  await app.inject({ method: 'PUT', url: `/v1/admin/policy/layers/edition/${layer.target}`, headers: admin,
    payload: { rules: { ...BASE_RULES, devices: { ...BASE_RULES.devices, require_admin_approval: true, max_devices_per_user: 3 } } } })
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop(); await g?.close() })

const json = (r: any) => JSON.parse(r.body)
const meshKey = () => randomBytes(32).toString('base64')
let n = 0
const mesh = () => ({ device_id: `mesh-${++n}-${randomBytes(4).toString('hex')}`, public_key: meshKey() })
const device = (name = 'pc') => ({ name, platform: 'macos' })
const until = async (f: () => Promise<boolean>) => { for (let i = 0; i < 200; i++) { if (await f()) return; await new Promise(r => setTimeout(r, 10)) } throw new Error('timed out') }

/** An invited member's first device, approved by the admin; returns its org_token. */
async function invitedMember(user: string) {
  const inv = await app.inject({ method: 'POST', url: '/v1/admin/invites', headers: admin, payload: { org_user_id: user, display_name: user } })
  assert.equal(inv.statusCode, 201, inv.body)
  const j = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { invite_code: json(inv).code, device: device() } })
  assert.equal(j.statusCode, 200, j.body)
  await app.inject({ method: 'POST', url: `/v1/admin/devices/${json(j).device_id}/approve`, headers: admin })
  const g2 = await app.inject({ method: 'POST', url: '/v1/access/refresh', payload: { refresh_token: json(j).refresh_token } })
  assert.equal(g2.statusCode, 200, g2.body)
  return { device_id: json(j).device_id as string, token: json(g2).org_token as string }
}
const enroll = (token: string, body: unknown) => app.inject({ method: 'POST', url: '/v1/access/device-enrollments', headers: { authorization: `Bearer ${token}` }, payload: body })
const credential = (token: string) => app.inject({ method: 'POST', url: '/v1/access/forge-credential', headers: { authorization: `Bearer ${token}` } })

test('an invite join provisions a Gitea account after commit; a Gitea outage never fails the join and is retried', { skip: skipWithoutPg }, async () => {
  const a = await invitedMember('gitea_ok')
  await until(async () => (await t.db.query("SELECT 1 FROM forge_member_mappings WHERE org_user_id = 'gitea_ok'")).rowCount === 1)
  const row = (await t.db.query("SELECT gitea_login, password_enc FROM forge_member_mappings WHERE org_user_id = 'gitea_ok'")).rows[0]
  assert.equal(row.gitea_login, 'gitea_ok')
  assert.ok(row.password_enc && !row.password_enc.includes(g.users.get('gitea_ok')!.password), 'the password is sealed')
  assert.equal((await t.db.query("SELECT 1 FROM forge_provision_jobs WHERE org_user_id = 'gitea_ok'")).rowCount, 0)
  assert.ok(a.token)

  g.failCreate = 500
  let b
  try {
    b = await invitedMember('gitea_down')
    await until(async () => (await t.db.query("SELECT attempts FROM forge_provision_jobs WHERE org_user_id = 'gitea_down'")).rows[0]?.attempts >= 1)
    const c = await credential(b.token)
    assert.equal(c.statusCode, 409, c.body)
    assert.equal(json(c).error, 'forge_not_ready')
  } finally { g.failCreate = undefined }
  const c2 = await credential(b.token)
  assert.equal(c2.statusCode, 200, c2.body)
  assert.equal(json(c2).login, 'gitea_down')
})

test('forge-credential: one token per device, named after it, replaced on each call and deleted once the device is revoked', { skip: skipWithoutPg }, async () => {
  const a = await invitedMember('tok_user')
  await until(async () => (await t.db.query("SELECT 1 FROM forge_member_mappings WHERE org_user_id = 'tok_user'")).rowCount === 1)
  const c1 = await credential(a.token)
  assert.equal(c1.statusCode, 200, c1.body)
  const out = json(c1)
  assert.deepEqual(Object.keys(out).sort(), ['base_url', 'kind', 'login', 'token'])
  assert.equal(out.base_url, 'https://git.example.test')
  const tokens = g.users.get('tok_user')!.tokens
  assert.equal(tokens.get(`alcove-${a.device_id}`)!.sha1, out.token)
  const c2 = await credential(a.token)
  assert.equal(tokens.size, 1)
  assert.equal(tokens.get(`alcove-${a.device_id}`)!.sha1, json(c2).token)
  const stored = JSON.stringify((await t.db.query('SELECT * FROM forge_device_tokens WHERE device_id = $1', [a.device_id])).rows)
  assert.ok(!stored.includes(json(c2).token), 'the token itself is not stored')
  await app.inject({ method: 'POST', url: `/v1/admin/devices/${a.device_id}/revoke`, headers: admin })
  await forgeMod.revokeForgeTokens({ db: t.db, cfg: { apiUrl: g.url, publicUrl: 'x', adminToken: g.adminToken, emailDomain: 'x', autoProvision: true }, kek, events })
  assert.equal(tokens.size, 0)
  assert.equal((await t.db.query('SELECT 1 FROM forge_device_tokens WHERE device_id = $1', [a.device_id])).rowCount, 0)
})

test('a member with no Gitea account mapped and none queued chooses: 409 forge_binding_required (unbound)', { skip: skipWithoutPg }, async () => {
  const a = await invitedMember('nomap')
  await until(async () => (await t.db.query("SELECT 1 FROM forge_member_mappings WHERE org_user_id = 'nomap'")).rowCount === 1)
  await t.db.query("DELETE FROM forge_member_mappings WHERE org_user_id = 'nomap'")
  const c = await credential(a.token)
  assert.equal(c.statusCode, 409)
  assert.equal(json(c).error, 'forge_binding_required')
  assert.equal(json(c).reason, 'unbound')
  assert.equal(json(c).can_create, true)
})

test('device enrollment: the code joins only the bound Alcove, once, approved by the vouching device; nothing but a hash is kept', { skip: skipWithoutPg }, async () => {
  const a = await invitedMember('enr_user')
  const m = mesh()
  const bad = await enroll(a.token, { mesh_device_id: m.device_id })
  assert.equal(bad.statusCode, 400)
  const e = await enroll(a.token, { mesh_device_id: m.device_id, mesh_public_key: m.public_key, name: '台式机' })
  assert.equal(e.statusCode, 201, e.body)
  const { enrollment_code: code, expires_at } = json(e)
  assert.match(code, /^enr_[A-Za-z0-9_-]+$/)
  assert.ok(Math.abs(new Date(expires_at).getTime() - Date.now() - 600e3) < 30e3)
  const rows = JSON.stringify((await t.db.query("SELECT * FROM device_enrollments WHERE org_user_id = 'enr_user'")).rows)
  const audits = JSON.stringify((await t.db.query("SELECT record FROM audit WHERE action = 'device.enrollment_create'")).rows)
  assert.ok(!rows.includes(code) && !audits.includes(code) && audits.includes(m.device_id))

  const other = mesh()
  const wrong = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: code, mesh: other, device: device('x') } })
  assert.equal(wrong.statusCode, 401, wrong.body)
  const noMesh = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: code, device: device('x') } })
  assert.equal(noMesh.statusCode, 400, noMesh.body)
  const both = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: code, invite_code: 'AAAA', mesh: m, device: device('x') } })
  assert.equal(both.statusCode, 400, both.body)

  const j = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: code, mesh: m, device: device('台式机') } })
  assert.equal(j.statusCode, 200, j.body)
  assert.equal(json(j).device_state, 'approved')
  assert.equal(json(j).org_user_id, 'enr_user')
  assert.ok(json(j).org_token)
  const d = (await t.db.query('SELECT state, decided_by, mesh_device_id, mesh_public_key FROM devices WHERE device_id = $1', [json(j).device_id])).rows[0]
  assert.deepEqual(d, { state: 'approved', decided_by: `device:${a.device_id}`, mesh_device_id: m.device_id, mesh_public_key: m.public_key })
  const reg = (await t.db.query("SELECT record FROM audit WHERE action = 'device.register' AND record->>'resource' = $1", [`device:${json(j).device_id}`])).rows[0].record
  assert.match(reg.reason, new RegExp(`vouched for by device ${a.device_id}`))

  const again = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: code, mesh: m, device: device('x') } })
  assert.equal(again.statusCode, 401)
  // The new device's Alcove is now in use: no second code for it.
  const dup = await enroll(a.token, { mesh_device_id: m.device_id, mesh_public_key: m.public_key })
  assert.equal(dup.statusCode, 409)
  assert.equal(json(dup).error, 'mesh_binding_conflict')
})

test('two joins with one enrollment code: exactly one device', { skip: skipWithoutPg }, async () => {
  const a = await invitedMember('enr_race')
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async k => {
    const m = mesh()
    const code = json(await enroll(a.token, { mesh_device_id: m.device_id, mesh_public_key: m.public_key })).enrollment_code
    const rs = await Promise.all(Array.from({ length: k }, () => app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: code, mesh: m, device: device() } })))
    const ok = rs.filter((r: any) => r.statusCode === 200)
    assert.equal(ok.length, 1, rs.map((r: any) => r.statusCode).join())
    await app.inject({ method: 'POST', url: `/v1/admin/devices/${json(ok[0]).device_id}/revoke`, headers: admin })
  }), { numRuns: 5 })
})

test('enrollment refusals: expired, issuer revoked, member left, device limit (the code survives a refusal by the limit)', { skip: skipWithoutPg }, async () => {
  const a = await invitedMember('enr_refuse')
  const m1 = mesh()
  const c1 = json(await enroll(a.token, { mesh_device_id: m1.device_id, mesh_public_key: m1.public_key })).enrollment_code
  await t.db.query("UPDATE device_enrollments SET expires_at = now() - interval '1 second' WHERE org_user_id = 'enr_refuse'")
  assert.equal((await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: c1, mesh: m1, device: device() } })).statusCode, 401)

  // Limit 3: the first device plus two more fill it; the third code is refused 403 and stays unused.
  const codes = []
  for (let i = 0; i < 3; i++) { const m = mesh(); codes.push([m, json(await enroll(a.token, { mesh_device_id: m.device_id, mesh_public_key: m.public_key })).enrollment_code] as const) }
  for (const [m, c] of codes.slice(0, 2)) assert.equal((await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: c, mesh: m, device: device() } })).statusCode, 200)
  const [m3, c3] = codes[2]
  const limited = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: c3, mesh: m3, device: device() } })
  assert.equal(limited.statusCode, 403, limited.body)
  assert.equal((await t.db.query('SELECT used_at FROM device_enrollments WHERE mesh_device_id = $1', [m3.device_id])).rows[0].used_at, null)

  // The issuer revoked: its outstanding codes no longer work.
  const m4 = mesh()
  const c4 = json(await enroll(a.token, { mesh_device_id: m4.device_id, mesh_public_key: m4.public_key })).enrollment_code
  await app.inject({ method: 'POST', url: `/v1/admin/devices/${a.device_id}/revoke`, headers: admin })
  assert.equal((await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: c4, mesh: m4, device: device() } })).statusCode, 401)
  assert.equal((await enroll(a.token, { mesh_device_id: mesh().device_id, mesh_public_key: meshKey() })).statusCode, 401)

  // The member left: a code from before departure does not bring them back.
  const b = await invitedMember('enr_left')
  const m5 = mesh()
  const c5 = json(await enroll(b.token, { mesh_device_id: m5.device_id, mesh_public_key: m5.public_key })).enrollment_code
  assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/users/enr_left/remove', headers: admin })).statusCode, 200)
  assert.equal((await app.inject({ method: 'POST', url: '/v1/access/join', payload: { enrollment_code: c5, mesh: m5, device: device() } })).statusCode, 401)
})

test('only an approved device can issue enrollment codes or ask for a Gitea credential', { skip: skipWithoutPg }, async () => {
  assert.equal((await enroll('nope', { mesh_device_id: 'x', mesh_public_key: meshKey() })).statusCode, 401)
  assert.equal((await credential('nope')).statusCode, 401)
})
