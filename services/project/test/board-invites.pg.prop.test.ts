// Postgres-backed tests for the board's 邀请成员 page (API 1.15.0): project carries the board session to access's
// directory invite routes (/v1/internal/directory/invites); access decides who may manage invites. Access listens on
// a real port here because project calls it over HTTP. Skipped without DATABASE_URL (access/test/pg-harness.ts).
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

test('a directory admin invites from the board, gets a pickup link, lists and revokes; a member sees no page and is refused', { skip: skipWithoutPg }, async () => {
  const boss = await signedIn('boss')
  const me = await board.inject({ method: 'GET', url: '/v1/project/web/me', headers: boss })
  assert.equal(JSON.parse(me.body).can_manage_directory, true)
  const c = await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'xiaoming', display_name: '小明', department: '研发' })
  assert.equal(c.statusCode, 201, c.body)
  const inv = JSON.parse(c.body)
  assert.equal(inv.state, 'open')
  assert.equal(inv.pickup_state, 'pending')
  assert.ok(inv.pickup_url.startsWith(BOARD + '/v1/access/directory/pickup?invite=' + inv.invite_id))
  assert.ok(!('code' in inv))
  const l = await call('GET', '/v1/project/web/directory/invites', boss)
  assert.equal(l.statusCode, 200, l.body)
  assert.deepEqual(JSON.parse(l.body).invites.map((i: any) => i.invite_id), [inv.invite_id])
  const d = await call('DELETE', `/v1/project/web/directory/invites/${inv.invite_id}`, boss)
  assert.equal(d.statusCode, 204, d.body)
  assert.equal(JSON.parse((await call('GET', '/v1/project/web/directory/invites', boss)).body).invites[0].state, 'revoked')
  assert.equal((await call('DELETE', '/v1/project/web/directory/invites/not-an-id', boss)).statusCode, 400)

  const admin = await signedIn('orgadmin', 'org_admin')
  assert.equal(JSON.parse((await board.inject({ method: 'GET', url: '/v1/project/web/me', headers: admin })).body).can_manage_directory, true)

  const plain = await signedIn('plain')
  assert.equal(JSON.parse((await board.inject({ method: 'GET', url: '/v1/project/web/me', headers: plain })).body).can_manage_directory, false)
  assert.equal((await call('POST', '/v1/project/web/directory/invites', plain, { org_user_id: 'x1', display_name: 'x' })).statusCode, 403)
  assert.equal((await call('GET', '/v1/project/web/directory/invites', {})).statusCode, 401)
  const noHeader = await board.inject({ method: 'GET', url: '/v1/project/web/directory/invites', headers: boss })
  assert.equal(noHeader.statusCode, 403)

  // Existing active member without any approved device is listed as invitable and can be invited, picked up, and joined.
  await t.db.query("INSERT INTO users(org_user_id, display_name, department) VALUES ('webonly', '网页成员', '产品')")
  const cand1 = await call('GET', '/v1/project/web/directory/members?invitable=1', boss)
  assert.equal(cand1.statusCode, 200, cand1.body)
  const members1 = JSON.parse(cand1.body).members
  assert.deepEqual(members1, [{ org_user_id: 'webonly', display_name: '网页成员', department: '产品', has_open_invite: false, has_left: false }])
  assert.equal((await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'WEBONLY', display_name: '大小写冲突' })).statusCode, 409)
  assert.equal((await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'plain', display_name: '已有设备' })).statusCode, 409)
  const existingInv = await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'webonly', display_name: '网页成员', department: '产品' })
  assert.equal(existingInv.statusCode, 201, existingInv.body)
  const existingId = JSON.parse(existingInv.body).invite_id
  const cand2 = await call('GET', '/v1/project/web/directory/members?invitable=1', boss)
  assert.equal(JSON.parse(cand2.body).members[0].has_open_invite, true)
  assert.equal((await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'webonly', display_name: '网页成员' })).statusCode, 409)

  // Pickup and redeem the invite for the existing deviceless member.
  const pickupPage = await access.inject({ method: 'GET', url: `/v1/access/directory/pickup?invite=${existingId}`, headers: boss })
  assert.equal(pickupPage.statusCode, 200, pickupPage.body)
  assert.equal(pickupPage.headers['referrer-policy'], 'same-origin')
  const csrf = /name="csrf" value="([^"]+)"/.exec(pickupPage.body)?.[1]
  assert.ok(csrf)
  const picked = await access.inject({
    method: 'POST', url: '/v1/access/directory/pickup',
    headers: { ...boss, origin: BOARD, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ invite: existingId, csrf }).toString()
  })
  assert.equal(picked.statusCode, 200, picked.body)
  const code = /<code>([A-Z0-9]{4}(?:-[A-Z0-9]{4}){4})<\/code>/.exec(picked.body)?.[1]
  assert.ok(code)
  const joined = await access.inject({
    method: 'POST', url: '/v1/access/join',
    payload: { invite_code: code, device: { name: 'webonly-mac', platform: 'macos' } }
  })
  assert.equal(joined.statusCode, 200, joined.body)
  assert.equal(JSON.parse(joined.body).org_user_id, 'webonly')

  const approve = `/v1/project/web/directory/invites/${existingId}/approve`
  const deviceState = async () => (await call('GET', '/v1/project/web/directory/invites', boss))
    .json().invites.find((i: any) => i.invite_id === existingId).device_state
  assert.equal(await deviceState(), 'pending')
  assert.equal((await call('POST', approve, {})).statusCode, 401)
  assert.equal((await board.inject({ method: 'POST', url: approve, headers: boss })).statusCode, 403)
  assert.equal((await call('POST', approve, plain)).statusCode, 403)
  assert.equal((await call('POST', approve.replace(existingId, 'invalid'), boss)).statusCode, 400)
  assert.equal(await deviceState(), 'pending')
  // An organization administrator sees every invite, with who made it, and approves one another administrator made;
  // the code itself is only ever picked up by the invite's own creator.
  const adminList = (await call('GET', '/v1/project/web/directory/invites', admin)).json().invites
  const seen = adminList.find((i: any) => i.invite_id === existingId)
  assert.equal(seen.created_by, 'boss')
  assert.equal(seen.mine, false)
  assert.ok(!('pickup_url' in seen))
  const approved = await call('POST', approve, admin)
  assert.equal(approved.statusCode, 200, approved.body)
  assert.equal(await deviceState(), 'approved')
  assert.equal((await call('POST', approve, boss)).statusCode, 409)
  const audited = (await t.db.query("SELECT actor, record FROM audit WHERE action='device.approve' ORDER BY ts DESC LIMIT 1")).rows[0]
  assert.equal(audited.actor, 'orgadmin')
  assert.equal(audited.record.on_behalf_of, 'webonly')

  // Race takeover protection: a new-account invite still fails pickup if a user is created after the invite.
  const raceInv = await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'raceuser', display_name: 'Race' })
  assert.equal(raceInv.statusCode, 201, raceInv.body)
  const raceId = JSON.parse(raceInv.body).invite_id
  const racePage = await access.inject({ method: 'GET', url: `/v1/access/directory/pickup?invite=${raceId}`, headers: boss })
  const raceCsrf = /name="csrf" value="([^"]+)"/.exec(racePage.body)?.[1]
  await t.db.query("INSERT INTO users(org_user_id, display_name) VALUES ('raceuser', 'Late')")
  const racePick = await access.inject({
    method: 'POST', url: '/v1/access/directory/pickup',
    headers: { ...boss, origin: BOARD, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ invite: raceId, csrf: raceCsrf! }).toString()
  })
  assert.equal(racePick.statusCode, 409)

  // A removed member (every device revoked with the departure) is listed again and can be invited back under the same
  // account: the join waits for the earlier membership's cleanup, then reactivates the account with a pending device.
  const removed = await access.inject({ method: 'POST', url: '/v1/admin/users/plain/remove', headers: { authorization: 'Bearer adm' } })
  assert.equal(removed.statusCode, 200, removed.body)
  const left = (await call('GET', '/v1/project/web/directory/members?invitable=1', boss)).json().members
    .find((m: any) => m.org_user_id === 'plain')
  assert.deepEqual(left, { org_user_id: 'plain', display_name: 'plain', department: '', has_open_invite: false, has_left: true })
  const backInv = await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'plain', display_name: 'plain' })
  assert.equal(backInv.statusCode, 201, backInv.body)
  const backId = backInv.json().invite_id
  const backPage = await access.inject({ method: 'GET', url: `/v1/access/directory/pickup?invite=${backId}`, headers: boss })
  const backPick = await access.inject({
    method: 'POST', url: '/v1/access/directory/pickup',
    headers: { ...boss, origin: BOARD, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ invite: backId, csrf: /name="csrf" value="([^"]+)"/.exec(backPage.body)![1] }).toString()
  })
  assert.equal(backPick.statusCode, 200, backPick.body)
  const backCode = /<code>([A-Z0-9]{4}(?:-[A-Z0-9]{4}){4})<\/code>/.exec(backPick.body)![1]
  const rejoin = () => access.inject({ method: 'POST', url: '/v1/access/join', payload: { invite_code: backCode, device: { name: 'plain-mac', platform: 'macos' } } })
  assert.equal((await rejoin()).statusCode, 409, 'the join waits until the earlier membership is cleared')
  await t.db.query("UPDATE leave_jobs SET state = 'done', done_at = now() WHERE org_user_id = 'plain'")
  const back = await rejoin()
  assert.equal(back.statusCode, 200, back.body)
  assert.equal(back.json().org_user_id, 'plain')
  assert.equal((await t.db.query("SELECT left_at FROM users WHERE org_user_id = 'plain'")).rows[0].left_at, null)
  const backApprove = await call('POST', `/v1/project/web/directory/invites/${backId}/approve`, boss)
  assert.equal(backApprove.statusCode, 200, backApprove.body)
  assert.equal((await call('POST', '/v1/project/web/directory/invites', boss, { org_user_id: 'plain', display_name: 'plain' })).statusCode, 409)
})
