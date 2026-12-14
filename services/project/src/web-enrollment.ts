import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { sha256 } from '@precinct/cloister-access/crypto'
import type { Db } from '@precinct/cloister-access/db'
import { boardPath, loginRefusalPath } from '@precinct/cloister-access/web-return'
import { Problem, readCookie } from './access.ts'
import { attestEnrollment, beginEnrollment, consumeEnrollment, enrollmentProof, enrollmentView, submitEnrollment } from './browser-enrollment.ts'

const path = '/v1/project/web/enroll'
const cookieName = 'cloister_enrollment'
const finish = '/cloister-mcp/oauth/finish'
export const browserLogin = '/v1/project/web/login'
const assets = join(import.meta.dirname, '../web')
const expired = () => new Problem(410, '成员申请会话已结束，请从原 Agent 或看板重新登录。')
const pageId = (token: string) => sha256('cloister:browser-enrollment:tab:' + token)
const csrf = enrollmentProof

function continuation(back: string, attempt: string | null) {
  const next = boardPath(back)
  if (next !== finish) return next
  return attempt ? finish + '?enrollment=' + encodeURIComponent(attempt) : '/board/'
}

export function browserLoginRefusal(back: string, attempt: string | null) {
  // An unbound MCP denial could consume another Agent's current browser flow.
  if (back !== finish || !attempt) return loginRefusalPath('/board/', 'not_member')
  return loginRefusalPath(finish, 'not_member') + '?enrollment=' + encodeURIComponent(attempt)
}

export function registerBrowserEnrollment(app: FastifyInstance, db: Db, members: Record<string,string>, origin: string,
  setCookie: (reply: FastifyReply, line: string) => FastifyReply,
  boardCookie: (reply: FastifyReply, value: string, age: number) => FastifyReply) {
  const enrollmentCookie = (reply: FastifyReply, token: string, age: number) =>
    setCookie(reply, `${cookieName}=${token}; Path=/v1/project/web; HttpOnly; SameSite=Lax; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`)
  const tokenOf = (req: FastifyRequest) => readCookie(req, cookieName)
  const matchesTab = (req: FastifyRequest, tab: unknown) => {
    const token = tokenOf(req)
    return Boolean(token && token.length <= 100 && pageId(token) === tab)
  }
  function requestToken(req: FastifyRequest) {
    const token = tokenOf(req)
    if (!token || token.length > 100) throw expired()
    if (req.method === 'POST') {
      const supplied = req.headers['x-cloister-csrf']
      if (req.headers.origin !== origin || typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(csrf(token)))) throw new Problem(403, '请从当前登记页面提交。')
    }
    return token
  }

  // Only the MCP server uses this route. Its one-purpose proof comes from the
  // verified sign-in tab. Project never trusts a member name supplied by an Agent.
  app.post('/internal/v1/browser-enrollment/attest', async (req, reply) => {
    const b = req.body as { attempt?:unknown, member?:unknown, proof?:unknown } | null
    if (!b || typeof b.attempt !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(b.attempt) ||
        typeof b.member !== 'string' || b.member.length > 128 || typeof b.proof !== 'string' ||
        !/^[a-f0-9]{64}$/.test(b.proof)) throw new Problem(400, 'invalid enrollment confirmation')
    if (!await attestEnrollment(db, b.attempt, b.member, b.proof, members))
      throw new Problem(403, 'enrollment confirmation unavailable')
    return reply.header('cache-control', 'no-store').code(204).send()
  })

  app.register(async area => {
    const html = readFileSync(join(assets, 'enroll.html'))
    const js = readFileSync(join(assets, 'enroll.js'))
    const css = readFileSync(join(assets, 'enroll.css'))
    area.addHook('onRequest', async (_req, reply) => {
      reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer')
        .header('x-frame-options', 'DENY').header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
    })
    area.get(path, async (_req, reply) => reply.type('text/html; charset=utf-8').send(html))
    area.get(path + '/app.js', async (_req, reply) => reply.type('application/javascript; charset=utf-8').send(js))
    area.get(path + '/style.css', async (_req, reply) => reply.type('text/css; charset=utf-8').send(css))
    area.get(path + '/status', async req => {
      const token = requestToken(req)
      const view = await enrollmentView(db, token, members)
      if (!view) throw expired()
      // A v0.1.5 script already open in a browser knows how to show the
      // restart instructions for 410. Updated pages can resume the same attempt.
      if (view.reauthRequired && req.headers['x-cloister-enrollment-reauth'] !== '1') throw expired()
      const tab = pageId(token)
      return { ...view, csrf: csrf(token), pageId: tab, ...(view.reauthRequired ? { reauth: browserLogin + '?reauth=' + tab } : {}) }
    })
    area.post(path + '/submit', async req => {
      const token = requestToken(req)
      const body = req.body
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 0)
        throw new Problem(400, '成员申请只接受空 JSON 对象。')
      return { submitted: await submitEnrollment(db, token, members) }
    })
    area.post(path + '/complete', async (req, reply) => {
      const result = await consumeEnrollment(db, requestToken(req), members)
      if (!result) throw new Problem(409, '这次申请尚未获批，或登记会话已结束。')
      enrollmentCookie(reply, '', 0)
      boardCookie(reply, result.session, 12 * 3600)
      return { next: continuation(result.returnTo, result.mcpAttempt) }
    })
  })

  return {
    clear: (reply: FastifyReply) => enrollmentCookie(reply, '', 0),
    matchesTab,
    async reauth(req: FastifyRequest, tab: unknown) {
      if (!matchesTab(req, tab)) throw expired()
      const view = await enrollmentView(db, requestToken(req), members)
      if (!view || view.state === 'rejected' || view.state === 'revoked') throw expired()
      return view
    },
    async invalidate(req: FastifyRequest, identity?: {uid:string, member:string}) {
      const token = tokenOf(req)
      if (token && token.length <= 100) await db.query(
        'DELETE FROM project_member_enrollments WHERE token_hash=$1 AND ($2::text IS NULL OR forge_uid<>$2 OR org_user_id<>$3)',
        [sha256(token), identity?.uid ?? null, identity?.member ?? null])
    },
    async start(req: FastifyRequest, reply: FastifyReply, identity: {uid:string, member:string}, back: string, attempt: string | null,
      reauth = false) {
      boardCookie(reply, '', 0)
      let outcome
      try {
        outcome = await beginEnrollment(db, identity, back, attempt, tokenOf(req), reauth)
      } catch (error) {
        if (!(error instanceof Problem) || ![403,410].includes(error.statusCode)) throw error
        enrollmentCookie(reply, '', 0)
        return reply.redirect(browserLoginRefusal(back, attempt), 302)
      }
      if (outcome.session !== undefined) {
        enrollmentCookie(reply, '', 0)
        return boardCookie(reply, outcome.session, 12 * 3600).redirect(continuation(back, attempt), 302)
      }
      return enrollmentCookie(reply, outcome.token, 24 * 3600).redirect(path + '#' + pageId(outcome.token), 302)
    }
  }
}
