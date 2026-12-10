#!/usr/bin/env node
// End-to-end verification of WeCom smart-bot (long-connection, zero domain / zero ICP / zero trusted IP)
// account binding, sign-in, and automatic Gitea account provisioning:
// - Runs over aibot WebSocket long connection with WeCom OAuth disabled (wecomSignIn: false)
// - Signed-in Gitea member binds WeCom via 6-digit bot code; 1:1 conflict is rejected
// - Bound member signs into the board via 6-digit login code with browser LOGIN_COOKIE nonce protection
// - Brand-new corp member signing in via bot code automatically provisions a private Gitea account and signs in
// Writes report/wecom-bot-auth.md.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import http from 'node:http'
import pg from 'pg'
import { call, reportDir, resetClock, startCloud, step, writeReport } from './cloud-env.ts'
import { until } from './engine.ts'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

const createdUsers: Array<{ id: number; login: string; email: string }> = []
let nextGiteaId = 700
const ADMIN_TOKEN = 'gitea_bot_prov_admin_token'

const giteaServer = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/v1/admin/users') {
    if (req.headers.authorization !== `token ${ADMIN_TOKEN}`) {
      res.writeHead(403); return res.end()
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const u = { id: nextGiteaId++, login: body.username, email: body.email }
    createdUsers.push(u)
    res.writeHead(201, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(u))
  }
  res.writeHead(404); res.end()
})
await new Promise<void>(r => giteaServer.listen(0, '127.0.0.1', r))
const giteaUrl = `http://127.0.0.1:${(giteaServer.address() as any).port}`

const members = [
  { userid: 'wx_alice', name: '爱丽丝', department: [2] },
  { userid: 'wx_newbie', name: '新同事', department: [2] }
]

const env = await startCloud('wecom-bot-auth', {
  bothost: true,
  project: true,
  sandbox: false,
  fakeOrch: true,
  wecomSignIn: false,
  wecomTransport: 'aibot',
  members,
  projectEnv: {
    CLOISTER_WEB_LOGIN_PROVIDER: 'gitea',
    CLOISTER_WEB_GITEA_URL: giteaUrl,
    CLOISTER_WEB_GITEA_API_URL: giteaUrl,
    CLOISTER_WEB_GITEA_CLIENT_ID: 'cid',
    CLOISTER_WEB_GITEA_CLIENT_SECRET: 'csec',
    CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify({ '101': 'gitea_alice', '102': 'gitea_bob' }),
    CLOISTER_WECOM_BOT_ENABLED: 'true',
    CLOISTER_WECOM_AUTO_PROVISION: 'true',
    WECOM_BOT_NAME: '连廊助手',
    GITEA_ADMIN_TOKEN: ADMIN_TOKEN,
    GITEA_PROVISION_EMAIL_DOMAIN: 'corp.example'
  }
})

const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const board = env.project!
const sentTo = (u: string) => env.wecom.sent.filter(s => s.touser === u)
const waitSent = (u: string, pred: (s: (typeof env.wecom.sent)[number]) => boolean, ms = 15000) => until(() => sentTo(u).find(pred), ms)

async function seedGiteaMember(orgUserId: string, displayName: string) {
  await db.query('INSERT INTO users(org_user_id, display_name, department) VALUES ($1, $2, $3) ON CONFLICT (org_user_id) DO NOTHING',
    [orgUserId, displayName, 'eng'])
  const approval = (await db.query(
    `INSERT INTO member_admissions(org_user_id, state, departure_count, requested_by, decided_at, decided_by)
     VALUES ($1, 'approved', 0, 'e2e', now(), 'e2e')
     ON CONFLICT (org_user_id) DO UPDATE SET state='approved', decided_at=now(), decided_by='e2e'
     RETURNING approval_id`,
    [orgUserId]
  )).rows[0].approval_id as string
  const token = 'wbs_' + randomBytes(24).toString('hex')
  await db.query(
    `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
     VALUES ($1, $2, now() + interval '1 hour', $3, 'gitea')`,
    [sha256(token), orgUserId, approval]
  )
  return `cloister_board=${token}`
}

