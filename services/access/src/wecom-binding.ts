import type { Queryable } from './db.ts'
import { boardPath } from './web-return.ts'

export interface ResolvedWecomMember {
  org_user_id: string
  display_name: string
  left_at: Date | null
  wecom_userid: string
}

/**
 * Resolves a WeCom userid to its Cloister member.
 * Explicit bindings (`users.wecom_userid`) always take precedence.
 * When Gitea member admission is not active, unbound legacy WeCom-native users
 * fall back to matching `users.org_user_id` case-insensitively.
 */
export async function resolveWecomMember(q: Queryable, wecomUserId: string): Promise<ResolvedWecomMember | undefined> {
  const row = (await q.query<ResolvedWecomMember>(
    `SELECT org_user_id, display_name, left_at, COALESCE(wecom_userid, org_user_id) AS wecom_userid
     FROM users
     WHERE lower(wecom_userid) = lower($1)
        OR (wecom_userid IS NULL AND lower(org_user_id) = lower($1)
            AND (NOT EXISTS (SELECT 1 FROM member_admission_baseline WHERE singleton)
                 OR EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = users.org_user_id AND d.state = 'approved')))
     ORDER BY (wecom_userid IS NOT NULL) DESC, (wecom_userid = $1) DESC, (org_user_id = $1) DESC, created_at, org_user_id
     LIMIT 1`,
    [wecomUserId]
  )).rows[0]
  return row
}

/**
 * Resolves a Cloister member (`org_user_id`) to their outbound WeCom `touser`.
 * Returns undefined if the member does not exist, has left, or has not bound a WeCom account
 * in Gitea member-admission mode (unless they have an approved native device).
 */
export async function resolveWecomTouser(q: Queryable, orgUserId: string): Promise<string | undefined> {
  const row = (await q.query<{ touser: string | null }>(
    `SELECT CASE
       WHEN u.wecom_userid IS NOT NULL THEN u.wecom_userid
       WHEN NOT EXISTS (SELECT 1 FROM member_admission_baseline WHERE singleton)
         OR EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved')
         THEN u.org_user_id
       ELSE NULL
     END AS touser
     FROM users u
     WHERE u.org_user_id = $1 AND u.left_at IS NULL`,
    [orgUserId]
  )).rows[0]
  return row?.touser ?? undefined
}

/** Builds a safe `/board/` return URL carrying a query parameter while preserving any `#hash`. */
export function wecomBindReturnPath(returnTo: unknown, param: string, value: string): string {
  const safe = boardPath(returnTo)
  const base = safe.startsWith('/board') ? safe : '/board/'
  const hashIdx = base.indexOf('#')
  const pathPart = hashIdx >= 0 ? base.slice(0, hashIdx) : base
  const hashPart = hashIdx >= 0 ? base.slice(hashIdx) : ''
  return `${pathPart}?${encodeURIComponent(param)}=${encodeURIComponent(value)}${hashPart}`
}
