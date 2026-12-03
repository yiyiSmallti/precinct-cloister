import { audit } from '@precinct/cloister-access/audit'
import { id, secret, sha256 } from '@precinct/cloister-access/crypto'
import { tx, type Db, type Queryable } from '@precinct/cloister-access/db'
import { snapshot } from '@precinct/cloister-access/policy'
import { boardPath } from '@precinct/cloister-access/web-return'
import { lockInviteIdentity } from '@precinct/cloister-access/invites'
import { Problem } from './access.ts'

type Identity = { uid: string; member: string }
type Members = Record<string, string>
type Platform = 'windows' | 'macos' | 'linux'
type DeviceState = 'pending' | 'approved' | 'rejected' | 'revoked'
type Enrollment = Identity & {
  deviceId: string | null
  inviteId: string | null
  returnTo: string
  mcpAttempt: string | null
  state: DeviceState | 'new'
  deviceName: string | null
  expired: boolean
  departed: boolean
  inviteExpired: boolean | null
  inviteWithdrawn: boolean
  invitePendingElsewhere: boolean
}

const tokenPattern = /^wbe_[A-Za-z0-9_-]{43}$/
export const enrollmentProof = (token: string) => sha256('cloister:browser-enrollment:csrf:' + token)
const pendingElsewhere = () => new Problem(409, 'device_pending_elsewhere')
const forbidden = () => new Problem(403, 'browser enrollment is not authorized for this account')
const expired = () => new Problem(410, 'this browser enrollment has expired or was replaced')

// Membership can be created at submission, so a new enrollment has no user FK.
// A departure followed by a native rejoin must still invalidate the old browser request.
const selectEnrollment = `SELECT e.forge_uid AS uid, e.org_user_id AS member,
      e.device_id AS "deviceId", e.invite_id AS "inviteId", e.return_to AS "returnTo", e.mcp_attempt AS "mcpAttempt",
      COALESCE(d.state, 'new') AS state, d.name AS "deviceName", e.expires_at <= clock_timestamp() AS expired,
      (u.left_at IS NOT NULL OR (SELECT count(*) <> e.departure_count OR coalesce(bool_or(j.state='pending'), false)
        FROM leave_jobs j WHERE j.org_user_id=e.org_user_id)) AS departed,
      (e.device_id IS NULL AND i.expires_at <= clock_timestamp()) AS "inviteExpired",
      (e.device_id IS NULL AND (i.revoked_at IS NOT NULL OR i.used_at IS NOT NULL)) AS "inviteWithdrawn",
      (e.device_id IS NULL AND i.revoked_at IS NULL AND i.used_at IS NOT NULL AND used_device.state='pending') AS "invitePendingElsewhere"
    FROM project_browser_enrollments e LEFT JOIN users u ON u.org_user_id=e.org_user_id
    LEFT JOIN devices d ON d.device_id=e.device_id AND d.org_user_id=e.org_user_id
    LEFT JOIN org_invites i ON i.invite_id=e.invite_id
    LEFT JOIN devices used_device ON used_device.device_id=i.used_by_device AND used_device.org_user_id=e.org_user_id`

async function enrollment(q: Queryable, token: string, lock = false) {
  if (!tokenPattern.test(token)) return null
  const r = await q.query<Enrollment>(selectEnrollment + `
    WHERE e.token_hash=$1 ${lock ? 'FOR UPDATE OF e' : ''}`, [sha256(token)])
  return r.rows[0] ?? null
}

function enrollmentProblem(row: Enrollment, members: Members): Problem | undefined {
  if (!Object.hasOwn(members, row.uid) || members[row.uid] !== row.member || row.departed ||
      (row.deviceId !== null && row.state === 'new')) return forbidden()
  if (row.expired) return expired()
  if (row.invitePendingElsewhere) return pendingElsewhere()
  if (row.inviteWithdrawn) return forbidden()
  if (row.inviteExpired) return expired()
}

function check(row: Enrollment, members: Members) {
  const problem = enrollmentProblem(row, members)
  if (problem) throw problem
}

// MCP receives only the derived proof. One snapshot checks its current attempt,
// mapped identity, invitation and device decision without granting or consuming anything.
export async function attestEnrollment(db: Db, attempt: string, member: string, proof: string, members: Members): Promise<boolean> {
  if (!attempt || !member || typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) return false
  const result = await db.query<Enrollment>(selectEnrollment + `
    WHERE e.proof_hash=$1 AND e.mcp_attempt=$2 AND e.org_user_id=$3`, [sha256(proof), attempt, member])
  const row = result.rows[0]
  return !!row && !enrollmentProblem(row, members) && ['new', 'pending', 'approved'].includes(row.state)
}

