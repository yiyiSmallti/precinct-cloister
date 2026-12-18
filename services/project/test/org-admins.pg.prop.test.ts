// Administrators by account (CLOISTER_ORG_ADMINS, services/access/src/roles.ts), on the board and the admin API, against
// real access and project services. Skipped without DATABASE_URL (access/test/pg-harness.ts).
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import { freshDb, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop', BOARD = 'http://board.test'
let t: TestDb, access: any, board: any, sha256: (s: string) => string, secret: (p: string) => string

const unsetAdmins = process.env.CLOISTER_ORG_ADMINS
before(async () => {
  if (skipWithoutPg) return
  process.env.CLOISTER_ORG_ADMINS = 'rc001'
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
    webBoardUrl: BOARD, directoryAdmins: ['rc001'], clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db: t.db, events })
  const accessUrl = await access.listen({ port: 0, host: '127.0.0.1' })
  board = buildApp(t.db, { orgId: ORG, tokenKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), serviceToken: 'svc',
    bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1', orchestratorUrl: 'http://127.0.0.1:1', cloudDispatchEnabled: false,
    accessPublicUrl: accessUrl, accessUrl, directoryAdmins: ['rc001'], webBoardUrl: BOARD } as any, new Flow(events))
  await board.ready()
})
after(async () => {
  if (unsetAdmins === undefined) delete process.env.CLOISTER_ORG_ADMINS; else process.env.CLOISTER_ORG_ADMINS = unsetAdmins
  if (skipWithoutPg) return
  await Promise.all([access?.close(), board?.close()]); await t?.drop()
})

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

test('with CLOISTER_ORG_ADMINS=rc001, rc001 administers the organization and every other account is an ordinary member', { skip: skipWithoutPg }, async () => {
  const rc001 = await signedIn('rc001')                // stored as a plain member
  const admin = await signedIn('oldadmin', 'org_admin')
  const owner = await signedIn('oldowner', 'org_owner')
  const plain = await signedIn('plain')
  await t.db.query("UPDATE users SET permissions='[\"directory.manage\"]'::jsonb WHERE org_user_id='plain'")
  const others = [admin, owner, plain]
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('zhang', '张三')")
  await device('dev_zhang_1', 'zhang', 'pending')
  await device('dev_zhang_2', 'zhang', 'pending')
  for (const u of ['rc001', 'oldadmin', 'oldowner', 'plain', 'zhang'])
    await t.db.query('INSERT INTO bot_wecom_profiles(wecom_userid, org_user_id, display_name) VALUES ($1, $1, $1)', [u])

  const me = async (h: Record<string, string>) => (await call('GET', '/v1/project/web/me', h)).json()
  const mine = await me(rc001)
  assert.deepEqual([mine.org_role, mine.is_org_admin, mine.can_manage_directory], ['org_admin', true, true])
  for (const who of others) {
    const m = await me(who)
    assert.deepEqual([m.org_role, m.is_org_admin, m.can_manage_directory], ['member', false, false])
  }

  const admins = '/v1/project/web/directory/admin', invites = '/v1/project/web/directory/invites'
  const invite = { org_user_id: 'newcomer', display_name: '新人' }
  for (const who of others) {
    assert.equal((await call('GET', admins + '/members', who)).statusCode, 403)
    for (const action of ['approve', 'reject', 'revoke'])
      assert.equal((await call('POST', `${admins}/devices/dev_zhang_1/${action}`, who)).statusCode, 403)
    assert.equal((await call('POST', admins + '/members/zhang/remove', who)).statusCode, 403)
    assert.equal((await call('GET', invites, who)).statusCode, 403)
    assert.equal((await call('POST', invites, who, invite)).statusCode, 403)
    assert.equal((await call('GET', '/v1/project/web/profiles', who)).json().profiles.length, 1, 'their own profile only')
  }
  assert.equal(await state('dev_zhang_1'), 'pending')

  const listed = (await call('GET', admins + '/members', rc001)).json().members
  assert.deepEqual(listed.filter((m: any) => m.org_role !== 'member').map((m: any) => m.org_user_id), ['rc001'])
  assert.equal((await call('GET', '/v1/project/web/profiles', rc001)).json().profiles.length, 5)
  const invited = await call('POST', invites, rc001, invite)
  assert.equal(invited.statusCode, 201, invited.body)
  assert.equal((await call('POST', admins + '/devices/dev_zhang_1/approve', rc001)).statusCode, 200)
  assert.equal(await state('dev_zhang_1'), 'approved')
  assert.equal((await lastAudit('device.approve')).actor, 'rc001')
  assert.equal((await call('POST', admins + '/devices/dev_zhang_2/reject', rc001)).statusCode, 200)
  // A former org_owner no longer outranks the administrator.
  assert.equal((await call('POST', admins + '/devices/dev_oldowner/revoke', rc001)).statusCode, 200)
  assert.equal((await call('POST', admins + '/members/oldowner/remove', rc001)).statusCode, 200)
  assert.equal((await lastAudit('org.remove')).actor, 'rc001')
})

test('the admin API cannot make another account an administrator, nor take it from rc001', { skip: skipWithoutPg }, async () => {
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('li', '李四')")
  const put = (path: string, payload: unknown) => access.inject({ method: 'PUT', url: '/v1/admin/users/' + path, headers: { authorization: 'Bearer adm' }, payload })
  for (const org_role of ['org_admin', 'org_owner']) assert.equal((await put('li/role', { org_role })).statusCode, 409)
  assert.equal((await put('li/permissions', { permissions: ['directory.manage'] })).statusCode, 409)
  assert.equal((await put('rc001/role', { org_role: 'member' })).statusCode, 409)
  const row = (await t.db.query("SELECT org_role, permissions FROM users WHERE org_user_id='li'")).rows[0]
  assert.deepEqual([row.org_role, row.permissions], ['member', []])
  assert.equal((await put('li/role', { org_role: 'dept_lead' })).statusCode, 200)
  assert.equal((await put('li/permissions', { permissions: ['knowledge.review'] })).statusCode, 200)
  assert.equal((await put('rc001/role', { org_role: 'org_admin' })).statusCode, 200)
})

test('a device waiting for approval is announced to rc001 only', { skip: skipWithoutPg }, async () => {
  const { notifyPendingDevice } = await import('../../access/src/admin-notify.ts')
  await t.db.query("UPDATE users SET wecom_userid=org_user_id WHERE org_user_id IN ('rc001', 'oldadmin')")
  assert.equal(await notifyPendingDevice(t.db, { device_id: 'dev_wait', org_user_id: 'li', device_name: 'pc' }, BOARD, () => {}), 1)
  const told = (await t.db.query("SELECT org_user_id FROM bot_wecom_out WHERE message->>'id' LIKE 'out_access_device_pending_%' AND message->>'text' LIKE '%li%'")).rows
  assert.deepEqual(told.map((r: any) => r.org_user_id), ['rc001'])
})
