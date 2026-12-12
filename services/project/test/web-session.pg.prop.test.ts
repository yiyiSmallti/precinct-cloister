// Postgres-backed property tests for the web board's sign-in and sessions, across the two services that share them:
// access (/v1/access/web/login, /callback; device decisions) and project (/v1/project/web/login, /session; the
// session cookie on its API). Both run through their own buildApp against one throwaway database built from the
// services' own migrations; skipped without DATABASE_URL (services/access/test/pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B117 a board sign-in ticket could be traded for a session in any browser, so a forwarded ticket link signed its
//        receiver in as the sender; it must count only in the browser that started that sign-in
//   B118 revoking a member's last approved device left their web session in place, and approving a new device later
//        brought the old cookie back to life
//   B119 the project API took the session cookie even when the web board (CLOISTER_WEB_BOARD_URL) was not configured
// WeCom is a stand-in passed to access's buildApp (its `wecom` parameter): the authorize URL carries the state, and the
// OAuth code is the member's id. Each "browser" is a cookie jar of its own; redirects are followed by hand.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { TokenSigner } from '../../access/src/crypto.ts'
let signer: TokenSigner
import { freshDb, skipWithoutPg, type TestDb } from '../../access/test/pg-harness.ts'

const ORG = 'org_prop', ADMIN = 'admin-token-for-tests', BOARD = 'http://board.test', ACCESS = 'http://access.test'
const admin = { authorization: `Bearer ${ADMIN}` }
let t: TestDb, access: any, board: any, noBoard: any

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost', 'project'])
  const { buildApp: accessApp } = await import('../../access/src/app.ts')
  const { EventHub } = await import('../../access/src/events.ts')
  const { ensureEdition } = await import('../../access/src/policy.ts')
  const { buildApp } = await import('../src/app.ts')
  const { Flow } = await import('../src/flow.ts')
  await ensureEdition(t.db)
  const keys = generateKeyPairSync('ed25519')
  const signingKeyPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  signer = new TokenSigner(signingKeyPem)
  const wecom = {
    authorizeUrl: (_mode: string, _redirect: string, state: string) => `https://wecom.test/authorize?state=${state}`,
    memberFromCode: async (code: string) => ({ userid: code, name: code, department: '' })
  }
  const events = new EventHub(t.db, t.url)
  access = accessApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: ACCESS, databaseUrl: t.url, orgId: ORG, signingKeyPem, kek: randomBytes(32),
    adminToken: ADMIN, gatewaySecret: 'gw', webBoardUrl: BOARD, clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db: t.db, events, wecom: wecom as any })
  const projectCfg = { orgId: ORG, tokenKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), serviceToken: 'svc',
    bothostUrl: 'http://127.0.0.1:1', syncUrl: 'http://127.0.0.1:1', orchestratorUrl: 'http://127.0.0.1:1', cloudDispatchEnabled: false, accessPublicUrl: ACCESS }
  board = buildApp(t.db, { ...projectCfg, webBoardUrl: BOARD } as any, new Flow(events))
  noBoard = buildApp(t.db, { ...projectCfg, webBoardUrl: undefined } as any, new Flow(events))
  await Promise.all([access.ready(), board.ready(), noBoard.ready()])
})
after(async () => { if (skipWithoutPg) return; await Promise.all([access?.close(), board?.close(), noBoard?.close()]); await t?.drop() })

let n = 0
async function member(devices: number) {
  const u = `m${++n}`
  await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1)', [u])
  const ids: string[] = []
  for (let i = 0; i < devices; i++) ids.push(await addDevice(u, 'approved'))
  return { u, ids }
}
async function addDevice(u: string, state: string) {
  const d = `dev_${u}_${randomBytes(4).toString('hex')}`
  await t.db.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1, $2, 'pc', 'linux', $3)", [d, u, state])
  return d
}

/** A browser: its own cookies on the board's origin. */
class Browser {
  jar = new Map<string, string>()
  cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') }
  take(res: any) {
    const sc = res.headers['set-cookie']
    for (const line of [sc ?? []].flat() as string[]) {
      const [kv, ...attrs] = line.split(';')
      const [k, ...v] = kv.trim().split('=')
      if (attrs.some(a => /^\s*max-age=0\s*$/i.test(a))) this.jar.delete(k); else this.jar.set(k, v.join('='))
    }
  }
  async boardGet(app: any, url: string) {
    const r = await app.inject({ method: 'GET', url, headers: this.jar.size ? { cookie: this.cookieHeader() } : {} })
    this.take(r); return r
  }
}
const pathOf = (loc: string) => { const u = new URL(loc); return u.pathname + u.search }

