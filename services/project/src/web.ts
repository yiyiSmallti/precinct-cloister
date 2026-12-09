import { boardPath, loginRefusalPath } from '@precinct/cloister-access/web-return'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { ensureMemberAdmissionBaseline, webAdmissionDecisionAllows } from '@precinct/cloister-access/member-admission'
import { audit } from '@precinct/cloister-access/audit'
import { secret, sha256 } from '@precinct/cloister-access/crypto'
import { tx, type Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'
import type { Flow } from './flow.ts'
import { registerDispatchPage } from './dispatch-web.ts'
import { mappedIdentity, requireMemberAdmissionActive } from './browser-enrollment.ts'
import { browserLogin, browserLoginRefusal, registerBrowserEnrollment } from './web-enrollment.ts'
import { registerReceiverDownload } from './receiver-download.ts'
import { startForgeLogin, finishForgeLogin, forgeCallback } from './web-gitea.ts'
import { readCookie, SESSION_COOKIE, sessionToken, webMember } from './access.ts'

const SESSION_TTL_S = 12 * 3600
const LOGIN_TTL_S = 10 * 60
const LOGIN_COOKIE = 'cloister_login'
const pageDir = join(import.meta.dirname, '../web')
const assets: Record<string, string> = { 'index.html': 'text/html; charset=utf-8', 'board.js': 'text/javascript; charset=utf-8', 'releases.js': 'text/javascript; charset=utf-8', 'agents.js': 'text/javascript; charset=utf-8', 'knowledge.js': 'text/javascript; charset=utf-8', 'sessions.js': 'text/javascript; charset=utf-8', 'board.css': 'text/css; charset=utf-8' }
// The page loads nothing but itself and talks to nothing but this origin; it cannot be framed.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "form-action 'none'; base-uri 'none'; frame-ancestors 'none'"


export function registerWeb(app: FastifyInstance, db: Db, cfg: Config, flow: Flow, receiverAgentInstall = false) {
  const board = cfg.webBoardUrl
  if (!board) return
  // The installation prompt requires the Agent's MCP and package download to share an origin.
  const canInstallReceiver = Boolean(receiverAgentInstall && cfg.mcpUrl && new URL(cfg.mcpUrl).origin === board)
  const forgeLogin = cfg.forgeLogin
  if (forgeLogin && process.env.CLOISTER_MEMBER_ADMISSION_ACTIVATION !== 'verified-release')
    app.addHook('onReady', () => ensureMemberAdmissionBaseline(db, forgeLogin.members))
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
  const login = browserLogin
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

  app.get(login, async (req, reply) => {
    let nonce = secret('wbn')
    if (cfg.forgeLogin) {
      await requireMemberAdmissionActive(db)
      const query = req.query as Record<string, unknown>
      let back = boardPath(query.return)
      let attempt = back === '/cloister-mcp/oauth/finish' && typeof query.mcp_attempt === 'string' &&
        /^[a-zA-Z0-9_-]{43}$/.test(query.mcp_attempt) ? query.mcp_attempt : null
      if (query.reauth !== undefined) {
        reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
        const prior = await enrollment!.reauth(req, query.reauth)
        back = prior.returnTo
        attempt = prior.mcpAttempt
        // The verifier binds this callback to the same enrollment tab; it
        // remains within PKCE's allowed length and character set.
        nonce += '.' + query.reauth
      }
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
    const hashes = [sha256(ticket), sha256(nonce)]
    const result = await tx(db, async c => {
      // Departures and device revocations lock the user first. Take the same
      // lock before consuming the ticket, then read the current device state.
      const locked = await c.query(`SELECT u.org_user_id FROM web_tickets t JOIN users u USING(org_user_id)
        WHERE t.ticket_hash=$1 AND t.nonce_hash=$2 AND t.expires_at>clock_timestamp()
          AND u.left_at IS NULL FOR UPDATE OF u`, hashes)
      const row = (await c.query(`DELETE FROM web_tickets
        WHERE ticket_hash=$1 AND nonce_hash=$2 AND expires_at>clock_timestamp() RETURNING org_user_id, return_to`, hashes)).rows[0]
      if (!row) return { next: '/board/?login_error=expired' }
      if (locked.rows[0]?.org_user_id === row.org_user_id) {
        const session = secret('wbs')
        const issued = await c.query(`INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
          SELECT $1,$2,clock_timestamp() + make_interval(secs => $3),NULL,'wecom'
          WHERE EXISTS (SELECT 1 FROM devices WHERE org_user_id=$2 AND state='approved')
            AND ${webAdmissionDecisionAllows('$2::text')}`,
          [sha256(session), row.org_user_id, SESSION_TTL_S])
        if (issued.rowCount) {
          await audit(c, { origin: 'project', actor: row.org_user_id, action: 'web.session_start', resource: 'user:' + row.org_user_id })
          return { next: boardPath(row.return_to), session }
        }
      }
      return { next: loginRefusalPath(row.return_to, 'not_member') }
    })
    nonceCookie(reply, '', 0)
    if (result.session) cookie(reply, result.session, SESSION_TTL_S)
    return reply.redirect(result.next, 302)
  })

  if (cfg.forgeLogin) app.get(forgeCallback, async (req, reply) => {
    reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
    await requireMemberAdmissionActive(db)
    const {state, code, error} = req.query as Record<string, string>
    const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
    const result = await finishForgeLogin(db, cfg.forgeLogin!, board, nonce, state, code, error === 'access_denied')
    if (!result) return reply.redirect('/board/?login_error=expired', 302)
    // A stale tab's callback must not clear a newer login's browser nonce.
    nonceCookie(reply, '', 0)
    const reauthTab = nonce.split('.')[1]
    if (reauthTab && !enrollment!.matchesTab(req, reauthTab))
      return reply.redirect(browserLoginRefusal(result.returnTo, result.mcpAttempt), 302)
    // Provisioning must identify this member by exactly one immutable Gitea UID.
    if (!result.member || !result.uid || !mappedIdentity(cfg.forgeLogin!.members, result.uid, result.member)) {
      await enrollment?.invalidate(req)
      enrollment?.clear(reply)
      cookie(reply, '', 0)
      return reply.redirect(browserLoginRefusal(result.returnTo, result.mcpAttempt), 302)
    }
    const identity = { uid: result.uid, member: result.member }
    if (!reauthTab) await enrollment!.invalidate(req, identity)
    return enrollment!.start(req, reply, identity, result.returnTo, result.mcpAttempt, Boolean(reauthTab))
  })

  app.get('/v1/project/web/me', async (req, reply) => {
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    const provider = cfg.forgeLogin ? 'gitea' : 'wecom'
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'sign in to see your projects', login, provider })
    return reply.header('cache-control', 'private, no-store').send({
      user_id: who.org_user_id,
      display_name: who.display_name,
      ...(who.enrollment_attempt ? { enrollment_attempt: who.enrollment_attempt } : {}),
      session_expires_at: who.expires_at.toISOString(),
      cloud_dispatch_enabled: cfg.cloudDispatchEnabled,
      receiver_download: Boolean(cfg.receiverArchive && existsSync(cfg.receiverArchive)),
      receiver_agent_install: canInstallReceiver,
      mcp_url: cfg.mcpUrl ?? null,
      login,
      provider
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
