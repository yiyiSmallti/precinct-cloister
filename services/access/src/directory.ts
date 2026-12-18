import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { audit } from './audit.ts'
import type { Config } from './config.ts'
import { sha256 } from './crypto.ts'
import { type Db, type Queryable, tx } from './db.ts'
import { authorizedWebSession, decideMemberRequest, listMemberRequests } from './member-admission.ts'
import { HttpError } from './http-error.ts'
import { createInvite, inviteView, joinLink, lockInviteIdentity, newInviteCode, normalizeInvite, revokeInvite, type InviteRequest } from './invites.ts'
import { canManageDirectory, effectiveOrgRole, effectivePermissions, roleAtLeast } from './roles.ts'
import { registerDirectoryAdmin, type DirectoryAdminActions } from './directory-admin.ts'

const INTERNAL = '/v1/internal/directory'
const PICKUP = '/v1/access/directory/pickup'
const BOARD_COOKIE = 'cloister_board'
const SESSION = /^wbs_[A-Za-z0-9_-]{43}$/
const INVITE_ID = /^inv_[a-f0-9]{20}$/
const CSRF_TTL_MS = 5 * 60 * 1000

type DirectoryActions = DirectoryAdminActions & {
  inviteBody(req: FastifyRequest): InviteRequest
}

/** A board member allowed to manage the directory; orgAdmin (org_admin or above) sees and decides for the whole organization. */
export type DirectoryActor = { id: string; orgAdmin: boolean }

function inviteId(value: unknown): string {
  if (typeof value !== 'string' || !INVITE_ID.test(value)) throw new HttpError(400, 'invalid_request', 'invalid invite ID')
  return value
}

function limit(value: unknown): number {
  if (value === undefined) return 50
  if (typeof value !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(value))
    throw new HttpError(400, 'invalid_request', 'limit must be between 1 and 100')
  return Number(value)
}

function browserToken(req: FastifyRequest) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const cookie = part.trim()
    if (cookie.startsWith(BOARD_COOKIE + '=')) return cookie.slice(BOARD_COOKIE.length + 1)
  }
}

const html = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!))