try {
  resetClock()
  const aliceCookie = await seedGiteaMember('gitea_alice', 'Alice')
  const bobCookie = await seedGiteaMember('gitea_bob', 'Bob')

  // 1. Anonymous /me advertises bot login without OAuth callback domain
  const anon = await call('GET', `${board}/v1/project/web/me`)
  step('纯智能机器人模式（无 OAuth 回调域）未登录 /me 返回 wecom_bot_login 与 wecom_auto_provision',
    anon.status === 401 &&
    anon.json.wecom_bot_login === '/v1/project/web/login/wecom-bot' &&
    anon.json.wecom_bot_name === '连廊助手' &&
    anon.json.wecom_auto_provision === true &&
    !anon.json.wecom_login,
    anon.json)

  // 2. Alice generates 6-digit bind code and messages the smart bot over long connection
  const bindReq = await fetch(`${board}/v1/project/web/wecom/bot-code`, {
    method: 'POST',
    headers: { cookie: aliceCookie, 'x-cloister-web': '1' }
  }).then(r => r.json() as any)
  assert.match(bindReq.code, /^\d{6}$/)

  await env.wecom.say('wx_alice', `绑定 ${bindReq.code}`, { msgId: 'bot_bind_1' })
  const bindReply = await waitSent('wx_alice', s => !!s.text?.includes('绑定成功'))
  const bindStatus = await fetch(`${board}/v1/project/web/wecom/bot-code/${bindReq.code}`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  const aliceMe = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  step('成员通过企微智能机器人长连接发送 6 位绑定码，完成 1:1 绑定并收到机器人确认',
    Boolean(bindReply) && bindStatus.status === 'verified' && aliceMe.wecom?.userid === 'wx_alice',
    { bindStatus, aliceMe: aliceMe.wecom })

  // 3. 1:1 conflict: Bob's bind code answered by Alice's WeCom is rejected
  const bobBindReq = await fetch(`${board}/v1/project/web/wecom/bot-code`, {
    method: 'POST',
    headers: { cookie: bobCookie, 'x-cloister-web': '1' }
  }).then(r => r.json() as any)
  await env.wecom.say('wx_alice', bobBindReq.code, { msgId: 'bot_bind_conflict' })
  const conflictReply = await waitSent('wx_alice', s => !!s.text?.includes('无法重复绑定'))
  const bobBindStatus = await fetch(`${board}/v1/project/web/wecom/bot-code/${bobBindReq.code}`, { headers: { cookie: bobCookie } }).then(r => r.json() as any)
  step('同一企微账号给他人绑定码发消息被拒绝（conflict），保障 1:1 唯一性',
    Boolean(conflictReply) && bobBindStatus.status === 'conflict',
    bobBindStatus)

  // 4. Bound member logs in via 6-digit bot login code (with browser nonce guard)
  const loginStart = await fetch(`${board}/v1/project/web/login/wecom-bot`, {
    method: 'POST',
    headers: { 'x-cloister-web': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ return: '/board/#/sessions' })
  })
  const loginCookie = loginStart.headers.getSetCookie().find(c => c.startsWith('cloister_login='))?.split(';')[0] ?? ''
  const loginBody = await loginStart.json() as any
  await env.wecom.say('wx_alice', `登录 ${loginBody.code}`, { msgId: 'bot_login_1' })
  await waitSent('wx_alice', s => !!s.text?.includes('验证通过'))

  const wrongBrowser = await fetch(`${board}/v1/project/web/login/wecom-bot/complete`, {
    method: 'POST',
    headers: { 'x-cloister-web': '1', 'content-type': 'application/json', cookie: 'cloister_login=wbn_wrong' },
    body: JSON.stringify({ code: loginBody.code })
  })
  const loginComplete = await fetch(`${board}/v1/project/web/login/wecom-bot/complete`, {
    method: 'POST',
    headers: { 'x-cloister-web': '1', 'content-type': 'application/json', cookie: loginCookie },
    body: JSON.stringify({ code: loginBody.code })
  })
  const boardCookie = loginComplete.headers.getSetCookie().find(c => c.startsWith('cloister_board='))?.split(';')[0] ?? ''
  const loginCompleteJson = await loginComplete.json() as any
  const loggedMe = boardCookie
    ? await fetch(`${board}/v1/project/web/me`, { headers: { cookie: boardCookie } }).then(r => r.json() as any)
    : null
  step('已绑定成员通过企微机器人 6 位登录码登录看板，伪造浏览器 cookie 被拒',
    wrongBrowser.status === 400 &&
    loginComplete.status === 200 &&
    loginCompleteJson.redirect === '/board/#/sessions' &&
    loggedMe?.user_id === 'gitea_alice' &&
    createdUsers.length === 0,
    { wrongStatus: wrongBrowser.status, loginCompleteJson, loggedMe: loggedMe?.user_id })

  // 5. Brand-new corp member logs in via bot code -> auto-creates Gitea account and signs in
  const newStart = await fetch(`${board}/v1/project/web/login/wecom-bot`, {
    method: 'POST',
    headers: { 'x-cloister-web': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ return: '/board/#/agents' })
  })
  const newLoginCookie = newStart.headers.getSetCookie().find(c => c.startsWith('cloister_login='))?.split(';')[0] ?? ''
  const newBody = await newStart.json() as any
  await env.wecom.say('wx_newbie', newBody.code, { msgId: 'bot_login_newbie' })
  await waitSent('wx_newbie', s => !!s.text?.includes('验证通过'))

  const newComplete = await fetch(`${board}/v1/project/web/login/wecom-bot/complete`, {
    method: 'POST',
    headers: { 'x-cloister-web': '1', 'content-type': 'application/json', cookie: newLoginCookie },
    body: JSON.stringify({ code: newBody.code })
  })
  const newBoardCookie = newComplete.headers.getSetCookie().find(c => c.startsWith('cloister_board='))?.split(';')[0] ?? ''
  const newMe = newBoardCookie
    ? await fetch(`${board}/v1/project/web/me`, { headers: { cookie: newBoardCookie } }).then(r => r.json() as any)
    : null
  const mapping = (await db.query('SELECT forge_uid, org_user_id, gitea_login FROM forge_member_mappings WHERE org_user_id=$1', ['wx_newbie'])).rows[0]
  step('本企业新成员通过企微机器人登录码自动创建 Gitea 账号、绑定映射并直接登录看板',
    newComplete.status === 200 &&
    newMe?.user_id === 'wx_newbie' &&
    newMe?.wecom?.userid === 'wx_newbie' &&
    createdUsers.length === 1 &&
    createdUsers[0].login === 'wx_newbie' &&
    mapping?.forge_uid === String(createdUsers[0].id),
    { newMe: newMe?.user_id, createdUsers, mapping })

  mkdirSync(reportDir, { recursive: true })
  writeReport('wecom-bot-auth', 'WeCom Smart-Bot Code Binding, Login & Auto-Provision E2E Report')
} finally {
  await db.end().catch(() => {})
  await env.stop()
  await new Promise<void>(r => giteaServer.close(() => r()))
}
