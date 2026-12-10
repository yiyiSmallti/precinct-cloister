import { audit } from '@precinct/cloister-access/audit'
import { secret, sha256 } from '@precinct/cloister-access/crypto'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import { lockInviteIdentity } from '@precinct/cloister-access/invites'
import { admitProvisionedGiteaMember, approvedMember, getGiteaMemberReview, isMemberAdmissionActive, readMemberAdmission, requestMemberAdmission } from '@precinct/cloister-access/member-admission'
import { boardPath } from '@precinct/cloister-access/web-return'
import { Problem } from './access.ts'
import { loadEffectiveForgeMembers } from './gitea-provision.ts'

type Identity = { uid: string; member: string }
type Members = Record<string, string>
type Enrollment = Identity & {
  approvalId: string | null
  inviteId: string | null
  returnTo: string
  mcpAttempt: string | null
  state: 'new' | 'pending' | 'approved' | 'rejected' | 'revoked'
  expired: boolean
  departed: boolean
  withdrawn: boolean
  inviteExpired: boolean
  denied: boolean
}

const tokenPattern = /^wma_[A-Za-z0-9_-]{43}$/
export const enrollmentProof = (token: string) => sha256('cloister:member-enrollment:csrf:' + token)
const forbidden = () => new Problem(403, 'member enrollment is not authorized for this account')
const expired = () => new Problem(410, 'this member enrollment has expired or was replaced')

export async function requireMemberAdmissionActive(c: Queryable) {
  if (!await isMemberAdmissionActive(c))
    throw new Problem(503, 'member admission has not been activated')
}

// v0.1.4 consumed an invitation before the administrator decided. Only the
// original verified UID can reuse that invitation to request member approval.
const legacyPendingInvite = (uid: string, member: string, generation: string) => `EXISTS (
  SELECT 1 FROM project_browser_enrollments old JOIN devices d ON d.device_id=old.device_id
  WHERE old.invite_id=i.invite_id AND old.device_id=i.used_by_device AND old.forge_uid=${uid}
    AND old.org_user_id=${member} AND old.departure_count=${generation}
    AND d.org_user_id=old.org_user_id AND d.state='pending' AND i.revoked_at IS NULL)`

// An unsubmitted browser cannot complete using an approval created in another
// browser. Its submit must first bind that exact member decision to its attempt.
const selectEnrollment = `SELECT e.forge_uid AS uid, e.org_user_id AS member,
    e.approval_id AS "approvalId", e.invite_id AS "inviteId", e.return_to AS "returnTo", e.mcp_attempt AS "mcpAttempt",
    COALESCE(a.state, 'new') AS state, e.expires_at <= clock_timestamp() AS expired,
    (u.left_at IS NOT NULL OR (SELECT count(*) <> e.departure_count OR coalesce(bool_or(j.state='pending'), false)
      FROM leave_jobs j WHERE j.org_user_id=e.org_user_id)) AS departed,
    (e.approval_id IS NULL AND i.invite_id IS NOT NULL AND linked.approval_id IS NULL
      AND (i.revoked_at IS NOT NULL OR (i.used_at IS NOT NULL AND NOT legacy.pending))) AS withdrawn,
    (e.approval_id IS NULL AND linked.approval_id IS NULL AND NOT legacy.pending AND i.expires_at <= clock_timestamp()) AS "inviteExpired",
    EXISTS (SELECT 1 FROM member_admissions m WHERE m.org_user_id=e.org_user_id
      AND m.departure_count=e.departure_count AND m.state IN ('rejected','revoked')) AS denied
  FROM project_member_enrollments e
  LEFT JOIN users u ON u.org_user_id=e.org_user_id
  LEFT JOIN member_admissions a ON a.approval_id=e.approval_id AND a.org_user_id=e.org_user_id
    AND a.departure_count=e.departure_count
  LEFT JOIN org_invites i ON i.invite_id=e.invite_id
  CROSS JOIN LATERAL (SELECT ${legacyPendingInvite('e.forge_uid', 'e.org_user_id', 'e.departure_count')} AS pending) legacy
  LEFT JOIN member_admissions linked ON linked.invite_id=i.invite_id AND linked.org_user_id=e.org_user_id
    AND linked.departure_count=e.departure_count`

export function mappedIdentity(members: Members, uid: string, member: string) {
  return Object.hasOwn(members, uid) && members[uid] === member &&
    Object.values(members).filter(value => value.toLowerCase() === member.toLowerCase()).length === 1
}

function enrollmentProblem(row: Enrollment, members: Members) {
  if (!mappedIdentity(members, row.uid, row.member) || row.departed || row.withdrawn ||
      (row.state === 'new' && (row.approvalId !== null || row.denied))) return forbidden()
  if (row.expired || row.inviteExpired) return expired()
}

