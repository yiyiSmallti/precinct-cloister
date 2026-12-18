// Postgres-backed tests for what an administrator sees and is told (app.ts, admin-notify.ts), against a throwaway
// database with the bot host's tables (its WeCom queue). Skipped without DATABASE_URL (see pg-harness.ts).
//   - a device waiting for approval is queued on WeCom for every organization administrator, with the board link
//   - /v1/admin/devices names the member
//   - /v1/admin/health says when no watchdog runs
//   - X-Admin-Name goes into the audit record's actor
//   - a device rejected while pending is told apart from a revoked one (device_state), code still revoked
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { V1_DIR } from '@precinct/cloister-contracts'
import { freshDb, skipWithoutPg, type TestDb } from './pg-harness.ts'

const ADMIN = 'admin-token-for-tests'
const admin = { authorization: `Bearer ${ADMIN}` }
const BOARD = 'https://board.example.test'
const BASE = JSON.parse(readFileSync(`${V1_DIR}/examples/valid/policy.snapshot.json`, 'utf8')).rules
let t: TestDb, app: any

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb(['sync', 'orchestrator', 'bothost'])
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('../src/events.ts')
  const { ensureEdition } = await import('../src/policy.ts')
  await ensureEdition(t.db)
  const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  app = buildApp({ cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: 'org_prop', signingKeyPem, kek: randomBytes(32),
    adminToken: ADMIN, webBoardUrl: BOARD, clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any, db: t.db, events: new EventHub(t.db, t.url) })
  await app.ready()
  const layer = JSON.parse((await app.inject({ method: 'GET', url: '/v1/admin/policy/layers', headers: admin })).body).find((l: any) => l.level === 'edition')
  const r = await app.inject({ method: 'PUT', url: `/v1/admin/policy/layers/edition/${layer.target}`, headers: admin,
    payload: { rules: { ...BASE, devices: { ...BASE.devices, require_admin_approval: true, max_devices_per_user: 5 } } } })
  assert.equal(r.statusCode, 200, r.body)
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop() })

const json = (r: any) => JSON.parse(r.body)
async function join(user: string, name: string, deviceName = '笔记本') {
  const inv = await app.inject({ method: 'POST', url: '/v1/admin/invites', headers: admin, payload: { org_user_id: user, display_name: name } })
  assert.equal(inv.statusCode, 201, inv.body)
  const j = await app.inject({ method: 'POST', url: '/v1/access/join', payload: { invite_code: json(inv).code, device: { name: deviceName, platform: 'macos' } } })
  assert.equal(j.statusCode, 200, j.body)
  return json(j)
}
const queued = async (deviceUser: string) => (await t.db.query(`SELECT org_user_id, touser, message, proactive, state FROM bot_wecom_out
  WHERE message->>'text' LIKE '%' || $1 || '%' ORDER BY org_user_id`, [deviceUser])).rows

test('a device waiting for approval is queued on WeCom for each organization administrator, with the board link', { skip: skipWithoutPg }, async () => {
  // No administrator yet: nothing is queued, the join goes through.
  const first = await join('zhaoliu', '赵六')
  assert.equal(first.device_state, 'pending')
  assert.deepEqual(await queued('赵六'), [])

  await t.db.query(`INSERT INTO users(org_user_id, display_name, org_role) VALUES ('boss', '老板', 'org_owner'), ('adm', '管理员', 'org_admin'),
    ('lead', '组长', 'dept_lead'), ('gone', '离职管理员', 'org_admin')`)
  await t.db.query("UPDATE users SET left_at = now() WHERE org_user_id = 'gone'")
  const g = await join('wangwu', '王五', '工作电脑')
  const rows = await queued('王五')
  assert.deepEqual(rows.map(r => r.org_user_id), ['adm', 'boss'], 'org_admin and org_owner who have not left')
  for (const r of rows) {
    assert.equal(r.touser, r.org_user_id)
    assert.equal(r.proactive, false)
    assert.equal(r.state, 'pending')
    assert.equal(r.message.channel.source, 'wecom')
    assert.match(r.message.text, /工作电脑/)
    assert.ok(r.message.text.includes(`${BOARD}/board/#/devices`), r.message.text)
  }
  // Approved by policy or by another device: nobody is told.
  await app.inject({ method: 'POST', url: `/v1/admin/devices/${g.device_id}/approve`, headers: admin })
  assert.equal((await queued('王五')).length, 2, 'no new notice for the decision')
})

test('/v1/admin/devices names the member, and the decision answers with the name too', { skip: skipWithoutPg }, async () => {
  const j = await join('sunqi', '孙七')
  const list = json(await app.inject({ method: 'GET', url: '/v1/admin/devices?state=pending', headers: admin }))
  const d = list.find((x: any) => x.device_id === j.device_id)
  assert.equal(d.display_name, '孙七')
  assert.equal(d.org_user_id, 'sunqi')
  const all = json(await app.inject({ method: 'GET', url: '/v1/admin/devices', headers: admin }))
  assert.ok(all.some((x: any) => x.device_id === j.device_id && x.display_name === '孙七'))
  const r = await app.inject({ method: 'POST', url: `/v1/admin/devices/${j.device_id}/approve`, headers: admin })
  assert.equal(json(r).display_name, '孙七')
})

