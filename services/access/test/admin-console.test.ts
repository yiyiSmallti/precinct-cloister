// What an administrator sees and is told, without a database: the app runs against a stand-in for Postgres that
// answers the few queries these routes make. The same behaviour against real Postgres is in
// admin-console.pg.prop.test.ts.
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { buildApp, WATCHDOG_NOT_RUNNING } from '../src/app.ts'
import { notifyPendingDevice, pendingDeviceText } from '../src/admin-notify.ts'
import { TokenSigner } from '../src/crypto.ts'

const ADMIN = 'admin-token-for-tests'
const admin = { authorization: `Bearer ${ADMIN}` }

type Handler = (sql: string, params: any[]) => { rows: any[]; rowCount?: number } | undefined
/** A Postgres stand-in: the first handler that answers a query wins; every query is recorded. */
function fakeDb(...handlers: Handler[]) {
  const seen: { sql: string; params: any[] }[] = []
  const db = {
    seen,
    async query(sql: string, params: any[] = []) {
      seen.push({ sql, params })
      for (const h of handlers) { const r = h(sql, params); if (r) return { rowCount: r.rows.length, ...r } }
      return { rows: [], rowCount: 0 }
    }
  }
  return db
}

function app(db: any) {
  const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const a = buildApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: 'postgres://unused', orgId: 'org_t', signingKeyPem,
    kek: randomBytes(32), adminToken: ADMIN, clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db, events: {} as any })
  return { app: a, signer: new TokenSigner(signingKeyPem) }
}
const json = (r: any) => JSON.parse(r.body)

// ---------- 1: telling administrators about a pending device ----------
test('the pending-device notice names member and device and links the board devices page', () => {
  const d = { device_id: 'dev_1', org_user_id: 'wangwu', display_name: '王五', device_name: '工作电脑' }
  const withBoard = pendingDeviceText(d, 'https://board.example.test')
  assert.match(withBoard, /王五/)
  assert.match(withBoard, /「工作电脑」/)
  assert.ok(withBoard.includes('https://board.example.test/board/#/devices'), withBoard)
  const without = pendingDeviceText(d, undefined)
  assert.doesNotMatch(without, /https?:/)
  assert.match(without, /管理端/)
})

test('without the bot host\'s WeCom queue, or without administrators, nothing is queued and the reason is logged', async () => {
  const d = { device_id: 'dev_1', org_user_id: 'wangwu', device_name: 'pc' }
  const logs: string[] = []
  const noQueue = fakeDb((sql) => /to_regclass/.test(sql) ? { rows: [{ t: null }] } : undefined)
  assert.equal(await notifyPendingDevice(noQueue as any, d, undefined, m => logs.push(m)), 0)
  assert.ok(!noQueue.seen.some(q => /INSERT/.test(q.sql)))
  assert.match(logs.pop()!, /WeCom channel/)

  const noAdmins = fakeDb((sql) => /to_regclass/.test(sql) ? { rows: [{ t: 'bot_wecom_out' }] } : undefined)
  assert.equal(await notifyPendingDevice(noAdmins as any, d, undefined, m => logs.push(m)), 0)
  assert.ok(!noAdmins.seen.some(q => /INSERT/.test(q.sql)))
  assert.match(logs.pop()!, /no org_admin/)
})

