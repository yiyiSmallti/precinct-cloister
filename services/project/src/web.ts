// The web board: the page at /board (web/) and its sign-in session. Access signs the member in with WeCom and sends
// the browser to /v1/project/web/session with a single-use ticket; this origin trades it for an HttpOnly session
// cookie, which access.ts/device() accepts wherever an org_token is. Sessions die at expiry, on sign-out, when the
// member leaves (access revokes them) or loses their last approved device (checked on every request).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { audit } from '@precinct/cloister-access/audit'
import { secret, sha256 } from '@precinct/cloister-access/crypto'
import type { Db } from '@precinct/cloister-access/db'
import type { Config } from './config.ts'
import { SESSION_COOKIE, sessionToken, webMember } from './access.ts'

const SESSION_TTL_S = 12 * 3600
const pageDir = join(import.meta.dirname, '../web')
// The page, and the painting and Index pictures it shares with Alcove (internal/shell/wallpapers, index/default-*).
const assets: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8', 'board.js': 'text/javascript; charset=utf-8', 'board.css': 'text/css; charset=utf-8',
  'sky-day.jpg': 'image/jpeg', 'sky-night.jpg': 'image/jpeg',
  ...Object.fromEntries(['idle', 'asking', 'working', 'done'].map((m) => [`index-${m}.webp`, 'image/webp']))
}
// The page loads nothing but itself and talks to nothing but this origin; it cannot be framed.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
const boardPath = (r: unknown) => (typeof r === 'string' && /^\/board(\/[\w-]+)*\/?(#[\w\-/]*)?$/.test(r) ? r : '/board/')

export function registerWeb(app: FastifyInstance, db: Db, cfg: Config) {
  const board = cfg.webBoardUrl
  if (!board) return
  const files = Object.fromEntries(Object.keys(assets).map((name) => [name, readFileSync(join(pageDir, name))]))
  const secure = board.startsWith('https:') ? '; Secure' : ''
  const cookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header('set-cookie', `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`)
  const login = cfg.accessPublicUrl + '/v1/access/web/login'
  const page = (reply: FastifyReply, name: string) =>
    reply
      .type(assets[name])
      .header('content-security-policy', CSP)
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', assets[name].startsWith('image/') ? 'public, max-age=86400' : 'no-cache')
      .send(files[name])

  app.get('/board', (_req, reply) => reply.redirect('/board/', 302))
  app.get('/board/', (_req, reply) => page(reply, 'index.html'))
  app.get('/board/:name', (req, reply) => {
    const { name } = req.params as { name: string }
    return name in assets && name !== 'index.html' ? page(reply, name) : reply.redirect('/board/', 302)
  })

  app.get('/v1/project/web/session', async (req, reply) => {
    const ticket = (req.query as Record<string, string>).ticket ?? ''
    reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
    const row = (
      await db.query('DELETE FROM web_tickets WHERE ticket_hash=$1 AND expires_at > now() RETURNING org_user_id, return_to', [
        sha256(ticket)
      ])
    ).rows[0]
    if (!row) return reply.redirect('/board/?login_error=expired', 302)
    const token = secret('wbs')
    await db.query(
      'INSERT INTO web_sessions(session_hash, org_user_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3))',
      [sha256(token), row.org_user_id, SESSION_TTL_S]
    )
    await audit(db, { origin: 'project', actor: row.org_user_id, action: 'web.session_start', resource: 'user:' + row.org_user_id })
    return cookie(reply, token, SESSION_TTL_S).redirect(boardPath(row.return_to), 302)
  })

  app.get('/v1/project/web/me', async (req, reply) => {
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'sign in to see your projects', login })
    return { user_id: who.org_user_id, display_name: who.display_name, login }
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
    return cookie(reply, '', 0).code(204).send()
  })
}
