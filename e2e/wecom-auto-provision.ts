#!/usr/bin/env node
// End-to-end verification of WeCom auto-provisioning Gitea accounts (corp members only):
// - Non-corp WeCom users (openid only, no userid) are rejected; no Gitea user or Cloister user is created
// - Disabled/inactive corp members (status != 1) are rejected; no Gitea user or Cloister user is created
// - Active corp member (status = 1) signing in via WeCom for the first time automatically creates a private Gitea account,
//   binds users.wecom_userid and forge_member_mappings, admits the member, and issues a board session
// - Second WeCom sign-in reuses the existing bound account without creating a duplicate Gitea account
// - Username collision in Gitea (422) retries with a deterministic suffix and never adopts another user's Gitea account
// - Tampered browser nonce cookie on /v1/project/web/wecom/provision is rejected before calling Gitea
// Writes report/wecom-auto-provision.md.
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync } from 'node:fs'
import pg from 'pg'
import { call, reportDir, resetClock, startCloud, step, writeReport } from './cloud-env.ts'

// Minimal mock Gitea admin API to verify account creation calls & collision handling.
const createdUsers: Array<{ id: number; login: string; email: string; full_name: string; visibility: string; must_change_password: boolean }> = []
const takenUsernames = new Set<string>(['wx_collide'])
let nextGiteaId = 500
const ADMIN_TOKEN = 'gitea_admin_secret_test_token'

const giteaServer = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/v1/admin/users') {
    if (req.headers.authorization !== `token ${ADMIN_TOKEN}`) {
      res.writeHead(403, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ message: 'forbidden' }))
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    if (takenUsernames.has(body.username)) {
      res.writeHead(422, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ message: 'user already exists' }))
    }
    const u = {
      id: nextGiteaId++,
      login: body.username,
      email: body.email,
      full_name: body.full_name,
      visibility: body.visibility,
      must_change_password: body.must_change_password
    }
    takenUsernames.add(u.login)
    createdUsers.push(u)
    res.writeHead(201, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(u))
  }
  res.writeHead(404)
  res.end()
})
await new Promise<void>(r => giteaServer.listen(0, '127.0.0.1', r))
const giteaPort = (giteaServer.address() as any).port
const giteaUrl = `http://127.0.0.1:${giteaPort}`

const members = [
  { userid: 'wx_newcomer', name: '新同事', department: [2], status: 1, biz_mail: 'newcomer@corp.example' },
  { userid: 'wx_disabled', name: '已离职禁用', department: [2], status: 2 },
  { userid: 'wx_collide', name: '同名新同事', department: [2], status: 1 }
]

const env = await startCloud('wecom-auto-provision', {
  bothost: false,
  project: true,
  sandbox: false,
  fakeOrch: true,
  members,
  accessEnv: {
    CLOISTER_WECOM_AUTO_PROVISION: 'true'
  },
  projectEnv: {
    CLOISTER_WEB_LOGIN_PROVIDER: 'gitea',
    CLOISTER_WEB_GITEA_URL: giteaUrl,
    CLOISTER_WEB_GITEA_API_URL: giteaUrl,
    CLOISTER_WEB_GITEA_CLIENT_ID: 'cid',
    CLOISTER_WEB_GITEA_CLIENT_SECRET: 'csec',
    CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify({ '101': 'existing_admin' }),
    CLOISTER_WECOM_ENABLED: 'true',
    CLOISTER_WECOM_AUTO_PROVISION: 'true',
    GITEA_ADMIN_TOKEN: ADMIN_TOKEN,
    GITEA_PROVISION_EMAIL_DOMAIN: 'corp.example'
  }
})

const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const board = env.project!

async function signInWecom(wecomUserId: string, back = '/board/', tamperNonce = false) {
  env.wecom.setLogin(wecomUserId)
  const begin = await fetch(`${board}/v1/project/web/login/wecom?return=${encodeURIComponent(back)}`, { redirect: 'manual' })
  assert.equal(begin.status, 302)
  const loginCookie = begin.headers.getSetCookie().find(c => c.startsWith('cloister_login='))?.split(';')[0] ?? ''
  assert.match(loginCookie, /^cloister_login=wbn_/)
  const toAccess = await call('GET', begin.headers.get('location')!)
  assert.equal(toAccess.status, 302)
  const toWecom = await call('GET', toAccess.headers.get('location')!)
  assert.equal(toWecom.status, 302)
  const toAccessCb = await call('GET', toWecom.headers.get('location')!)
  assert.equal(toAccessCb.status, 302)
  const next = toAccessCb.headers.get('location')!
  if (!next.startsWith(board + '/v1/project/web/session') && !next.startsWith(board + '/v1/project/web/wecom/provision')) {
    return { refused: next }
  }
  const cookieHeader = tamperNonce ? 'cloister_login=wbn_tampered' : loginCookie
  const finish = await fetch(next, { redirect: 'manual', headers: { cookie: cookieHeader } })
  assert.equal(finish.status, 302)
  const setCookie = finish.headers.getSetCookie().find(c => c.startsWith('cloister_board=')) ?? ''
  return { cookie: setCookie.split(';')[0], location: finish.headers.get('location')! }
}