test('X-Admin-Name is the audit actor as admin:<name>; without it the actor stays admin; a bad one is refused', { skip: skipWithoutPg }, async () => {
  const a = await join('zhouba', '周八')
  const named = await app.inject({ method: 'POST', url: `/v1/admin/devices/${a.device_id}/approve`, headers: { ...admin, 'x-admin-name': encodeURIComponent('李 管理') } })
  assert.equal(named.statusCode, 200, named.body)
  const actorOf = async (device: string, action: string) => (await t.db.query("SELECT record->>'actor' AS actor FROM audit WHERE action = $2 AND record->>'resource' = $1", [`device:${device}`, action])).rows[0]?.actor
  assert.equal(await actorOf(a.device_id, 'device.approve'), 'admin:李 管理')
  assert.equal((await t.db.query('SELECT decided_by FROM devices WHERE device_id = $1', [a.device_id])).rows[0].decided_by, 'admin:李 管理')

  const b = await join('wujiu', '吴九')
  assert.equal((await app.inject({ method: 'POST', url: `/v1/admin/devices/${b.device_id}/reject`, headers: admin })).statusCode, 200)
  assert.equal(await actorOf(b.device_id, 'device.reject'), 'admin')

  for (const bad of ['x'.repeat(65), '%E0%A4%A', 'a<script>', '-lead']) {
    const r = await app.inject({ method: 'GET', url: '/v1/admin/devices', headers: { ...admin, 'x-admin-name': bad } })
    assert.equal(r.statusCode, 400, `${bad}: ${r.body}`)
  }
})

test('a device rejected while pending is told apart from a revoked one, the code stays revoked', { skip: skipWithoutPg }, async () => {
  const r = await join('zhengshi', '郑十')
  const ev0 = Number((await t.db.query('SELECT coalesce(max(id), 0) AS n FROM device_events WHERE device_id = $1', [r.device_id])).rows[0].n)
  assert.equal((await app.inject({ method: 'POST', url: `/v1/admin/devices/${r.device_id}/reject`, headers: admin })).statusCode, 200)
  const evs = (await t.db.query('SELECT event FROM device_events WHERE device_id = $1 AND id > $2 ORDER BY id', [r.device_id, ev0])).rows.map(x => x.event)
  assert.deepEqual(evs.map(e => [e.type, e.device_state]), [['device.state', 'rejected']], 'no wipe event for a rejection')
  const rr = await app.inject({ method: 'POST', url: '/v1/access/refresh', payload: { refresh_token: r.refresh_token } })
  assert.equal(rr.statusCode, 401)
  assert.deepEqual({ error: json(rr).error, wipe: json(rr).wipe, device_state: json(rr).device_state }, { error: 'revoked', wipe: true, device_state: 'rejected' })

  const v = await join('qianyi', '钱一')
  await app.inject({ method: 'POST', url: `/v1/admin/devices/${v.device_id}/approve`, headers: admin })
  const g = json(await app.inject({ method: 'POST', url: '/v1/access/refresh', payload: { refresh_token: v.refresh_token } }))
  await app.inject({ method: 'POST', url: `/v1/admin/devices/${v.device_id}/revoke`, headers: admin })
  const self = await app.inject({ method: 'GET', url: '/v1/access/devices/self', headers: { authorization: `Bearer ${g.org_token}` } })
  assert.equal(self.statusCode, 401)
  assert.equal(json(self).device_state, 'revoked')
  const rv = await app.inject({ method: 'POST', url: '/v1/access/refresh', payload: { refresh_token: g.refresh_token } })
  assert.equal(json(rv).error, 'revoked')
  assert.equal(json(rv).device_state, 'revoked')
})

test('/v1/admin/health says the watchdog is not running when it has no heartbeat', { skip: skipWithoutPg }, async () => {
  // No watchdog table at all (the watchdog was never deployed).
  const none = json(await app.inject({ method: 'GET', url: '/v1/admin/health', headers: admin }))
  assert.equal(none.length, 1)
  assert.deepEqual({ target: none[0].target, ok: none[0].ok, detail: none[0].detail }, { target: 'watchdog', ok: false, detail: 'watchdog 未运行' })
  assert.ok(!Number.isNaN(Date.parse(none[0].checked_at)) && !Number.isNaN(Date.parse(none[0].changed_at)))

  await t.db.query(`CREATE TABLE watchdog_health (target text PRIMARY KEY, ok boolean NOT NULL, detail text,
    checked_at timestamptz NOT NULL DEFAULT now(), changed_at timestamptz NOT NULL DEFAULT now())`)
  // Rows left by probes, but no heartbeat.
  await t.db.query("INSERT INTO watchdog_health(target, ok, detail) VALUES ('sync', true, 'HTTP 200')")
  const stale = json(await app.inject({ method: 'GET', url: '/v1/admin/health', headers: admin }))
  assert.deepEqual(stale.map((x: any) => [x.target, x.ok]), [['sync', true], ['watchdog', false]])
  // With a heartbeat the rows are the watchdog's own.
  await t.db.query("INSERT INTO watchdog_health(target, ok, detail) VALUES ('watchdog', true, 'tick 15000 ms')")
  const live = json(await app.inject({ method: 'GET', url: '/v1/admin/health', headers: admin }))
  assert.deepEqual(live.map((x: any) => [x.target, x.ok, x.detail]), [['sync', true, 'HTTP 200'], ['watchdog', true, 'tick 15000 ms']])
})
