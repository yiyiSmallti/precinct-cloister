import { randomInt } from 'node:crypto'
import { audit } from './audit.ts'
import { id, secret, sha256 } from './crypto.ts'
import { type Db, type Queryable, tx } from './db.ts'
import { HttpError } from './http-error.ts'

const INVITE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const INVITE_TTL_S = 7 * 86400

// Twenty Crockford base32 characters carry 100 bits of entropy. Joins store and compare only a hash.
export const newInviteCode = () => Array.from({ length: 20 }, () => INVITE_ALPHABET[randomInt(32)]).join('').match(/.{4}/g)!.join('-')
export const normalizeInvite = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')
// The link that joins in one click on a computer with Alcove (API 1.14.0): Alcove's cloister plugin
// fills in the address and code, and the member confirms. It carries the code, so it is shown only once, like the code.
export const joinLink = (publicUrl: string, code: string) =>
  'alcove://plugin/@precinct/cloister/join?' + new URLSearchParams({ server: publicUrl.replace(/\/+$/, ''), invite: code })
export const INVITE_REFUSED = 'the invite code is not valid: it may be mistyped, used, revoked or expired; ask your administrator for a new one'

export const inviteView = (r: any) => ({
  invite_id: r.invite_id, org_user_id: r.org_user_id, display_name: r.display_name, ...(r.department ? { department: r.department } : {}),
  state: r.used_at ? 'used' : r.revoked_at ? 'revoked' : new Date(r.expires_at).getTime() <= Date.now() ? 'expired' : 'open',
  created_at: new Date(r.created_at).toISOString(), expires_at: new Date(r.expires_at).toISOString(),
  ...(r.used_at ? { used_at: new Date(r.used_at).toISOString() } : {}),
  ...(r.used_at && r.used_by_device ? { used_by_device: r.used_by_device } : {}),
  ...(r.revoked_at ? { revoked_at: new Date(r.revoked_at).toISOString() } : {})
})

export type InviteRequest = { org_user_id: string; display_name: string; department?: string; expires_in_s?: number }

// Creation, pickup and native joins share the same identity lock, even across Access replicas.
export async function lockInviteIdentity(q: Queryable, orgUserId: string) {
  await q.query('SELECT pg_advisory_xact_lock(727008, hashtext(lower($1)))', [orgUserId])
}

export async function createInvite(db: Db, actor: string, b: InviteRequest, directory = false) {
  const code = directory ? undefined : newInviteCode()
  const inviteId = id('inv')
  const row = await tx(db, async c => {
    await lockInviteIdentity(c, b.org_user_id)
    if (directory) {
      const openInvite = await c.query(`
        SELECT 1 FROM org_invites WHERE lower(org_user_id) = lower($1)
          AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        LIMIT 1`, [b.org_user_id])
      if (openInvite.rowCount) throw new HttpError(409, 'conflict', 'this account already exists or has an open invite')
      // A member who has left may be invited back under the same spelling; the join reactivates them.
      const existing = (await c.query(`
        SELECT u.org_user_id,
          EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved') AS has_device
        FROM users u WHERE lower(u.org_user_id) = lower($1) LIMIT 1`, [b.org_user_id])).rows[0]
      if (existing && (existing.org_user_id !== b.org_user_id || existing.has_device))
        throw new HttpError(409, 'conflict', 'this account already exists or has an open invite')
    }
    // For delegated creation, the hash reserves a row but matches no generated invitation code.
    const hash = sha256(code ? normalizeInvite(code) : secret('unissued_invite'))
    const r = await c.query(`INSERT INTO org_invites(invite_id, code_hash, org_user_id, display_name, department, created_by, expires_at, directory_managed)
      VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), $8) RETURNING *`,
    [inviteId, hash, b.org_user_id, b.display_name, b.department ?? '', actor, b.expires_in_s ?? INVITE_TTL_S, directory])
    await audit(c, { origin: 'access', actor, action: 'invite.create', resource: `invite:${inviteId}`, reason: `for ${b.org_user_id}` })
    return r.rows[0]
  })
  return { row, code }
}

export async function revokeInvite(db: Db, actor: string, inviteId: string, directory = false) {
  await tx(db, async c => {
    const r = await c.query(`UPDATE org_invites SET revoked_at = now() WHERE invite_id = $1 AND used_at IS NULL AND revoked_at IS NULL
      AND (NOT $3::boolean OR (directory_managed AND created_by = $2)) RETURNING invite_id`, [inviteId, actor, directory])
    if (r.rowCount) {
      await audit(c, { origin: 'access', actor, action: 'invite.revoke', resource: `invite:${inviteId}` })
      return
    }
    const cur = (await c.query(`SELECT used_at FROM org_invites WHERE invite_id = $1
      AND (NOT $3::boolean OR (directory_managed AND created_by = $2))`, [inviteId, actor, directory])).rows[0]
    if (!cur) throw new HttpError(404, 'not_found', 'no such invite')
    if (cur.used_at) throw new HttpError(409, 'conflict', 'the invite has already been used')
  })
}