async function enrollment(c: Queryable, token: string, lock = false) {
  if (!tokenPattern.test(token)) return null
  return (await c.query<Enrollment>(selectEnrollment + ' WHERE e.token_hash=$1' + (lock ? ' FOR UPDATE OF e' : ''),
    [sha256(token)])).rows[0] ?? null
}

export async function attestEnrollment(db: Db, attempt: string, member: string, proof: string, members: Members) {
  const row = (await db.query<Enrollment>(selectEnrollment +
    ' WHERE e.proof_hash=$1 AND e.mcp_attempt=$2 AND e.org_user_id=$3', [sha256(proof), attempt, member])).rows[0]
  if (!row) return false
  const problem = enrollmentProblem(row, await loadEffectiveForgeMembers(db, members))
  if (problem) throw problem
  return !row.denied
}

async function lockMember(c: Queryable, member: string) {
  await lockInviteIdentity(c, member)
  const { rows } = await c.query(`SELECT org_user_id, left_at FROM users
    WHERE lower(org_user_id)=lower($1) ORDER BY org_user_id FOR UPDATE`, [member])
  if (rows.some(u => u.org_user_id !== member || u.left_at)) throw forbidden()
  if ((await c.query("SELECT 1 FROM leave_jobs WHERE org_user_id=$1 AND state='pending' LIMIT 1", [member])).rowCount)
    throw forbidden()
}

async function loginInvite(c: Queryable, { member, uid }: Identity) {
  const generation = '(SELECT count(*) FROM leave_jobs j WHERE j.org_user_id=$1)'
  const invite = (await c.query(`SELECT invite_id, org_user_id, revoked_at, used_at, expires_at <= clock_timestamp() AS expired,
      ${legacyPendingInvite('$2', '$1', generation)} AS legacy_pending,
      EXISTS (SELECT 1 FROM devices d JOIN users u USING(org_user_id)
        WHERE i.used_at IS NOT NULL AND i.revoked_at IS NULL AND i.org_user_id=$1
          AND d.device_id=i.used_by_device AND u.org_user_id=$1 AND u.left_at IS NULL
          AND EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.device_id=d.device_id)
          AND NOT EXISTS (SELECT 1 FROM project_browser_enrollments old WHERE old.device_id=d.device_id)) AS native_join
    FROM org_invites i WHERE lower(org_user_id)=lower($1)
    ORDER BY (used_at IS NULL AND revoked_at IS NULL AND expires_at > statement_timestamp()) DESC,
      legacy_pending DESC, native_join DESC, created_at DESC, invite_id DESC LIMIT 1 FOR UPDATE OF i`, [member, uid])).rows[0]
  if (!invite) return null
  if (invite.org_user_id !== member || invite.revoked_at) throw forbidden()
  if (invite.used_at && !invite.legacy_pending) {
    // Only native joins issue a device refresh credential. Their spent invite
    // gives no directory authority over the independent site-admin request.
    if (invite.native_join) return null
    throw forbidden()
  }
  if (invite.expired && !invite.legacy_pending) throw expired()
  return invite.invite_id as string
}

async function issueSession(c: Queryable, member: string, approvalId: string, attempt: string | null) {
  // lockMember already holds the active user row. Hold the exact decision as
  // well so an administrator revoking it serializes with issuing the session.
  await c.query('SELECT 1 FROM member_admissions WHERE approval_id=$1 AND org_user_id=$2 FOR SHARE', [approvalId, member])
  const approval = await approvedMember(c, member)
  if (approval?.approval_id !== approvalId) throw forbidden()
  const session = secret('wbs')
  const inserted = await c.query(`INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, enrollment_attempt)
    VALUES ($1,$2,clock_timestamp() + interval '12 hours',$3,$4)`, [sha256(session), member, approvalId, attempt])
  if (!inserted.rowCount) throw forbidden()
  await audit(c, { origin: 'project', actor: member, action: 'web.session_start', resource: 'user:' + member })
  return session
}

function admissionProblem(error: unknown): never {
  if (error instanceof Error && 'status' in error && typeof error.status === 'number')
    throw new Problem(error.status, error.message)
  throw error
}

