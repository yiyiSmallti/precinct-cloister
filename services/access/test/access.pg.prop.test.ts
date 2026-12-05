// Postgres-backed property tests for the access service (app.ts, policy.ts, events.ts), against a throwaway database
// built from its own migrations. Skipped without DATABASE_URL (see pg-harness.ts).
// Fixes covered (docs/property-tests.md):
//   B09  the audit record of a registration refused by the device limit was rolled back with the registration
//   B10  allocating the policy version was not serialized with the layer write: a lower version could commit last
//   B11  a policy update could be written to a layer other than the served edition layer
//   B17  refresh-token rotation was not atomic: when issuing the new grant failed, the old token was already spent
//   B20  registering a device and its first grant were not one transaction: a failed grant left a stranded device
//   B19  event ids of one device could commit out of order, so a reader that had seen a later id missed an earlier one
//   B100 the invite list took the newest rows before filtering by state, so older open invites were not listed
//   B101 a join refused by the device limit still committed, and the invite it used was spent
import assert from 'node:assert/strict'
import { randomBytes, generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { V1_DIR } from '@precinct/cloister-contracts'
import { freshDb, skipWithoutPg, type TestDb } from './pg-harness.ts'

const ADMIN = 'admin-token-for-tests'
const admin = { authorization: `Bearer ${ADMIN}` }
const BASE_RULES = JSON.parse(readFileSync(`${V1_DIR}/examples/valid/policy.snapshot.json`, 'utf8')).rules
const rulesWith = (devices: Record<string, unknown>) => ({ ...BASE_RULES, devices: { ...BASE_RULES.devices, ...devices } })
let t: TestDb, app: any, events: any

before(async () => {
  if (skipWithoutPg) return
  t = await freshDb([])
  const { buildApp } = await import('../src/app.ts')
  const { EventHub } = await import('../src/events.ts')
  const { ensureEdition } = await import('../src/policy.ts')
  await ensureEdition(t.db)
  events = new EventHub(t.db, t.url)
  const signingKeyPem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  app = buildApp({
    cfg: { port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: 'org_prop', signingKeyPem, kek: randomBytes(32),
      adminToken: ADMIN, clientRedirectAllow: /^http:\/\/127\.0\.0\.1(:\d+)?\// } as any,
    db: t.db, events
  })
  await app.ready()
})
after(async () => { if (skipWithoutPg) return; await app?.close(); await t?.drop() })

const json = (r: any) => JSON.parse(r.body)
const putEdition = (rules: unknown, level = 'edition', target = 'default') =>
  app.inject({ method: 'PUT', url: `/v1/admin/policy/layers/${level}/${target}`, headers: admin, payload: { rules } })
let userNo = 0
async function invite(user?: string) {
  const u = user ?? `m${++userNo}`
  const r = await app.inject({ method: 'POST', url: '/v1/admin/invites', headers: admin, payload: { org_user_id: u, display_name: u } })
  assert.equal(r.statusCode, 201, r.body)
  return { u, code: json(r).code as string, invite_id: json(r).invite_id as string }
}
const join = (code: string) => app.inject({ method: 'POST', url: '/v1/access/join', payload: { invite_code: code, device: { name: 'pc', platform: 'linux' } } })

test('concurrent policy updates: the newest version is the one served, and every device sees versions only rise (B10)', { skip: skipWithoutPg }, async () => {
  await putEdition(rulesWith({ require_admin_approval: false }))
  const watcher = await invite(); assert.equal((await join(watcher.code)).statusCode, 200)
  const dev = (await t.db.query('SELECT device_id FROM devices WHERE org_user_id = $1', [watcher.u])).rows[0].device_id
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 2, maxLength: 6 }), async maxes => {
    const before = Number((await t.db.query('SELECT coalesce(max(id), 0) AS id FROM device_events WHERE device_id = $1', [dev])).rows[0].id)
    const rs = await Promise.all(maxes.map(m => putEdition(rulesWith({ require_admin_approval: false, max_devices_per_user: m }))))
    for (const r of rs) assert.equal(r.statusCode, 200, r.body)
    const versions = rs.map((r: any) => json(r).policy_version)
    assert.equal(new Set(versions).size, versions.length, 'every update has its own version')
    const top = Math.max(...versions)
    const served = (await t.db.query("SELECT version, rules FROM policy_layers WHERE level = 'edition'")).rows[0]
    assert.equal(Number(served.version), top, `served ${served.version}, updates ${versions}`)
    assert.equal(served.rules.devices.max_devices_per_user, maxes[versions.indexOf(top)], 'the newest version\'s rules are served')
    const seen = (await t.db.query("SELECT event FROM device_events WHERE device_id = $1 AND id > $2 AND event->>'type' = 'policy.updated' ORDER BY id", [dev, before])).rows
      .map(r => r.event.policy_version)
    assert.deepEqual(seen, [...seen].sort((a, b) => a - b), `policy.updated in id order: ${seen}`)
  }), { numRuns: 25 })
})