async function memberRow(q: Queryable, member: string) {
  const { rows } = await q.query(`SELECT org_user_id, left_at, department FROM users
    WHERE lower(org_user_id)=lower($1) ORDER BY org_user_id FOR UPDATE`, [member])
  if (rows.some(u => u.org_user_id !== member || u.left_at)) throw forbidden()
  return rows[0]
}

// Pin an open invitation at login. Revocation, expiry or another redemption
// between login and submission cannot turn it into an invitation-free request.
async function registrationInvite(q: Queryable, member: string, pinned: string | null, known: boolean) {
  const result = await q.query(`SELECT i.invite_id, i.org_user_id, i.display_name, i.department, i.directory_managed,
      i.used_at, i.revoked_at, i.expires_at <= clock_timestamp() AS expired, d.state AS used_device_state
    FROM org_invites i LEFT JOIN devices d ON d.device_id=i.used_by_device AND d.org_user_id=i.org_user_id
    WHERE lower(i.org_user_id)=lower($1) AND ($2::text IS NULL OR i.invite_id=$2)
    ORDER BY (i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > statement_timestamp()) DESC,
      (i.used_at IS NOT NULL AND i.revoked_at IS NULL AND d.state='pending') DESC NULLS LAST,
      i.created_at DESC, i.invite_id DESC LIMIT 1 FOR UPDATE OF i`, [member, pinned])
  const invite = result.rows[0]
  if (!invite) {
    if (pinned) throw forbidden()
    if (known && (await q.query(`SELECT 1 FROM devices WHERE org_user_id=$1
      AND state IN ('rejected','revoked') LIMIT 1`, [member])).rowCount) throw forbidden()
    return null
  }
  if (invite.org_user_id !== member || invite.revoked_at) throw forbidden()
  if (invite.used_at && invite.used_device_state === 'pending') throw pendingElsewhere()
  if (invite.used_at || (known && invite.directory_managed)) throw forbidden()
  if (invite.expired) throw expired()
  return invite
}

export async function beginEnrollment(db: Db, identity: Identity, returnTo: string, mcpAttempt: string | null,
  previousToken?: string): Promise<string | null> {
  const { uid, member } = identity
  if (!/^[1-9]\d*$/.test(uid) || !member?.trim()) throw forbidden()
  const token = secret('wbe')
  const proofHash = sha256(enrollmentProof(token))
  const back = boardPath(returnTo)
  // Retain recent expired rows long enough for callers to distinguish expiry from an unknown token.
  await db.query("DELETE FROM project_browser_enrollments WHERE expires_at < clock_timestamp() - interval '1 day'")
  return tx(db, async c => {
    await lockInviteIdentity(c, member)
    const user = await memberRow(c, member)
    if ((await c.query("SELECT 1 FROM devices WHERE org_user_id=$1 AND state='approved' LIMIT 1", [member])).rowCount)
      return null
    const previous = previousToken && await enrollment(c, previousToken, true)
    if (previous && !previous.expired && previous.uid === uid && previous.member === member &&
        (previous.state === 'new' || previous.state === 'pending')) {
      check(previous, { [uid]: member })
      const rotated = await c.query(`UPDATE project_browser_enrollments SET token_hash=$2, return_to=$3, mcp_attempt=$4, proof_hash=$5
        WHERE token_hash=$1 AND expires_at > clock_timestamp()`, [sha256(previousToken!), sha256(token), back, mcpAttempt, proofHash])
      if (rotated.rowCount) return token
      if (previous.deviceId) throw expired()
    }
    const invite = await registrationInvite(c, member, null, !!user)
    await c.query(`INSERT INTO project_browser_enrollments(token_hash, forge_uid, org_user_id, return_to, mcp_attempt, invite_id, proof_hash, departure_count)
      SELECT $1,$2,$3,$4,$5,$6,$7,count(*) FROM leave_jobs WHERE org_user_id=$3`, [sha256(token), uid, member, back, mcpAttempt, invite?.invite_id ?? null, proofHash])
    return token
  })
}

export async function enrollmentView(db: Db, token: string, members: Members) {
  const row = await enrollment(db, token)
  if (!row) return null
  check(row, members)
  const { member, state, deviceId, returnTo, mcpAttempt, deviceName } = row
  return { member, state, deviceId, returnTo, mcpAttempt, ...(deviceName !== null ? { deviceName } : {}) }
}

// All writers (including rotation) acquire the identity lock first. Re-read the
// token after waiting: another request may have consumed or rotated it meanwhile.
async function lockedEnrollment(c: Queryable, token: string, members: Members) {
  if (!tokenPattern.test(token)) return null
  const found = (await c.query('SELECT org_user_id FROM project_browser_enrollments WHERE token_hash=$1', [sha256(token)])).rows[0]
  if (!found) return null
  await lockInviteIdentity(c, found.org_user_id)
  const user = await memberRow(c, found.org_user_id)
  const row = await enrollment(c, token, true)
  if (!row) return null
  check(row, members)
  return { row, user }
}

