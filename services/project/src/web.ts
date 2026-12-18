import { boardPath, loginRefusalPath } from '@precinct/cloister-access/web-return'
import { randomInt, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { approvedMember, ensureMemberAdmissionBaseline, webAdmissionDecisionAllows } from '@precinct/cloister-access/member-admission'
import { canManageDirectory, canReadAllCustomers, canReadAllProfiles, effectiveManagedDepartments, roleAtLeast } from '@precinct/cloister-access/roles'
import { lockInviteIdentity } from '@precinct/cloister-access/invites'
import { resolveWecomMember, wecomBindReturnPath } from '@precinct/cloister-access/wecom-binding'
import { loadEffectiveForgeMembers, normalizeGiteaUsername, provisionGiteaAccount } from './gitea-provision.ts'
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
import { approvedDevice, Problem, requireProjectsEnabled, readCookie, SESSION_COOKIE, sessionToken, webMember } from './access.ts'

const SESSION_TTL_S = 12 * 3600
const LOGIN_TTL_S = 10 * 60
const LOGIN_COOKIE = 'cloister_login'
const pageDir = join(import.meta.dirname, '../web')
const assets: Record<string, string> = { 'index.html': 'text/html; charset=utf-8', 'favicon.svg': 'image/svg+xml', 'board.js': 'text/javascript; charset=utf-8', 'releases.js': 'text/javascript; charset=utf-8', 'ci.js': 'text/javascript; charset=utf-8', 'agents.js': 'text/javascript; charset=utf-8', 'knowledge.js': 'text/javascript; charset=utf-8', 'sessions.js': 'text/javascript; charset=utf-8', 'members.js': 'text/javascript; charset=utf-8', 'devices.js': 'text/javascript; charset=utf-8', 'board.css': 'text/css; charset=utf-8' }
// The page loads nothing but itself and talks to nothing but this origin; it cannot be framed.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
  "form-action 'none'; base-uri 'none'; frame-ancestors 'none'"


export function registerWeb(app: FastifyInstance, db: Db, cfg: Config, flow: Flow, key: KeyObject, receiverAgentInstall = false) {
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

  // Only a native device token can start this session. A browser cookie cannot renew itself.
  app.post('/v1/project/web/device-session', async (req, reply) => {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const session = secret('wbs')
    await tx(db, async c => {
      const { sub, device_id } = await approvedDevice(c, token, key, cfg.orgId)
      await requireProjectsEnabled(c)
      // Serialize issuance with leave and device revocation, then recheck the binding.
      await c.query('SELECT FROM users WHERE org_user_id=$1 FOR UPDATE', [sub])
      const issued = await c.query(`INSERT INTO web_sessions
        (session_hash, org_user_id, expires_at, enrollment_device_id, web_auth_method)
        SELECT $1, u.org_user_id, now() + make_interval(secs => $3), d.device_id, 'device'
        FROM users u JOIN devices d USING(org_user_id)
        WHERE u.org_user_id=$2 AND u.left_at IS NULL AND d.device_id=$4 AND d.state='approved'
          AND ${webAdmissionDecisionAllows('u.org_user_id')}`,
        [sha256(session), sub, SESSION_TTL_S, device_id])
      if (!issued.rowCount) throw new Problem(403, 'web access denied')
      await audit(c, { origin: 'project', actor: sub, action: 'web.session_start', resource: 'device:' + device_id })
    })
    cookie(reply, session, SESSION_TTL_S)
    return reply.header('cache-control', 'no-store').code(204).send()
  })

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

  if (cfg.forgeLogin && cfg.wecomEnabled) app.get('/v1/project/web/login/wecom', async (req, reply) => {
    const nonce = secret('wbn')
    const to = new URL(cfg.accessPublicUrl + '/v1/access/web/login')
    to.searchParams.set('return', boardPath((req.query as Record<string, string>).return))
    to.searchParams.set('nonce', sha256(nonce))
    return nonceCookie(reply, nonce, LOGIN_TTL_S).header('cache-control', 'no-store').redirect(to.toString(), 302)
  })

  if (!cfg.forgeLogin || cfg.wecomEnabled) app.get('/v1/project/web/session', async (req, reply) => {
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
        // Prefer independent native device authorization when the member has an approved device;
        // fall back to Gitea member admission only for bound WeCom members without a native device.
        let issued = await c.query(`INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
            SELECT $1,$2,clock_timestamp() + make_interval(secs => $3),NULL,'wecom'
            WHERE EXISTS (SELECT 1 FROM devices WHERE org_user_id=$2 AND state='approved')
              AND ${webAdmissionDecisionAllows('$2::text')}`,
          [sha256(session), row.org_user_id, SESSION_TTL_S])
        if (!issued.rowCount) {
          const approval = await approvedMember(c, row.org_user_id)
          if (approval) {
            issued = await c.query(`INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
                SELECT $1,$2,clock_timestamp() + make_interval(secs => $3),$4,'wecom'
                WHERE ${webAdmissionDecisionAllows('$2::text')}`,
              [sha256(session), row.org_user_id, SESSION_TTL_S, approval.approval_id])
          }
        }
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

  if (cfg.wecomEnabled) {
    app.get('/v1/project/web/wecom/bind', async (req, reply) => {
      reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
      const token = sessionToken(req)
      const who = token && (await webMember(db, token))
      const back = boardPath((req.query as Record<string, string>).return)
      if (!who) return reply.redirect('/board/', 302)
      const nonce = secret('wbn')
      const intent = secret('wbi')
      await db.query('DELETE FROM web_bind_intents WHERE expires_at < now()')
      await db.query(`INSERT INTO web_bind_intents(intent_hash, org_user_id, return_to, nonce_hash, expires_at)
        VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
        [sha256(intent), who.org_user_id, back, sha256(nonce), LOGIN_TTL_S])
      const to = new URL(cfg.accessPublicUrl + '/v1/access/web/wecom/bind')
      to.searchParams.set('intent', intent)
      return nonceCookie(reply, nonce, LOGIN_TTL_S).redirect(to.toString(), 302)
    })

    app.get('/v1/project/web/wecom/finish', async (req, reply) => {
      reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
      const ticket = (req.query as Record<string, string>).ticket ?? ''
      const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
      const token = sessionToken(req)
      const who = token && (await webMember(db, token))
      nonceCookie(reply, '', 0)
      if (!who) return reply.redirect('/board/?wecom_error=unauthorized', 302)
      const outcome = await tx(db, async c => {
        const row = (await c.query(
          `DELETE FROM web_bind_tickets
           WHERE ticket_hash=$1 AND nonce_hash=$2 AND org_user_id=$3 AND expires_at > clock_timestamp()
           RETURNING org_user_id, wecom_userid, wecom_name, return_to`,
          [sha256(ticket), sha256(nonce), who.org_user_id]
        )).rows[0]
        if (!row) return { next: '/board/?wecom_error=expired' }
        const u = (await c.query('SELECT left_at FROM users WHERE org_user_id=$1 FOR UPDATE', [who.org_user_id])).rows[0]
        if (!u || u.left_at) return { next: wecomBindReturnPath(row.return_to, 'wecom_error', 'unauthorized') }
        const taken = (await c.query(
          `SELECT 1 FROM users u
           WHERE u.org_user_id <> $1 AND u.left_at IS NULL
             AND (lower(u.wecom_userid) = lower($2)
               OR (u.wecom_userid IS NULL AND lower(u.org_user_id) = lower($2)
                   AND (NOT EXISTS (SELECT 1 FROM member_admission_baseline WHERE singleton)
                        OR EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved'))))
           LIMIT 1`,
          [who.org_user_id, row.wecom_userid]
        )).rowCount
        if (taken) {
          await audit(c, { origin: 'project', actor: who.org_user_id, action: 'wecom.bind', resource: 'user:' + who.org_user_id, result: 'denied', reason: 'wecom userid already bound' })
          return { next: wecomBindReturnPath(row.return_to, 'wecom_error', 'taken') }
        }
        try {
          await c.query(
            'UPDATE users SET wecom_userid=$2, wecom_name=$3, wecom_bound_at=now(), updated_at=now() WHERE org_user_id=$1',
            [who.org_user_id, row.wecom_userid, row.wecom_name]
          )
        } catch (err: any) {
          if (err?.code === '23505') {
            await audit(c, { origin: 'project', actor: who.org_user_id, action: 'wecom.bind', resource: 'user:' + who.org_user_id, result: 'denied', reason: 'wecom userid already bound' })
            return { next: wecomBindReturnPath(row.return_to, 'wecom_error', 'taken') }
          }
          throw err
        }
        await audit(c, { origin: 'project', actor: who.org_user_id, action: 'wecom.bind', resource: 'user:' + who.org_user_id, reason: `wecom:${row.wecom_userid}` })
        return { next: wecomBindReturnPath(row.return_to, 'wecom_bound', '1') }
      })
      return reply.redirect(outcome.next, 302)
    })

    app.delete('/v1/project/web/wecom', async (req, reply) => {
      if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
      const token = sessionToken(req)
      const who = token && (await webMember(db, token))
      if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
      await tx(db, async c => {
        const prev = (await c.query('SELECT wecom_userid FROM users WHERE org_user_id=$1 FOR UPDATE', [who.org_user_id])).rows[0]
        await c.query('UPDATE users SET wecom_userid=NULL, wecom_name=NULL, wecom_bound_at=NULL, updated_at=now() WHERE org_user_id=$1', [who.org_user_id])
        if (prev?.wecom_userid) {
          await audit(c, { origin: 'project', actor: who.org_user_id, action: 'wecom.unbind', resource: 'user:' + who.org_user_id, reason: `wecom:${prev.wecom_userid}` })
        }
      })
      return reply.code(204).send()
    })
  }

  if (cfg.forgeLogin?.autoProvision && cfg.wecomEnabled) {
    const provCfg = { apiUrl: cfg.forgeLogin.apiUrl, ...cfg.forgeLogin.autoProvision }
    app.get('/v1/project/web/wecom/provision', async (req, reply) => {
      reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
      await requireMemberAdmissionActive(db)
      const ticket = (req.query as Record<string, string>).ticket ?? ''
      const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
      nonceCookie(reply, '', 0)
      const row = (await db.query(
        `DELETE FROM web_provision_tickets
         WHERE ticket_hash=$1 AND nonce_hash=$2 AND expires_at > clock_timestamp()
         RETURNING wecom_userid, wecom_name, wecom_department, wecom_email, return_to`,
        [sha256(ticket), sha256(nonce)]
      )).rows[0]
      if (!row) return reply.redirect('/board/?login_error=expired', 302)

      // Pick a non-colliding org_user_id before calling Gitea so existing members are never overwritten.
      const baseId = normalizeGiteaUsername(row.wecom_userid)
      const existingByWecom = (await db.query('SELECT org_user_id, left_at FROM users WHERE lower(wecom_userid)=lower($1) LIMIT 1', [row.wecom_userid])).rows[0]
      if (existingByWecom) return reply.redirect(loginRefusalPath(row.return_to, 'not_member'), 302)
      const collision = (await db.query('SELECT 1 FROM users WHERE lower(org_user_id)=lower($1) LIMIT 1', [baseId])).rowCount
      const candidateId = collision ? `${baseId.slice(0, 32)}_${sha256(row.wecom_userid).slice(0, 6)}` : baseId

      let giteaUser: { uid: string; login: string }
      try {
        giteaUser = await provisionGiteaAccount(provCfg, {
          wecomUserId: row.wecom_userid,
          name: row.wecom_name,
          email: row.wecom_email || undefined
        })
      } catch (err) {
        req.log.error(err, 'WeCom auto-provision Gitea account failed')
        return reply.redirect(loginRefusalPath(row.return_to, 'wecom'), 302)
      }

      const result = await tx(db, async c => {
        await lockInviteIdentity(c, candidateId)
        const dupWecom = (await c.query('SELECT 1 FROM users WHERE lower(wecom_userid)=lower($1) LIMIT 1', [row.wecom_userid])).rowCount
        if (dupWecom) return { next: loginRefusalPath(row.return_to, 'not_member') }
        const dupUser = (await c.query('SELECT 1 FROM users WHERE lower(org_user_id)=lower($1) LIMIT 1', [candidateId])).rowCount
        if (dupUser) return { next: loginRefusalPath(row.return_to, 'not_member') }

        await c.query(
          `INSERT INTO users(org_user_id, display_name, department, wecom_userid, wecom_name, wecom_bound_at)
           VALUES ($1, $2, $3, $4, $5, now())`,
          [candidateId, row.wecom_name || candidateId, row.wecom_department ?? '', row.wecom_userid, row.wecom_name || row.wecom_userid]
        )
        await c.query(
          `INSERT INTO forge_member_mappings(forge_uid, org_user_id, gitea_login) VALUES ($1, $2, $3)`,
          [giteaUser.uid, candidateId, giteaUser.login]
        )
        const approval = (await c.query<{ approval_id: string }>(
          `INSERT INTO member_admissions(org_user_id, state, departure_count, requested_by, decided_at, decided_by, gitea_policy_approved)
           VALUES ($1, 'approved', 0, 'wecom:auto-provision', clock_timestamp(), 'policy:wecom-corp', true)
           RETURNING approval_id`,
          [candidateId]
        )).rows[0]!
        const session = secret('wbs')
        await c.query(
          `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
           VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3), $4, 'wecom')`,
          [sha256(session), candidateId, SESSION_TTL_S, approval.approval_id]
        )
        await audit(c, {
          origin: 'project',
          actor: candidateId,
          action: 'wecom.auto_provision',
          resource: 'user:' + candidateId,
          reason: `wecom:${row.wecom_userid}; gitea:${giteaUser.uid}/${giteaUser.login}`
        })
        return { next: boardPath(row.return_to), session }
      })
      if (result.session) cookie(reply, result.session, SESSION_TTL_S)
      return reply.redirect(result.next, 302)
    })
  }

  if (cfg.wecomBotEnabled) {
    const BOT_CODE_TTL_S = 300
    const nextCode = async () => {
      for (let i = 0; i < 10; i++) {
        const code = String(randomInt(100000, 1000000))
        const hit = await db.query('SELECT 1 FROM web_bot_codes WHERE code=$1', [code])
        if (!hit.rowCount) return code
      }
      throw new Error('failed to allocate bot verification code')
    }

    // Signed-in member generates a 6-digit code to bind WeCom by messaging the smart bot.
    app.post('/v1/project/web/wecom/bot-code', async (req, reply) => {
      if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
      const token = sessionToken(req)
      const who = token && (await webMember(db, token))
      if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
      await db.query('DELETE FROM web_bot_codes WHERE expires_at < now()')
      await db.query("DELETE FROM web_bot_codes WHERE kind='bind' AND org_user_id=$1 AND status='pending'", [who.org_user_id])
      const code = await nextCode()
      await db.query(
        `INSERT INTO web_bot_codes(code, kind, org_user_id, nonce_hash, expires_at)
         VALUES ($1, 'bind', $2, $3, now() + make_interval(secs => $4))`,
        [code, who.org_user_id, sha256(token!), BOT_CODE_TTL_S]
      )
      return reply.header('cache-control', 'no-store').send({ code, bot_name: cfg.wecomBotName, expires_in: BOT_CODE_TTL_S })
    })

    app.get('/v1/project/web/wecom/bot-code/:code', async (req, reply) => {
      const token = sessionToken(req)
      const who = token && (await webMember(db, token))
      if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
      const code = String((req.params as any).code ?? '')
      if (!/^\d{6}$/.test(code)) return reply.code(400).send({ error: 'invalid_request', message: 'invalid code' })
      const row = (await db.query<{ status: string; wecom_userid: string | null; expired: boolean }>(
        `SELECT status, wecom_userid, (expires_at <= now()) AS expired FROM web_bot_codes
         WHERE code=$1 AND kind='bind' AND org_user_id=$2`,
        [code, who.org_user_id]
      )).rows[0]
      if (!row || (row.status === 'pending' && row.expired)) {
        return reply.header('cache-control', 'no-store').send({ status: 'expired' })
      }
      if (row.status === 'verified' || row.status === 'conflict') {
        await db.query("UPDATE web_bot_codes SET status='consumed' WHERE code=$1 AND status IN ('verified','conflict')", [code])
      }
      return reply.header('cache-control', 'no-store').send({ status: row.status, wecom_userid: row.wecom_userid })
    })

    // Anonymous browser generates a 6-digit login code bound to its LOGIN_COOKIE nonce.
    app.post('/v1/project/web/login/wecom-bot', async (req, reply) => {
      if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
      const back = boardPath((req.body as Record<string, unknown> | undefined)?.return)
      const nonce = secret('wbn')
      await db.query('DELETE FROM web_bot_codes WHERE expires_at < now()')
      const code = await nextCode()
      await db.query(
        `INSERT INTO web_bot_codes(code, kind, nonce_hash, return_to, expires_at)
         VALUES ($1, 'login', $2, $3, now() + make_interval(secs => $4))`,
        [code, sha256(nonce), back, BOT_CODE_TTL_S]
      )
      return nonceCookie(reply, nonce, BOT_CODE_TTL_S)
        .header('cache-control', 'no-store')
        .send({ code, bot_name: cfg.wecomBotName, expires_in: BOT_CODE_TTL_S })
    })

    app.get('/v1/project/web/login/wecom-bot/status', async (req, reply) => {
      const code = String((req.query as Record<string, string>).code ?? '')
      const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
      if (!/^\d{6}$/.test(code) || !nonce) return reply.header('cache-control', 'no-store').send({ status: 'expired' })
      const row = (await db.query<{ status: string; expired: boolean }>(
        `SELECT status, (expires_at <= now()) AS expired FROM web_bot_codes
         WHERE code=$1 AND kind='login' AND nonce_hash=$2`,
        [code, sha256(nonce)]
      )).rows[0]
      if (!row || (row.status === 'pending' && row.expired)) return reply.header('cache-control', 'no-store').send({ status: 'expired' })
      return reply.header('cache-control', 'no-store').send({ status: row.status })
    })

    app.post('/v1/project/web/login/wecom-bot/complete', async (req, reply) => {
      if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
      const code = String((req.body as Record<string, unknown> | undefined)?.code ?? '')
      const nonce = readCookie(req, LOGIN_COOKIE) ?? ''
      nonceCookie(reply, '', 0)
      if (!/^\d{6}$/.test(code) || !nonce) return reply.code(400).send({ error: 'expired', message: '登录验证码已过期，请重新获取。' })
      const row = (await db.query<{ wecom_userid: string; return_to: string }>(
        `UPDATE web_bot_codes SET status='consumed'
         WHERE code=$1 AND kind='login' AND status='verified' AND nonce_hash=$2 AND expires_at > clock_timestamp() AND wecom_userid IS NOT NULL
         RETURNING wecom_userid, return_to`,
        [code, sha256(nonce)]
      )).rows[0]
      if (!row) return reply.code(400).send({ error: 'expired', message: '登录验证码无效或已过期，请重新获取。' })

      const resolved = await resolveWecomMember(db, row.wecom_userid)
      if (resolved) {
        if (resolved.left_at) return reply.code(403).send({ error: 'not_member', message: '该账号已离开组织，无法登录。' })
        const session = await tx(db, async c => {
          const locked = (await c.query('SELECT org_user_id FROM users WHERE org_user_id=$1 AND left_at IS NULL FOR UPDATE', [resolved.org_user_id])).rows[0]
          if (!locked) return null
          const tok = secret('wbs')
          let issued = await c.query(
            `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
             SELECT $1,$2,clock_timestamp() + make_interval(secs => $3),NULL,'wecom'
             WHERE EXISTS (SELECT 1 FROM devices WHERE org_user_id=$2 AND state='approved')
               AND ${webAdmissionDecisionAllows('$2::text')}`,
            [sha256(tok), resolved.org_user_id, SESSION_TTL_S]
          )
          if (!issued.rowCount) {
            const approval = await approvedMember(c, resolved.org_user_id)
            if (approval) {
              issued = await c.query(
                `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
                 SELECT $1,$2,clock_timestamp() + make_interval(secs => $3),$4,'wecom'
                 WHERE ${webAdmissionDecisionAllows('$2::text')}`,
                [sha256(tok), resolved.org_user_id, SESSION_TTL_S, approval.approval_id]
              )
            }
          }
          if (!issued.rowCount) return null
          await audit(c, { origin: 'project', actor: resolved.org_user_id, action: 'web.session_start', resource: 'user:' + resolved.org_user_id, reason: 'wecom-bot' })
          return tok
        })
        if (!session) return reply.code(403).send({ error: 'not_member', message: '此账号尚未取得看板访问权限，请联系管理员。' })
        return cookie(reply, session, SESSION_TTL_S).header('cache-control', 'no-store').send({ ok: true, redirect: boardPath(row.return_to) })
      }

      if (!cfg.forgeLogin?.autoProvision) {
        return reply.code(403).send({ error: 'not_member', message: '该企业微信尚未绑定连廊账号，请先用 Gitea 登录后在左下角绑定。' })
      }
      await requireMemberAdmissionActive(db)
      const provCfg = { apiUrl: cfg.forgeLogin.apiUrl, ...cfg.forgeLogin.autoProvision }
      const baseId = normalizeGiteaUsername(row.wecom_userid)
      const collision = (await db.query('SELECT 1 FROM users WHERE lower(org_user_id)=lower($1) LIMIT 1', [baseId])).rowCount
      const candidateId = collision ? `${baseId.slice(0, 32)}_${sha256(row.wecom_userid).slice(0, 6)}` : baseId

      let giteaUser: { uid: string; login: string }
      try {
        giteaUser = await provisionGiteaAccount(provCfg, { wecomUserId: row.wecom_userid, name: row.wecom_userid })
      } catch (err) {
        req.log.error(err, 'WeCom bot auto-provision Gitea account failed')
        return reply.code(502).send({ error: 'provision_failed', message: '自动创建 Gitea 账号失败，请联系管理员检查 Gitea 配置。' })
      }

      const session = await tx(db, async c => {
        await lockInviteIdentity(c, candidateId)
        if ((await c.query('SELECT 1 FROM users WHERE lower(wecom_userid)=lower($1) LIMIT 1', [row.wecom_userid])).rowCount) return null
        if ((await c.query('SELECT 1 FROM users WHERE lower(org_user_id)=lower($1) LIMIT 1', [candidateId])).rowCount) return null
        await c.query(
          `INSERT INTO users(org_user_id, display_name, department, wecom_userid, wecom_name, wecom_bound_at)
           VALUES ($1, $2, '', $3, $3, now())`,
          [candidateId, row.wecom_userid, row.wecom_userid]
        )
        await c.query(
          `INSERT INTO forge_member_mappings(forge_uid, org_user_id, gitea_login) VALUES ($1, $2, $3)`,
          [giteaUser.uid, candidateId, giteaUser.login]
        )
        const approval = (await c.query<{ approval_id: string }>(
          `INSERT INTO member_admissions(org_user_id, state, departure_count, requested_by, decided_at, decided_by, gitea_policy_approved)
           VALUES ($1, 'approved', 0, 'wecom-bot:auto-provision', clock_timestamp(), 'policy:wecom-corp', true)
           RETURNING approval_id`,
          [candidateId]
        )).rows[0]!
        const tok = secret('wbs')
        await c.query(
          `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
           VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3), $4, 'wecom')`,
          [sha256(tok), candidateId, SESSION_TTL_S, approval.approval_id]
        )
        await audit(c, {
          origin: 'project',
          actor: candidateId,
          action: 'wecom.auto_provision',
          resource: 'user:' + candidateId,
          reason: `wecom:${row.wecom_userid} (bot-code); gitea:${giteaUser.uid}/${giteaUser.login}`
        })
        return tok
      })
      if (!session) return reply.code(409).send({ error: 'conflict', message: '账号正在创建中，请重试。' })
      return cookie(reply, session, SESSION_TTL_S).header('cache-control', 'no-store').send({ ok: true, redirect: boardPath(row.return_to) })
    })
  }

  // Members binding a Gitea account they already have (access, API 1.16.0) come back through this same registered
  // callback, so the OAuth app needs no second redirect URI: their states (gfb_…) go on to access as they came.
  const bindingCallback = (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as Record<string, unknown>
    if (typeof q.state !== 'string' || !q.state.startsWith('gfb_') || !cfg.accessPublicUrl) return undefined
    const to = new URL(cfg.accessPublicUrl + '/v1/access/forge/callback')
    for (const k of ['code', 'state', 'error']) if (typeof q[k] === 'string') to.searchParams.set(k, q[k] as string)
    return reply.header('referrer-policy', 'no-referrer').header('cache-control', 'no-store').redirect(to.toString(), 302)
  }
  if (!cfg.forgeLogin) app.get(forgeCallback, async (req, reply) =>
    bindingCallback(req, reply) ?? reply.code(404).send({ error: 'not_found', message: 'board sign-in with Gitea is not set up' }))
  if (cfg.forgeLogin) app.get(forgeCallback, async (req, reply) => {
    const forwarded = bindingCallback(req, reply)
    if (forwarded) return forwarded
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
    const effectiveMembers = await loadEffectiveForgeMembers(db, cfg.forgeLogin!.members)
    if (!result.member || !result.uid || !mappedIdentity(effectiveMembers, result.uid, result.member)) {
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
    const wecomLogin = cfg.forgeLogin && cfg.wecomEnabled && !cfg.wecomBotEnabled ? '/v1/project/web/login/wecom' : undefined
    const wecomBotLogin = cfg.wecomBotEnabled ? '/v1/project/web/login/wecom-bot' : undefined
    const wecomAutoProvision = Boolean(cfg.forgeLogin?.autoProvision && (cfg.wecomEnabled || cfg.wecomBotEnabled))
    if (!who) return reply.code(401).send({
      error: 'unauthorized',
      message: 'sign in to see your projects',
      login,
      provider,
      ...(wecomLogin ? { wecom_login: wecomLogin } : {}),
      ...(wecomBotLogin ? { wecom_bot_login: wecomBotLogin, wecom_bot_name: cfg.wecomBotName } : {}),
      ...(wecomAutoProvision ? { wecom_auto_provision: true } : {})
    })
    reply.header('x-cloister-view', sha256('cloister-view:' + token))
    return reply.header('cache-control', 'private, no-store').send({
      user_id: who.org_user_id,
      display_name: who.display_name,
      org_role: who.org_role,
      department: who.department,
      managed_departments: who.managed_departments,
      permissions: who.permissions,
      can_manage_directory: canManageDirectory(who) || (cfg.directoryAdmins ?? []).includes(who.org_user_id),
      // Shows 设备与成员; access checks the role again on every call.
      is_org_admin: roleAtLeast(who.org_role, 'org_admin'),
      ...(who.enrollment_attempt ? { enrollment_attempt: who.enrollment_attempt } : {}),
      session_expires_at: who.expires_at.toISOString(),
      cloud_dispatch_enabled: cfg.cloudDispatchEnabled,
      receiver_download: Boolean(cfg.receiverArchive && existsSync(cfg.receiverArchive)),
      receiver_agent_install: canInstallReceiver,
      mcp_url: cfg.mcpUrl ?? null,
      wecom_enabled: cfg.wecomEnabled,
      wecom_bot_enabled: cfg.wecomBotEnabled,
      ...(cfg.wecomBotEnabled ? { wecom_bot_name: cfg.wecomBotName } : {}),
      wecom: who.wecom_userid ? {
        userid: who.wecom_userid,
        name: who.wecom_name || who.wecom_userid,
        bound_at: who.wecom_bound_at ? who.wecom_bound_at.toISOString() : null
      } : null,
      login,
      provider
    })
  })

  app.get('/v1/project/web/profiles', async (req, reply) => {
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
    let rows: any[]
    if (canReadAllProfiles(who)) {
      rows = (await db.query(
        `SELECT p.wecom_userid, p.org_user_id, p.display_name, p.direct_count, p.group_count,
                p.last_direct_at, p.last_group_at, COALESCE(p.groups_json, '[]'::jsonb) AS groups, p.recent_summary, p.updated_at
         FROM bot_wecom_profiles p
         ORDER BY p.updated_at DESC
         LIMIT 200`
      )).rows
    } else if (who.org_role === 'dept_lead') {
      const managed = await effectiveManagedDepartments(db, who)
      rows = (await db.query(
        `SELECT p.wecom_userid, p.org_user_id, p.display_name, p.direct_count, p.group_count,
                p.last_direct_at, p.last_group_at, COALESCE(p.groups_json, '[]'::jsonb) AS groups, p.recent_summary, p.updated_at
         FROM bot_wecom_profiles p
         LEFT JOIN users u ON (u.org_user_id = p.org_user_id OR (p.org_user_id IS NULL AND u.wecom_userid = p.wecom_userid)) AND u.left_at IS NULL
         WHERE p.org_user_id = $1
            OR ($2::text IS NOT NULL AND p.wecom_userid = $2)
            OR (u.org_user_id IS NOT NULL AND u.department <> '' AND u.department = ANY($3::text[]))
         ORDER BY p.updated_at DESC
         LIMIT 200`,
        [who.org_user_id, who.wecom_userid, managed]
      )).rows
    } else {
      rows = (await db.query(
        `SELECT p.wecom_userid, p.org_user_id, p.display_name, p.direct_count, p.group_count,
                p.last_direct_at, p.last_group_at, COALESCE(p.groups_json, '[]'::jsonb) AS groups, p.recent_summary, p.updated_at
         FROM bot_wecom_profiles p
         WHERE p.org_user_id = $1
            OR ($2::text IS NOT NULL AND p.wecom_userid = $2)
         ORDER BY p.updated_at DESC
         LIMIT 200`,
        [who.org_user_id, who.wecom_userid]
      )).rows
    }
    const others = rows.filter(r => r.org_user_id !== who.org_user_id && (!who.wecom_userid || r.wecom_userid !== who.wecom_userid))
    if (others.length) {
      await audit(db, {
        origin: 'project',
        actor: who.org_user_id,
        action: 'profiles.read',
        resource: 'wecom_profiles',
        reason: `role=${who.org_role} count=${others.length}`
      })
    }
    return reply.header('cache-control', 'private, no-store').send({
      profiles: rows.map((r: any) => ({
        wecom_userid: r.wecom_userid,
        org_user_id: r.org_user_id ?? null,
        display_name: r.display_name || r.org_user_id || r.wecom_userid,
        direct_count: Number(r.direct_count ?? 0),
        group_count: Number(r.group_count ?? 0),
        last_direct_at: r.last_direct_at ? new Date(r.last_direct_at).toISOString() : null,
        last_group_at: r.last_group_at ? new Date(r.last_group_at).toISOString() : null,
        groups: Array.isArray(r.groups) ? r.groups : [],
        recent_summary: r.recent_summary ?? '',
        updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null
      }))
    })
  })

  app.get('/v1/project/web/customers', async (req, reply) => {
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
    const q = String((req.query as Record<string, unknown> | undefined)?.customer ?? '').trim()
    const where: string[] = []
    const args: unknown[] = []
    const arg = (v: unknown) => { args.push(v); return `$${args.length}` }
    if (q) where.push(`r.customer_name ILIKE ${arg(`%${q}%`)}`)
    let joinUsers = ''
    if (!canReadAllCustomers(who)) {
      const me = arg(who.org_user_id)
      const myWecom = arg(who.wecom_userid)
      if (who.org_role === 'dept_lead') {
        const managed = await effectiveManagedDepartments(db, who)
        const depts = arg(managed)
        joinUsers = 'LEFT JOIN users u ON (u.org_user_id = r.reporter_org_user_id OR (r.reporter_org_user_id IS NULL AND u.wecom_userid = r.reporter_wecom_userid)) AND u.left_at IS NULL'
        where.push(`(r.reporter_org_user_id = ${me} OR (${myWecom}::text IS NOT NULL AND r.reporter_wecom_userid = ${myWecom}) OR (u.org_user_id IS NOT NULL AND u.department <> '' AND u.department = ANY(${depts}::text[])))`)
      } else {
        where.push(`(r.reporter_org_user_id = ${me} OR (${myWecom}::text IS NOT NULL AND r.reporter_wecom_userid = ${myWecom}))`)
      }
    }
    const rows = (await db.query(
      `SELECT r.id, r.customer_name, r.source, r.reporter_wecom_userid, r.reporter_org_user_id, r.title, r.raw_text, r.summary, r.created_at
       FROM bot_customer_records r
       ${joinUsers}
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY r.created_at DESC
       LIMIT 200`,
      args
    )).rows
    const others = rows.filter(r => r.reporter_org_user_id !== who.org_user_id && (!who.wecom_userid || r.reporter_wecom_userid !== who.wecom_userid))
    if (others.length) {
      await audit(db, {
        origin: 'project',
        actor: who.org_user_id,
        action: 'customers.read',
        resource: 'customer_records',
        reason: `role=${who.org_role} count=${others.length}`
      })
    }
    return reply.header('cache-control', 'private, no-store').send({
      records: rows.map((r: any) => ({
        id: r.id,
        customer_name: r.customer_name,
        source: r.source,
        reporter_wecom_userid: r.reporter_wecom_userid,
        reporter_org_user_id: r.reporter_org_user_id ?? null,
        title: r.title ?? '',
        raw_text: r.raw_text,
        summary: r.summary ?? '',
        created_at: r.created_at ? new Date(r.created_at).toISOString() : null
      }))
    })
  })

  app.get('/v1/project/web/agents', async (req, reply) => {
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
    const [receiversRes, devicesRes] = await Promise.all([
      db.query(
        `SELECT r.id,
          split_part(r.binding, ':', 1) AS binding_type,
          r.label,
          r.kind,
          r.created_at,
          r.last_seen_at,
          (r.last_seen_at > now() - interval '2 minutes') AS online,
          (SELECT count(*)::int FROM project_assignment_offers o
            WHERE o.receiver = r.id AND o.status IN ('accepted', 'running') AND o.expires_at > now()) AS active_offers
         FROM project_dispatch_receivers r
         WHERE r.owner_id = $1 AND r.revoked_at IS NULL
         ORDER BY r.last_seen_at DESC, r.created_at DESC`,
        [who.org_user_id]
      ),
      db.query(
        `SELECT d.device_id, d.name, d.platform, d.client_version, d.state, d.registered_at, d.approved_at,
          p.seen_at AS last_seen_at,
          (p.seen_at IS NOT NULL AND p.seen_at > now() - interval '2 minutes') AS online
         FROM devices d
         LEFT JOIN device_presence p USING (device_id)
         WHERE d.org_user_id = $1 AND d.state IN ('approved', 'pending')
         ORDER BY d.registered_at DESC`,
        [who.org_user_id]
      )
    ])
    return reply.header('cache-control', 'private, no-store').send({
      receivers: receiversRes.rows.map((r: any) => ({
        id: r.id,
        binding_type: r.binding_type,
        label: r.label ?? null,
        kind: r.kind ?? null,
        created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
        last_seen_at: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
        online: Boolean(r.online),
        active_offers: Number(r.active_offers ?? 0)
      })),
      devices: devicesRes.rows.map((d: any) => ({
        device_id: d.device_id,
        name: d.name,
        platform: d.platform,
        client_version: d.client_version ?? null,
        state: d.state,
        registered_at: d.registered_at ? new Date(d.registered_at).toISOString() : null,
        approved_at: d.approved_at ? new Date(d.approved_at).toISOString() : null,
        last_seen_at: d.last_seen_at ? new Date(d.last_seen_at).toISOString() : null,
        online: Boolean(d.online)
      }))
    })
  })

  app.delete('/v1/project/web/agents/receivers/:id', async (req, reply) => {
    if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked' })
    const id = String((req.params as any).id ?? '')
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      return reply.code(400).send({ error: 'invalid_request', message: 'invalid receiver id' })
    const revoked = await tx(db, async c => {
      const r = await c.query(
        'UPDATE project_dispatch_receivers SET revoked_at=now() WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL RETURNING id',
        [id, who.org_user_id]
      )
      if (!r.rowCount) return false
      await audit(c, { origin: 'project', actor: who.org_user_id, action: 'receiver.revoke', resource: 'receiver:' + id })
      return true
    })
    if (!revoked) return reply.code(404).send({ error: 'not_found', message: 'receiver not found' })
    return reply.code(204).send()
  })

  // ---------- 邀请成员: the board's view of access's directory invites (/v1/internal/directory/invites) ----------
  // Access decides who may manage invites; project only carries the board session to it, as the MCP does.
  const INVITE_ID = /^inv_[a-f0-9]{20}$/
  async function directory(req: FastifyRequest, reply: FastifyReply, method: string, path: string, body?: unknown) {
    if (req.headers['x-cloister-web'] !== '1') return reply.code(403).send({ error: 'forbidden', message: 'web requests must send X-Cloister-Web' })
    const token = sessionToken(req)
    const who = token && (await webMember(db, token))
    if (!who) return reply.code(401).send({ error: 'unauthorized', message: 'web session expired or revoked', login })
    if (!cfg.accessUrl) return reply.code(503).send({ error: 'unavailable', message: 'CLOISTER_ACCESS_URL is not set' })
    let res: Response
    try {
      res = await fetch(cfg.accessUrl + '/v1/internal/directory' + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { authorization: 'Bearer ' + token, 'x-cloister-member': encodeURIComponent(who.org_user_id), accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    } catch (err) {
      req.log.error(err, 'access directory call failed')
      return reply.code(502).send({ error: 'unavailable', message: '连廊接入服务暂时无法访问' })
    }
    reply.header('cache-control', 'private, no-store')
    if (res.status === 204) return reply.code(204).send()
    const text = await res.text()
    return reply.code(res.status).type('application/json; charset=utf-8').send(text || '{}')
  }
  app.get('/v1/project/web/directory/members', async (req, reply) => {
    const q = req.query as Record<string, string>
    const params = new URLSearchParams()
    if (q.after !== undefined) params.set('after', q.after)
    if (q.limit !== undefined) params.set('limit', q.limit)
    if (q.invitable !== undefined) params.set('invitable', q.invitable)
    return directory(req, reply, 'GET', '/members' + (params.size ? '?' + params : ''))
  })
  app.get('/v1/project/web/directory/invites', async (req, reply) => {
    const q = req.query as Record<string, string>
    const params = new URLSearchParams()
    if (q.before !== undefined) params.set('before', q.before)
    if (q.limit !== undefined) params.set('limit', q.limit)
    return directory(req, reply, 'GET', '/invites' + (params.size ? '?' + params : ''))
  })
  app.post('/v1/project/web/directory/invites', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>
    const out: Record<string, unknown> = { org_user_id: b.org_user_id, display_name: b.display_name }
    if (typeof b.department === 'string' && b.department.trim()) out.department = b.department.trim()
    return directory(req, reply, 'POST', '/invites', out)
  })
  app.post('/v1/project/web/directory/invites/:id/approve', async (req, reply) => {
    const { id } = req.params as { id: string }
    if (!INVITE_ID.test(id)) return reply.code(400).send({ error: 'invalid_request', message: 'invalid invite ID' })
    return directory(req, reply, 'POST', '/invites/' + id + '/approve')
  })
  app.delete('/v1/project/web/directory/invites/:id', async (req, reply) => {
    const id = String((req.params as any).id ?? '')
    if (!INVITE_ID.test(id)) return reply.code(400).send({ error: 'invalid_request', message: 'invalid invite ID' })
    return directory(req, reply, 'DELETE', '/invites/' + id)
  })

  // ---------- 设备与成员: organization administrators decide devices and remove members (access's /admin routes) ----------
  const DEVICE_ID = /^dev_[A-Za-z0-9_-]{1,64}$/
  app.get('/v1/project/web/directory/admin/members', (req, reply) => directory(req, reply, 'GET', '/admin/members'))
  app.post('/v1/project/web/directory/admin/devices/:id/:action', async (req, reply) => {
    const { id, action } = req.params as { id: string; action: string }
    if (!DEVICE_ID.test(id) || !['approve', 'reject', 'revoke'].includes(action))
      return reply.code(400).send({ error: 'invalid_request', message: 'invalid device ID or action' })
    return directory(req, reply, 'POST', `/admin/devices/${id}/${action}`)
  })
  app.post('/v1/project/web/directory/admin/members/:id/remove', async (req, reply) => {
    const id = String((req.params as { id: string }).id ?? '')
    if (!id || id.length > 128) return reply.code(400).send({ error: 'invalid_request', message: 'invalid member ID' })
    return directory(req, reply, 'POST', `/admin/members/${encodeURIComponent(id)}/remove`)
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
