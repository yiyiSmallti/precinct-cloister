// 设备与成员 on the board, for organization administrators (org_admin and above): every pending and approved device
// with its member's name, approve / reject / revoke a device, and remove a member. The decisions are the same ones
// /v1/admin/devices/:id/:action and /v1/admin/users/:id/remove make (app.ts passes them in); this file only decides who
// may ask, through the board session project forwards (see directory.ts), and audits the administrator as the actor.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { type Db, type Queryable, tx } from './db.ts'
import { HttpError } from './http-error.ts'
import { effectiveOrgRole, ROLE_RANK } from './roles.ts'

export type DirectoryAdminActions = {
  decideDevice(q: Queryable, device: string, action: 'approve' | 'reject' | 'revoke', actor: string): Promise<unknown>
  removeMember(q: Queryable, member: string, actor: string): Promise<unknown>
}

type Actor = { id: string; orgAdmin: boolean }
type ActorOf = (req: FastifyRequest, q?: Queryable, lock?: boolean) => Promise<Actor>

const BASE = '/v1/internal/directory/admin'
const DEVICE_ID = /^dev_[A-Za-z0-9_-]{1,64}$/
const ACTIONS = new Set(['approve', 'reject', 'revoke'])

function memberId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || /[\x00-\x1f\x7f]/.test(value))
    throw new HttpError(400, 'invalid_request', 'invalid member ID')
  return value
}

const rank = (id: string, role: unknown) => ROLE_RANK[effectiveOrgRole(id, role)]

export function registerDirectoryAdmin(app: FastifyInstance, db: Db, actorOf: ActorOf, reserved: Set<string>, actions: DirectoryAdminActions) {
  async function orgAdmin(req: FastifyRequest, q: Queryable = db, lock = false) {
    const actor = await actorOf(req, q, lock)
    if (!actor.orgAdmin) throw new HttpError(403, 'forbidden', 'organization administrator required')
    return actor
  }

  /** The actor's own role, re-read in the transaction: an administrator acts only on members ranked no higher. */
  async function actorRank(q: Queryable, actor: Actor) {
    return rank(actor.id, (await q.query('SELECT org_role FROM users WHERE org_user_id=$1', [actor.id])).rows[0]?.org_role)
  }

  // Active members with their pending and approved devices, by name. Rejected and revoked devices are history.
  app.get(BASE + '/members', async req => {
    await orgAdmin(req)
    const members = (await db.query(`SELECT u.org_user_id, u.display_name, u.department, u.org_role,
        COALESCE(json_agg(json_build_object('device_id', d.device_id, 'name', d.name, 'platform', d.platform, 'state', d.state,
          'registered_at', d.registered_at, 'approved_at', d.approved_at) ORDER BY d.registered_at, d.device_id)
          FILTER (WHERE d.device_id IS NOT NULL), '[]') AS devices
      FROM users u LEFT JOIN devices d ON d.org_user_id=u.org_user_id AND d.state IN ('pending', 'approved')
      WHERE u.left_at IS NULL
      GROUP BY u.org_user_id ORDER BY u.display_name, u.org_user_id`)).rows
    return {
      members: members.map(m => ({
        org_user_id: m.org_user_id,
        display_name: m.display_name || m.org_user_id,
        ...(m.department ? { department: m.department } : {}),
        org_role: effectiveOrgRole(m.org_user_id, m.org_role),
        devices: m.devices.map((d: any) => ({
          device_id: d.device_id, name: d.name, platform: d.platform, state: d.state,
          registered_at: new Date(d.registered_at).toISOString(),
          ...(d.approved_at ? { approved_at: new Date(d.approved_at).toISOString() } : {})
        }))
      }))
    }
  })

  app.post(BASE + '/devices/:id/:action', async req => {
    const { id, action } = req.params as { id: string; action: string }
    if (!DEVICE_ID.test(id)) throw new HttpError(400, 'invalid_request', 'invalid device ID')
    if (!ACTIONS.has(action)) throw new HttpError(400, 'invalid_request', 'action must be approve, reject or revoke')
    return tx(db, async c => {
      const actor = await orgAdmin(req, c, true)
      const owner = (await c.query(`SELECT u.org_user_id, u.org_role, u.left_at FROM devices d JOIN users u USING(org_user_id)
        WHERE d.device_id=$1`, [id])).rows[0]
      if (!owner || owner.left_at) throw new HttpError(404, 'not_found', 'no such device')
      if (action === 'approve' && reserved.has(owner.org_user_id.toLowerCase()))
        throw new HttpError(403, 'forbidden', 'devices of directory administrator IDs are approved by the site administrator')
      if (owner.org_user_id !== actor.id && rank(owner.org_user_id, owner.org_role) > await actorRank(c, actor))
        throw new HttpError(403, 'forbidden', 'cannot decide a device of a higher-ranked member')
      return actions.decideDevice(c, id, action as 'approve' | 'reject' | 'revoke', actor.id)
    })
  })

  app.post(BASE + '/members/:id/remove', async req => {
    const member = memberId((req.params as { id: string }).id)
    return tx(db, async c => {
      const actor = await orgAdmin(req, c, true)
      if (member === actor.id) throw new HttpError(409, 'invalid_state', 'administrators leave the organization themselves, not through removal')
      const target = (await c.query('SELECT org_role FROM users WHERE org_user_id=$1 AND left_at IS NULL', [member])).rows[0]
      if (!target) throw new HttpError(404, 'not_found', 'no such member')
      if (rank(member, target.org_role) > await actorRank(c, actor))
        throw new HttpError(403, 'forbidden', 'cannot remove a higher-ranked member')
      return actions.removeMember(c, member, actor.id)
    })
  })
}
