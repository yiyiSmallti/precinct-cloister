// access 的不变量属性测试（真实 buildApp + 真实 Postgres）。运行：
//   node --test services/access/test/invariants/access.invariant.test.ts
// 需要 INV_DATABASE_URL（默认 postgres://postgres@127.0.0.1:55437/postgres）；没有就整体 skip。
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import fc from 'fast-check'
import { loadContracts } from '../../../../contracts/index.ts'
import { INVITE_REFUSED, newInviteCode, normalizeInvite } from '../../src/invites.ts'
import { ADMIN_TOKEN, GATEWAY_SECRET, accessApp, approveAndRefresh, call, ed25519, enroll, freshDatabase, migrateAll, pgAvailable, setRules, type TestDb } from '../../../../invariants/harness/cloister.ts'

const contracts = loadContracts()
const conforms = (ref: string, v: unknown) => { const r = contracts.validate(ref, v); assert.ok(r.ok, `${ref}: ${r.errors.join('; ')}\n${JSON.stringify(v)}`) }

// ---------- 纯函数部分（不需要数据库） ----------
test('INV-A3 邀请码：生成的码总能通过 invite.code 的 schema，且规范化幂等、可容忍大小写/空白/连字符', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 1_000_000 }), fc.array(fc.constantFrom(' ', '-', '\t'), { maxLength: 3 }), (_seed, noise) => {
    const code = newInviteCode()
    conforms('api#/$defs/invite', { invite_id: 'inv_1', org_user_id: 'u', display_name: 'u', state: 'open', created_at: new Date().toISOString(), expires_at: new Date().toISOString(), code })
    const n = normalizeInvite(code)
    assert.equal(n.length, 20)
    assert.equal(normalizeInvite(n), n)
    // 成员手抄：小写、混入空白与连字符，仍规范化为同一个哈希输入
    const typed = code.toLowerCase().split('').flatMap((ch, i) => i % 5 === 0 ? [noise.join(''), ch] : [ch]).join('')
    assert.equal(normalizeInvite(typed), n)
    // join_request.invite_code 的长度上限 64 能装下手抄格式
    assert.ok(code.length <= 64)
  }), { numRuns: 2000 })
})

