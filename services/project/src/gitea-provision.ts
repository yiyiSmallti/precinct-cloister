import { randomBytes } from 'node:crypto'
import { sha256 } from '@precinct/cloister-access/crypto'
import type { Queryable } from '@precinct/cloister-access/db'

export interface GiteaProvisionConfig {
  apiUrl: string
  adminToken: string
  emailDomain: string
}

export interface ProvisionedGiteaUser {
  uid: string
  login: string
}

const VALID_GITEA_USERNAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,37}[a-zA-Z0-9])?$/
const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function normalizeGiteaUsername(wecomUserId: string): string {
  const trimmed = wecomUserId.trim()
  if (VALID_GITEA_USERNAME.test(trimmed) && !trimmed.includes('..')) return trimmed
  const safe = trimmed.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '').slice(0, 24)
  const suffix = sha256(trimmed).slice(0, 6)
  return safe ? `wx_${safe}_${suffix}` : `wx_${suffix}`
}

function suffixedUsername(base: string, wecomUserId: string): string {
  const suffix = sha256(wecomUserId).slice(0, 6)
  const stem = base.slice(0, 32).replace(/[._-]+$/g, '') || 'wx'
  return `${stem}_${suffix}`
}

async function createOne(cfg: GiteaProvisionConfig, username: string, fullName: string, email: string): Promise<{ status: number; user?: ProvisionedGiteaUser; text?: string }> {
  const password = randomBytes(24).toString('base64url') + 'Aa1!'
  const res = await fetch(`${cfg.apiUrl}/api/v1/admin/users`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: {
      authorization: `token ${cfg.adminToken}`,
      'content-type': 'application/json',
      accept: 'application/json'
    },
    body: JSON.stringify({
      username,
      full_name: fullName || username,
      email,
      password,
      must_change_password: false,
      send_notify: false,
      visibility: 'private'
    })
  })
  if (res.status === 201) {
    const body = await res.json() as { id?: number; login?: string }
    if (!Number.isSafeInteger(body.id) || (body.id ?? 0) <= 0) throw new Error('Gitea admin user creation returned invalid id')
    return { status: 201, user: { uid: String(body.id), login: body.login || username } }
  }
  return { status: res.status, text: await res.text().catch(() => '') }
}

/**
 * Creates a brand-new Gitea account for an active WeCom member of this corporation.
 * Never adopts a pre-existing Gitea account on username/email collision; retries once with a deterministic suffix.
 */
export async function provisionGiteaAccount(
  cfg: GiteaProvisionConfig,
  input: { wecomUserId: string; name: string; email?: string }
): Promise<ProvisionedGiteaUser> {
  const baseUsername = normalizeGiteaUsername(input.wecomUserId)
  const primaryEmail = input.email && VALID_EMAIL.test(input.email) ? input.email : `${baseUsername}@${cfg.emailDomain}`
  const first = await createOne(cfg, baseUsername, input.name, primaryEmail)
  if (first.user) return first.user
  if (first.status === 422) {
    const altUsername = suffixedUsername(baseUsername, input.wecomUserId)
    const altEmail = `${altUsername}@${cfg.emailDomain}`
    const second = await createOne(cfg, altUsername, input.name, altEmail)
    if (second.user) return second.user
    throw new Error(`Gitea admin user creation failed (${second.status}): ${second.text ?? ''}`)
  }
  throw new Error(`Gitea admin user creation failed (${first.status}): ${first.text ?? ''}`)
}

/** Merges static web-members.json with dynamically provisioned WeCom->Gitea mappings. */
export async function loadEffectiveForgeMembers(q: Queryable, staticMembers: Record<string, string>): Promise<Record<string, string>> {
  const merged: Record<string, string> = { ...staticMembers }
  const seenMembers = new Set(Object.values(merged).map(m => m.toLowerCase()))
  const rows = (await q.query<{ forge_uid: string; org_user_id: string }>('SELECT forge_uid, org_user_id FROM forge_member_mappings')).rows
  for (const row of rows) {
    if (!Object.hasOwn(merged, row.forge_uid) && !seenMembers.has(row.org_user_id.toLowerCase())) {
      merged[row.forge_uid] = row.org_user_id
      seenMembers.add(row.org_user_id.toLowerCase())
    }
  }
  return merged
}