test('only the served edition layer can be changed; any other layer is refused and nothing is written (B11)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('edition', 'department', 'user'), fc.constantFrom('default', 'other', 'sales', 'zhangsan'), async (level, target) => {
    const layersBefore = (await t.db.query('SELECT level, target, version FROM policy_layers ORDER BY level, target')).rows
    const r = await putEdition(rulesWith({ require_admin_approval: false }), level, target)
    const ok = level === 'edition' && target === 'default'
    assert.equal(r.statusCode, ok ? 200 : 400, r.body)
    const layersAfter = (await t.db.query('SELECT level, target FROM policy_layers ORDER BY level, target')).rows
    assert.deepEqual(layersAfter, layersBefore.map(({ level, target }) => ({ level, target })), 'no other layer appears')
  }), { numRuns: 30 })
})

test('a device\'s events become visible in id order: a reader never finds an id below one it has already seen (B19)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 2, maxLength: 12 }), async delays => {
    const device = `dev_ev_${randomBytes(4).toString('hex')}`
    const snapshots: number[][] = []
    let done = false
    const reader = (async () => {
      while (!done) {
        snapshots.push((await t.db.query('SELECT id FROM device_events WHERE device_id = $1 ORDER BY id', [device])).rows.map(r => Number(r.id)))
        await new Promise(r => setImmediate(r))
      }
    })()
    // Publishers in their own transactions that take a little while to commit, as real ones do (audit, other writes).
    await Promise.all(delays.map(async (ms, i) => {
      const c = await t.db.connect()
      try {
        await c.query('BEGIN')
        await events.publish(device, { type: 'test', n: i }, c)
        await new Promise(r => setTimeout(r, ms))
        await c.query('COMMIT')
      } finally { c.release() }
    }))
    done = true; await reader
    const all = (await t.db.query('SELECT id FROM device_events WHERE device_id = $1 ORDER BY id', [device])).rows.map(r => Number(r.id))
    for (const s of snapshots) assert.deepEqual(s, all.slice(0, s.length), `a reader saw ${s} but the device's events are ${all}`)
  }), { numRuns: 30 })
})

test('a join whose first grant fails leaves nothing behind: no device, and the invite still works (B20)', { skip: skipWithoutPg }, async () => {
  await putEdition(rulesWith({ require_admin_approval: false }))
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async failures => {
    const m = await invite()
    for (const fails of failures) {
      if (!fails) continue
      // Issuing the grant fails: the member's workspace key does not unseal (a damaged row, retired again afterwards).
      await t.db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [m.u])
      await t.db.query("INSERT INTO workspace_keys(org_user_id, key_version, key_enc) SELECT $1, coalesce(max(key_version), 0) + 1, 'damaged' FROM workspace_keys WHERE org_user_id = $1", [m.u])
      try { assert.equal((await join(m.code)).statusCode, 500) } finally { await t.db.query('UPDATE workspace_keys SET retired_at = now() WHERE org_user_id = $1 AND retired_at IS NULL', [m.u]) }
      assert.equal(Number((await t.db.query('SELECT count(*) AS n FROM devices WHERE org_user_id = $1', [m.u])).rows[0].n), 0, 'no stranded device')
    }
    const r = await join(m.code)
    assert.equal(r.statusCode, 200, r.body)
    assert.equal(Number((await t.db.query('SELECT count(*) AS n FROM devices WHERE org_user_id = $1', [m.u])).rows[0].n), 1)
  }), { numRuns: 20 })
})

type RefreshOp = { kind: 'refresh' } | { kind: 'failing_grant' } | { kind: 'replay' } | { kind: 'race' }
test('a refresh token is spent exactly when a new grant is issued: a failed grant leaves it usable, a race has one winner (B17)', { skip: skipWithoutPg }, async () => {
  await putEdition(rulesWith({ require_admin_approval: false }))
  const ops = fc.array(fc.oneof(
    fc.constant<RefreshOp>({ kind: 'refresh' }), fc.constant<RefreshOp>({ kind: 'failing_grant' }),
    fc.constant<RefreshOp>({ kind: 'replay' }), fc.constant<RefreshOp>({ kind: 'race' })), { minLength: 1, maxLength: 8 })
  await fc.assert(fc.asyncProperty(ops, async seq => {
    const m = await invite()
    let current = json(await join(m.code)).refresh_token as string
    const spent: string[] = []
    const refresh = (tok: string) => app.inject({ method: 'POST', url: '/v1/access/refresh', payload: { refresh_token: tok } })
    for (const op of seq) {
      if (op.kind === 'refresh') {
        const r = await refresh(current); assert.equal(r.statusCode, 200, r.body)
        spent.push(current); current = json(r).refresh_token
      } else if (op.kind === 'failing_grant') {
        // Issuing the grant fails (here: the policy it is built from is briefly missing).
        await t.db.query("UPDATE policy_layers SET level = 'department' WHERE level = 'edition'")
        try { assert.equal((await refresh(current)).statusCode, 500) } finally { await t.db.query("UPDATE policy_layers SET level = 'edition' WHERE level = 'department' AND target = 'default'") }
      } else if (op.kind === 'replay') {
        if (!spent.length) continue
        assert.equal((await refresh(spent[spent.length - 1])).statusCode, 401, 'a spent token stays spent')
      } else {
        const rs = await Promise.all([refresh(current), refresh(current)])
        const won = rs.filter((r: any) => r.statusCode === 200)
        assert.equal(won.length, 1, `race: ${rs.map((r: any) => r.statusCode)}`)
        spent.push(current); current = json(won[0]).refresh_token
      }
    }
    assert.equal((await refresh(current)).statusCode, 200, 'the newest token works at the end')
  }), { numRuns: 30 })
})

