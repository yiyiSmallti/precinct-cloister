#!/usr/bin/env node
// Gitea accounts for members without anyone's hands (API 1.16.0): a member who joins with an invite gets an account
// their Alcove can push with; one who already has a Gitea account binds it through Gitea OAuth in their browser
// (Cloister never takes over an account by its name, never resets a password); one who joined before Cloister made
// accounts, or without an invite, chooses on their device between binding theirs and asking for one; one who leaves
// loses their tokens.
// Against real access and project services and a fake Gitea (fake-gitea.ts) that keeps accounts, personal tokens and
// an OAuth app as Gitea does, and serves acme/app over smart HTTP, where a push needs the account's credentials and
// write permission on the repository. That permission is given by a person in Gitea, as the site's policy says
// (docs/instance-configuration.md); the scenario does it where that person would.
//
// Ways this could look right while being wrong, and the step that rules each out:
//   - an existing account taken over by name (the old reset-the-password path) → the account by the member's name is
//     untouched: no token made on it, no password reset, its password the same before and after;
//   - a binding link someone else started binding your account to them, because Gitea skips its consent page for an
//     app authorized before → the callback alone binds nothing; the page names the member, and only "确认" binds;
//   - a link that works twice → the reused callback and the reused confirmation are refused;
//   - a site administrator's account, or one another member has bound, bound to a device → both refused;
//   - a credential that only looks right → every credential is used for a real git push, and the fake Gitea says
//     which kind of secret each push carried (personal token, OAuth token; never a password);
//   - a device that keeps waiting after the binding → it hears forge.updated on its event stream;
//   - tokens that outlive a departure → the personal token is gone from Gitea at once, the OAuth refresh token is
//     dropped, and the last OAuth access token stops working when it expires.
//
// Needs DATABASE_URL only. Report: e2e/report/forge-binding.md.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { call, conforms, openStream, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { git, startFakeGitea } from './fake-gitea.ts'

const adminToken = 'gitea-admin-' + randomBytes(12).toString('hex')
const oauth = { clientId: 'board-' + randomBytes(6).toString('hex'), clientSecret: randomBytes(24).toString('hex') }
const gitea = await startFakeGitea({ tokenKey: randomBytes(32).toString('base64'), pat: 'reader-' + randomBytes(12).toString('hex'), adminToken, oauth })
const ctl = async (method: string, path: string, body?: unknown) => (await call(method, gitea.url + path, { body })).json
// Accounts people made in Gitea before: 李四's own, 赵六's own, a stranger's that happens to be called sunqi, and the
// site administrator's.
const own: Record<string, { id: number; password: string }> = {}
for (const login of ['lisi', 'zhaoliu', 'sunqi']) own[login] = await ctl('POST', '/_e2e/accounts', { login })
await ctl('POST', '/_e2e/accounts', { login: 'root', admin: true })

const env = await startCloud('forge-binding', {
  sandbox: false, project: true,
  // Members who sign in with WeCom: they joined the usual way, and no account job was queued for them (only invites
  // queue one), like the members who joined before Cloister made Gitea accounts.
  members: [{ userid: 'wangwu', name: '王五', department: [2] }, { userid: 'zhaoliu', name: '赵六', department: [2] }],
  accessEnv: {
    GITEA_ADMIN_TOKEN: adminToken, CLOISTER_GITEA_ADMIN_URL: gitea.url, CLOISTER_GITEA_PUBLIC_URL: gitea.url, CLOISTER_WECOM_AUTO_PROVISION: 'true',
    // The board's Gitea sign-in app, which access reuses: its registered callback is the board's.
    CLOISTER_WEB_GITEA_CLIENT_ID: oauth.clientId, CLOISTER_WEB_GITEA_CLIENT_SECRET: oauth.clientSecret
  }
})
gitea.setRedirect(`${env.project}/v1/project/web/gitea/callback`)
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const work = mkdtempSync(join(tmpdir(), 'forge-binding-'))
const admin = (method: string, path: string, body?: unknown) => call(method, env.access + path, { token: env.adminToken, body })
const credential = (token: string) => call('POST', `${env.access}/v1/access/forge-credential`, { token })
const accounts = async () => Object.fromEntries(((await ctl('GET', '/_e2e/accounts')).accounts as any[]).map(a => [a.login, a]))
const mapping = async (user: string) => (await db.query('SELECT forge_uid, gitea_login, kind, password_enc IS NOT NULL AS has_password, refresh_enc IS NOT NULL AS has_refresh FROM forge_member_mappings WHERE org_user_id = $1', [user])).rows[0]