function page(reply: FastifyReply, status: number, content: string) {
  return reply.code(status).type('text/html; charset=utf-8')
    .send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>领取连廊邀请码</title><main><h1>领取连廊邀请码</h1>${content}</main></html>`)
}

export function registerDirectory(app: FastifyInstance, db: Db, cfg: Config, actions: DirectoryActions) {
  const board = cfg.webBoardUrl
  const admins = new Set(cfg.directoryAdmins ?? [])
  if (!board) return
  const reserved = new Set([...admins].map(id => id.toLowerCase()))
  const csrfKey = createHmac('sha256', cfg.kek).update('cloister:directory-pickup:csrf:v1').digest()

  async function directoryActor(token: string | undefined, q: Queryable = db, lock = false) {
    if (!token || !SESSION.test(token)) throw new HttpError(401, 'unauthorized', 'a live board session is required')
    // Project and Access use the same session binding and generation checks.
    const member = (await q.query(`SELECT s.org_user_id, u.org_role, u.permissions FROM web_sessions s JOIN users u USING(org_user_id)
      WHERE s.session_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.left_at IS NULL
        AND ${authorizedWebSession}
        ${lock ? 'FOR SHARE OF s' : ''}`, [sha256(token)])).rows[0]
    if (!member) throw new HttpError(401, 'unauthorized', 'board session expired or revoked')
    const role = effectiveOrgRole(member.org_user_id, member.org_role)
    const allowed = admins.has(member.org_user_id) || canManageDirectory({
      org_role: role,
      permissions: effectivePermissions(member.org_user_id, member.permissions)
    })
    if (!allowed) throw new HttpError(403, 'forbidden', 'directory administrator required')
    return { id: member.org_user_id as string, orgAdmin: roleAtLeast(role, 'org_admin') } as DirectoryActor
  }

  async function internalActor(req: FastifyRequest, q: Queryable = db, lock = false) {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const actor = await directoryActor(token, q, lock)
    if (req.headers['x-cloister-member'] !== encodeURIComponent(actor.id))
      throw new HttpError(403, 'forbidden', 'session and directory actor do not match')
    return actor
  }

  // Directory administrators see the invites they made on the board; organization administrators see every invite,
  // including those made by other administrators and through /v1/admin/invites ($2 true).
  const selected = `SELECT i.*, d.state AS device_state, c.display_name AS created_by_name FROM org_invites i LEFT JOIN devices d
      ON d.device_id=i.used_by_device AND d.org_user_id=i.org_user_id LEFT JOIN users c ON c.org_user_id=i.created_by
      WHERE ($2::boolean OR (i.directory_managed AND i.created_by=$1))`
  const scope = (actor: DirectoryActor) => [actor.id, actor.orgAdmin]

  /** An invite the actor may see: their own board invite, or any invite for an organization administrator. */
  async function visibleInvite(actor: DirectoryActor, id: string, q: Queryable = db) {
    const row = (await q.query(selected + ' AND i.invite_id=$3', [...scope(actor), id])).rows[0]
    if (!row) throw new HttpError(404, 'not_found', 'no such invitation')
    return row
  }

  /** Only the board invite's own creator can pick up its code: nobody else ever sees another's code. */
  async function ownedInvite(actor: DirectoryActor, id: string, q: Queryable = db) {
    return visibleInvite({ id: actor.id, orgAdmin: false }, id, q)
  }

  function publicInvite(row: any, actor: DirectoryActor) {
    const { used_by_device: _device, ...view } = inviteView(row)
    const pickupUrl = new URL(PICKUP, board)
    pickupUrl.searchParams.set('invite', row.invite_id)
    const mine = row.directory_managed && row.created_by === actor.id
    return {
      ...view,
      pickup_state: row.directory_claimed_at ? 'claimed' : 'pending',
      ...(row.device_state ? { device_state: row.device_state } : {}),
      ...(mine && view.state === 'open' && !row.directory_claimed_at ? { pickup_url: pickupUrl.href } : {}),
      // Invites made with the shared admin token (/v1/admin/invites) are recorded as created by 'admin'.
      ...(actor.orgAdmin ? { created_by: row.created_by, mine: Boolean(mine),
        created_by_name: row.created_by_name ?? (row.created_by === 'admin' ? '站点管理员' : row.created_by) } : {})
    }
  }

  app.post(INTERNAL + '/invites', async (req, reply) => {
    const actor = await internalActor(req)
    const b = actions.inviteBody(req)
    if (reserved.has(b.org_user_id.toLowerCase()))
      throw new HttpError(403, 'forbidden', 'directory administrator IDs cannot be invited')
    const { row } = await createInvite(db, actor.id, b, true)
    return reply.code(201).send(publicInvite(row, actor))
  })

  app.get(INTERNAL + '/invites', async req => {
    const actor = await internalActor(req)
    const query = req.query as { limit?: unknown; before?: unknown }
    const count = limit(query.limit)
    const before = query.before === undefined ? null : inviteId(query.before)
    const rows = (await db.query(selected + `
      AND ($3::text IS NULL OR (i.created_at, i.invite_id) < (
        SELECT b.created_at, b.invite_id FROM org_invites b WHERE b.invite_id=$3 AND ($2::boolean OR (b.created_by=$1 AND b.directory_managed))))
      ORDER BY i.created_at DESC, i.invite_id DESC LIMIT $4`, [...scope(actor), before, count + 1])).rows
    return { invites: rows.slice(0, count).map(row => publicInvite(row, actor)), ...(rows.length > count ? { next_before: rows[count - 1].invite_id } : {}) }
  })

  app.get(INTERNAL + '/invites/:id', async req => {
    const actor = await internalActor(req)
    return publicInvite(await visibleInvite(actor, inviteId((req.params as { id: string }).id)), actor)
  })

  app.delete(INTERNAL + '/invites/:id', async (req, reply) => {
    const actor = await internalActor(req)
    await revokeInvite(db, actor.id, inviteId((req.params as { id: string }).id), !actor.orgAdmin)
    return reply.code(204).send()
  })

  app.post(INTERNAL + '/invites/:id/approve', async req => {
    const id = inviteId((req.params as { id: string }).id)
    return tx(db, async c => {
      const actor = await internalActor(req, c, true)
      const row = await visibleInvite(actor, id, c)
      if (!row.used_at || row.device_state !== 'pending' || reserved.has(row.org_user_id.toLowerCase()))
        throw new HttpError(409, 'invalid_state', 'an invitation must have registered an eligible pending device')
      const active = await c.query('SELECT 1 FROM users WHERE org_user_id=$1 AND left_at IS NULL FOR UPDATE', [row.org_user_id])
      if (!active.rowCount) throw new HttpError(409, 'invalid_state', 'the invited member is no longer active')
      await actions.decideDevice(c, row.used_by_device, 'approve', actor.id)
      return { invite_id: id, org_user_id: row.org_user_id, device_state: 'approved' }
    })
  })

  app.get(INTERNAL + '/member-requests', async req => {
    const actor = await internalActor(req)
    const requests = await listMemberRequests(db, req.query as Record<string, string>, { actor: actor.id, reserved: [...reserved] })
    return { requests }
  })

  app.post(INTERNAL + '/member-requests/:id/:action', async req => tx(db, async c => {
    const actor = await internalActor(req, c, true)
    const { id, action } = req.params as { id: string; action: string }
    return decideMemberRequest(c, id, action, actor.id, { actor: actor.id, reserved: [...reserved] })
  }))

  app.get(INTERNAL + '/members', async req => {
    await internalActor(req)
    const query = req.query as { limit?: unknown; after?: unknown; invitable?: unknown }
    const count = limit(query.limit)
    const after = query.after ?? null
    if (after !== null && (typeof after !== 'string' || !after || after.length > 128 || after.includes('\u0000')))
      throw new HttpError(400, 'invalid_request', 'invalid member cursor')
    if (query.invitable === '1' || query.invitable === 'true') {
      // Members who have left are listed too (has_left): an invite brings them back.
      const rows = (await db.query(`SELECT u.org_user_id, u.display_name, u.department,
          EXISTS (SELECT 1 FROM org_invites i WHERE lower(i.org_user_id) = lower(u.org_user_id)
            AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()) AS has_open_invite,
          u.left_at IS NOT NULL AS has_left
        FROM users u
        WHERE ($1::text IS NULL OR u.org_user_id > $1)
          AND NOT (lower(u.org_user_id) = ANY($3::text[]))
          AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved')
        ORDER BY u.org_user_id LIMIT $2`, [after, count + 1, [...reserved]])).rows
      return { members: rows.slice(0, count), ...(rows.length > count ? { next_after: rows[count - 1].org_user_id } : {}) }
    }
    const rows = (await db.query(`SELECT u.org_user_id, u.display_name FROM users u
      WHERE u.left_at IS NULL AND ($1::text IS NULL OR u.org_user_id > $1)
        AND (EXISTS (SELECT FROM devices d WHERE d.org_user_id=u.org_user_id AND d.state='approved')
          OR EXISTS (SELECT FROM member_admissions a WHERE a.org_user_id=u.org_user_id AND a.state='approved'
            AND a.departure_count=(SELECT count(*) FROM leave_jobs j WHERE j.org_user_id=u.org_user_id)
            AND NOT EXISTS (SELECT FROM leave_jobs j WHERE j.org_user_id=u.org_user_id AND j.state='pending')))
      ORDER BY u.org_user_id LIMIT $2`, [after, count + 1])).rows
    return { members: rows.slice(0, count), ...(rows.length > count ? { next_after: rows[count - 1].org_user_id } : {}) }
  })

  registerDirectoryAdmin(app, db, internalActor, reserved, actions)

  function csrfMac(session: string, id: string, expiry: string) {
    return createHmac('sha256', csrfKey).update(JSON.stringify([sha256(session), id, expiry])).digest('hex')
  }

  function verifyCsrf(session: string, id: string, csrf: string | null) {
    const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(csrf ?? '')
    if (match && Number(match[1]) > Date.now() &&
      timingSafeEqual(Buffer.from(match[2], 'hex'), Buffer.from(csrfMac(session, id, match[1]), 'hex'))) return
    throw new HttpError(403, 'forbidden', 'invalid or expired pickup confirmation')
  }

  app.register(async browser => {
    browser.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_req, raw, done) =>
      done(null, new URLSearchParams(raw as string)))
    browser.addHook('onRequest', async (_req, reply) => {
      reply.header('cache-control', 'no-store, private').header('referrer-policy', 'no-referrer')
        .header('x-content-type-options', 'nosniff').header('x-frame-options', 'DENY')
        .header('content-security-policy', "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
    })
    browser.setErrorHandler((error, _req, reply) => {
      if (error instanceof HttpError && error.status === 401)
        return page(reply, 401, '<p>请先<a href="/v1/project/web/login">登录连廊看板</a>，再重新打开原领取链接。</p>')
      const status = error instanceof HttpError ? error.status : (error as { statusCode?: number }).statusCode ?? 500
      if (status >= 500) browser.log.error(error)
      return page(reply, status, '<p>暂时无法领取此邀请码。请核对登录身份与邀请状态。</p>')
    })

    browser.get(PICKUP, async (req, reply) => {
      const session = browserToken(req)
      const actor = await directoryActor(session)
      const id = inviteId((req.query as { invite?: unknown }).invite)
      const row = await ownedInvite(actor, id)
      if (inviteView(row).state !== 'open' || row.directory_claimed_at)
        throw new HttpError(409, 'conflict', 'invitation cannot be picked up')
      const expiry = String(Date.now() + CSRF_TTL_MS)
      const csrf = expiry + '.' + csrfMac(session!, id, expiry)
      // Native HTML form POSTs need a same-origin Origin header for the CSRF check (see dispatch-web.ts).
      reply.header('referrer-policy', 'same-origin')
      return page(reply, 200, `<p>为 ${html(row.display_name)}（${html(row.org_user_id)}）生成一次性邀请码。</p>
        <form method="post" action="${PICKUP}"><input type="hidden" name="invite" value="${id}">
        <input type="hidden" name="csrf" value="${csrf}"><button type="submit">领取邀请码</button></form>`)
    })

    browser.post(PICKUP, async (req, reply) => {
      const session = browserToken(req)
      const actor = await directoryActor(session)
      if (req.headers.origin !== board || !(req.body instanceof URLSearchParams))
        throw new HttpError(403, 'forbidden', 'same-origin browser form required')
      const id = inviteId(req.body.get('invite'))
      verifyCsrf(session!, id, req.body.get('csrf'))
      const code = newInviteCode()
      await tx(db, async c => {
        const row = await ownedInvite(actor, id, c)
        if (reserved.has(row.org_user_id.toLowerCase()))
          throw new HttpError(409, 'conflict', 'invitation cannot be picked up')
        await lockInviteIdentity(c, row.org_user_id)
        const claimed = await c.query(`UPDATE org_invites i SET code_hash=$3, directory_claimed_at=now()
          WHERE i.invite_id=$1 AND i.created_by=$2 AND i.directory_managed AND i.directory_claimed_at IS NULL
            AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
            AND NOT EXISTS (
              SELECT 1 FROM users u WHERE lower(u.org_user_id) = lower(i.org_user_id)
                AND NOT (
                  u.org_user_id = i.org_user_id
                  AND u.created_at < i.created_at
                  AND NOT EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved')
                )
            ) RETURNING i.org_user_id`,
        [id, actor.id, sha256(normalizeInvite(code))])
        if (!claimed.rowCount) throw new HttpError(409, 'conflict', 'invitation cannot be picked up')
        await audit(c, { origin: 'access', actor: actor.id, action: 'invite.pickup', resource: `invite:${id}`, on_behalf_of: claimed.rows[0].org_user_id })
      })
      const link = joinLink(cfg.publicUrl, code)
      return page(reply, 200, `<p><code>${code}</code></p>
        <p>也可以把下面的加入链接发给受邀人：在装了 Alcove 的电脑上点开，会自动填好连廊地址和邀请码，确认后就加入。</p>
        <p><a href="${html(link)}">在 Alcove 中加入</a></p><p><code>${html(link)}</code></p>
        <p>邀请码和链接都只能用一次，请通过可信渠道交给受邀人。关闭此页后无法再次领取。</p>`)
    })
  })
}
