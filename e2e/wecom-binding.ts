#!/usr/bin/env node
// End-to-end verification of WeCom account binding on Cloister:
// - Gitea login mode with WeCom enabled (WECOM_CORP_ID / CLOISTER_WECOM_ENABLED)
// - Binding a WeCom account to a signed-in Gitea member (board -> access -> WeCom -> access -> board)
// - 1:1 unique WeCom binding conflict rejection & CSRF/nonce protection
// - Dual login: bound Gitea member signing into the board via WeCom QR/OAuth without an Alcove device
// - Bidirectional bothost WeCom channel mapping (inbound WeCom userid -> org_user_id, outbound org_user_id -> wecom_userid)
// - Unbinding WeCom account: revokes WeCom login and releases the 1:1 binding slot for another member
// Writes report/wecom-binding.md.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { call, reportDir, resetClock, sleep, startCloud, step, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

const members = [
  { userid: 'wx_alice', name: '爱丽丝', department: [2] },
  { userid: 'wx_bob', name: '鲍勃', department: [3] },
  { userid: 'gitea_bob', name: '同名非本人', department: [3] }
]

const env = await startCloud('wecom-binding', {
  bothost: true,
  project: true,
  sandbox: false,
  fakeOrch: true,
  fastPresence: true,
  members,
  projectEnv: {
    CLOISTER_WEB_LOGIN_PROVIDER: 'gitea',
    CLOISTER_WEB_GITEA_URL: 'https://gitea.example',
    CLOISTER_WEB_GITEA_CLIENT_ID: 'cid',
    CLOISTER_WEB_GITEA_CLIENT_SECRET: 'csec',
    CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify({ '101': 'gitea_alice', '102': 'gitea_bob' }),
    CLOISTER_WECOM_ENABLED: 'true'
  }
})

const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()

const board = env.project!
const admin = (method: string, path: string, body?: unknown) => call(method, env.access + path, { token: env.adminToken, body })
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

async function bindWecom(sessionCookie: string, wecomUserId: string, back = '/board/#/sessions', tamperNonce = false) {
  env.wecom.setLogin(wecomUserId)
  const begin = await fetch(`${board}/v1/project/web/wecom/bind?return=${encodeURIComponent(back)}`, {
    redirect: 'manual',
    headers: { cookie: sessionCookie }
  })
  assert.equal(begin.status, 302)
  const loginCookie = begin.headers.getSetCookie().find(c => c.startsWith('cloister_login='))?.split(';')[0] ?? ''
  assert.match(loginCookie, /^cloister_login=wbn_/)
  const toAccess = await call('GET', begin.headers.get('location')!)
  assert.equal(toAccess.status, 302)
  const toWecom = await call('GET', toAccess.headers.get('location')!)
  assert.equal(toWecom.status, 302)
  const toAccessCb = await call('GET', toWecom.headers.get('location')!)
  assert.equal(toAccessCb.status, 302)
  const finishUrl = toAccessCb.headers.get('location')!
  const cookieHeader = tamperNonce ? `${sessionCookie}; cloister_login=wbn_wrong` : `${sessionCookie}; ${loginCookie}`
  const finish = await fetch(finishUrl, { redirect: 'manual', headers: { cookie: cookieHeader } })
  assert.equal(finish.status, 302)
  return finish.headers.get('location')!
}

async function signInWecom(wecomUserId: string, back = '/board/') {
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
  if (!next.startsWith(board + '/v1/project/web/session')) return { refused: next }
  const sess = await fetch(next, { redirect: 'manual', headers: { cookie: loginCookie } })
  assert.equal(sess.status, 302)
  const setCookie = sess.headers.getSetCookie().find(c => c.startsWith('cloister_board=')) ?? ''
  return { cookie: setCookie.split(';')[0], location: sess.headers.get('location')! }
}

