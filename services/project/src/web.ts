import { boardPath, loginRefusalPath } from '@precinct/cloister-access/web-return'
// The web board: the page at /board (web/) and its sign-in session. Access signs the member in with WeCom and sends
// the browser to /v1/project/web/session with a single-use ticket; this origin trades it for an HttpOnly session
// cookie, which access.ts/device() accepts wherever an org_token is. Sessions die at expiry, on sign-out, when the
// member leaves (access revokes them) or loses their last approved device (checked on every request).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { audit } from '@precinct/cloister-access/audit'
import { secret, sha256 } from '@precinct/cloister-access/crypto'
import type { Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'
import type { Flow } from './flow.ts'
import { registerDispatchPage } from './dispatch-web.ts'
import { browserLoginRefusal, registerBrowserEnrollment } from './web-enrollment.ts'
import { registerReceiverDownload } from './receiver-download.ts'
import { startForgeLogin, finishForgeLogin, forgeCallback } from './web-gitea.ts'
import { readCookie, SESSION_COOKIE, sessionToken, webMember } from './access.ts'

const SESSION_TTL_S = 12 * 3600
const LOGIN_TTL_S = 10 * 60
const LOGIN_COOKIE = 'cloister_login'
const pageDir = join(import.meta.dirname, '../web')
const assets: Record<string, string> = { 'index.html': 'text/html; charset=utf-8', 'board.js': 'text/javascript; charset=utf-8', 'releases.js': 'text/javascript; charset=utf-8', 'agents.js': 'text/javascript; charset=utf-8', 'board.css': 'text/css; charset=utf-8' }
// The page loads nothing but itself and talks to nothing but this origin; it cannot be framed.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "form-action 'none'; base-uri 'none'; frame-ancestors 'none'"


export function registerWeb(app: FastifyInstance, db: Db, cfg: Config, flow: Flow) {
  const board = cfg.webBoardUrl
  if (!board) return
  registerDispatchPage(app, db, cfg, flow)
  if (cfg.receiverArchive) registerReceiverDownload(app, db, cfg.receiverArchive)
  const files = Object.fromEntries(Object.keys(assets).map((name) => [name, readFileSync(join(pageDir, name))]))
  const secure = board.startsWith('https:') ? '; Secure' : ''
  // Each call adds a Set-Cookie: the session response also clears the sign-in nonce.
  const set = (reply: FastifyReply, line: string) => {
    const had = reply.getHeader('set-cookie')
    return reply.header('set-cookie', had ? [...[had].flat().map(String), line] : line)
  }
  const cookie = (reply: FastifyReply, value: string, maxAge: number) =>
    set(reply, `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`)
  // Sign-in starts here, on the board's origin, so the nonce cookie is the board's.
  const login = '/v1/project/web/login'
  const nonceCookie = (reply: FastifyReply, value: string, maxAge: number) =>
    set(reply, `${LOGIN_COOKIE}=${value}; Path=/v1/project/web; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`)
  const enrollment = cfg.forgeLogin && registerBrowserEnrollment(app, db, cfg.forgeLogin.members, board, set, cookie)
  const page = (reply: FastifyReply, name: string) =>
    reply
      .type(assets[name])
      .header('content-security-policy', CSP)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'no-cache')
      .send(files[name])

  app.get('/board', (_req, reply) => reply.redirect('/board/', 302))
  // 接入 Agent used to be a page of its own; it is a view of the board now.
  app.get('/board/agents', (_req, reply) => reply.redirect('/board/#/agents', 302))
  app.get('/board/', (_req, reply) => page(reply, 'index.html'))
  app.get('/board/:name', (req, reply) => {
    const { name } = req.params as { name: string }
    return name in assets && name !== 'index.html' ? page(reply, name) : reply.redirect('/board/', 302)
  })

  app.get('/v1/project/web/login', async (req, reply) => {
    const nonce = secret('wbn')
    if (cfg.forgeLogin) {
      const query = req.query as Record<string, unknown>
      const back = boardPath(query.return)
      const attempt = back === '/cloister-mcp/oauth/finish' && typeof query.mcp_attempt === 'string' &&
        /^[a-zA-Z0-9_-]{43}$/.test(query.mcp_attempt) ? query.mcp_attempt : null
      const to = await startForgeLogin(db, cfg.forgeLogin, board, nonce, back, attempt)
      return nonceCookie(reply, nonce, LOGIN_TTL_S).header('cache-control', 'no-store').redirect(to.href, 302)
    }
    const to = new URL(cfg.accessPublicUrl + '/v1/access/web/login')
    to.searchParams.set('return', boardPath((req.query as Record<string, string>).return))
    to.searchParams.set('nonce', sha256(nonce))
    return nonceCookie(reply, nonce, LOGIN_TTL_S).header('cache-control', 'no-store').redirect(to.toString(), 302)
  })

  if (!cfg.forgeLogin) app.get('/v1/project/web/session', async (req, reply) => {
    const ticket = (req.query as Record<string, string>).ticket ?? ''
    reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
    // The ticket counts only in the browser that started this sign-in: it holds the nonce whose hash access kept.
    const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
    const row = (
      await db.query(
        'DELETE FROM web_tickets WHERE ticket_hash=$1 AND nonce_hash=$2 AND expires_at > now() RETURNING org_user_id, return_to',
        [sha256(ticket), sha256(nonce)]
      )
    ).rows[0]
    nonceCookie(reply, '', 0)
    if (!row) return reply.redirect('/board/?login_error=expired', 302)
    return startSession(reply, row.org_user_id, row.return_to)
  })

  async function startSession(reply: FastifyReply, member: string, back: string, whenUnapproved?: () => Promise<FastifyReply>) {
    const token = secret('wbs')
    const inserted = await db.query(
      `INSERT INTO web_sessions(session_hash, org_user_id, expires_at)
       SELECT $1, u.org_user_id, now() + make_interval(secs => $3)
       FROM users u WHERE u.org_user_id=$2 AND u.left_at IS NULL
       AND EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id=u.org_user_id AND d.state='approved')`,
      [sha256(token), member, SESSION_TTL_S]
    )
    if (!inserted.rowCount) return whenUnapproved ? whenUnapproved() : reply.redirect(loginRefusalPath(back, 'not_member'), 302)
    await audit(db, { origin: 'project', actor: member, action: 'web.session_start', resource: 'user:' + member })
    enrollment?.clear(reply)
    return cookie(reply, token, SESSION_TTL_S).redirect(boardPath(back), 302)
  }

  if (cfg.forgeLogin) app.get(forgeCallback, async (req, reply) => {
    reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
    const {state, code, error} = req.query as Record<string, string>
    const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
    const result = await finishForgeLogin(db, cfg.forgeLogin!, board, nonce, state, code, error === 'access_denied')
    if (!result) return reply.redirect('/board/?login_error=expired', 302)
    // A stale tab's callback must not clear a newer login's browser nonce.
    nonceCookie(reply, '', 0)
    if (!result.member) {
      await enrollment?.invalidate(req)
      enrollment?.clear(reply)
      cookie(reply, '', 0)
      return reply.redirect(browserLoginRefusal(result.returnTo, result.mcpAttempt), 302)
    }
    const identity = { uid: result.uid!, member: result.member }
    await enrollment!.invalidate(req, identity)
    return startSession(reply, identity.member, result.returnTo,
      () => enrollment!.start(req, reply, identity, result.returnTo, result.mcpAttempt,
        () => startSession(reply, identity.member, result.returnTo)))
  })

  app.get('/v1/project/web/me', async (req, reply) => {
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    const provider = cfg.forgeLogin ? 'gitea' : 'wecom'
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'sign in to see your projects', login, provider })
    return reply.header('cache-control', 'private, no-store').send({
      user_id: who.org_user_id, display_name: who.display_name, ...(who.enrollment_attempt ? {enrollment_attempt: who.enrollment_attempt} : {}), session_expires_at: who.expires_at.toISOString(), cloud_dispatch_enabled: cfg.cloudDispatchEnabled, receiver_download: Boolean(cfg.receiverArchive && existsSync(cfg.receiverArchive)), mcp_url: cfg.mcpUrl ?? null, login, provider
    })
  })

  app.post('/v1/project/web/logout', async (req, reply) => {
    if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
    const token = sessionToken(req)
    if (token) {
      const ended = await db.query(
        'UPDATE web_sessions SET revoked_at=now() WHERE session_hash=$1 AND revoked_at IS NULL RETURNING org_user_id',
        [sha256(token)]
      )
      const who = ended.rows[0]?.org_user_id
      if (who) await audit(db, { origin: 'project', actor: who, action: 'web.session_end', resource: 'user:' + who })
    }
    await enrollment?.invalidate(req)
    enrollment?.clear(reply)
    return cookie(reply, '', 0).code(204).send()
  })
}