describe('access（Postgres）', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb, access: any
  const keys = ed25519()
  before(async () => {
    t = await freshDatabase('access')
    await migrateAll(t.db)
    access = (await accessApp(t, { signingKeyPem: keys.privatePem })).app
  })
  after(async () => { await access?.close(); await t?.drop() })

  test('INV-A1 一次性邀请码：N 个并发兑换同一张码，恰好一个成功、其余一律 401 同一提示，只建一台设备', async () => {
    for (let round = 0; round < 15; round++) {
      const user = `race${round}`
      const inv = await call(access, 'POST', '/v1/admin/invites', { token: ADMIN_TOKEN, body: { org_user_id: user, display_name: user } })
      assert.equal(inv.status, 201)
      conforms('api#/$defs/invite', inv.json)
      const n = 8
      // 不同的书写形式同时兑换：规范化后是同一张码
      const forms = [inv.json.code, inv.json.code.toLowerCase(), inv.json.code.replaceAll('-', ''), ` ${inv.json.code} `]
      const res = await Promise.all(Array.from({ length: n }, (_, i) => call(access, 'POST', '/v1/access/join',
        { body: { invite_code: forms[i % forms.length], device: { name: `d${i}`, platform: 'linux' } } })))
      const ok = res.filter(r => r.status === 200)
      assert.equal(ok.length, 1, JSON.stringify(res.map(r => [r.status, r.json?.message])))
      for (const r of res.filter(r => r.status !== 200)) { assert.equal(r.status, 401); assert.equal(r.json.message, INVITE_REFUSED) }
      conforms('api#/$defs/token_grant', ok[0].json)
      const devs = (await t.db.query('SELECT device_id FROM devices WHERE org_user_id = $1', [user])).rows
      assert.equal(devs.length, 1)
      const row = (await t.db.query('SELECT used_by_device FROM org_invites WHERE invite_id = $1', [inv.json.invite_id])).rows[0]
      assert.equal(row.used_by_device, ok[0].json.device_id)
    }
  })

  test('INV-A2 refresh_token 单次有效：并发用同一个 refresh_token，恰好一次换到新令牌', async () => {
    const m = await enroll(access, 'rt_user')
    let cur = m.refresh
    for (let round = 0; round < 10; round++) {
      const res = await Promise.all(Array.from({ length: 6 }, () => call(access, 'POST', '/v1/access/refresh', { body: { refresh_token: cur } })))
      const ok = res.filter(r => r.status === 200)
      assert.equal(ok.length, 1, JSON.stringify(res.map(r => r.status)))
      for (const r of res.filter(r => r.status !== 200)) assert.equal(r.status, 401)
      conforms('api#/$defs/token_grant', ok[0].json)
      cur = ok[0].json.refresh_token
    }
  })

  test('INV-A6 设备审批状态机：随机管理员操作序列与显式模型一致（pending→approved/rejected/revoked，approved→revoked，rejected/revoked 终态）', async () => {
    const model: Record<string, Record<string, string>> = {
      pending: { approve: 'approved', reject: 'rejected', revoke: 'revoked' },
      approved: { revoke: 'revoked' }, rejected: {}, revoked: {}
    }
    let k = 0
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('approve', 'reject', 'revoke'), { minLength: 1, maxLength: 6 }), async actions => {
      const user = `sm${k++}`
      const inv = await call(access, 'POST', '/v1/admin/invites', { token: ADMIN_TOKEN, body: { org_user_id: user, display_name: user } })
      const j = await call(access, 'POST', '/v1/access/join', { body: { invite_code: inv.json.code, device: { name: 'x', platform: 'macos' } } })
      let state = 'pending'
      for (const a of actions) {
        const r = await call(access, 'POST', `/v1/admin/devices/${j.json.device_id}/${a}`, { token: ADMIN_TOKEN })
        const next = model[state][a]
        if (next) { assert.equal(r.status, 200); conforms('api#/$defs/device', r.json); assert.equal(r.json.state, next); state = next }
        else assert.equal(r.status, 409, `${state} --${a}--> 应拒绝`)
      }
      // refresh 与状态一致：approved 才能换令牌，revoked/rejected 401+wipe，pending 403
      const r = await call(access, 'POST', '/v1/access/refresh', { body: { refresh_token: j.json.refresh_token } })
      const want = { approved: 200, pending: 403, revoked: 401, rejected: 401 }[state]
      assert.equal(r.status, want)
      if (want === 401) assert.equal(r.json.wipe, true)
    }), { numRuns: 40 })
  })

  test('INV-A4 退出组织后：org_token、refresh_token、设备网关令牌全部失效；工作区密钥版本只增不复用', async () => {
    await setRules(t.db, r => ({ ...r, executors: { ...r.executors, local: { ...r.executors?.local, enabled: true } } }))
    for (let cycle = 0; cycle < 3; cycle++) {
      const m = await enroll(access, 'leaver')
      const key = m.grant.workspace_keys[0]
      const gw = await call(access, 'POST', '/v1/access/bot-gateway-token', { token: m.token })
      assert.equal(gw.status, 200)
      conforms('api#/$defs/bot_gateway_token_grant', gw.json)
      const ctx = await call(access, 'POST', '/v1/gateway/resolve', { token: GATEWAY_SECRET, body: { token: gw.json.gateway_token } })
      assert.equal(ctx.status, 200, ctx.body)
      conforms('gateway-context', ctx.json)
      assert.equal((await call(access, 'POST', '/v1/access/leave', { token: m.token })).status, 204)
      const self = await call(access, 'GET', '/v1/access/devices/self', { token: m.token })
      assert.equal(self.status, 401); assert.equal(self.json.wipe, true)
      const rf = await call(access, 'POST', '/v1/access/refresh', { body: { refresh_token: m.refresh } })
      assert.equal(rf.status, 401)
      const ctx2 = await call(access, 'POST', '/v1/gateway/resolve', { token: GATEWAY_SECRET, body: { token: gw.json.gateway_token } })
      assert.equal(ctx2.status, 401)
      // 让 bothost 的清理“完成”，成员才能再加入
      await t.db.query("UPDATE leave_jobs SET state = 'done', done_at = now() WHERE org_user_id = 'leaver'")
      const keys = (await t.db.query('SELECT key_version, retired_at FROM workspace_keys WHERE org_user_id = $1 ORDER BY key_version', ['leaver'])).rows
      assert.ok(keys.every(k => k.retired_at), '退出后所有版本都已退役')
      assert.equal(keys.at(-1).key_version, key.key_version)
      assert.equal(key.key_version, cycle + 1, '再次加入拿到的是新版本，不复用退役的')
    }
  })

  test('INV-A1b 邀请码被拒的加入（设备数上限）不消耗邀请码', async () => {
    await setRules(t.db, r => ({ ...r, devices: { ...r.devices, max_devices_per_user: 1, require_admin_approval: true } }))
    try {
      const first = await enroll(access, 'cap')
      const inv = await call(access, 'POST', '/v1/admin/invites', { token: ADMIN_TOKEN, body: { org_user_id: 'cap', display_name: 'cap' } })
      const denied = await call(access, 'POST', '/v1/access/join', { body: { invite_code: inv.json.code, device: { name: 'second', platform: 'linux' } } })
      assert.equal(denied.status, 403)
      const st = await call(access, 'GET', `/v1/admin/invites?state=open&org_user_id=cap`, { token: ADMIN_TOKEN })
      assert.ok(st.json.some((i: any) => i.invite_id === inv.json.invite_id && i.state === 'open'))
      for (const i of st.json) conforms('api#/$defs/invite', i)
      void first
    } finally {
      await setRules(t.db, r => ({ ...r, devices: { ...r.devices, max_devices_per_user: 3 } }))
    }
  })

  test('INV-C6 access 对外响应符合契约：token_grant / device / invite / policy', async () => {
    const m = await enroll(access, 'shape')
    conforms('api#/$defs/token_grant', m.grant)
    const pol = await call(access, 'GET', '/v1/access/policy', { token: m.token })
    conforms('policy', pol.json)
    const devs = await call(access, 'GET', '/v1/admin/devices', { token: ADMIN_TOKEN })
    for (const d of devs.json) conforms('api#/$defs/device', d)
    const invs = await call(access, 'GET', '/v1/admin/invites?state=all&limit=1000', { token: ADMIN_TOKEN })
    for (const i of invs.json) conforms('api#/$defs/invite', i)
    void approveAndRefresh
  })
})
