// Gitea administration through the admin API: creating a member's account, and the per-device access tokens Alcove
// uses for git (API 1.15.0); Cloister never resets a member's Gitea password. Shared by access (invite joins, forge
// credentials) and project (WeCom web sign-in).
import { randomBytes } from 'node:crypto'
import { sha256 } from './crypto.ts'

export interface GiteaProvisionConfig {
  apiUrl: string
  adminToken: string
  emailDomain: string
}

export interface ProvisionedGiteaUser {
  uid: string
  login: string
  /** The random password the account was created with; keep it sealed or drop it. */
  password: string
}

/** What a device's token may do: push and pull the member's repositories, and read who they are. */
export const FORGE_TOKEN_SCOPES = ['write:repository', 'read:user']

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

export const newGiteaPassword = () => randomBytes(24).toString('base64url') + 'Aa1!'

function admin(cfg: Pick<GiteaProvisionConfig, 'adminToken'>) {
  return { authorization: `token ${cfg.adminToken}`, 'content-type': 'application/json', accept: 'application/json' }
}
const basic = (login: string, password: string) => ({
  authorization: 'Basic ' + Buffer.from(`${login}:${password}`).toString('base64'), 'content-type': 'application/json', accept: 'application/json'
})

async function createOne(cfg: GiteaProvisionConfig, username: string, fullName: string, email: string): Promise<{ status: number; user?: ProvisionedGiteaUser; text?: string }> {
  const password = newGiteaPassword()
  const res = await fetch(`${cfg.apiUrl}/api/v1/admin/users`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
    headers: admin(cfg),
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
    return { status: 201, user: { uid: String(body.id), login: body.login || username, password } }
  }
  return { status: res.status, text: await res.text().catch(() => '') }
}

/** Gitea already has an account by this name or e-mail address, and no suffixed name was allowed. */
export class GiteaNameTaken extends Error {}

/**
 * Creates a brand-new Gitea account for a member.
 * Never adopts a pre-existing Gitea account on username/email collision: with `suffix` (the default) it retries once
 * with a deterministic suffix, without it the collision is a GiteaNameTaken (the account may be the member's own).
 */
export async function provisionGiteaAccount(
  cfg: GiteaProvisionConfig,
  input: { wecomUserId: string; name: string; email?: string; suffix?: boolean }
): Promise<ProvisionedGiteaUser> {
  const baseUsername = normalizeGiteaUsername(input.wecomUserId)
  const primaryEmail = input.email && VALID_EMAIL.test(input.email) ? input.email : `${baseUsername}@${cfg.emailDomain}`
  const first = await createOne(cfg, baseUsername, input.name, primaryEmail)
  if (first.user) return first.user
  if (first.status === 422 && input.suffix === false) throw new GiteaNameTaken(`Gitea has an account named ${baseUsername} (or with its e-mail address): ${first.text ?? ''}`)
  if (first.status === 422) {
    const altUsername = suffixedUsername(baseUsername, input.wecomUserId)
    const altEmail = `${altUsername}@${cfg.emailDomain}`
    const second = await createOne(cfg, altUsername, input.name, altEmail)
    if (second.user) return second.user
    throw new Error(`Gitea admin user creation failed (${second.status}): ${second.text ?? ''}`)
  }
  throw new Error(`Gitea admin user creation failed (${first.status}): ${first.text ?? ''}`)
}

export class GiteaAuthError extends Error {}

/**
 * Gitea took the member's credentials but forbids this account to write (403): a site policy, such as the
 * XJR_HUMAN_WRITE_UIDS list of a customized Gitea ("Site policy: read-only identity"), that only a site
 * administrator can change. Asking again does not help until they do.
 */
export class GiteaWriteDenied extends Error {}
const denied = async (res: Response, login: string, what: string) =>
  new GiteaWriteDenied(`Gitea forbids ${login} to ${what} (403): ${(await res.text().catch(() => '')).slice(0, 200)}`)

/** Deletes the member's token of this name; a token already gone is fine. */
export async function deleteGiteaToken(apiUrl: string, login: string, password: string, name: string) {
  const res = await fetch(`${apiUrl}/api/v1/users/${encodeURIComponent(login)}/tokens/${encodeURIComponent(name)}`, {
    method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(12000), headers: basic(login, password)
  })
  if (res.status === 401) throw new GiteaAuthError('Gitea refused the member password')
  if (res.status === 403) throw await denied(res, login, 'delete its access token')
  if (!res.ok && res.status !== 404) throw new Error(`Gitea token deletion failed (${res.status})`)
}

/** A fresh access token for the member (Gitea mints tokens only for basic auth as the user), replacing one of the same name. */
export async function mintGiteaToken(apiUrl: string, login: string, password: string, name: string): Promise<string> {
  await deleteGiteaToken(apiUrl, login, password, name)
  const res = await fetch(`${apiUrl}/api/v1/users/${encodeURIComponent(login)}/tokens`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000), headers: basic(login, password),
    body: JSON.stringify({ name, scopes: FORGE_TOKEN_SCOPES })
  })
  if (res.status === 401) throw new GiteaAuthError('Gitea refused the member password')
  if (res.status === 403) throw await denied(res, login, 'create an access token')
  if (res.status !== 201) throw new Error(`Gitea token creation failed (${res.status}): ${await res.text().catch(() => '')}`)
  const body = await res.json() as { sha1?: string }
  if (typeof body.sha1 !== 'string' || !body.sha1) throw new Error('Gitea token creation returned no token')
  return body.sha1
}

// ---------- repository collaborators (CLOISTER_GITEA_GRANT_PROJECT_WRITE, forge-grants.ts) ----------
// By the admin token, which needs write:repository for these besides write:admin for making accounts.

const repoPath = (apiUrl: string, repo: string, login: string) => {
  const [owner, name] = repo.split('/')
  return `${apiUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators/${encodeURIComponent(login)}`
}
const collaborators = async (cfg: GiteaProvisionConfig, method: string, repo: string, login: string, body?: unknown) => {
  const res = await fetch(repoPath(cfg.apiUrl, repo, login), { method, redirect: 'error', signal: AbortSignal.timeout(12000), headers: admin(cfg),
    ...(body ? { body: JSON.stringify(body) } : {}) })
  if (res.status === 401 || res.status === 403)
    throw new Error(`Gitea refused the admin token for ${method} ${repo} collaborator ${login} (${res.status}); it needs the write:repository scope`)
  return res
}

/** Whether the account already has access to the repository as a collaborator (a person may have added it). */
export async function isGiteaCollaborator(cfg: GiteaProvisionConfig, repo: string, login: string) {
  const res = await collaborators(cfg, 'GET', repo, login)
  if (res.status === 204) return true
  if (res.status === 404) return false
  throw new Error(`Gitea collaborator check failed (${res.status})`)
}

/** Makes the account a collaborator with write permission. */
export async function addGiteaCollaborator(cfg: GiteaProvisionConfig, repo: string, login: string) {
  const res = await collaborators(cfg, 'PUT', repo, login, { permission: 'write' })
  if (res.status !== 204) throw new Error(`Gitea collaborator ${login} on ${repo} failed (${res.status}): ${await res.text().catch(() => '')}`)
}

/** Takes the account off the repository's collaborators; one already gone is fine. */
export async function removeGiteaCollaborator(cfg: GiteaProvisionConfig, repo: string, login: string) {
  const res = await collaborators(cfg, 'DELETE', repo, login)
  if (res.status !== 204 && res.status !== 404) throw new Error(`removing Gitea collaborator ${login} from ${repo} failed (${res.status})`)
}
