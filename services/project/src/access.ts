import { randomBytes } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type { Queryable } from '@precinct/cloister-access/db'
import { authorizedWebSession } from '@precinct/cloister-access/member-admission'
import { effectiveManagedDepartments, effectiveOrgRole, effectivePermissions, loadActorAuth, normalizeDepartmentList } from '@precinct/cloister-access/roles'
import { sha256, verifyOrgToken } from '@precinct/cloister-access/crypto'

export class Problem extends Error {
  statusCode: number
  constructor(status: number, message: string) {
    super(message)
    this.statusCode = status
  }
}
/** The web board's session cookie (web.ts); the board's own origin sets it. */
export const SESSION_COOKIE = 'cloister_board'

export function readCookie(req: FastifyRequest, want: string) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name === want) return value.join('=') || undefined
  }
}
export const sessionToken = (req: FastifyRequest) => readCookie(req, SESSION_COOKIE)

/** Gitea sessions pin an approval in this membership generation. Native sessions retain device authorization. */
export async function webMember(q: Queryable, token: string) {
  return webMemberBySessionHash(q, sha256(token))
}

export async function webMemberBySessionHash(q: Queryable, sessionHash: string) {
  const row = (
    await q.query(
      `SELECT s.org_user_id, u.display_name, s.expires_at, s.enrollment_attempt,
              u.wecom_userid, u.wecom_name, u.wecom_bound_at,
              u.org_role, u.department, u.managed_departments, u.permissions
    FROM web_sessions s JOIN users u USING(org_user_id)
    WHERE s.session_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.left_at IS NULL
    AND ${authorizedWebSession}`,
      [sessionHash]
    )
  ).rows[0]
  if (!row) return undefined
  return {
    org_user_id: row.org_user_id as string,
    display_name: row.display_name as string,
    expires_at: row.expires_at as Date,
    enrollment_attempt: row.enrollment_attempt as string | null,
    wecom_userid: row.wecom_userid as string | null,
    wecom_name: row.wecom_name as string | null,
    wecom_bound_at: row.wecom_bound_at as Date | null,
    org_role: effectiveOrgRole(row.org_user_id, row.org_role),
    department: typeof row.department === 'string' ? row.department.trim() : '',
    managed_departments: normalizeDepartmentList(row.managed_departments),
    permissions: effectivePermissions(row.org_user_id, row.permissions)
  }
}

/** The caller: an approved device's org_token, or the web board's session. A browser request that changes anything
 * must carry X-Cloister-Web, which no other site can add without CORS (the services allow none). */
/** One-use, process-local authentication for the exact GET constructed by the capability broker. */
const indexReads = new Map<string,{actor:string;path:string}>()
export async function withIndexRead<T>(actor:string,path:string,inject:(token:string)=>Promise<T>): Promise<T> {
  const token=randomBytes(32).toString('base64url')
  indexReads.set(token,{actor,path})
  try { return await inject(token) } finally { indexReads.delete(token) }
}

export async function device(q: Queryable, req: FastifyRequest, key: KeyObject, org: string, web = false) {
  const internal = req.headers['x-cloister-index-read']
  if (typeof internal === 'string') {
    const scoped = indexReads.get(internal)
    if (!scoped || req.method !== 'GET' || req.url !== scoped.path) throw new Problem(401,'invalid internal read')
    indexReads.delete(internal)
    if (!(await q.query('SELECT 1 FROM users WHERE org_user_id=$1 AND left_at IS NULL',[scoped.actor])).rowCount)
      throw new Problem(403,'active member required')
    await requireProjectsEnabled(q)
    return scoped.actor
  }
  const match = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')
  // Without the web board configured, no cookie authenticates, however recently it was issued.
  const session = web && !match && sessionToken(req)
  let sub: string
  if (session) {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-cloister-web'] !== '1')
      throw new Problem(403, 'web requests must send X-Cloister-Web')
    const member = await webMember(q, session)
    if (!member) throw new Problem(401, 'web session expired or revoked')
    sub = member.org_user_id
  } else {
    const claims = await approvedDevice(q, match?.[1], key, org)
    sub = claims.sub
  }
  await requireProjectsEnabled(q)
  return sub
}

export async function requireProjectsEnabled(q: Queryable) {
  const policy = (
    await q.query("SELECT rules->'projects' AS projects FROM policy_layers WHERE level='edition'")
  ).rows[0]?.projects
  if (policy?.enabled === false) throw new Problem(403, 'projects disabled by organization policy')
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

export async function approvedDevice(q: Queryable, token: string | undefined, key: KeyObject, org: string) {
  const claims = token && verifyOrgToken(key, token, Date.now())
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
  return claims
}

// Every member of the project assigns its Issues to any member, themselves
// included (user decision 2026-12-19; until then only the owner or a
// department lead dispatched). A department lead who is not in the project
// still dispatches to the members of the departments they manage.
export async function assignmentScope(q: Queryable, project: string, actor: string): Promise<string[]> {
  const auth = await loadActorAuth(q, actor)
  if (!auth) return []
  const members = (await q.query(
    `SELECT m.user_id,u.department FROM project_members m
     JOIN users u ON u.org_user_id=m.user_id WHERE m.project_id=$1 AND u.left_at IS NULL`, [project]
  )).rows
  if (members.some(m => m.user_id === actor)) return members.map(m => m.user_id)
  if (auth.org_role === 'dept_lead') {
    const departments = await effectiveManagedDepartments(q, auth)
    return members.filter(m => departments.includes(m.department?.trim())).map(m => m.user_id)
  }
  return []
}

export async function requireAssignment(q: Queryable, project: string, actor: string, target: string, previous?: string | null) {
  const scope = await assignmentScope(q, project, actor)
  if (!scope.includes(target) || (previous && !scope.includes(previous)))
    throw new Problem(403, 'department lead required for this assignment')
}
