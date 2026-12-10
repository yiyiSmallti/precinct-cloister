import { createHash } from 'node:crypto'
import type { Db } from '@precinct/cloister-access/db'
import { secret, sha256 } from '@precinct/cloister-access/crypto'
import type { Config } from './config.ts'
import { loadEffectiveForgeMembers } from './gitea-provision.ts'

type Login = NonNullable<Config['forgeLogin']>
export const forgeCallback = '/v1/project/web/gitea/callback'

export async function startForgeLogin(db: Db, config: Login, board: string, nonce: string, returnTo: string, mcpAttempt: string | null = null) {
  const state = secret('gws')
  await db.query('DELETE FROM project_web_forge_logins WHERE expires_at<=now()')
  await db.query("INSERT INTO project_web_forge_logins(state_hash,nonce_hash,return_to,expires_at,mcp_attempt) VALUES($1,$2,$3,now()+interval '10 minutes',$4)",
    [sha256(state), sha256(nonce), returnTo, mcpAttempt])
  const to = new URL(config.publicUrl + '/login/oauth/authorize')
  to.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: board + forgeCallback, response_type: 'code', scope: 'read:user',
    state, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(nonce).digest('base64url')
  }).toString()
  return to
}

export async function finishForgeLogin(db: Db, config: Login, board: string, nonce: string, state: string, code: string, denied = false) {
  if ((!code && !denied) || !nonce || !state) return
  const row = (await db.query(
    'DELETE FROM project_web_forge_logins WHERE state_hash=$1 AND nonce_hash=$2 AND expires_at>now() RETURNING return_to,mcp_attempt',
    [sha256(state), sha256(nonce)]
  )).rows[0]
  if (!row) return
  if (denied) return { member: null, uid: null, returnTo: row.return_to, mcpAttempt: row.mcp_attempt }
  const response = await fetch(config.apiUrl + '/login/oauth/access_token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: config.clientId, client_secret: config.clientSecret,
      redirect_uri: board + forgeCallback, code, code_verifier: nonce
    })
  })
  if (!response.ok) throw new Error('Gitea sign-in exchange HTTP ' + response.status)
  const { access_token } = await response.json() as { access_token?: string }
  if (!access_token) throw new Error('Gitea sign-in returned no access token')
  const me = await fetch(config.apiUrl + '/api/v1/user', {
    headers: { authorization: 'Bearer ' + access_token }, redirect: 'error', signal: AbortSignal.timeout(10000)
  })
  if (!me.ok) throw new Error('Gitea sign-in identity HTTP ' + me.status)
  const user = await me.json() as { id: number; active?: boolean; prohibit_login?: boolean }
  // Gitea account names can be renamed and reassigned. Only an explicitly mapped immutable ID grants a Cloister identity.
  const id = String(user.id)
  const effectiveMembers = await loadEffectiveForgeMembers(db, config.members)
  const member = Number.isSafeInteger(user.id) && user.id > 0 && user.active !== false && !user.prohibit_login &&
    Object.hasOwn(effectiveMembers, id) ? effectiveMembers[id] : null
  return { member, uid: id, returnTo: row.return_to, mcpAttempt: row.mcp_attempt }
}