/** Starts a sign-in in this browser and lets WeCom say it is `user`; returns the board link with the ticket. */
async function signInLink(b: Browser, user: string) {
  const start = await b.boardGet(board, '/v1/project/web/login?return=/board/')
  assert.equal(start.statusCode, 302, start.body)
  const toAccess = start.headers.location as string
  assert.ok(toAccess.startsWith(ACCESS), toAccess)
  const login = await access.inject({ method: 'GET', url: pathOf(toAccess) })
  assert.equal(login.statusCode, 302, login.body)
  const state = new URL(login.headers.location).searchParams.get('state')
  const cb = await access.inject({ method: 'GET', url: `/v1/access/web/callback?state=${state}&code=${user}` })
  assert.equal(cb.statusCode, 302, cb.body)
  const link = cb.headers.location as string
  assert.ok(link.startsWith(`${BOARD}/v1/project/web/session?ticket=`), link)
  return pathOf(link)
}
async function signedIn(b: Browser, app = board) {
  const r = await app.inject({ method: 'GET', url: '/v1/projects', headers: b.jar.has('cloister_board') ? { cookie: `cloister_board=${b.jar.get('cloister_board')}` } : {} })
  assert.ok(r.statusCode === 200 || r.statusCode === 401, `${r.statusCode} ${r.body}`)
  return r.statusCode === 200
}

test('a sign-in ticket signs in only the browser that started that sign-in; a forwarded link signs in no one (B117)', { skip: skipWithoutPg }, async () => {
  // starts[i]: the browser that starts sign-in i; opens[i]: the browser that opens its ticket link.
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }).chain(k => fc.tuple(
    fc.array(fc.nat(k - 1), { minLength: 1, maxLength: 3 }), fc.array(fc.nat(k - 1), { minLength: 3, maxLength: 3 }), fc.constant(k))),
  async ([starts, opens, k]) => {
    const browsers = Array.from({ length: k }, () => new Browser())
    const people = await Promise.all(starts.map(() => member(1)))
    const links = []
    for (const [i, s] of starts.entries()) links.push(await signInLink(browsers[s], people[i].u))
    // A browser's nonce cookie holds the last sign-in started there, and any ticket link opened there clears it.
    const nonce = new Map<number, number | undefined>(); starts.forEach((s, i) => nonce.set(s, i))
    const expect = new Map<number, string>()
    for (const [i, link] of links.entries()) {
      const b = browsers[opens[i]]
      const r = await b.boardGet(board, link)
      assert.equal(r.statusCode, 302)
      if (nonce.get(opens[i]) === i) expect.set(opens[i], people[i].u)
      nonce.set(opens[i], undefined)
    }
    for (const [j, b] of browsers.entries()) {
      const who = b.jar.has('cloister_board')
        ? (await t.db.query("SELECT org_user_id FROM web_sessions WHERE session_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')", [b.jar.get('cloister_board')])).rows[0]?.org_user_id
        : undefined
      assert.equal(who, expect.get(j), `browser ${j} is signed in as ${who}, expected ${expect.get(j)}`)
      assert.equal(await signedIn(b), expect.has(j))
    }
  }), { numRuns: 40 })
})

test('once a member\'s last approved device is revoked, their web session stays dead, also after a new device is approved (B118)', { skip: skipWithoutPg }, async () => {
  const op = fc.oneof(fc.record({ op: fc.constant('revoke' as const), pick: fc.nat(5) }), fc.record({ op: fc.constant('approve' as const), pick: fc.constant(0) }))
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(op, { minLength: 1, maxLength: 6 }), async (devices, ops) => {
    const { u, ids } = await member(devices)
    const b = new Browser()
    await b.boardGet(board, await signInLink(b, u))
    assert.equal(await signedIn(b), true, 'signed in to start with')
    const approved = new Set(ids)
    let dead = false
    for (const o of ops) {
      if (o.op === 'revoke') {
        if (!approved.size) continue
        const d = [...approved][o.pick % approved.size]
        const r = await access.inject({ method: 'POST', url: `/v1/admin/devices/${d}/revoke`, headers: admin })
        assert.equal(r.statusCode, 200, r.body)
        approved.delete(d)
        if (!approved.size) dead = true
      } else {
        const d = await addDevice(u, 'pending')
        const r = await access.inject({ method: 'POST', url: `/v1/admin/devices/${d}/approve`, headers: admin })
        assert.equal(r.statusCode, 200, r.body)
        approved.add(d)
      }
      assert.equal(await signedIn(b), !dead && approved.size > 0, `after ${o.op}: ${approved.size} approved device(s), dead=${dead}`)
    }
  }), { numRuns: 40 })
})

test('without the web board configured, no session cookie authenticates; with it, a live one does (B119)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (configured, live) => {
    const { u } = await member(1)
    const b = new Browser()
    await b.boardGet(board, await signInLink(b, u))
    if (!live) await t.db.query('UPDATE web_sessions SET revoked_at = now() WHERE org_user_id = $1', [u])
    assert.equal(await signedIn(b, configured ? board : noBoard), configured && live)
  }), { numRuns: 20 })
})

test('device session ends when its device is revoked even with a second approved device', { skip: skipWithoutPg }, async () => {
  const { u, ids } = await member(2)
  const now = Math.floor(Date.now() / 1000)
  const token = signer.sign({ iss: 'cloister', org_id: ORG, sub: u, device_id: ids[0],
    iat: now, exp: now + 60, jti: 'test', policy_version: 1 })
  const b = new Browser()
  const r = await board.inject({ method: 'POST', url: '/v1/project/web/device-session', headers: { authorization: 'Bearer ' + token } })
  assert.equal(r.statusCode, 204, r.body)
  b.take(r)
  assert.ok(await signedIn(b))
  await t.db.query("UPDATE devices SET state='revoked' WHERE device_id=$1", [ids[0]])
  assert.equal(await signedIn(b), false)
})