export async function submitEnrollment(db: Db, token: string, members: Members, name: string, platform: Platform,
  directoryAdmins: readonly string[] | undefined = process.env.CLOISTER_MCP_DIRECTORY_ADMINS?.split(',').map(s => s.trim()).filter(Boolean)) {
  const label = typeof name === 'string' ? name.trim() : ''
  if (!label || label.length > 128 || /\p{Cc}/u.test(label) || !['windows', 'macos', 'linux'].includes(platform))
    throw new Problem(400, 'a device name and supported platform are required')
  await tx(db, async c => {
    const current = await lockedEnrollment(c, token, members)
    if (!current) throw expired()
    const { row, user } = current
    if (row.state === 'revoked' || row.state === 'rejected') throw forbidden()
    if (row.deviceId) return
    const invite = await registrationInvite(c, row.member, row.inviteId, !!user)
    if (invite?.directory_managed && (!directoryAdmins?.length ||
        directoryAdmins.some(admin => admin.toLowerCase() === row.member.toLowerCase()))) throw forbidden()
    const duplicate = await c.query(`SELECT 1 FROM devices WHERE org_user_id=$1 AND name=$2 AND platform=$3
      AND state='pending' LIMIT 1`, [row.member, label, platform])
    if (duplicate.rowCount) throw pendingElsewhere()
    const department = user?.department ?? invite?.department ?? ''
    const policy = await snapshot(c, process.env.CLOISTER_ORG_ID ?? 'org_default', { org_user_id: row.member, department })
    const max = policy.rules.devices?.max_devices_per_user
    if (typeof max === 'number') {
      const count = await c.query("SELECT count(*) AS n FROM devices WHERE org_user_id=$1 AND state IN ('pending','approved')", [row.member])
      if (Number(count.rows[0].n) >= max) throw new Problem(403, `device limit reached (${max})`)
    }
    if (!user) await c.query('INSERT INTO users(org_user_id, display_name, department) VALUES ($1,$2,$3)',
      [row.member, invite?.display_name ?? row.member, department])
    const device = id('dev')
    await c.query("INSERT INTO devices(device_id, org_user_id, name, platform, state) VALUES ($1,$2,$3,$4,'pending')",
      [device, row.member, label, platform])
    if (invite) {
      const used = await c.query(`UPDATE org_invites SET used_at=clock_timestamp(), used_by_device=$2
        WHERE invite_id=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`, [invite.invite_id, device])
      if (!used.rowCount) throw expired()
    }
    const bound = await c.query(`UPDATE project_browser_enrollments SET device_id=$2, invite_id=$3
      WHERE token_hash=$1 AND expires_at > clock_timestamp()`, [sha256(token), device, invite?.invite_id ?? null])
    if (!bound.rowCount) throw expired()
    await audit(c, { origin: 'project', actor: row.member, action: 'device.register', resource: 'device:' + device,
      reason: invite ? 'browser registration with invite ' + invite.invite_id : 'browser registration pending administrator approval' })
  })
}

export async function consumeEnrollment(db: Db, token: string, members: Members) {
  return tx(db, async c => {
    const current = await lockedEnrollment(c, token, members)
    if (!current) return null
    const { row, user } = current
    if (!row.deviceId) return null
    if (!user) throw forbidden()
    // Keep both the active membership and this device's decision stable through session issuance.
    const device = (await c.query('SELECT state FROM devices WHERE device_id=$1 AND org_user_id=$2 FOR UPDATE',
      [row.deviceId, row.member])).rows[0]
    if (device?.state === 'pending') return null
    if (device?.state !== 'approved') throw forbidden()
    const consumed = await c.query('DELETE FROM project_browser_enrollments WHERE token_hash=$1 AND expires_at > clock_timestamp()',
      [sha256(token)])
    if (!consumed.rowCount) throw expired()
    const session = secret('wbs')
    await c.query(`INSERT INTO web_sessions(session_hash, org_user_id, expires_at, enrollment_attempt, enrollment_device_id)
      VALUES ($1,$2,clock_timestamp() + interval '12 hours',$3,$4)`, [sha256(session), row.member, row.mcpAttempt, row.deviceId])
    await audit(c, { origin: 'project', actor: row.member, action: 'web.session_start', resource: 'user:' + row.member, instance_id: row.deviceId })
    return { session, returnTo: row.returnTo, mcpAttempt: row.mcpAttempt }
  })
}
