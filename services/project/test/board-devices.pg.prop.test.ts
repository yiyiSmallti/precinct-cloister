// Postgres-backed tests for the board's 设备与成员 page: organization administrators (org_admin and above) see every
// pending and approved device with the member's name, approve / reject / revoke devices and remove members through
// access's /v1/internal/directory/admin routes. Access checks the role on every call and audits the administrator.
// Skipped without DATABASE_URL (access/test/pg-harness.ts).
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { freshDb, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop', BOARD = 'http://board.test'
let t: TestDb, access: any, board: any, sha256: (s: string) => string, secret: (p: string) => string

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { buildApp: accessApp } = await import('../../access/src/app.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const crypto = await import('../../access/src/crypto.ts')
  sha256 = crypto.sha256; secret = crypto.secret
  const { buildApp } = await import('../src/app.ts')
  const { Flow } = await import('../src/flow.ts')
  await ensureEdition(t.db)
  const keys = generateKeyPairSync('ed25519')
  const events = new EventHub(t.db, t.url)
  access = accessApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://access.test', databaseUrl: t.url, orgId: ORG,
    signingKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), kek: randomBytes(32), adminToken: 'adm',
    webBoardUrl: BOARD, directoryAdmins: ['boss'], clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db: t.db, events })
  const accessUrl = await access.listen({ port: 0, host: '127.0.0.1' })
  board = buildApp(t.db, { orgId: ORG, tokenKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), serviceToken: 'svc',
    bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1', orchestratorUrl: 'http://127.0.0.1:1', cloudDispatchEnabled: false,
    accessPublicUrl: accessUrl, accessUrl, directoryAdmins: ['boss'], webBoardUrl: BOARD } as any, new Flow(events))
  await board.ready()
})
after(async () => { if (skipWithoutPg) return; await Promise.all([access?.close(), board?.close()]); await t?.drop() })

/** A member signed in to the board (a WeCom session backed by an approved device); returns their cookie. */
async function signedIn(u: string, role = 'member') {
  await t.db.query('INSERT INTO users(org_user_id, display_name, org_role) VALUES ($1, $1, $2)', [u, role])
  await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', 'approved')", [`dev_${u}`, u])
  const s = secret('wbs')
  await t.db.query("INSERT INTO web_sessions(session_hash, org_user_id, expires_at, web_auth_method) VALUES ($1, $2, now() + interval '1 hour', 'wecom')", [sha256(s), u])
  return { cookie: `cloister_board=${s}` }
}
const call = (method: string, url: string, headers: Record<string, string>, payload?: unknown) =>
  board.inject({ method, url, headers: { 'x-cloister-web': '1', ...headers }, ...(payload === undefined ? {} : { payload }) })

async function device(id: string, user: string, state: string, name = 'pc') {
  await t.db.query('INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, $3, $4, $5)', [id, user, name, 'macos', state])
}
const state = async (id: string) => (await t.db.query('SELECT state FROM devices WHERE device_id=$1', [id])).rows[0].state
const lastAudit = async (action: string) => (await t.db.query('SELECT actor, record FROM audit WHERE action=$1 ORDER BY ts DESC LIMIT 1', [action])).rows[0]

