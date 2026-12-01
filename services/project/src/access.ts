import type { KeyObject } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type { Queryable } from '@precinct/cloister-access/db'
import { verifyOrgToken } from '@precinct/cloister-access/crypto'

export class Problem extends Error {
  statusCode: number
  constructor(status: number, message: string) {
    super(message)
    this.statusCode = status
  }
}
export async function device(q: Queryable, req: FastifyRequest, key: KeyObject, org: string) {
  const match = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')
  const claims = match && verifyOrgToken(key, match[1], Date.now())
  if (!claims || claims.iss !== 'cloister' || claims.org_id !== org)
    throw new Problem(401, 'invalid org_token')
  const { rows } = await q.query(
    `SELECT d.state FROM devices d JOIN users u USING(org_user_id)
    WHERE d.device_id=$1 AND u.org_user_id=$2 AND u.left_at IS NULL`,
    [claims.device_id, claims.sub]
  )
  if (!rows[0] || ['revoked', 'rejected'].includes(rows[0].state))
    throw new Problem(401, 'device or membership revoked')
  if (rows[0].state !== 'approved') throw new Problem(403, 'device approval required')
  const policy = (
    await q.query("SELECT rules->'projects' AS projects FROM policy_layers WHERE level='edition'")
  ).rows[0]?.projects
  if (policy?.enabled === false) throw new Problem(403, 'projects disabled by organization policy')
  return claims.sub
}

export async function member(q: Queryable, project: string, who: string, owner = false) {
  const row = (
    await q.query(
      `SELECT m.role FROM project_members m JOIN users u ON u.org_user_id=m.user_id
    WHERE m.project_id=$1 AND m.user_id=$2 AND u.left_at IS NULL`,
      [project, who]
    )
  ).rows[0]
  if (!row) throw new Problem(404, 'project or member not found')
  if (owner && row.role !== 'owner') throw new Problem(403, 'project owner required')
  return row.role
}

export function field(value: unknown, name: string, max = 16000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\u0000'))
    throw new Problem(400, 'invalid ' + name)
  return value.trim()
}
export function obj(body: unknown): Record<string, any> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Problem(400, 'JSON object required')
  return body
}
