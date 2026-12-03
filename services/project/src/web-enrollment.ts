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
const assets = join(import.meta.dirname, '../web')
const expired = () => new Problem(410, '设备登记会话已结束，请从原 Agent 或看板重新登录。')
const pageId = (token: string) => sha256('cloister:browser-enrollment:tab:' + token)
const csrf = enrollmentProof

export function browserLoginRefusal(back: string, attempt: string | null) {
  const denied = loginRefusalPath(back, 'not_member')
  return back === finish && attempt ? denied + '?enrollment=' + encodeURIComponent(attempt) : denied
}

export function registerBrowserEnrollment(app: FastifyInstance, db: Db, members: Record<string,string>, origin: string,
  setCookie: (reply: FastifyReply, line: string) => FastifyReply,
  boardCookie: (reply: FastifyReply, value: string, age: number) => FastifyReply) {
  const enrollmentCookie = (reply: FastifyReply, token: string, age: number) =>
    setCookie(reply, `${cookieName}=${token}; Path=/v1/project/web; HttpOnly; SameSite=Lax; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`)
  const tokenOf = (req: FastifyRequest) => readCookie(req, cookieName)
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
        .header('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
    })
    area.get(path, async (_req, reply) => reply.type('text/html; charset=utf-8').send(html))
    area.get(path + '/app.js', async (_req, reply) => reply.type('application/javascript; charset=utf-8').send(js))
    area.get(path + '/style.css', async (_req, reply) => reply.type('text/css; charset=utf-8').send(css))
    area.get(path + '/status', async req => {
      const token = requestToken(req)
      const view = await enrollmentView(db, token, members)
      if (!view) throw expired()
      return { ...view, csrf: csrf(token), pageId: pageId(token) }
    })
    area.post(path + '/submit', async req => {
      const token = requestToken(req)
      const body = req.body as {name?: unknown, platform?: unknown} | null
      if (!body || Object.keys(body).some(k => k !== 'name' && k !== 'platform') ||
          typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 96 ||
          /[\p{Cc}\p{Cf}]/u.test(body.name) || !['windows','macos','linux'].includes(String(body.platform)))
        throw new Problem(400, '请填写设备名称，并选择操作系统。')
      await submitEnrollment(db, token, members, body.name.trim(), body.platform as 'windows'|'macos'|'linux')
      return { submitted: true }
    })
    area.post(path + '/complete', async (req, reply) => {
      const result = await consumeEnrollment(db, requestToken(req), members)
      if (!result) throw new Problem(409, '这次申请尚未获批，或登记会话已结束。')
      enrollmentCookie(reply, '', 0)
      boardCookie(reply, result.session, 12 * 3600)
      const back = boardPath(result.returnTo)
      return { next: back === finish && result.mcpAttempt ?
        finish + '?enrollment=' + encodeURIComponent(result.mcpAttempt) : back }
    })
  })

  return {
    clear: (reply: FastifyReply) => enrollmentCookie(reply, '', 0),
    async invalidate(req: FastifyRequest, identity?: {uid:string, member:string}) {
      const token = tokenOf(req)
      if (token && token.length <= 100) await db.query(
        'DELETE FROM project_browser_enrollments WHERE token_hash=$1 AND ($2::text IS NULL OR forge_uid<>$2 OR org_user_id<>$3)',
        [sha256(token), identity?.uid ?? null, identity?.member ?? null])
    },
    async start(req: FastifyRequest, reply: FastifyReply, identity: {uid:string, member:string}, back: string, attempt: string | null, ifApproved: () => Promise<FastifyReply>) {
      boardCookie(reply, '', 0)
      let token
      try {
        token = await beginEnrollment(db, identity, back, attempt, tokenOf(req))
      } catch (error) {
        if (error instanceof Problem && error.statusCode === 409 && error.message === 'device_pending_elsewhere') {
          enrollmentCookie(reply, '', 0)
          return reply.header('cache-control', 'no-store').type('text/plain; charset=utf-8').code(409)
            .send('此账号已有一台设备正在等待审批。请返回原申请页面；如果原页面已关闭，请等管理员批准后从原 Agent 重新登录。')
        }
        if (!(error instanceof Problem) || ![403,410].includes(error.statusCode)) throw error
        enrollmentCookie(reply, '', 0)
        return reply.redirect(browserLoginRefusal(back, attempt), 302)
      }
      if (!token) return ifApproved()
      return enrollmentCookie(reply, token, 24 * 3600).redirect(path + '#' + pageId(token), 302)
    }
  }
}
