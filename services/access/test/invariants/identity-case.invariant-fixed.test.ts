// 已修复的反例 CEX-A8（原 identity-case.invariant-cex.test.ts，修复后转正）：同一个企微账号，大小写不同就成了两个成员。
//
// access 在所有“这个人是否已存在”的判断里都按 lower(org_user_id) 比较（invites.ts 委托邀请的占用检查、
// lockInviteIdentity 的 advisory 锁 hashtext(lower(..))、join 委托路径的 NOT EXISTS、member-admission、
// project/browser-enrollment），说明身份是大小写不敏感的；但 users 的主键是区分大小写的 text，管理员的普通邀请
// （POST /v1/admin/invites，非委托）不做占用检查，join 的普通路径用 ON CONFLICT (org_user_id) 合并——只合并完全相同
// 的写法。于是给已在组织里的 zhang 再发一个 ZHANG 的邀请并加入，会得到第二个、独立的成员。
// 修复：join 的普通路径在身份锁里按 lower(org_user_id) 找已有成员，写法不同就并到那个成员（完全相同的写法优先）。
// 网页登录（/v1/access/web/callback）和加入设备用同一套规范化（app.ts 的 memberSpelling）：
// 企微把账号写成另一种大小写时，能加入设备的账号也能网页登录，登到的是同一个成员。
// 运行（应通过）：node --test services/access/test/invariants/identity-case.invariant-fixed.test.ts
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import { accessApp, call, ed25519, enroll, freshDatabase, migrateAll, pgAvailable, type TestDb } from '../../../../invariants/harness/cloister.ts'

describe('CEX-A8 org_user_id 大小写', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb, access: any
  const org = ed25519()
  before(async () => {
    t = await freshDatabase('casecex')
    await migrateAll(t.db)
    access = (await accessApp(t, { signingKeyPem: org.privatePem })).app
  })
  after(async () => { await access?.close(); await t?.drop() })

  test('已有成员 zhang 时，ZHANG 的邀请加入后不应出现第二个成员', async () => {
    const a = await enroll(access, 'zhang')
    const b = await enroll(access, 'ZHANG', 'other') // 普通邀请 + 加入都成功
    const users = (await t.db.query("SELECT org_user_id FROM users WHERE lower(org_user_id) = 'zhang' AND left_at IS NULL ORDER BY 1")).rows.map(r => r.org_user_id)
    // 期望：仍是同一个成员（或者第二个邀请/加入被拒）。实际：['ZHANG', 'zhang'] 两个独立成员，各有设备与令牌；
    // 一个退出不会撤销另一个（退出按 org_user_id 精确匹配）。
    const leave = await call(access, 'POST', '/v1/access/leave', { token: a.token })
    assert.equal(leave.status, 204)
    const other = await call(access, 'POST', '/v1/access/refresh', { body: { refresh_token: b.refresh } })
    assert.deepEqual({ users, otherAfterLeave: other.status }, { users: ['zhang'], otherAfterLeave: 401 })
  })
})

describe('CEX-A8 网页登录与加入设备认同一个成员', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb, access: any
  const org = ed25519()
  const BOARD = 'http://127.0.0.1:2'
  // 企微替身：登录码 → 企微返回的账号写法
  const codes: Record<string, string> = { 'c-upper': 'ZHANG', 'c-mixed': 'Zhang', 'c-li': 'LI', 'c-upper-2': 'ZHANG' }
  const wecom = {
    authorizeUrl: (_mode: string, redirect: string, state: string) => `http://wecom.test/auth?state=${state}&redirect=${encodeURIComponent(redirect)}`,
    memberFromCode: async (code: string) => ({ userid: codes[code], name: codes[code], department: '' })
  }
  before(async () => {
    t = await freshDatabase('caseweb')
    await migrateAll(t.db)
    access = (await accessApp(t, { signingKeyPem: org.privatePem, wecom, webBoardUrl: BOARD })).app
    await enroll(access, 'zhang') // 管理员邀请加入，设备已批准
  })
  after(async () => { await access?.close(); await t?.drop() })

  async function webSignIn(code: string) {
    const nonce = createHash('sha256').update(code).digest('hex')
    const start = await access.inject({ method: 'GET', url: `/v1/access/web/login?nonce=${nonce}` })
    assert.equal(start.statusCode, 302, start.body)
    const state = new URL(start.headers.location as string).searchParams.get('state')!
    const cb = await access.inject({ method: 'GET', url: `/v1/access/web/callback?state=${state}&code=${code}` })
    assert.equal(cb.statusCode, 302, cb.body)
    const to = new URL(cb.headers.location as string)
    const ticket = to.searchParams.get('ticket')
    const row = ticket && (await t.db.query('SELECT org_user_id FROM web_tickets WHERE ticket_hash = $1',
      [createHash('sha256').update(ticket).digest('hex')])).rows[0]
    return { path: to.pathname, member: row?.org_user_id as string | undefined }
  }

  test('企微返回 ZHANG、Zhang：网页登录成功，票据记在已有成员 zhang 名下', async () => {
    for (const code of ['c-upper', 'c-mixed']) {
      assert.deepEqual(await webSignIn(code), { path: '/v1/project/web/session', member: 'zhang' }, code)
    }
  })

  test('同一个 ZHANG 用企微加入设备，也并到 zhang：两条路径认同一个成员', async () => {
    const j = await call(access, 'POST', '/v1/access/join', { body: { code: 'c-upper-2', device: { name: 'desktop', platform: 'macos' } } })
    assert.equal(j.status, 200, j.body)
    assert.equal(j.json.org_user_id, 'zhang')
    const users = (await t.db.query("SELECT org_user_id FROM users WHERE lower(org_user_id) = 'zhang' ORDER BY 1")).rows.map(r => r.org_user_id)
    assert.deepEqual(users, ['zhang'])
  })

  test('不是成员的账号仍被拒绝网页登录', async () => {
    const r = await webSignIn('c-li')
    assert.equal(r.member, undefined)
    assert.notEqual(r.path, '/v1/project/web/session')
  })
})