/** Joins with an invite code, as the admin hands one out, and approves the device. */
async function invited(userid: string, name: string) {
  const inv = await admin('POST', '/v1/admin/invites', { org_user_id: userid, display_name: name })
  const j = await call('POST', `${env.access}/v1/access/join`, { body: { invite_code: inv.json.code, device: { name: `${name}的笔记本`, platform: 'macos' } } })
  if (j.json?.device_state === 'pending') await admin('POST', `/v1/admin/devices/${j.json.device_id}/approve`)
  const g = await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  return { device: j.json.device_id as string, token: g.json.org_token as string, join: j }
}

/** A commit on a branch of acme/app, pushed the way the plugin pushes: the credential as an HTTP Basic header. */
async function push(who: string, cred: { login: string; token: string }) {
  const dir = join(work, who + '-' + randomBytes(3).toString('hex'))
  await git(['clone', '-q', `${gitea.url}/${gitea.repo}.git`, dir])
  writeFileSync(join(dir, `${who}.txt`), `${who} ${new Date().toISOString()}\n`)
  await git(['add', '.'], dir)
  await git(['commit', '-q', '-m', `${who}: a change`], dir)
  const header = 'Authorization: Basic ' + Buffer.from(`${cred.login}:${cred.token}`).toString('base64')
  const branch = `${who}/change-${randomBytes(3).toString('hex')}`
  const from = (await ctl('GET', '/_e2e/state')).requests.length
  let error = ''
  try { await git(['-c', `http.extraHeader=${header}`, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`], dir) }
  catch (e) { error = String((e as any).stderr ?? e).slice(0, 300) }
  finally { rmSync(dir, { recursive: true, force: true }) }
  // What Gitea answered the push with, and which kind of secret it carried, as the fake saw it.
  const state = await ctl('GET', '/_e2e/state')
  const last = state.requests.slice(from).filter((r: any) => r.path.includes('git-receive-pack')).at(-1)
  return { ok: !error && !!state.branches[branch], status: last?.status as number, by: last?.by as string, user: last?.user as string, ...(error ? { error } : {}) }
}

/**
 * The member's browser: signed in to Gitea as `as`, it opens the address the device got and follows the redirects
 * (Gitea → the board's callback → access) to the page that asks to confirm.
 */
async function browse(url: string, as: string, deny = false) {
  await ctl('POST', '/_e2e/browser', { login: as, deny })
  const atGitea = await call('GET', url)
  const atBoard = atGitea.status === 302 ? await call('GET', atGitea.headers.get('location')!) : undefined
  const callback = atBoard?.headers.get('location') ?? ''
  const page = callback ? await call('GET', callback) : undefined
  const html = page?.bytes.toString() ?? ''
  const confirm = /name="confirm" value="([^"]+)"/.exec(html)?.[1]
  return { atGitea, atBoard, callback, page, html, confirm }
}
const answer = async (confirm: string | undefined, yes: boolean) => {
  const r = await fetch(`${env.access}/v1/access/forge/confirm`, { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ confirm: confirm ?? '', answer: yes ? 'yes' : 'no' }) })
  return { status: r.status, html: await r.text() }
}
const startBinding = (token: string) => call('POST', `${env.access}/v1/access/forge-binding`, { token })
/** The person who looks after the site grants write permission on acme/app in Gitea, as the site's policy has it. */
const grantWrite = (login: string) => ctl('POST', '/_e2e/collaborators', { login, write: true })

try {
  resetClock()
  // ---------- a new member without a Gitea account ----------
  const z = await invited('zhangsan', '张三')
  let zm: any
  for (let i = 0; i < 100 && !zm; i++) { zm = await mapping('zhangsan'); if (!zm) await sleep(50) }
  const zc = await credential(z.token)
  step('新成员张三用邀请码加入、设备获批：连廊在 Gitea 给他开了账号；设备取凭据得到以设备命名的个人令牌（kind provisioned），符合契约',
    zm?.kind === 'provisioned' && zc.status === 200 && conforms('api#/$defs/forge_credential', zc.json) && zc.json.kind === 'provisioned' &&
    zc.json.login === 'zhangsan' && zc.json.base_url === gitea.url && (await accounts()).zhangsan?.tokens.includes(`alcove-${z.device}`), [zm, zc.status, zc.json])
  const zNoWrite = await push('zhangsan', zc.json)
  await grantWrite('zhangsan')
  const zPush = await push('zhangsan', zc.json)
  step('凭据本身就能用：站点上还没人给他 acme/app 的写权限时 Gitea 认出了他、只缺写权限（403）；有人在 Gitea 给了写权限后，用这个令牌推送分支成功',
    zNoWrite.status === 403 && zPush.ok && zPush.by === 'token' && zPush.user === 'zhangsan', [zNoWrite, zPush])

  // ---------- a Gitea whose site policy lets only listed accounts write ----------
  const listed = Object.values(await accounts()).filter(a => a.login !== 'zhouba').map(a => a.id)
  await ctl('POST', '/_e2e/human-write', { uids: listed })
  const zo = await invited('zhouba', '周八')
  const zoUid = (await accounts()).zhouba?.id
  const zoc = await credential(zo.token)
  const zoc2 = await credential(zo.token)
  const zoAudit = (await db.query("SELECT 1 FROM audit WHERE action = 'forge.credential' AND record->>'result' = 'denied' AND record->>'resource' = $1", [`device:${zo.device}`])).rowCount
  step('定制 Gitea 只许名单里的账号写（XJR_HUMAN_WRITE_UIDS）：周八的账号开好了，但连本人建令牌都被拒；设备取凭据得到 403 forge_write_denied，消息写明 uid 和要站点管理员加名单，不是 502 稍后重试；再问一次还是一样，审计记 denied',
    zoc.status === 403 && zoc.json?.error === 'forge_write_denied' && conforms('api#/$defs/error', zoc.json) &&
    zoc.json.message.includes(`uid ${zoUid}`) && zoc.json.message.includes('XJR_HUMAN_WRITE_UIDS') && zoc2.status === 403 && zoAudit === 2, [zoc.status, zoc.json, zoc2.status, zoAudit])
  await ctl('POST', '/_e2e/human-write', { uids: [...listed, zoUid] })
  const zoc3 = await credential(zo.token)
  await grantWrite('zhouba')
  const zoPush = await push('zhouba', zoc3.json)
  await ctl('POST', '/_e2e/human-write', { uids: null })
  step('站点管理员把周八的 uid 加进名单后，设备再取凭据就拿到令牌，推送成功', zoc3.status === 200 && zoPush.ok, [zoc3.status, zoPush])

  // ---------- a new member whose name Gitea already has: their own account ----------
  const lisiBefore = (await accounts()).lisi
  const l = await invited('lisi', '李四')
  let job: any
  for (let i = 0; i < 100 && job?.state !== 'name_taken'; i++) { job = (await db.query("SELECT state FROM forge_provision_jobs WHERE org_user_id = 'lisi'")).rows[0]; if (job?.state !== 'name_taken') await sleep(50) }
  const lc = await credential(l.token)
  const lisiAfterJoin = (await accounts()).lisi
  const resets = (await ctl('GET', '/_e2e/accounts')).password_resets
  step('李四加入，而 Gitea 已有叫 lisi 的账号：连廊不按名字认领、不重设密码、不在上面开令牌；设备取凭据得到 409 forge_binding_required（reason name_taken，可绑定、可另开新账号）',
    job?.state === 'name_taken' && !(await mapping('lisi')) && lc.status === 409 && lc.json?.error === 'forge_binding_required' && lc.json.reason === 'name_taken' &&
    lc.json.can_bind === true && lc.json.can_create === true && conforms('api#/$defs/error', lc.json) &&
    lisiAfterJoin.password === lisiBefore.password && lisiAfterJoin.tokens.length === 0 && resets.length === 0, [job, lc.status, lc.json, lisiAfterJoin.tokens, resets])

  const stream = openStream(env.access, l.token)
  const b1 = await startBinding(l.token)
  const authorize = new URL(b1.json?.url ?? 'x:')
  step('设备发起绑定（1.16.0）：201 { url, expires_at }，url 是 Gitea 的授权页（本组织看板的 OAuth 应用、看板登记过的回调、PKCE S256），符合契约',
    b1.status === 201 && conforms('api#/$defs/forge_binding', b1.json) && authorize.origin === gitea.url && authorize.pathname === '/login/oauth/authorize' &&
    authorize.searchParams.get('client_id') === oauth.clientId && authorize.searchParams.get('redirect_uri') === `${env.project}/v1/project/web/gitea/callback` &&
    authorize.searchParams.get('code_challenge_method') === 'S256' && authorize.searchParams.get('state')!.startsWith('gfb_'), [b1.status, b1.json])

  // Someone else's browser, or the wrong account: the site administrator's.
  const asRoot = await browse(b1.json.url, 'root')
  step('浏览器里登录的是站点管理员账号 root：经看板回调转到连廊后被拒（403），什么都没绑定',
    asRoot.atGitea.status === 302 && asRoot.atBoard?.status === 302 && asRoot.callback.startsWith(`${env.access}/v1/access/forge/callback?`) &&
    asRoot.page?.status === 403 && asRoot.html.includes('站点管理员') && !(await mapping('lisi')), [asRoot.atGitea.status, asRoot.atBoard?.status, asRoot.page?.status])
  const denied = await browse((await startBinding(l.token)).json.url, 'lisi', true)
  step('李四在 Gitea 上拒绝授权：连廊页说没有授权，什么都没绑定', denied.page?.status === 400 && denied.html.includes('没有同意授权') && !(await mapping('lisi')), [denied.page?.status])

  const b2 = await startBinding(l.token)
  const asLisi = await browse(b2.json.url, 'lisi')
  const midway = await credential(l.token)
  step('李四用自己的 Gitea 账号授权：回到连廊是一张确认页，写明把 Gitea 账号 lisi 绑定到连廊成员 李四（lisi）；页面不可嵌入、不缓存；单是回调不绑定任何东西',
    asLisi.page?.status === 200 && asLisi.html.includes('<b>lisi</b>') && asLisi.html.includes('李四（lisi）') && !!asLisi.confirm &&
    asLisi.page.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(asLisi.page.headers.get('content-security-policy') ?? '') &&
    asLisi.page.headers.get('cache-control') === 'no-store' && midway.status === 409 && !(await mapping('lisi')), [asLisi.page?.status, midway.status])
  const reused = await call('GET', asLisi.callback)
  step('同一个回调链接再打开一次：400 链接已失效', reused.status === 400 && reused.bytes.toString().includes('已经用过或过期'), reused.status)
  const yes = await answer(asLisi.confirm, true)
  const again = await answer(asLisi.confirm, true)
  const lmap = await mapping('lisi')
  const heard = await stream.waitFor(f => f.type === 'forge.updated', 10000)
  step('李四点「确认绑定」：已绑定（kind oauth，连廊不存密码、只存封装的刷新令牌）；确认再提交一次是 400；他的设备在事件流上收到 forge.updated',
    yes.status === 200 && yes.html.includes('已绑定') && again.status === 400 && lmap?.kind === 'oauth' && lmap.gitea_login === 'lisi' &&
    lmap.forge_uid === String(own.lisi.id) && !lmap.has_password && lmap.has_refresh && !!heard, [yes.status, again.status, lmap, !!heard])
  await stream.close()

  const lc2 = await credential(l.token)
  await grantWrite('lisi')
  const lPush = await push('lisi', lc2.json)
  const lisiNow = (await accounts()).lisi
  step('绑定后设备取凭据：200，kind oauth，带 expires_at 的短期 OAuth 访问令牌，符合契约；用它推送分支成功，Gitea 看到的是 OAuth 令牌',
    lc2.status === 200 && conforms('api#/$defs/forge_credential', lc2.json) && lc2.json.kind === 'oauth' && lc2.json.login === 'lisi' &&
    new Date(lc2.json.expires_at).getTime() > Date.now() + 3000e3 && lPush.ok && lPush.by === 'oauth' && lPush.user === 'lisi', [lc2.status, lc2.json?.kind, lPush])
  const lc3 = await credential(l.token)
  step('李四的 Gitea 密码自始至终没变，连廊没调过重设密码的管理接口，也没在他的账号上开个人令牌；再取一次凭据换来新的令牌（刷新令牌轮换）',
    lisiNow.password === lisiBefore.password && (await ctl('GET', '/_e2e/accounts')).password_resets.length === 0 && lisiNow.tokens.length === 0 &&
    lc3.status === 200 && lc3.json.token !== lc2.json.token, [lisiNow.password === lisiBefore.password, lisiNow.tokens, lc3.status])

  // ---------- members who joined before Cloister made accounts ----------
  const w = await env.enroll('wangwu', '王五的电脑')
  const wc = await credential(w.token)
  const wMade = await call('POST', `${env.access}/v1/access/forge-account`, { token: w.token })
  const wc2 = await credential(w.token)
  await grantWrite(wc2.json?.login ?? 'wangwu')
  const wPush = await push('wangwu', wc2.json)
  step('早先用企微加入的王五（没有账号任务、没有映射）：取凭据得到 forge_binding_required（unbound，可绑定、可另开），连廊不替他开；他点「帮我开一个」后拿到个人令牌，推送成功',
    wc.status === 409 && wc.json?.reason === 'unbound' && wc.json.can_bind === true && wc.json.can_create === true && conforms('api#/$defs/error', wc.json) &&
    wMade.status === 204 && wc2.status === 200 && wc2.json.kind === 'provisioned' && wc2.json.login === 'wangwu' && wPush.ok && wPush.by === 'token',
    [wc.status, wc.json, wMade.status, wc2.status, wPush])

  const zl = await env.enroll('zhaoliu', '赵六的电脑')
  const zlBefore = (await accounts()).zhaoliu
  const zlc = await credential(zl.token)
  const zlb = await startBinding(zl.token)
  const zlPage = await browse(zlb.json.url, 'zhaoliu')
  const zlYes = await answer(zlPage.confirm, true)
  const zlc2 = await credential(zl.token)
  await grantWrite('zhaoliu')
  const zlPush = await push('zhaoliu', zlc2.json)
  const zlAfter = (await accounts()).zhaoliu
  step('早先加入、Gitea 上已有自己账号的赵六（如 lss 这样没有映射的成员）：取凭据得到 unbound，自己在浏览器里授权并确认，之后取到 OAuth 令牌推送成功，密码没变；全程没有管理员参与',
    zlc.status === 409 && zlc.json?.reason === 'unbound' && zlb.status === 201 && zlYes.status === 200 && zlc2.status === 200 && zlc2.json.kind === 'oauth' &&
    zlPush.ok && zlPush.by === 'oauth' && zlAfter.password === zlBefore.password && zlAfter.tokens.length === 0, [zlc.status, zlc.json, zlYes.status, zlc2.status, zlPush])

  // Someone else's account: 孙七's name is taken by a stranger's account, and 孙七 tries to bind 李四's.
  const s = await invited('sunqi', '孙七')
  const sc = await credential(s.token)
  const theft = await browse((await startBinding(s.token)).json.url, 'lisi')
  step('孙七想绑定已经绑给李四的 Gitea 账号：回调就被拒（403，已绑定给另一位成员），李四的绑定不变',
    sc.status === 409 && theft.page?.status === 403 && theft.html.includes('另一位成员') && !(await mapping('sunqi')) &&
    (await mapping('lisi'))?.forge_uid === String(own.lisi.id), [sc.status, theft.page?.status])
  const cancel = await browse((await startBinding(s.token)).json.url, 'sunqi')
  const no = await answer(cancel.confirm, false)
  const noAfter = await answer(cancel.confirm, true)
  step('别人名下的 sunqi 账号：确认页上点「取消」什么都不绑定，取消过的确认也不能再拿来确认',
    cancel.page?.status === 200 && no.status === 200 && no.html.includes('没有绑定') && noAfter.status === 400 && !(await mapping('sunqi')), [cancel.page?.status, no.status, noAfter.status])
  const made = await call('POST', `${env.access}/v1/access/forge-account`, { token: s.token })
  const sc2 = await credential(s.token)
  await grantWrite(sc2.json?.login ?? 'x')
  const sPush = await push('sunqi', sc2.json)
  const stranger = (await accounts()).sunqi
  step('孙七说「我没有 Gitea 账号，帮我开一个」（1.16.0 forge-account）：204，连廊开了带后缀的新账号，取到个人令牌推送成功；那个同名的陌生账号没被动过',
    made.status === 204 && sc2.status === 200 && sc2.json.kind === 'provisioned' && /^sunqi_[0-9a-f]{6}$/.test(sc2.json.login) && sPush.ok &&
    stranger.id === own.sunqi.id && stranger.password === own.sunqi.password && stranger.tokens.length === 0, [made.status, sc2.status, sc2.json?.login, sPush])

  // ---------- the password changed in Gitea: re-bind, never reset ----------
  await ctl('POST', '/_e2e/password', { login: 'zhangsan', password: 'changed-by-zhangsan-' + randomBytes(6).toString('hex') })
  const zNew = (await accounts()).zhangsan.password
  const zc2 = await credential(z.token)
  const zb = await browse((await startBinding(z.token)).json.url, 'zhangsan')
  const zYes = await answer(zb.confirm, true)
  const zc3 = await credential(z.token)
  const zPush2 = await push('zhangsan', zc3.json)
  step('张三自己在 Gitea 改了密码：连廊不重设它，取凭据得到 forge_binding_required（password_changed）；他授权同一个账号后改走 OAuth 令牌，推送成功，密码仍是他改的那个',
    zc2.status === 409 && zc2.json?.reason === 'password_changed' && zYes.status === 200 && zc3.status === 200 && zc3.json.kind === 'oauth' &&
    zc3.json.login === 'zhangsan' && zPush2.ok && zPush2.by === 'oauth' && (await accounts()).zhangsan.password === zNew &&
    (await ctl('GET', '/_e2e/accounts')).password_resets.length === 0, [zc2.status, zc2.json, zYes.status, zc3.json?.kind, zPush2])

  // ---------- leaving ----------
  const sLogin: string = sc2.json.login, sToken: string = sc2.json.token
  const sLeave = await call('POST', `${env.access}/v1/access/leave`, { token: s.token })
  let sTokens: string[] = ['x']
  for (let i = 0; i < 100 && sTokens.length; i++) { sTokens = (await accounts())[sLogin].tokens; if (sTokens.length) await sleep(50) }
  const sAfter = await push('sunqi', { login: sLogin, token: sToken })
  const sCred = await credential(s.token)
  step('孙七退出：设备被吊销，连廊随即删掉 Gitea 上他设备的个人令牌；拿旧令牌推送 401，设备也取不到新凭据',
    sLeave.status === 204 && sTokens.length === 0 && !sAfter.ok && sAfter.status === 401 && sCred.status === 401, [sLeave.status, sTokens, sAfter, sCred.status])

  const lLast = lc3.json.token
  const lLeave = await call('POST', `${env.access}/v1/access/leave`, { token: l.token })
  const lmapGone = await mapping('lisi')
  const lCred = await credential(l.token)
  await ctl('POST', '/_e2e/clock', { advance_s: 3601 })
  const lAfter = await push('lisi', { login: 'lisi', token: lLast })
  const revAudit = (await db.query("SELECT 1 FROM audit WHERE action = 'forge.token_revoke' AND record->>'resource' = 'user:lisi'")).rowCount
  step('李四退出：连廊丢掉他的 OAuth 刷新令牌（记审计），设备取不到新凭据；退出前最后一张访问令牌到期（Gitea 的 ACCESS_TOKEN_EXPIRATION_TIME，默认 1 小时）后推送 401',
    lLeave.status === 204 && lmapGone && !lmapGone.has_refresh && lCred.status === 401 && revAudit === 1 && !lAfter.ok && lAfter.status === 401, [lLeave.status, lmapGone, lCred.status, revAudit, lAfter])
  const noLink = await call('GET', `${env.project}/v1/project/web/gitea/callback?code=x&state=other`)
  step('看板回调只转交 gfb_ 开头的绑定 state；别的 state 在没开看板 Gitea 登录时是 404', noLink.status === 404, noLink.status)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await db.end().catch(() => {})
  await env.stop()
  await gitea.close()
  rmSync(work, { recursive: true, force: true })
}

const failed = writeReport('forge-binding.md', 'Gitea 账号随加入到位（开账号、OAuth 绑定已有账号、早先成员补绑、退出收回）',
  '访问服务和项目服务是真的，Gitea 是假的（e2e/fake-gitea.ts）：它像 Gitea 一样管账号、个人令牌和 OAuth 应用，并用 git http-backend 提供 acme/app 的推送；' +
  '每一次推送都是真的 git push，令牌放在 HTTP Basic 头里，和 Alcove 的组织插件一样。\n\n' +
  '仓库写权限按站点策略由人在 Gitea 里给（docs/instance-configuration.md 的「真人写操作」），场景里在那个人会做的地方用 /_e2e/collaborators 给；' +
  '连廊不给也不收回仓库权限，成员退出后这份写权限要由同一个人在 Gitea 里收回。令牌层面：个人令牌在退出时立即删除；' +
  'OAuth 刷新令牌被丢弃，Gitea 没有吊销 OAuth 授权的接口，最后一张访问令牌最长活到 ACCESS_TOKEN_EXPIRATION_TIME（默认 1 小时）。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'FORGE-BINDING FAILED' : 'FORGE-BINDING passed'} — report: e2e/report/forge-binding.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
