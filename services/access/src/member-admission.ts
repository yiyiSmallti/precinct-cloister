import type { PoolClient } from 'pg'
import { audit } from './audit.ts'
import { type Db, tx, type Queryable } from './db.ts'
import { HttpError } from './http-error.ts'
import { lockInviteIdentity } from './invites.ts'

const provisionedPolicy = 'policy:gitea-provisioned'
const denied = () => new HttpError(403, 'forbidden', 'member admission is not available for this identity')
type State = 'pending' | 'approved' | 'rejected' | 'revoked'
type Admission = {
  approval_id: string
  org_user_id: string
  state: State
  invite_id: string | null
  departure_count: string // pg returns bigint as a decimal string
  requested_at: Date
  requested_by: string
  decided_at: Date | null
  decided_by: string | null
}
type Request = {
  /** Exact organization identity from a verified, unique provider UID mapping. */
  member: string
  inviteId?: string | null
  forgeUid?: string
  directoryAdmins?: readonly string[]
}

const sameGeneration = `a.departure_count=(SELECT count(*) FROM leave_jobs j WHERE j.org_user_id=a.org_user_id)`
const currentGeneration = `${sameGeneration}
  AND NOT EXISTS (SELECT FROM leave_jobs j WHERE j.org_user_id=a.org_user_id AND j.state='pending')`

// Old sessions were either pinned to one device or valid with any approved
// device. Keep the original condition whenever the issuer is uncertain.
const approvedSessionDevice = `EXISTS (SELECT FROM devices d WHERE d.org_user_id=s.org_user_id AND d.state='approved'
  AND (s.enrollment_device_id IS NULL OR s.enrollment_device_id=d.device_id))`

export async function isMemberAdmissionActive(q: Queryable): Promise<boolean> {
  return (await q.query('SELECT EXISTS (SELECT FROM member_admission_baseline WHERE singleton) AS active')).rows[0].active
}

async function requireMemberAdmissionActive(c: PoolClient) {
  if (!await isMemberAdmissionActive(c)) throw new HttpError(503, 'unavailable', 'member admission has not been activated')
}

async function reviewSetting(c: Queryable, lock: '' | ' FOR SHARE' | ' FOR UPDATE'): Promise<boolean> {
  const { rows } = await c.query<{ required: boolean }>(
    'SELECT coalesce(gitea_review_required, true) AS required FROM member_admission_baseline WHERE singleton' + lock)
  if (!rows.length) throw new HttpError(503, 'unavailable', 'member admission has not been activated')
  return rows[0]!.required
}

/** In an admission transaction take the policy lock before any identity or enrollment lock. */
export function getGiteaMemberReview(c: Queryable, lock = false): Promise<boolean> {
  return reviewSetting(c, lock ? ' FOR SHARE' : '')
}

export async function setGiteaMemberReview(c: PoolClient, required: boolean, actor: string): Promise<boolean> {
  if (typeof required !== 'boolean') throw new HttpError(400, 'invalid_request', 'required must be a boolean')
  if (await reviewSetting(c, ' FOR UPDATE') === required) return required
  let pending = 0
  let revoked = 0
  if (required) {
    const reset = await c.query<{ approval_id: string }>(`UPDATE member_admissions a
      SET state='pending', decided_at=NULL, decided_by=NULL, gitea_policy_approved=NULL
      WHERE a.state='approved' AND a.gitea_policy_approved IS TRUE AND ${currentGeneration}
        AND EXISTS (SELECT FROM users u WHERE u.org_user_id=a.org_user_id AND u.left_at IS NULL)
      RETURNING a.approval_id`)
    pending = reset.rows.length
    if (pending) {
      // A v0.1.5 session issuer may have held the approval FOR SHARE when the
      // reset started. A new statement sees sessions committed while we waited.
      // Departure and directory decisions can take session locks first. Refuse
      // an overlapping write atomically instead of waiting in reverse order.
      try {
        const sessions = await c.query(`WITH locked AS (SELECT session_hash FROM web_sessions
          WHERE member_approval_id=ANY($1::text[]) AND revoked_at IS NULL AND expires_at>clock_timestamp()
          FOR UPDATE NOWAIT)
          UPDATE web_sessions s SET revoked_at=clock_timestamp() FROM locked WHERE s.session_hash=locked.session_hash`,
        [reset.rows.map(row => row.approval_id)])
        revoked = sessions.rowCount ?? 0
      } catch (err) {
        if ((err as {code?: string}).code === '55P03')
          throw new HttpError(409, 'conflict', 'a member session is being updated; retry the policy change')
        throw err
      }
    }
  }
  await c.query('UPDATE member_admission_baseline SET gitea_review_required=$1 WHERE singleton', [required])
  await audit(c, { origin: 'console', actor, action: 'policy.gitea_member_review', resource: 'member_admission_baseline',
    reason: `required=${required}, members_pending=${pending}, sessions_revoked=${revoked}` })
  return required
}