test('each administrator WeCom can reach gets one queued notice; one without a WeCom account is logged', async () => {
  const logs: string[] = []
  const db = fakeDb(
    (sql) => /to_regclass/.test(sql) ? { rows: [{ t: 'bot_wecom_out' }] } : undefined,
    (sql) => /org_role IN/.test(sql) ? { rows: [{ org_user_id: 'adm' }, { org_user_id: 'nowecom' }] } : undefined,
    (sql, p) => /AS touser/.test(sql) ? { rows: [{ touser: p[0] === 'adm' ? 'adm_wecom' : null }] } : undefined,
    (sql) => /INSERT INTO bot_wecom_out/.test(sql) ? { rows: [], rowCount: 1 } : undefined
  )
  assert.equal(await notifyPendingDevice(db as any, { device_id: 'dev_9', org_user_id: 'u', device_name: 'pc' }, 'https://b.example.test', m => logs.push(m)), 1)
  const ins = db.seen.filter(q => /INSERT INTO bot_wecom_out/.test(q.sql))
  assert.equal(ins.length, 1)
  const [user, touser, id, msg] = ins[0].params
  assert.deepEqual([user, touser], ['adm', 'adm_wecom'])
  assert.match(id, /^out_access_device_pending_[0-9a-f]{32}$/)
  assert.deepEqual(msg.channel, { source: 'wecom', thread: 'adm_wecom', address: { touser: 'adm_wecom' } })
  assert.equal(msg.kind, 'notice')
  assert.ok(db.seen.some(q => /pg_notify\('cloister_wecom_out'/.test(q.sql) && q.params[0] === 'adm'))
  assert.ok(logs.some(l => /nowecom has no WeCom account/.test(l)), logs.join('\n'))
})

// ---------- 3: health without a watchdog ----------
test('/v1/admin/health answers a watchdog-not-running row when there is no heartbeat', async () => {
  const noTable = app(fakeDb((sql) => /to_regclass/.test(sql) ? { rows: [{ t: null }] } : undefined)).app
  const r = json(await noTable.inject({ method: 'GET', url: '/v1/admin/health', headers: admin }))
  assert.equal(r.length, 1)
  assert.deepEqual([r[0].target, r[0].ok, r[0].detail], ['watchdog', false, WATCHDOG_NOT_RUNNING])
  assert.equal(WATCHDOG_NOT_RUNNING, 'watchdog 未运行')

  const at = new Date('2026-12-01T00:00:00Z')
  const probes = (rows: any[]) => app(fakeDb(
    (sql) => /to_regclass/.test(sql) ? { rows: [{ t: 'watchdog_health' }] } : undefined,
    (sql) => /FROM watchdog_health/.test(sql) ? { rows } : undefined)).app
  const noBeat = json(await probes([{ target: 'sync', ok: true, detail: 'HTTP 200', checked_at: at, changed_at: at }]).inject({ method: 'GET', url: '/v1/admin/health', headers: admin }))
  assert.deepEqual(noBeat.map((x: any) => [x.target, x.ok]), [['sync', true], ['watchdog', false]])
  const beat = json(await probes([{ target: 'watchdog', ok: true, detail: 'tick 15000 ms', checked_at: at, changed_at: at }]).inject({ method: 'GET', url: '/v1/admin/health', headers: admin }))
  assert.deepEqual(beat, [{ target: 'watchdog', ok: true, detail: 'tick 15000 ms', checked_at: at.toISOString(), changed_at: at.toISOString() }])
})

// ---------- 4: who at the console acted ----------
test('X-Admin-Name becomes the audit actor admin:<name>; absent it stays admin; a malformed one is 400', async () => {
  const db = fakeDb((sql) => /UPDATE users SET permissions/.test(sql) ? { rows: [{ org_user_id: 'm1' }] } : undefined)
  const { app: a } = app(db)
  const put = (headers: Record<string, string>) => a.inject({ method: 'PUT', url: '/v1/admin/users/m1/permissions', headers: { ...admin, ...headers }, payload: { permissions: ['knowledge.review'] } })
  const actors = () => db.seen.filter(q => /INSERT INTO audit/.test(q.sql)).map(q => q.params[2])

  assert.equal((await put({})).statusCode, 200)
  assert.equal((await put({ 'x-admin-name': 'zhang.san@corp' })).statusCode, 200)
  assert.equal((await put({ 'x-admin-name': encodeURIComponent('张 三') })).statusCode, 200)
  assert.deepEqual(actors(), ['admin', 'admin:zhang.san@corp', 'admin:张 三'])

  for (const bad of ['x'.repeat(65), 'a<b>', '-lead', '%E0%A4%A', encodeURIComponent('a\nb')]) {
    const r = await put({ 'x-admin-name': bad })
    assert.equal(r.statusCode, 400, bad)
    assert.equal(json(r).error, 'invalid_request')
  }
  assert.equal(actors().length, 3, 'a refused call writes nothing')
  // Without the admin token the name does not matter.
  assert.equal((await a.inject({ method: 'GET', url: '/v1/admin/health', headers: { 'x-admin-name': 'x' } })).statusCode, 401)
})

// ---------- 5: rejected is told apart from revoked ----------
test('a rejected device gets 401 revoked + wipe with device_state rejected; a revoked one device_state revoked', async () => {
  for (const state of ['rejected', 'revoked']) {
    const db = fakeDb((sql) => /FROM devices d JOIN users u USING \(org_user_id\) WHERE d.device_id/.test(sql)
      ? { rows: [{ state, org_user_id: 'u1', department: '', display_name: 'U1' }] } : undefined)
    const { app: a, signer } = app(db)
    const now = Math.floor(Date.now() / 1000)
    const tok = signer.sign({ iss: 'cloister', sub: 'u1', org_id: 'org_t', device_id: 'dev_1', policy_version: 1, iat: now, exp: now + 900, jti: 'j' })
    const r = await a.inject({ method: 'GET', url: '/v1/access/devices/self', headers: { authorization: `Bearer ${tok}` } })
    assert.equal(r.statusCode, 401)
    const b = json(r)
    assert.deepEqual([b.error, b.wipe, b.device_state], ['revoked', true, state])
  }
})
