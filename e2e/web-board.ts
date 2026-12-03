// The web board (services/project/src/web.ts, web/) against real access, project and bot host, a fake WeCom and
// Postgres: the page and its policy, WeCom sign-in through access, the session it leaves, who may not get one, and
// every way a session ends. Writes report/web-board.json.
//
// What could go wrong, each checked below: a WeCom user who never joined, or whose device is not approved, signs in;
// the sign-in sends the browser off the board (return); a ticket works twice or a forged state is accepted; the
// cookie is readable by scripts or sent cross-site; another site makes a signed-in browser change something; a
// session sees a project its member is not in; a session survives sign-out, the member leaving or their last device
// being revoked; the device path (org_token) changes.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { createHash } from 'node:crypto'
import { call, reportDir, startCloud } from './cloud-env.ts'

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')

const members = [
  { userid: 'zhangsan', name: '张三', department: [2] },
  { userid: 'lisi', name: '李四', department: [3] },
  { userid: 'wangwu', name: '王五', department: [3] },
  { userid: 'zhaoliu', name: '赵六', department: [3] }
]
const checks: string[] = []
const ok = (what: string) => {
  checks.push(what)
  console.log('ok  ', what)
}

// The receiver archive and MCP address the 接入 Agent page hands to members' agents.
const archive = join(mkdtempSync(join(tmpdir(), 'web-board-')), 'cloister-agent-clients.tar.gz')
const archiveBytes = Buffer.from('not really a tarball, only its digest matters here')
writeFileSync(archive, archiveBytes)
const mcpUrl = 'https://board.example/cloister-mcp'
const env = await startCloud('web-board', { bothost: true, project: true, sandbox: false, fakeOrch: true, members,
  projectEnv: { CLOISTER_RECEIVER_ARCHIVE: archive, CLOISTER_MCP_PUBLIC_URL: mcpUrl } })
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
try {
  const board = env.project!
  const owner = await env.enroll('zhangsan', 'owner laptop')
  const lisi = await env.enroll('lisi', 'member laptop')
  // 赵六 joined but nobody approved the device; 王五 is in WeCom and never joined.
  const pending = await call('POST', env.access + '/v1/access/join', {
    body: { code: await env.wecomCode('zhaoliu'), device: { name: 'pending', platform: 'windows' } }
  })
  assert.equal(pending.status, 200)

  // ---------- the page ----------
  const page = await call('GET', board + '/board/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/)
  const csp = page.headers.get('content-security-policy') ?? ''
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.match(page.bytes.toString(), /\/board\/board\.js/)
  for (const asset of ['board.js', 'board.css', 'agents.js']) assert.equal((await call('GET', board + '/board/' + asset)).status, 200)
  assert.equal((await call('GET', board + '/board/state.json')).status, 302)
  ok('the page and its three files are served under a CSP that allows only this origin and no framing')

  const anonymous = await call('GET', board + '/v1/project/web/me')
  assert.equal(anonymous.status, 401)
  assert.equal(anonymous.json.login, '/v1/project/web/login')
  assert.equal((await call('GET', `${env.access}/v1/access/web/login?return=%2Fboard%2F`)).status, 400)
  assert.equal((await call('GET', board + '/v1/projects', { raw: undefined })).status, 401)
  ok('without a session the board names the sign-in and the API refuses')

  // ---------- sign-in ----------
  /** The browser's round trip: board → access → WeCom (QR) → access → board, until the board sets its cookie.
   * redeem false stops at the ticket, as someone would who sends the link on instead of following it. */
  async function signIn(userid: string, back = '/board/', redeem = true) {
    env.wecom.setLogin(userid)
    const begin = await call('GET', `${board}/v1/project/web/login?return=${encodeURIComponent(back)}`)
    assert.equal(begin.status, 302)
    const nonce = (begin.headers.get('set-cookie') ?? '').split(';')[0]
    assert.match(nonce, /^cloister_login=wbn_/)
    const start = await call('GET', begin.headers.get('location')!)
    assert.equal(start.status, 302)
    const wecom = await call('GET', start.headers.get('location')!)
    assert.equal(wecom.status, 302)
    const callback = await call('GET', wecom.headers.get('location')!)
    assert.equal(callback.status, 302)
    const ticketUrl = callback.headers.get('location')!
    if (!ticketUrl.startsWith(board + '/v1/project/web/session')) return { refused: ticketUrl }
    if (!redeem) return { ticketUrl, nonce }
    const session = await fetch(ticketUrl, { redirect: 'manual', headers: { cookie: nonce } })
    assert.equal(session.status, 302)
    const setCookie = session.headers.getSetCookie().find((c) => c.startsWith('cloister_board=')) ?? ''
    return { ticketUrl, nonce, location: session.headers.get('location')!, setCookie, cookie: setCookie.split(';')[0] }
  }
  const as = (cookie: string, method: string, path: string, body?: unknown, web = true) =>
    fetch(board + path, {
      method,
      redirect: 'manual',
      headers: { cookie, ...(web ? { 'x-cloister-web': '1' } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(async (r) => ({ status: r.status, json: r.status === 204 ? null : await r.json().catch(() => null) }))

  const zs = await signIn('zhangsan', '/board/#/p/abc')
  assert.ok(zs.cookie, JSON.stringify(zs))
  assert.equal(zs.location, '/board/#/p/abc')
  assert.match(zs.setCookie, /^cloister_board=wbs_[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=43200$/)
  const me = await as(zs.cookie!, 'GET', '/v1/project/web/me')
  assert.equal(me.status, 200)
  assert.equal(me.json.user_id, 'zhangsan')
  assert.equal(me.json.display_name, '张三')
  const stored = (await db.query("SELECT count(*)::int AS n FROM web_sessions WHERE session_hash = $1", [zs.cookie!.split('=')[1]])).rows[0].n
  assert.equal(stored, 0, 'the session token itself is not stored')
  ok('WeCom sign-in through access ends on the board with an HttpOnly, SameSite=Lax session, stored only as a hash')

  // ---------- 接入 Agent ----------
  assert.equal(me.json.mcp_url, mcpUrl)
  assert.equal(me.json.receiver_download, true)
  const moved = await call('GET', board + '/board/agents')
  assert.equal(moved.status, 302)
  assert.equal(moved.headers.get('location'), '/board/#/agents')
  assert.equal((await call('GET', board + '/v1/project/web/receiver')).status, 401)
  const receiver = await as(zs.cookie!, 'GET', '/v1/project/web/receiver')
  assert.equal(receiver.status, 200)
  assert.equal(receiver.json.sha256, sha(archiveBytes))
  assert.equal(receiver.json.size, archiveBytes.length)
  assert.equal(receiver.json.url, '/board/agents/download/' + receiver.json.sha256)
  const anonymousDownload = await call('GET', board + receiver.json.url)
  assert.equal(anonymousDownload.status, 302)
  assert.match(anonymousDownload.headers.get('location') ?? '', /^\/v1\/project\/web\/login\?return=%2Fboard%2F%23%2Fagents$/)
  const download = await fetch(board + receiver.json.url, { headers: { cookie: zs.cookie! } })
  assert.equal(download.status, 200)
  assert.ok(Buffer.from(await download.arrayBuffer()).equals(archiveBytes))
  const stale = await fetch(board + '/board/agents/download/' + '0'.repeat(64), { headers: { cookie: zs.cookie! } })
  assert.equal(stale.status, 410)
  ok('接入 Agent gets the MCP address from me, the archive digest only with a session, and a download pinned to that digest')

  for (const userid of ['wangwu', 'zhaoliu']) {
    const r = await signIn(userid)
    assert.equal(r.refused, board + '/board/?login_error=not_member', userid)
  }
  const denied = (await db.query("SELECT count(*)::int AS n FROM audit WHERE action = 'web.signin' AND record->>'result' = 'denied'")).rows[0].n
  assert.equal(denied, 2)
  ok('a WeCom user who never joined, or whose device is still pending, gets no ticket, and the refusal is audited')

  for (const back of ['https://evil.example/', '//evil.example/board/', '/board/../v1/projects', '/v1/projects'])
    assert.equal((await signIn('zhangsan', back)).location, '/board/', back)
  ok('the page to come back to can only be a page of the board')

  const replay = await fetch(zs.ticketUrl!, { redirect: 'manual', headers: { cookie: zs.nonce! } })
  assert.equal(replay.status, 302)
  assert.equal(replay.headers.get('location'), '/board/?login_error=expired')
  assert.ok(!replay.headers.getSetCookie().some((c) => c.startsWith('cloister_board=wbs')))
  // A ticket link sent to someone else: their browser has no nonce from this sign-in, so it signs them in as nobody.
  const sent = await signIn('zhangsan', '/board/', false)
  const elsewhere = await call('GET', sent.ticketUrl!)
  assert.equal(elsewhere.headers.get('location'), '/board/?login_error=expired')
  assert.ok(!elsewhere.headers.getSetCookie().some((c) => c.startsWith('cloister_board=wbs')))
  await db.query("INSERT INTO web_tickets VALUES ($1, 'zhangsan', '/board/', $2, now() - interval '1 second')", [sha('wbt_late'), sha('wbn_late')])
  assert.equal((await call('GET', board + '/v1/project/web/session?ticket=wbt_late')).headers.get('location'), '/board/?login_error=expired')
  const forged = await call('GET', `${env.access}/v1/access/web/callback?state=forged&code=whatever`)
  assert.equal(forged.status, 400)
  ok('a used ticket, an expired one, one opened in another browser, a sign-in not started by the board and a forged state are refused')

  // ---------- using the board ----------
  const cookie = zs.cookie!
  assert.equal((await as(cookie, 'POST', '/v1/projects', { name: '跨站' }, false)).status, 403)
  assert.equal((await db.query("SELECT count(*)::int AS n FROM projects WHERE name = '跨站'")).rows[0].n, 0)
  ok('a change without X-Cloister-Web (what another site could send) is refused before it happens')

  const created = await as(cookie, 'POST', '/v1/projects', { name: '网页看板验收' })
  assert.equal(created.status, 201)
  const project = created.json.id
  assert.equal((await as(cookie, 'POST', `/v1/projects/${project}/members`, { user_id: 'lisi' })).status, 200)
  const issue = await as(cookie, 'POST', `/v1/projects/${project}/issues`, {
    title: '网页上新建的 Issue', body: '在浏览器里派单', assignee: 'lisi', kind: 'answer', review: true
  })
  assert.equal(issue.status, 201)
  assert.equal((await as(cookie, 'POST', `/v1/projects/${project}/issues/${issue.json.id}/comments`, { text: '网页评论' })).status, 200)
  const seen = await call('GET', `${board}/v1/projects/${project}/board`, { token: owner.token })
  assert.equal(seen.status, 200)
  assert.ok(seen.json.events.some((e: any) => e.event === 'comment' && e.detail.text === '网页评论' && e.actor === 'zhangsan'))
  ok('signed in, the owner created a project, added a member, opened an Issue and commented; the device sees it all')

  const ls = await signIn('lisi')
  assert.equal((await as(ls.cookie!, 'GET', `/v1/projects/${project}/board`)).status, 200)
  const other = await as(cookie, 'POST', '/v1/projects', { name: '李四不在的项目' })
  assert.equal((await as(ls.cookie!, 'GET', `/v1/projects/${other.json.id}/board`)).status, 404)
  ok('a session sees the projects its member is in, and no others')

  // ---------- how sessions end ----------
  assert.equal((await as(cookie, 'POST', '/v1/project/web/logout', undefined, false)).status, 403)
  const out = await fetch(board + '/v1/project/web/logout', { method: 'POST', headers: { cookie, 'x-cloister-web': '1' } })
  assert.equal(out.status, 204)
  assert.match(out.headers.get('set-cookie') ?? '', /^cloister_board=; .*Max-Age=0/)
  assert.equal((await as(cookie, 'GET', '/v1/project/web/me')).status, 401)
  assert.equal((await as(cookie, 'GET', '/v1/projects')).status, 401)
  ok('signing out ends the session and clears the cookie')

  const removed = await call('POST', `${env.access}/v1/admin/users/lisi/remove`, { token: env.adminToken })
  assert.equal(removed.status, 200)
  assert.equal((await as(ls.cookie!, 'GET', '/v1/projects')).status, 401)
  assert.equal((await db.query("SELECT count(*)::int AS n FROM web_sessions WHERE org_user_id = 'lisi' AND revoked_at IS NULL")).rows[0].n, 0)
  ok('a member who leaves loses their web sessions with their devices')

  const again = await signIn('zhangsan')
  assert.equal((await as(again.cookie!, 'GET', '/v1/projects')).status, 200)
  const revoked = await call('POST', `${env.access}/v1/admin/devices/${owner.device}/revoke`, { token: env.adminToken })
  assert.equal(revoked.status, 200)
  assert.equal((await as(again.cookie!, 'GET', '/v1/projects')).status, 401)
  await env.enroll('zhangsan', 'replacement laptop')
  assert.equal((await as(again.cookie!, 'GET', '/v1/projects')).status, 401)
  ok('revoking the member\'s last approved device ends their web session for good, a new device does not bring it back')
  assert.equal((await call('GET', `${board}/v1/projects`, { token: lisi.token })).status, 401)
  ok('org_token callers are checked as before: a removed member\'s device is refused')

  mkdirSync(reportDir, { recursive: true })
  writeFileSync(join(reportDir, 'web-board.json'), JSON.stringify({ result: 'passed', checks }, null, 2) + '\n')
  console.log('Web board passed:', checks.length, 'checks')
} finally {
  await db.end()
  await env.stop()
}
