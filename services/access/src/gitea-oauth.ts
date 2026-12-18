// Gitea OAuth for members who bind a Gitea account they already have (API 1.16.0): the code exchange at the end of
// the browser round trip, the refresh that gives a device a short-lived access token, and who a token is.
// Git over HTTPS takes an OAuth access token as the basic-auth password, as it takes a personal access token.

export interface ForgeOAuthConfig {
  clientId: string
  clientSecret: string
  /** Registered with the app; Gitea sends the browser back here with the code. */
  redirectUri: string
}

/** What a bound account's tokens may do: push and pull, and say who they are (as a device's own token, gitea-admin.ts). */
export const FORGE_OAUTH_SCOPE = 'write:repository read:user'

/** The code or refresh token is no good any more (used, expired, or the member revoked the app in Gitea). */
export class GiteaGrantError extends Error {}

export interface GiteaTokens { access: string; refresh: string; expiresAt: Date }

async function tokens(apiUrl: string, oauth: ForgeOAuthConfig, form: Record<string, string>): Promise<GiteaTokens> {
  const res = await fetch(`${apiUrl}/login/oauth/access_token`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { accept: 'application/json' },
    body: new URLSearchParams({ client_id: oauth.clientId, client_secret: oauth.clientSecret, ...form })
  })
  const text = await res.text().catch(() => '')
  // Gitea answers a bad grant 400 (invalid_grant) or 401 (unauthorized_client).
  if (res.status === 400 || res.status === 401) throw new GiteaGrantError(`Gitea refused the ${form.grant_type} (${res.status}): ${text.slice(0, 200)}`)
  if (!res.ok) throw new Error(`Gitea token endpoint HTTP ${res.status}`)
  const body = JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number }
  if (!body.access_token || !body.refresh_token) throw new Error('Gitea token endpoint returned no tokens')
  const ttl = Number.isFinite(body.expires_in) && body.expires_in! > 0 ? body.expires_in! : 3600
  return { access: body.access_token, refresh: body.refresh_token, expiresAt: new Date(Date.now() + ttl * 1000) }
}

/** The tokens for the code Gitea sent the browser back with (PKCE: the verifier of the challenge sent out). */
export const exchangeGiteaCode = (cfg: { apiUrl: string }, oauth: ForgeOAuthConfig, code: string, verifier: string) =>
  tokens(cfg.apiUrl, oauth, { grant_type: 'authorization_code', code, redirect_uri: oauth.redirectUri, code_verifier: verifier })

/** A new access token, and the refresh token to keep instead of this one. */
export const refreshGiteaTokens = (cfg: { apiUrl: string }, oauth: ForgeOAuthConfig, refresh: string) =>
  tokens(cfg.apiUrl, oauth, { grant_type: 'refresh_token', refresh_token: refresh })

export interface GiteaSelf { id: number; login: string; is_admin?: boolean; active?: boolean; prohibit_login?: boolean }

/** The account an access token is for. */
export async function giteaSelf(apiUrl: string, access: string): Promise<GiteaSelf> {
  const res = await fetch(`${apiUrl}/api/v1/user`, { headers: { authorization: `Bearer ${access}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(12000) })
  if (res.status === 401) throw new GiteaGrantError('Gitea refused the access token')
  if (!res.ok) throw new Error(`Gitea identity HTTP ${res.status}`)
  const me = await res.json() as GiteaSelf
  if (!Number.isSafeInteger(me.id) || me.id <= 0 || typeof me.login !== 'string' || !me.login) throw new Error('Gitea identity without an id or login')
  return me
}