/** Called only by Gitea-enabled Project replicas with their verified UID-to-member configuration. */
export async function ensureMemberAdmissionBaseline(db: Db, members: Record<string, string>) {
  await tx(db, async c => {
    await c.query('SELECT pg_advisory_xact_lock(727010)')
    if (await isMemberAdmissionActive(c)) return
    const mapping = Object.entries(members)
    if (mapping.some(([uid, member]) => !/^[1-9]\d*$/.test(uid) || !Number.isSafeInteger(Number(uid)) ||
        typeof member !== 'string' || !member.trim())) throw new Error('invalid Gitea member mapping')
    const identities = mapping.map(([, member]) => member)
    await c.query('LOCK TABLE users, devices, leave_jobs, web_sessions, member_admissions IN SHARE ROW EXCLUSIVE MODE')
    await c.query(`INSERT INTO member_admissions(org_user_id, state, departure_count, requested_by, decided_at, decided_by)
      SELECT u.org_user_id, 'approved', (SELECT count(*) FROM leave_jobs j WHERE j.org_user_id=u.org_user_id),
        'migration:010', statement_timestamp(), 'migration:010'
      FROM users u WHERE u.left_at IS NULL
        AND u.org_user_id IN (SELECT member FROM unnest($1::text[]) AS mapping(member) GROUP BY member HAVING count(*)=1)
        AND NOT EXISTS (SELECT FROM leave_jobs j WHERE j.org_user_id=u.org_user_id AND j.state='pending')
        AND EXISTS (SELECT FROM devices d WHERE d.org_user_id=u.org_user_id AND d.state='approved')
      ON CONFLICT (org_user_id) DO NOTHING`, [identities])
    // Unmapped identities can keep their device authorization without creating
    // a Gitea grant. An ambiguous mapping does not qualify for either conversion.
    await c.query(`UPDATE web_sessions s SET member_approval_id=a.approval_id,
        web_auth_method=CASE WHEN a.approval_id IS NULL THEN 'wecom' ELSE 'legacy' END
      FROM users u LEFT JOIN member_admissions a ON a.org_user_id=u.org_user_id AND a.state='approved'
        AND a.decided_by='migration:010' AND ${currentGeneration}
      WHERE s.org_user_id=u.org_user_id AND u.left_at IS NULL
        AND (a.approval_id IS NOT NULL OR NOT (s.org_user_id=ANY($1::text[])))
        AND s.web_auth_method IS NULL AND s.member_approval_id IS NULL
        AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() AND ${approvedSessionDevice}
        AND NOT EXISTS (SELECT FROM leave_jobs j WHERE j.org_user_id=s.org_user_id
          AND (j.state='pending' OR j.created_at >= s.created_at))`, [identities])
    // Ineligible legacy cookies must stay dead on both new and old replicas.
    await c.query(`UPDATE web_sessions SET revoked_at=clock_timestamp() WHERE web_auth_method IS NULL
      AND member_approval_id IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`)
    await c.query('INSERT INTO member_admission_baseline(singleton) VALUES (true)')
  })
}