try {
  resetClock()

  // 1. Anonymous /me advertises wecom_login and wecom_auto_provision
  const anon = await call('GET', `${board}/v1/project/web/me`)
  step('未登录 /me 返回 wecom_login 与 wecom_auto_provision=true',
    anon.status === 401 && anon.json.wecom_login === '/v1/project/web/login/wecom' && anon.json.wecom_auto_provision === true,
    anon.json)

  // 2. Non-corp user (openid only) is refused before reaching provision
  const outsider = await signInWecom('outsider_wx')
  step('非本企业成员（无 userid 仅有 openid）扫码被拒绝且不建 Gitea 账号',
    Boolean(outsider.refused?.includes('login_error=wecom')) && createdUsers.length === 0,
    { outsider, createdUsers })

  // 3. Disabled corp member (status=2) is refused before reaching provision
  const disabled = await signInWecom('wx_disabled')
  step('本企业内已禁用成员（status=2）扫码被拒绝且不建 Gitea 账号',
    Boolean(disabled.refused?.includes('login_error=wecom')) && createdUsers.length === 0,
    { disabled, createdUsers })

  // 4. Tampered browser nonce is rejected before creating a Gitea account
  const tampered = await signInWecom('wx_newcomer', '/board/', true)
  step('跨浏览器/伪造 nonce 回调 provision 被拒绝且不调用 Gitea 建号',
    tampered.location?.includes('login_error=expired') && !tampered.cookie && createdUsers.length === 0,
    { tampered, createdUsers })

  // 5. Active corp member first WeCom login auto-creates Gitea account and signs into board
  const first = await signInWecom('wx_newcomer', '/board/#/agents')
  const me1 = first.cookie
    ? await fetch(`${board}/v1/project/web/me`, { headers: { cookie: first.cookie } }).then(r => r.json() as any)
    : null
  const mapping1 = (await db.query('SELECT forge_uid, org_user_id, gitea_login FROM forge_member_mappings WHERE org_user_id=$1', ['wx_newcomer'])).rows[0]
  step('本企业已激活成员首次企微扫码自动建 Gitea 账号、绑定映射并登录看板',
    first.location === '/board/#/agents' &&
    me1?.user_id === 'wx_newcomer' &&
    me1?.wecom?.userid === 'wx_newcomer' &&
    createdUsers.length === 1 &&
    createdUsers[0].login === 'wx_newcomer' &&
    createdUsers[0].email === 'newcomer@corp.example' &&
    createdUsers[0].visibility === 'private' &&
    createdUsers[0].must_change_password === false &&
    mapping1?.forge_uid === String(createdUsers[0].id),
    { first, me1, createdUsers, mapping1 })

  // 6. Second WeCom login reuses existing bound account without creating another Gitea user
  const second = await signInWecom('wx_newcomer', '/board/')
  const me2 = second.cookie
    ? await fetch(`${board}/v1/project/web/me`, { headers: { cookie: second.cookie } }).then(r => r.json() as any)
    : null
  step('再次企微扫码直接复用已绑定账号登录，不重复建 Gitea 账号',
    second.location === '/board/' && me2?.user_id === 'wx_newcomer' && createdUsers.length === 1,
    { second, me2, createdCount: createdUsers.length })

  // 7. Gitea username collision creates a new suffixed Gitea account instead of adopting an existing one
  const collide = await signInWecom('wx_collide', '/board/')
  const meCollide = collide.cookie
    ? await fetch(`${board}/v1/project/web/me`, { headers: { cookie: collide.cookie } }).then(r => r.json() as any)
    : null
  const createdCollide = createdUsers[1]
  step('Gitea 用户名冲突（422）时自动追加后缀创建新账号，绝不接管他人已有 Gitea 账号',
    collide.location === '/board/' &&
    meCollide?.user_id === 'wx_collide' &&
    createdUsers.length === 2 &&
    createdCollide.login.startsWith('wx_collide_') &&
    createdCollide.email.endsWith('@corp.example'),
    { collide, meCollide, createdCollide })

  mkdirSync(reportDir, { recursive: true })
  writeReport('wecom-auto-provision', 'WeCom Corp-Only Auto-Provision Gitea Account E2E Report')
} finally {
  await db.end().catch(() => {})
  await env.stop()
  await new Promise<void>(r => giteaServer.close(() => r()))
}
