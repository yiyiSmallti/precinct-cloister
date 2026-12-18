// Organization permission hierarchy and scope evaluation.
//
// Hierarchy (ascending):
//   pending (0) < member (1) < dept_lead (2) < org_admin (3) < org_owner (4)
//
// Unspecified / unassigned rules (fail-closed):
//   - Unknown or missing org_role falls back to 'member' for active members.
//   - Empty department ('') is never treated as a shared department and is never
//     covered by any dept_lead; unassigned members & unbound WeCom records
//     converge upward to org_admin / org_owner (or explicit capability holders).
import type { Queryable } from './db.ts'

export const ORG_ROLES = ['member', 'dept_lead', 'org_admin', 'org_owner'] as const
export type OrgRole = (typeof ORG_ROLES)[number]

export const ROLE_RANK: Record<OrgRole | 'pending', number> = {
  pending: 0,
  member: 1,
  dept_lead: 2,
  org_admin: 3,
  org_owner: 4
}

export const KNOWN_PERMISSIONS = [
  'knowledge.review',
  'sessions.read',
  'customer.read_all',
  'audit.read',
  'directory.manage'
] as const

export interface ActorAuth {
  org_user_id: string
  org_role: OrgRole
  department: string
  managed_departments: string[]
  permissions: string[]
  wecom_userid: string | null
}

export function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === 'string' && (ORG_ROLES as readonly string[]).includes(value)
}

export function normalizeOrgRole(value: unknown): OrgRole {
  return isOrgRole(value) ? value : 'member'
}

/**
 * CLOISTER_ORG_ADMINS: the member IDs (comma separated, matched exactly) that are the organization's only administrators.
 * Unset, users.org_role alone decides. Every service that checks roles must be given the same value.
 */
export function orgAdminAccounts(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.CLOISTER_ORG_ADMINS ?? '').split(',').map(id => id.trim()).filter(Boolean)
}

/**
 * The role that counts for a member. With CLOISTER_ORG_ADMINS set, the accounts it lists are at least org_admin, and
 * anyone else stored as org_admin or org_owner is an ordinary member. The stored role is left as it is.
 */
export function effectiveOrgRole(orgUserId: string, stored: unknown): OrgRole {
  const role = normalizeOrgRole(stored)
  const admins = orgAdminAccounts()
  if (!admins.length || admins.includes(orgUserId) === roleAtLeast(role, 'org_admin')) return role
  return admins.includes(orgUserId) ? 'org_admin' : 'member'
}

/** The permissions that count: with CLOISTER_ORG_ADMINS set, directory.manage (inviting and admitting members) is for its accounts only. */
export function effectivePermissions(orgUserId: string, stored: unknown): string[] {
  const permissions = normalizePermissions(stored)
  const admins = orgAdminAccounts()
  if (!admins.length || admins.includes(orgUserId)) return permissions
  return permissions.filter(p => p !== 'directory.manage')
}

export function normalizeDepartmentList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function normalizePermissions(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function roleAtLeast(role: OrgRole | 'pending', minRole: OrgRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minRole]
}

export function hasPermission(auth: Pick<ActorAuth, 'permissions'>, perm: string): boolean {
  return auth.permissions.includes(perm)
}

export function canManageDirectory(auth: Pick<ActorAuth, 'org_role' | 'permissions'>): boolean {
  return roleAtLeast(auth.org_role, 'org_admin') || hasPermission(auth, 'directory.manage')
}

export function canReadAllProfiles(auth: Pick<ActorAuth, 'org_role'>): boolean {
  return roleAtLeast(auth.org_role, 'org_admin')
}

export function canReadAllCustomers(auth: Pick<ActorAuth, 'org_role' | 'permissions'>): boolean {
  return roleAtLeast(auth.org_role, 'org_admin') || hasPermission(auth, 'customer.read_all')
}

export function canReadAllSessions(auth: Pick<ActorAuth, 'org_role' | 'permissions'>): boolean {
  return roleAtLeast(auth.org_role, 'org_admin') || hasPermission(auth, 'sessions.read')
}

export function canReadAudit(auth: Pick<ActorAuth, 'org_role' | 'permissions'>): boolean {
  return roleAtLeast(auth.org_role, 'org_admin') || hasPermission(auth, 'audit.read')
}

/** Loads an active member's effective role, department, managed departments, and capabilities. */
export async function loadActorAuth(q: Queryable, orgUserId: string): Promise<ActorAuth | undefined> {
  const row = (
    await q.query(
      `SELECT org_user_id, org_role, department, managed_departments, permissions, wecom_userid
       FROM users
       WHERE org_user_id = $1 AND left_at IS NULL`,
      [orgUserId]
    )
  ).rows[0]
  if (!row) return undefined
  return {
    org_user_id: row.org_user_id,
    org_role: effectiveOrgRole(row.org_user_id, row.org_role),
    department: typeof row.department === 'string' ? row.department.trim() : '',
    managed_departments: normalizeDepartmentList(row.managed_departments),
    permissions: effectivePermissions(row.org_user_id, row.permissions),
    wecom_userid: typeof row.wecom_userid === 'string' && row.wecom_userid.trim() ? row.wecom_userid.trim() : null
  }
}

/**
 * Expands a dept_lead's managed department roots through the `departments` tree.
 * Empty strings are always stripped so unassigned members (`department = ''`) are
 * never matched by any department scope.
 */
export async function expandManagedDepartments(q: Queryable, roots: string[]): Promise<string[]> {
  const seed = normalizeDepartmentList(roots)
  if (!seed.length) return []

  const hasDepts = (await q.query("SELECT to_regclass('departments') IS NOT NULL AS ok")).rows[0]?.ok
  if (!hasDepts) return seed

  const rows = (
    await q.query(
      `WITH RECURSIVE tree(dept_id, depth) AS (
         SELECT unnest($1::text[]), 0
         UNION
         SELECT d.dept_id, t.depth + 1
         FROM departments d
         JOIN tree t ON d.parent_id = t.dept_id
         WHERE d.dept_id <> '' AND t.depth < 32
       )
       SELECT DISTINCT dept_id FROM tree WHERE dept_id <> ''`,
      [seed]
    )
  ).rows
  return normalizeDepartmentList(rows.map((r: any) => r.dept_id))
}

/**
 * Returns the effective department IDs a dept_lead manages: explicit managed_departments
 * (falling back to their own non-empty department if none were explicitly listed),
 * expanded with descendant departments.
 */
export async function effectiveManagedDepartments(q: Queryable, auth: Pick<ActorAuth, 'org_role' | 'department' | 'managed_departments'>): Promise<string[]> {
  if (auth.org_role !== 'dept_lead') return []
  const roots = auth.managed_departments.length
    ? auth.managed_departments
    : auth.department
      ? [auth.department]
      : []
  return expandManagedDepartments(q, roots)
}