// Both ticket issuance and subsequent web/MCP reads apply the same explicit
// decision. Only fixed SQL references are accepted; member values stay bound.
export function webAdmissionDecisionAllows(memberSql: 's.org_user_id' | 'u.org_user_id' | '$2::text'): string {
  return `NOT EXISTS (SELECT FROM member_admissions a
    WHERE a.org_user_id=${memberSql} AND a.state IN ('rejected','revoked') AND ${sameGeneration}
      AND EXISTS (SELECT FROM member_admission_baseline WHERE singleton))`
}

// Used with a live web_sessions alias s and its active users row. A NULL method
// and NULL grant after activation can only come from a legacy writer. Require
// the device and a member decision already in force when that cookie was issued.
export const authorizedWebSession = `(${webAdmissionDecisionAllows('s.org_user_id')} AND CASE
  WHEN s.member_approval_id IS NOT NULL THEN
    (s.web_auth_method IS NULL OR s.web_auth_method IN ('gitea', 'wecom') OR (s.web_auth_method='legacy' AND ${approvedSessionDevice}))
    AND EXISTS (SELECT FROM member_admissions a WHERE a.org_user_id=s.org_user_id AND a.state='approved'
      AND a.approval_id=s.member_approval_id AND ${currentGeneration})
  WHEN s.web_auth_method='device' THEN s.enrollment_device_id IS NOT NULL AND ${approvedSessionDevice}
  WHEN s.web_auth_method='wecom' THEN ${approvedSessionDevice}
  WHEN s.web_auth_method IS NULL THEN ${approvedSessionDevice}
    AND (NOT EXISTS (SELECT FROM member_admission_baseline)
      OR EXISTS (SELECT FROM member_admissions a WHERE a.org_user_id=s.org_user_id AND a.state='approved'
        AND a.decided_at <= s.created_at AND ${currentGeneration}))
  ELSE false END)`

export async function approvedMember(c: Queryable, member: string): Promise<Admission | null> {
  const r = await c.query<Admission>(`SELECT a.* FROM member_admissions a JOIN users u USING(org_user_id)
    WHERE a.org_user_id=$1 AND a.state='approved' AND u.left_at IS NULL AND ${currentGeneration}`, [member])
  return r.rows[0] ?? null
}

// Old Access replicas record a leave job without updating the admission.
const admissionView = `SELECT a.approval_id, a.org_user_id,
  CASE WHEN a.state IN ('pending','approved') AND (u.left_at IS NOT NULL OR NOT (${currentGeneration}))
    THEN 'revoked' ELSE a.state END AS state,
  a.invite_id, a.departure_count, a.requested_at, a.requested_by, a.decided_at, a.decided_by
  FROM member_admissions a LEFT JOIN users u USING(org_user_id)`

export async function readMemberAdmission(c: Queryable, member: string): Promise<Admission | null> {
  const r = await c.query<Admission>(admissionView + ' WHERE a.org_user_id=$1', [member])
  return r.rows[0] ?? null
}

async function lockedIdentity(c: Queryable, member: string) {
  await lockInviteIdentity(c, member)
  const { rows } = await c.query('SELECT org_user_id,left_at FROM users WHERE lower(org_user_id)=lower($1) FOR UPDATE', [member])
  if (rows.some(u => u.org_user_id !== member || u.left_at)) throw denied()
  return rows[0]
}