try {
  resetClock()
  // Allow proactive pushes at any hour during the test.
  const layer = (await admin('GET', '/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  const rules = structuredClone(layer.rules)
  delete rules.daily_bot.proactive_push_hours
  await admin('PUT', `/v1/admin/policy/layers/edition/${layer.target}`, { rules })
  await sleep(3500)

  const aliceCookie = await seedGiteaMember('gitea_alice', 'Alice (Gitea)')
  const bobCookie = await seedGiteaMember('gitea_bob', 'Bob (Gitea)')

  // 1. Anonymous /me advertises Gitea + WeCom dual login
  const anon = await call('GET', `${board}/v1/project/web/me`)
  step('Gitea 模式下未登录 /me 同时返回 Gitea 主登录与企微登录入口',
    anon.status === 401 && anon.json.provider === 'gitea' && anon.json.wecom_login === '/v1/project/web/login/wecom', anon.json)

  // 2. Unbound WeCom user cannot sign into Gitea board
  const preLogin = await signInWecom('wx_alice')
  step('未绑定企微的成员无法用企微扫码登录看板',
    Boolean(preLogin.refused?.includes('login_error=not_member')), preLogin)

  // 3. Signed-in Gitea member sees wecom_enabled=true, wecom=null
  const meBefore = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  step('已登录成员 /me 返回 wecom_enabled=true 且 wecom=null',
    meBefore.user_id === 'gitea_alice' && meBefore.wecom_enabled === true && meBefore.wecom === null, meBefore)

  // 4. Tampered nonce cookie is rejected on bind finish (CSRF/hijack guard)
  const tampered = await bindWecom(aliceCookie, 'wx_alice', '/board/#/sessions', true)
  const meAfterTamper = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  step('伪造或跨浏览器 nonce 回调绑定被拒绝且不落库',
    tampered.includes('wecom_error=expired') && meAfterTamper.wecom === null, { tampered, wecom: meAfterTamper.wecom })

  // 5. Normal WeCom binding succeeds and preserves hash return path
  const boundLoc = await bindWecom(aliceCookie, 'wx_alice', '/board/#/sessions')
  const meAfterBind = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  step('成员扫码绑定企业微信成功，/me 返回企微信息且保留回跳 hash',
    boundLoc === '/board/?wecom_bound=1#/sessions' && meAfterBind.wecom?.userid === 'wx_alice' && meAfterBind.wecom?.name === '爱丽丝',
    { boundLoc, wecom: meAfterBind.wecom })

  // 6. 1:1 unique constraint: Bob cannot bind Alice's WeCom account
  const conflictLoc = await bindWecom(bobCookie, 'wx_alice', '/board/')
  const bobMe = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: bobCookie } }).then(r => r.json() as any)
  step('同一企业微信账号不可重复绑定到另一成员（返回 taken）',
    conflictLoc.includes('wecom_error=taken') && bobMe.wecom === null, { conflictLoc, bobWecom: bobMe.wecom })

  // 7. Bound Gitea member can now sign in via WeCom QR/OAuth without an Alcove device
  const wxLogin = await signInWecom('wx_alice', '/board/#/knowledge')
  const wxMe = wxLogin.cookie
    ? await fetch(`${board}/v1/project/web/me`, { headers: { cookie: wxLogin.cookie } }).then(r => r.json() as any)
    : null
  step('已绑定企微的 Gitea 成员可直接用企微扫码登录看板并识别为原 org_user_id',
    wxLogin.location === '/board/#/knowledge' && wxMe?.user_id === 'gitea_alice' && wxMe?.wecom?.userid === 'wx_alice',
    { wxLogin, wxMe })

  // 8. Bothost WeCom channel bidirectional mapping
  const eng = new Engine(env.dailyHost, env.serviceToken)
  const hello = await eng.hello('gitea_alice', 'dr_alice')
  assert.ok(hello.result?.trustedSources?.includes('wecom'))
  const inbound = await env.wecom.say('wx_alice', '帮我查一下今天日程', { msgId: 'bind_msg_1' })
  const trg = await eng.waitTrigger(t => t.text === '帮我查一下今天日程')
  step('bothost 入站：企微 wx_alice 发消息路由到绑定的 gitea_alice 日常助手',
    inbound.status === 200 && trg?.actor?.id === 'gitea_alice' && trg?.channel?.address?.touser === 'wx_alice', trg)

  const reply = await eng.send({
    id: 'out_bind_1',
    channel: { source: 'wecom', thread: 'wx_alice', address: { touser: 'wx_alice' } },
    kind: 'reply',
    text: '今天下午三点有评审会。'
  })
  const delivered = await waitSent('wx_alice', s => s.text === '今天下午三点有评审会。')
  step('bothost 出站：gitea_alice 的回复发往绑定的企微账号 wx_alice',
    reply.result?.status === 'sent' && delivered?.touser === 'wx_alice', { reply, delivered })

  // Unbound Gitea member must NOT match same-name WeCom userid in Gitea mode
  const stray = await env.wecom.say('gitea_bob', '冒充未绑定成员', { msgId: 'bind_msg_bob_1' })
  const nojoinNotice = await waitSent('gitea_bob', s => !!s.text?.includes('绑定企业微信'))
  step('Gitea 模式下未绑定企微的成员不会被同名企微账号误路由',
    stray.status === 200 && Boolean(nojoinNotice), nojoinNotice)

  // 9. Unbind requires X-Cloister-Web and releases slot + revokes WeCom sign-in
  const csrfReject = await fetch(`${board}/v1/project/web/wecom`, { method: 'DELETE', headers: { cookie: aliceCookie } })
  const unbindRes = await fetch(`${board}/v1/project/web/wecom`, {
    method: 'DELETE',
    headers: { cookie: aliceCookie, 'x-cloister-web': '1' }
  })
  const meAfterUnbind = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  const loginAfterUnbind = await signInWecom('wx_alice')
  const bobBindAfterUnbind = await bindWecom(bobCookie, 'wx_alice', '/board/')
  const bobMeAfter = await fetch(`${board}/v1/project/web/me`, { headers: { cookie: bobCookie } }).then(r => r.json() as any)
  step('解绑校验 CSRF、清除绑定、失效企微登录并释放 1:1 绑定槽位给其他成员',
    csrfReject.status === 403 &&
    unbindRes.status === 204 &&
    meAfterUnbind.wecom === null &&
    Boolean(loginAfterUnbind.refused?.includes('login_error=not_member')) &&
    bobBindAfterUnbind === '/board/?wecom_bound=1' &&
    bobMeAfter.wecom?.userid === 'wx_alice',
    { csrfStatus: csrfReject.status, unbindStatus: unbindRes.status, loginAfterUnbind, bobBindAfterUnbind, bobWecom: bobMeAfter.wecom })

  mkdirSync(reportDir, { recursive: true })
  writeReport('wecom-binding', 'WeCom Account Binding E2E Report')
  writeFileSync(join(reportDir, 'wecom-binding-sent.json'), JSON.stringify(env.wecom.sent, null, 2))
} finally {
  await db.end().catch(() => {})
  await env.stop()
}
