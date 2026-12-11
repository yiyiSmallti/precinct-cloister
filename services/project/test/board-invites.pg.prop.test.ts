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
})