// A previously consumed invitation can only carry over from the same immutable
// Gitea UID's original browser enrollment and the very device it registered.
async function claimInvite(c: Queryable, request: Request, known: boolean, generation: string, alreadyClaimed = false) {
  const { member, inviteId, forgeUid } = request
  const i = (await c.query('SELECT * FROM org_invites WHERE invite_id=$1 AND org_user_id=$2 FOR UPDATE', [inviteId, member])).rows[0]
  if (!i || i.revoked_at) throw denied()
  if (i.directory_managed) {
    const admins = request.directoryAdmins ?? process.env.CLOISTER_MCP_DIRECTORY_ADMINS?.split(',').map(s => s.trim()).filter(Boolean)
    if (!admins?.includes(i.created_by) || admins.some(a => a.toLowerCase() === member.toLowerCase())) throw denied()
  }
  if (alreadyClaimed && !i.used_at) throw denied()
  if (i.used_at) {
    if (alreadyClaimed && !i.used_by_device) return
    if (!forgeUid || !i.used_by_device || !(await c.query("SELECT to_regclass('project_browser_enrollments') AS legacy")).rows[0].legacy)
      throw denied()
    const old = await c.query(`SELECT 1 FROM project_browser_enrollments e JOIN devices d USING(device_id,org_user_id)
      WHERE e.forge_uid=$1 AND e.org_user_id=$2 AND e.invite_id=$3 AND e.device_id=$4 AND e.departure_count=$5
        AND d.state='pending' FOR SHARE OF e,d`, [forgeUid, member, inviteId, i.used_by_device, generation])
    if (!old.rowCount) throw denied()
    return
  }
  if (i.directory_managed && known) throw denied()
  const used = await c.query(`UPDATE org_invites SET used_at=clock_timestamp() WHERE invite_id=$1
    AND expires_at>clock_timestamp() AND revoked_at IS NULL AND used_at IS NULL`, [inviteId])
  if (!used.rowCount) throw denied()
}

/** Caller holds a transaction spanning the verified enrollment and admission. */
export async function requestMemberAdmission(c: PoolClient, request: Request): Promise<Admission> {
  await requireMemberAdmissionActive(c)
  const { member, inviteId } = request
  if (typeof member !== 'string' || !member.trim() || member.includes('\0') || member.length > 128) throw denied()
  const user = await lockedIdentity(c, member)
  const prior = await c.query<Admission>('SELECT * FROM member_admissions WHERE lower(org_user_id)=lower($1) FOR UPDATE', [member])
  if (prior.rows.some(a => a.org_user_id !== member)) throw denied()
  const jobs = (await c.query(`SELECT count(*) AS generation, bool_or(state='pending') AS leaving
    FROM leave_jobs WHERE org_user_id=$1`, [member])).rows[0]
  if (jobs.leaving || (!user && jobs.generation !== '0')) throw denied()
  const existing = prior.rows[0]
  if (existing) {
    if (existing.departure_count !== jobs.generation) throw denied()
    return existing
  }
  // Native registration creates a refresh-token record in the same transaction.
  // Its device decision does not decide an independent web admission. Preserve
  // older browser denials when there is no evidence of native registration.
  if (user && (await c.query(`SELECT FROM devices d WHERE d.org_user_id=$1 AND d.state IN ('rejected','revoked')
    AND NOT EXISTS (SELECT FROM refresh_tokens r WHERE r.device_id=d.device_id) LIMIT 1`, [member])).rowCount)
    throw denied()
  if (inviteId) await claimInvite(c, request, !!user, jobs.generation)
  const row = (await c.query<Admission>(`INSERT INTO member_admissions(org_user_id,state,invite_id,departure_count,requested_by)
    VALUES ($1,'pending',$2,$3,$1) RETURNING *`, [member, inviteId ?? null, jobs.generation])).rows[0]!
  await audit(c, { origin: 'access', actor: member, action: 'member.request', resource: 'member_admission:' + row.approval_id })
  return row
}

/** Project supplies the unique mapping from a freshly verified Gitea login. */
export async function admitProvisionedGiteaMember(c: PoolClient, request: Request & { forgeUid: string }): Promise<Admission> {
  if (await getGiteaMemberReview(c, true)) throw denied()
  const { forgeUid, member, inviteId } = request
  if (typeof forgeUid !== 'string' || !/^[1-9]\d*$/.test(forgeUid) || !Number.isSafeInteger(Number(forgeUid))) throw denied()
  const row = await requestMemberAdmission(c, request)
  if (row.invite_id !== (inviteId ?? null)) throw denied()
  if (row.state === 'approved') {
    const approval = await approvedMember(c, member)
    if (!approval || approval.approval_id !== row.approval_id) throw denied()
    return approval
  }
  if (row.state !== 'pending') throw denied()
  if (inviteId) await claimInvite(c, request, false, row.departure_count, true)
  return applyMemberDecision(c, row.approval_id, 'approve', provisionedPolicy, 'policy')
}