test('only organization administrators see and decide every device and remove members, audited as themselves', { skip: skipWithoutPg }, async () => {
  const admin = await signedIn('orgadmin', 'org_admin')
  const owner = await signedIn('owner', 'org_owner')
  const boss = await signedIn('boss')            // a directory administrator by configuration, not an organization administrator
  const plain = await signedIn('plain')
  await t.db.query("UPDATE users SET permissions='[\"directory.manage\"]'::jsonb WHERE org_user_id='plain'")
  await t.db.query("INSERT INTO users(org_user_id, display_name, department) VALUES ('zhang', '张三', '研发'), ('li', '李四', '')")
  await device('dev_zhang_new', 'zhang', 'pending', 'zhang-mac')   // joined by WeCom sign-in, no invite at all
  await device('dev_zhang_old', 'zhang', 'approved', 'zhang-pc')
  await device('dev_li_new', 'li', 'pending', 'li-mac')
  await device('dev_boss_new', 'boss', 'pending')

  const me = async (h: Record<string, string>) => (await board.inject({ method: 'GET', url: '/v1/project/web/me', headers: h })).json()
  assert.equal((await me(admin)).is_org_admin, true)
  assert.equal((await me(owner)).is_org_admin, true)
  assert.equal((await me(boss)).is_org_admin, false)
  assert.equal((await me(plain)).is_org_admin, false)

  const list = '/v1/project/web/directory/admin/members'
  assert.equal((await call('GET', list, {})).statusCode, 401)
  assert.equal((await board.inject({ method: 'GET', url: list, headers: admin })).statusCode, 403)
  for (const who of [boss, plain]) assert.equal((await call('GET', list, who)).statusCode, 403)
  const listed = await call('GET', list, admin)
  assert.equal(listed.statusCode, 200, listed.body)
  const zhang = listed.json().members.find((m: any) => m.org_user_id === 'zhang')
  assert.equal(zhang.display_name, '张三')
  assert.equal(zhang.department, '研发')
  assert.deepEqual(zhang.devices.map((d: any) => [d.device_id, d.name, d.state]).sort(),
    [['dev_zhang_new', 'zhang-mac', 'pending'], ['dev_zhang_old', 'zhang-pc', 'approved']])
  assert.ok(zhang.devices.every((d: any) => typeof d.registered_at === 'string'))

  const decide = (id: string, action: string) => `/v1/project/web/directory/admin/devices/${id}/${action}`
  // Members and configured directory administrators may not decide; nothing changes.
  for (const who of [boss, plain]) assert.equal((await call('POST', decide('dev_zhang_new', 'approve'), who)).statusCode, 403)
  assert.equal((await board.inject({ method: 'POST', url: decide('dev_zhang_new', 'approve'), headers: admin })).statusCode, 403)
  assert.equal((await call('POST', decide('dev_zhang_new', 'wipe'), admin)).statusCode, 400)
  assert.equal((await call('POST', decide('bad.id', 'approve'), admin)).statusCode, 400)
  assert.equal((await call('POST', decide('dev_nobody', 'approve'), admin)).statusCode, 404)
  assert.equal(await state('dev_zhang_new'), 'pending')

  const ok = await call('POST', decide('dev_zhang_new', 'approve'), admin)
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(await state('dev_zhang_new'), 'approved')
  let rec = await lastAudit('device.approve')
  assert.equal(rec.actor, 'orgadmin')
  assert.equal(rec.record.on_behalf_of, 'zhang')
  assert.equal((await call('POST', decide('dev_zhang_new', 'approve'), admin)).statusCode, 409)

  assert.equal((await call('POST', decide('dev_li_new', 'reject'), admin)).statusCode, 200)
  assert.equal(await state('dev_li_new'), 'rejected')
  assert.equal((await lastAudit('device.reject')).actor, 'orgadmin')

  // Accounts reserved for configured directory administrators are approved by the site administrator only.
  assert.equal((await call('POST', decide('dev_boss_new', 'approve'), admin)).statusCode, 403)
  assert.equal(await state('dev_boss_new'), 'pending')

  assert.equal((await call('POST', decide('dev_zhang_old', 'revoke'), admin)).statusCode, 200)
  assert.equal(await state('dev_zhang_old'), 'revoked')
  rec = await lastAudit('device.revoke')
  assert.equal(rec.actor, 'orgadmin')
  assert.equal(rec.record.on_behalf_of, 'zhang')
  // An administrator does not act on a member ranked above them; the owner may.
  assert.equal((await call('POST', decide('dev_owner', 'revoke'), admin)).statusCode, 403)
  assert.equal(await state('dev_owner'), 'approved')

  const remove = (id: string) => `/v1/project/web/directory/admin/members/${encodeURIComponent(id)}/remove`
  for (const who of [boss, plain]) assert.equal((await call('POST', remove('zhang'), who)).statusCode, 403)
  assert.equal((await call('POST', remove('orgadmin'), admin)).statusCode, 409)
  assert.equal((await call('POST', remove('owner'), admin)).statusCode, 403)
  assert.equal((await call('POST', remove('nobody'), admin)).statusCode, 404)
  const removed = await call('POST', remove('zhang'), admin)
  assert.equal(removed.statusCode, 200, removed.body)
  assert.ok((await t.db.query("SELECT left_at FROM users WHERE org_user_id='zhang'")).rows[0].left_at)
  assert.equal(await state('dev_zhang_new'), 'revoked')
  rec = await lastAudit('org.remove')
  assert.equal(rec.actor, 'orgadmin')
  assert.equal(rec.record.on_behalf_of, 'zhang')
  assert.equal((await call('POST', remove('zhang'), admin)).statusCode, 404)
  assert.ok(!(await call('GET', list, admin)).json().members.some((m: any) => m.org_user_id === 'zhang'))

  // The owner outranks the administrator and may remove them.
  assert.equal((await call('POST', remove('orgadmin'), owner)).statusCode, 200)
  assert.equal((await call('GET', list, admin)).statusCode, 401)
})