test('a join refused by the device limit leaves its invite usable and its denial on record; one code joins once (B09, B101)', { skip: skipWithoutPg }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 6 }), async (max, bursts) => {
    await putEdition(rulesWith({ require_admin_approval: false, max_devices_per_user: max }))
    const u = `lim${++userNo}`
    let devices = 0
    for (const n of bursts) {
      // A burst: n invites for the member, each code tried twice at once.
      const invs = []; for (let i = 0; i < n; i++) invs.push(await invite(u))
      const deniedBefore = Number((await t.db.query("SELECT count(*) AS n FROM audit WHERE action = 'device.register' AND record->>'result' = 'denied' AND record->>'resource' = $1", [`user:${u}`])).rows[0].n)
      const rs = await Promise.all(invs.flatMap(i => [join(i.code), join(i.code)]))
      const ok = rs.filter((r: any) => r.statusCode === 200).length
      const limited = rs.filter((r: any) => r.statusCode === 403).length
      for (const r of rs) assert.ok([200, 401, 403].includes(r.statusCode), r.body)
      assert.equal(ok, Math.min(n, max - devices), `burst of ${n} at ${devices}/${max} devices: ${rs.map((r: any) => r.statusCode)}`)
      devices += ok
      const rows = (await t.db.query('SELECT invite_id, used_at, used_by_device FROM org_invites WHERE invite_id = ANY($1)', [invs.map(i => i.invite_id)])).rows
      assert.equal(rows.filter(r => r.used_at).length, ok, 'an invite is spent exactly by a join that went through')
      for (const r of rows.filter(r => r.used_at)) assert.equal((await t.db.query('SELECT 1 FROM devices WHERE device_id = $1', [r.used_by_device])).rowCount, 1)
      const denied = Number((await t.db.query("SELECT count(*) AS n FROM audit WHERE action = 'device.register' AND record->>'result' = 'denied' AND record->>'resource' = $1", [`user:${u}`])).rows[0].n)
      assert.equal(denied - deniedBefore, limited, 'every refusal by the device limit is on record')
    }
    assert.equal(Number((await t.db.query('SELECT count(*) AS n FROM devices WHERE org_user_id = $1', [u])).rows[0].n), devices)
  }), { numRuns: 20 })
  await putEdition(rulesWith({ require_admin_approval: false }))
})

test('the invite list filters by state before it takes its page, in newest-first order (B100)', { skip: skipWithoutPg }, async () => {
  const state = fc.constantFrom('open', 'used', 'revoked', 'expired')
  await fc.assert(fc.asyncProperty(fc.array(state, { minLength: 1, maxLength: 30 }), fc.constantFrom('open', 'used', 'revoked', 'expired', 'all'), fc.integer({ min: 1, max: 30 }), async (states, want, limit) => {
    const u = `inv${++userNo}`
    const ids: { id: string; state: string }[] = []
    for (const [i, s] of states.entries()) {
      const id = `inv_${u}_${String(i).padStart(2, '0')}`
      await t.db.query(`INSERT INTO org_invites(invite_id, code_hash, org_user_id, display_name, created_by, created_at, expires_at, used_at, revoked_at)
        VALUES ($1, $2, $3, $3, 'admin', now() - make_interval(secs => $4), now() + make_interval(secs => $5), $6, $7)`,
      [id, randomBytes(16).toString('hex'), u, 1000 - i, s === 'expired' ? -10 : 3600, s === 'used' ? new Date() : null, s === 'revoked' ? new Date() : null])
      ids.push({ id, state: s })
    }
    const r = await app.inject({ method: 'GET', url: `/v1/admin/invites?state=${want}&org_user_id=${u}&limit=${limit}`, headers: admin })
    assert.equal(r.statusCode, 200, r.body)
    const expected = ids.filter(i => want === 'all' || i.state === want).reverse().slice(0, limit).map(i => i.id)
    assert.deepEqual(json(r).map((v: any) => v.invite_id), expected)
    for (const v of json(r)) if (want !== 'all') assert.equal(v.state, want)
  }), { numRuns: 60 })
})