type DirectoryScope = { actor: string; reserved: string[] }
const owned = `EXISTS (SELECT FROM org_invites i WHERE i.invite_id=a.invite_id AND i.directory_managed
  AND i.created_by=$1 AND i.org_user_id=a.org_user_id AND i.revoked_at IS NULL)
  AND NOT (lower(a.org_user_id)=ANY($2::text[]))`

export async function listMemberRequests(c: Queryable, query: {state?: unknown; limit?: unknown; before?: unknown}, scope?: DirectoryScope) {
  const { state = 'pending', limit = '50', before = null } = query
  if (!['pending','approved','rejected','revoked','all'].includes(String(state)) ||
      !/^(?:[1-9][0-9]?|100)$/.test(String(limit)) || (before !== null && (typeof before !== 'string' || !/^mad_[0-9a-f]{32}$/.test(before))))
    throw new HttpError(400, 'invalid_request', 'invalid state, limit or cursor')
  const args = [scope?.actor ?? null, scope?.reserved ?? [], state, Number(limit), before]
  const result = await c.query<Admission>(`WITH visible AS (${admissionView} WHERE ($1::text IS NULL OR (${owned})))
    SELECT * FROM visible WHERE ($3='all' OR state=$3) AND ($5::text IS NULL OR (requested_at, approval_id) <
      (SELECT requested_at, approval_id FROM visible WHERE approval_id=$5))
    ORDER BY requested_at DESC, approval_id DESC LIMIT $4`, args)
  return result.rows
}

// Scope is rechecked under the identity lock. Both site and delegated
// decisions use the same transitions, user creation, revocation and audit.
export async function decideMemberRequest(c: PoolClient, id: string, action: string, actor: string, scope?: DirectoryScope) {
  return applyMemberDecision(c, id, action, actor, scope ? 'access' : 'console', scope)
}

async function applyMemberDecision(c: PoolClient, id: string, action: string, actor: string,
  origin: 'access' | 'console' | 'policy', scope?: DirectoryScope) {
  await requireMemberAdmissionActive(c)
  if (!['approve','reject','revoke'].includes(action)) throw new HttpError(400, 'invalid_request', 'unknown member decision')
  const lookup = `SELECT a.* FROM member_admissions a WHERE ($1::text IS NULL OR (${owned})) AND a.approval_id=$3`
  const args = [scope?.actor ?? null, scope?.reserved ?? [], id]
  const found = (await c.query<Admission>(lookup, args)).rows[0]
  if (!found) throw new HttpError(404, 'not_found', 'no such member request')
  const user = await lockedIdentity(c, found.org_user_id)
  const row = (await c.query<Admission>(lookup + ' FOR UPDATE OF a', args)).rows[0]
  if (!row) throw new HttpError(404, 'not_found', 'no such member request')
  if (row.state !== (action === 'revoke' ? 'approved' : 'pending'))
    throw new HttpError(409, 'invalid_state', 'member request already decided')
  if (action === 'approve' && !user) {
    // A native join may have established an active user; preserve its profile.
    await c.query(`INSERT INTO users(org_user_id,display_name,department)
      SELECT a.org_user_id, coalesce(i.display_name,a.org_user_id), coalesce(i.department,'')
      FROM member_admissions a LEFT JOIN org_invites i ON i.invite_id=a.invite_id
      WHERE a.approval_id=$1`, [id])
  }
  const state = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'revoked'
  const decision = (await c.query<Admission>(`UPDATE member_admissions a SET state=$2,decided_at=clock_timestamp(),decided_by=$3,
      gitea_policy_approved=$5
    WHERE a.approval_id=$1 AND a.state=$4 AND ${currentGeneration} RETURNING *`, [id, state, actor, row.state, origin === 'policy' ? true : null])).rows[0]
  if (!decision) throw new HttpError(409, 'invalid_state', 'membership generation changed')
  if (state === 'rejected' || state === 'revoked') await c.query(`UPDATE web_sessions SET revoked_at=clock_timestamp()
    WHERE org_user_id=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()`, [row.org_user_id])
  await audit(c, { origin, actor, action: 'member.' + action,
    resource: 'member_admission:' + id, on_behalf_of: row.org_user_id })
  return decision
}