export async function beginEnrollment(db: Db, identity: Identity, returnTo: string, mcpAttempt: string | null,
  previousToken?: string, reauth = false) {
  await requireMemberAdmissionActive(db)
  const { uid, member } = identity
  if (!/^[1-9]\d*$/.test(uid) || !member?.trim()) throw forbidden()
  await db.query("DELETE FROM project_member_enrollments WHERE expires_at < clock_timestamp() - interval '1 day'")
  return tx(db, async c => {
    const review = await getGiteaMemberReview(c, true).catch(admissionProblem)
    await lockMember(c, member)
    if (reauth) {
      const row = previousToken && await enrollment(c, previousToken, true)
      if (!row || row.expired) throw expired()
      if (row.uid !== uid || row.member !== member || row.returnTo !== returnTo || row.mcpAttempt !== mcpAttempt ||
          row.denied || row.departed || row.withdrawn || row.inviteExpired ||
          (row.state === 'new' && row.approvalId !== null)) throw forbidden()
    }
    if (previousToken && tokenPattern.test(previousToken))
      await c.query('DELETE FROM project_member_enrollments WHERE token_hash=$1', [sha256(previousToken)])
    const admission = await readMemberAdmission(c, member)
    if (admission?.state === 'approved')
      return { session: await issueSession(c, member, admission.approval_id, mcpAttempt) }
    if (admission && admission.state !== 'pending') throw forbidden()
    const invite = admission ? admission.invite_id : await loginInvite(c, identity)
    if (!review) {
      const approval = await admitProvisionedGiteaMember(c, { member, forgeUid: uid, inviteId: invite }).catch(admissionProblem)
      return { session: await issueSession(c, member, approval.approval_id, mcpAttempt) }
    }
    const token = secret('wma')
    await c.query(`INSERT INTO project_member_enrollments(token_hash, proof_hash, forge_uid, org_user_id,
      return_to, mcp_attempt, invite_id, approval_id, departure_count)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,count(*) FROM leave_jobs WHERE org_user_id=$4`,
      [sha256(token), sha256(enrollmentProof(token)), uid, member, boardPath(returnTo), mcpAttempt, invite, admission?.approval_id ?? null])
    return { token }
  })
}

export async function enrollmentView(db: Db, token: string, members: Members) {
  const row = await enrollment(db, token)
  if (!row) return null
  const problem = enrollmentProblem(row, await loadEffectiveForgeMembers(db, members))
  if (problem) throw problem
  const { member, state, approvalId, returnTo, mcpAttempt } = row
  const reauthRequired = !row.denied && state !== 'rejected' && state !== 'revoked' &&
    !await getGiteaMemberReview(db).catch(admissionProblem)
  return { member, state, approvalId, returnTo, mcpAttempt, reauthRequired }
}

async function lockedEnrollment(c: Queryable, token: string, members: Members) {
  await requireMemberAdmissionActive(c)
  if (!tokenPattern.test(token)) throw expired()
  const review = await getGiteaMemberReview(c, true).catch(admissionProblem)
  const found = (await c.query('SELECT org_user_id FROM project_member_enrollments WHERE token_hash=$1', [sha256(token)])).rows[0]
  if (!found) throw expired()
  await lockMember(c, found.org_user_id)
  const row = await enrollment(c, token, true)
  if (!row) throw expired()
  const problem = enrollmentProblem(row, await loadEffectiveForgeMembers(c, members))
  if (problem) throw problem
  if (row.denied) throw forbidden()
  return { row, review }
}

export async function submitEnrollment(db: Db, token: string, members: Members) {
  return tx(db, async c => {
    const { row, review } = await lockedEnrollment(c, token, members)
    if (!review) return false
    if (row.approvalId) return true
    // An invitation may have been issued after login. Pin it under the same
    // identity lock as redemption, without replacing a previously pinned invite.
    const existing = await readMemberAdmission(c, row.member)
    const inviteId = row.inviteId ?? (existing ? existing.invite_id : await loginInvite(c, row))
    const approval = await requestMemberAdmission(c, { member: row.member, inviteId, forgeUid: row.uid }).catch(admissionProblem)
    if (approval.invite_id !== inviteId || (approval.state !== 'pending' && approval.state !== 'approved')) throw forbidden()
    const bound = await c.query(`UPDATE project_member_enrollments SET approval_id=$2
      WHERE token_hash=$1 AND expires_at > clock_timestamp()`, [sha256(token), approval.approval_id])
    if (!bound.rowCount) throw expired()
    return true
  })
}

export async function consumeEnrollment(db: Db, token: string, members: Members) {
  return tx(db, async c => {
    const { row, review } = await lockedEnrollment(c, token, members)
    // Enrollment proofs were issued before the current login. Only a fresh
    // IdP callback can admit a member through the disabled-review policy.
    if (!review || !row.approvalId || row.state !== 'approved') return null
    const spent = await c.query('DELETE FROM project_member_enrollments WHERE token_hash=$1 AND expires_at > clock_timestamp()',
      [sha256(token)])
    if (!spent.rowCount) throw expired()
    const session = await issueSession(c, row.member, row.approvalId, row.mcpAttempt)
    return { session, returnTo: row.returnTo, mcpAttempt: row.mcpAttempt }
  })
}
