// Gitea for members (API 1.15.0, 1.16.0). A member's Gitea account is either one Cloister made for them or one they
// already had and bound through Gitea OAuth (forge-bind.ts). Cloister makes accounts after an invite join (a job
// retried until it succeeds, so a Gitea outage never fails a join); a member who joined before, or without an invite,
// and has neither chooses on their device between binding the account they have and asking for one. It never takes over an existing account by its name and never resets a password:
// when Gitea already has an account by the member's name, it stops and the member chooses between binding that
// account (if it is theirs) and a new one with a suffixed name.
// Each approved device gets its credential from POST /v1/access/forge-credential: for an account Cloister made, an
// access token of its own (named after the device, deleted once the device is revoked); for a bound account, a
// short-lived OAuth access token minted from the refresh token Cloister keeps (dropped when the member leaves).
import type pg from 'pg'
import { audit } from './audit.ts'
import { seal, unseal } from './crypto.ts'
import { type Db, type Queryable, tx } from './db.ts'
import type { EventHub } from './events.ts'
import { deleteGiteaToken, GiteaAuthError, GiteaNameTaken, GiteaWriteDenied, mintGiteaToken, provisionGiteaAccount } from './gitea-admin.ts'
import { giteaSelf, GiteaGrantError, refreshGiteaTokens, type ForgeOAuthConfig } from './gitea-oauth.ts'
import { HttpError } from './http-error.ts'

export interface ForgeConfig {
  /** Gitea API origin access calls (may be internal). */
  apiUrl: string
  /** Gitea web origin handed to devices for git over HTTPS, and where browsers go to authorize. */
  publicUrl: string
  adminToken: string
  emailDomain: string
  /** Make accounts for members (CLOISTER_WECOM_AUTO_PROVISION=true). */
  autoProvision: boolean
  /** The Gitea OAuth app members bind an account they already have through (1.16.0); unset, they cannot. */
  oauth?: ForgeOAuthConfig
  /** Give project members write permission on the project's repositories (forge-grants.ts); off by default. */
  grantProjectWrite?: boolean
}

/** What the Gitea functions work with; `log` hears the Gitea failures that are retried later. */
export interface Forge {
  db: Db
  cfg: ForgeConfig
  kek: Buffer
  events: Pick<EventHub, 'publishMany'>
  log?: (e: unknown) => void
}

const MAX_BACKOFF_S = 3600
export const forgeTokenName = (deviceId: string) => `alcove-${deviceId}`

/** Why a member has to bind their Gitea account (409 forge_binding_required, `reason`). */
export type BindReason = 'name_taken' | 'unbound' | 'expired' | 'password_changed' | 'no_secret'
const BIND_TEXT: Record<BindReason, string> = {
  name_taken: 'Gitea already has an account by your name: bind it if it is yours, or ask for a new account',
  unbound: 'you have no Gitea account bound yet: bind the one you have',
  expired: 'your Gitea authorization has ended: bind your account again',
  password_changed: "your Gitea account's password was changed in Gitea, and Cloister does not reset it: bind your account",
  no_secret: 'Cloister holds no credential for your Gitea account: bind your account'
}
export function bindingRequired(cfg: ForgeConfig, reason: BindReason, canCreate = false) {
  return new HttpError(409, 'forge_binding_required', BIND_TEXT[reason], { reason, can_bind: !!cfg.oauth, can_create: canCreate && cfg.autoProvision })
}

/** In the join transaction: the member needs an account unless one is mapped already. */
export async function queueProvision(c: Queryable, orgUserId: string) {
  await c.query(`INSERT INTO forge_provision_jobs(org_user_id) SELECT $1
    WHERE NOT EXISTS (SELECT 1 FROM forge_member_mappings WHERE lower(org_user_id) = lower($1))
    ON CONFLICT (org_user_id) DO UPDATE SET next_attempt_at = now()`, [orgUserId])
}

/**
 * Works off due provision jobs (or the one of `only`, due or not). Each job is held with a row lock while Gitea is
 * called, so two replicas never make two accounts for one member. A job whose name Gitea already has stops there
 * (state name_taken) until the member asks for a suffixed account. Returns how many accounts were made.
 */
export async function runProvisionJobs(f: Forge, only?: string): Promise<number> {
  const { db, cfg, kek } = f
  let made = 0
  for (let i = 0; i < 20; i++) {
    const done = await tx(db, async c => {
      const job = (await c.query(`SELECT j.org_user_id, j.attempts, j.allow_suffix, u.display_name, u.left_at FROM forge_provision_jobs j
        LEFT JOIN users u USING (org_user_id)
        WHERE j.state IS NULL AND ${only ? 'j.org_user_id = $1' : 'j.next_attempt_at <= now()'} ORDER BY j.next_attempt_at LIMIT 1
        FOR UPDATE OF j SKIP LOCKED`, only ? [only] : [])).rows[0]
      if (!job) return 'none'
      const mapped = (await c.query('SELECT 1 FROM forge_member_mappings WHERE lower(org_user_id) = lower($1)', [job.org_user_id])).rowCount
      if (mapped || job.display_name == null || job.left_at) {
        await c.query('DELETE FROM forge_provision_jobs WHERE org_user_id = $1', [job.org_user_id])
        return 'skipped'
      }
      try {
        const user = await provisionGiteaAccount(cfg, { wecomUserId: job.org_user_id, name: job.display_name, suffix: job.allow_suffix === true })
        await c.query(`INSERT INTO forge_member_mappings(forge_uid, org_user_id, gitea_login, password_enc, kind) VALUES ($1, $2, $3, $4, 'provisioned')`,
          [user.uid, job.org_user_id, user.login, seal(kek, Buffer.from(user.password))])
        await c.query('DELETE FROM forge_provision_jobs WHERE org_user_id = $1', [job.org_user_id])
        await audit(c, { origin: 'access', actor: 'access', action: 'forge.provision', resource: `user:${job.org_user_id}`, reason: `gitea:${user.uid}/${user.login}` })
        await notifyForge(f, c, job.org_user_id)
        return 'made'
      } catch (e) {
        if (e instanceof GiteaNameTaken) {
          await c.query("UPDATE forge_provision_jobs SET state = 'name_taken', last_error = $2 WHERE org_user_id = $1", [job.org_user_id, e.message.slice(0, 500)])
          await audit(c, { origin: 'access', actor: 'access', action: 'forge.provision', resource: `user:${job.org_user_id}`, result: 'denied',
            reason: 'Gitea has an account by this name: the member binds it or asks for a new one' })
          await notifyForge(f, c, job.org_user_id)
          return 'taken'
        }
        f.log?.(e)
        const wait = Math.min(MAX_BACKOFF_S, 30 * 2 ** Math.min(job.attempts, 10))
        await c.query(`UPDATE forge_provision_jobs SET attempts = attempts + 1, next_attempt_at = now() + make_interval(secs => $2), last_error = $3
          WHERE org_user_id = $1`, [job.org_user_id, wait, String((e as Error)?.message ?? e).slice(0, 500)])
        return 'failed'
      }
    })
    if (done === 'made') made++
    if (done === 'none' || only) break
  }
  return made
}

/**
 * Tells the member's approved devices that their Gitea access changed (forge.updated, 1.16.0): an account was made
 * or bound, or the member has to choose. Devices ask for their credential again.
 */
export async function notifyForge(f: Pick<Forge, 'events'>, c: pg.PoolClient, orgUserId: string) {
  const devs = (await c.query("SELECT device_id FROM devices WHERE org_user_id = $1 AND state = 'approved' ORDER BY device_id", [orgUserId])).rows
  await f.events.publishMany(devs.map(d => ({ deviceId: d.device_id as string, ev: { type: 'forge.updated' } })), c)
}

/** Deletes the Gitea tokens of devices that are no longer in use (revoked, rejected, or the member left). */
export async function revokeForgeTokens(f: Forge) {
  const { db, cfg, kek } = f
  const rows = (await db.query(`SELECT t.device_id, t.gitea_login, t.token_name, m.password_enc FROM forge_device_tokens t
    LEFT JOIN devices d USING (device_id) LEFT JOIN forge_member_mappings m ON lower(m.org_user_id) = lower(t.org_user_id)
    WHERE d.device_id IS NULL OR d.state IN ('revoked', 'rejected') LIMIT 100`)).rows
  for (const r of rows) {
    try {
      let left = ''
      try {
        if (r.password_enc) await deleteGiteaToken(cfg.apiUrl, r.gitea_login, unseal(kek, r.password_enc).toString(), r.token_name)
      } catch (e) {
        // The member changed the account's password in Gitea since: only they can delete the token now (in Gitea's
        // settings, Applications). Trying again would never succeed, so the audit says so once.
        if (e instanceof GiteaWriteDenied) left = `; ${e.message}, so token ${r.token_name} is left for a site administrator to delete in Gitea`
        else if (e instanceof GiteaAuthError) left = `; Gitea refused the password Cloister holds, so token ${r.token_name} is left for the member to delete in Gitea`
        else throw e
      }
      await db.query('DELETE FROM forge_device_tokens WHERE device_id = $1', [r.device_id])
      await audit(db, { origin: 'access', actor: 'access', action: 'forge.token_revoke', resource: `device:${r.device_id}`,
        ...(left ? { result: 'denied' as const } : {}), reason: `gitea:${r.gitea_login}${left}` })
    } catch (e) { f.log?.(e) }
  }
}

/** The member leaves: a bound account's refresh token goes, so no device of theirs gets another OAuth token. */
export async function forgetForgeGrant(c: Queryable, orgUserId: string) {
  const r = await c.query(`UPDATE forge_member_mappings SET refresh_enc = NULL WHERE lower(org_user_id) = lower($1) AND refresh_enc IS NOT NULL
    RETURNING gitea_login`, [orgUserId])
  await c.query('DELETE FROM forge_bind_states WHERE org_user_id = $1', [orgUserId])
  if (r.rowCount) await audit(c, { origin: 'access', actor: 'access', action: 'forge.token_revoke', resource: `user:${orgUserId}`, reason: `gitea:${r.rows[0].gitea_login}; OAuth refresh token dropped` })
}

/**
 * 403 forge_write_denied (1.16.0): Gitea's site policy forbids the account to write, so it can get no token and push
 * nothing. Only a site administrator can change that; the message says what to ask them for.
 */
export const writeDenied = (login: string, uid: string, e: Error) => new HttpError(403, 'forge_write_denied',
  `Gitea does not let account ${login} (uid ${uid}) write, so it cannot push: ${e.message}. Ask a site administrator to allow ` +
  `it (on a Gitea with a human-write list, add uid ${uid} to XJR_HUMAN_WRITE_UIDS in app.ini and restart Gitea)`)

const mappingOf = async (q: Queryable, user: string) => (await q.query(`SELECT forge_uid, org_user_id, gitea_login, password_enc, kind
  FROM forge_member_mappings WHERE lower(org_user_id) = lower($1)`, [user])).rows[0]
const jobOf = async (q: Queryable, user: string) => (await q.query('SELECT state FROM forge_provision_jobs WHERE org_user_id = $1', [user])).rows[0]

/** Credentials for this device's member: a device token for an account Cloister made, an OAuth token for a bound one. */
export async function forgeCredential(f: Forge, user: string, device: string) {
  const { db, cfg, kek } = f
  let m = await mappingOf(db, user)
  if (!m) {
    // Still waiting for its account: try now rather than at the next round.
    if ((await jobOf(db, user))?.state === null) await runProvisionJobs(f, user)
    m = await mappingOf(db, user)
    if (!m) {
      const job = await jobOf(db, user)
      if (job?.state === 'name_taken') throw bindingRequired(cfg, 'name_taken', true)
      if (job) throw new HttpError(409, 'forge_not_ready', 'your Gitea account is not ready yet; try again in a minute')
      // Nothing queued: a member who joined before Cloister made accounts, or not with an invite. Their name may be
      // an account they have under another name in Gitea, so they say which (forge-binding or forge-account).
      throw bindingRequired(cfg, 'unbound', true)
    }
  }
  if (m.kind === 'oauth') return oauthCredential(f, user, device)
  if (!m.password_enc) throw bindingRequired(cfg, 'no_secret')
  const login: string = m.gitea_login
  const name = forgeTokenName(device)
  let token: string
  try { token = await mintGiteaToken(cfg.apiUrl, login, unseal(kek, m.password_enc).toString(), name) } catch (e) {
    // The password changed in Gitea since: the member did that, and only they may say what it is now.
    if (e instanceof GiteaAuthError) throw bindingRequired(cfg, 'password_changed')
    if (e instanceof GiteaWriteDenied) {
      await audit(db, { origin: 'access', actor: user, action: 'forge.credential', resource: `device:${device}`, result: 'denied', reason: `gitea:${login}; ${e.message}` })
      throw writeDenied(login, m.forge_uid, e)
    }
    throw new HttpError(502, 'forge_unavailable', `Gitea: ${(e as Error).message}`)
  }
  await db.query(`INSERT INTO forge_device_tokens(device_id, org_user_id, gitea_login, token_name) VALUES ($1, $2, $3, $4)
    ON CONFLICT (device_id) DO UPDATE SET gitea_login = EXCLUDED.gitea_login, token_name = EXCLUDED.token_name, created_at = now()`, [device, m.org_user_id, login, name])
  await audit(db, { origin: 'access', actor: user, action: 'forge.credential', resource: `device:${device}`, reason: `gitea:${login}; token ${name}` })
  return { base_url: cfg.publicUrl, login, token, kind: 'provisioned' }
}

/**
 * A fresh OAuth access token for a bound account, from the refresh token Cloister keeps (and replaces with the one
 * Gitea hands back). The mapping row stays locked meanwhile: Gitea may take each refresh token only once.
 */
async function oauthCredential({ db, cfg, kek }: Forge, user: string, device: string) {
  const out = await tx(db, async c => {
    const m = (await c.query('SELECT forge_uid, org_user_id, gitea_login, refresh_enc FROM forge_member_mappings WHERE lower(org_user_id) = lower($1) FOR UPDATE', [user])).rows[0]
    if (!m?.refresh_enc || !cfg.oauth) return { expired: true as const }
    let t: Awaited<ReturnType<typeof refreshGiteaTokens>>
    let me: Awaited<ReturnType<typeof giteaSelf>>
    try {
      t = await refreshGiteaTokens(cfg, cfg.oauth, unseal(kek, m.refresh_enc).toString())
      me = await giteaSelf(cfg.apiUrl, t.access)
    } catch (e) {
      if (!(e instanceof GiteaGrantError)) throw new HttpError(502, 'forge_unavailable', `Gitea: ${(e as Error).message}`)
      await c.query('UPDATE forge_member_mappings SET refresh_enc = NULL WHERE forge_uid = $1', [m.forge_uid])
      await audit(c, { origin: 'access', actor: user, action: 'forge.credential', resource: `device:${device}`, result: 'denied', reason: `gitea:${m.gitea_login}; ${(e as Error).message}` })
      return { expired: true as const }
    }
    if (String(me.id) !== m.forge_uid) throw new HttpError(502, 'forge_unavailable', 'Gitea answered for another account')
    // Gitea logins can be renamed; the uid is what was bound.
    await c.query('UPDATE forge_member_mappings SET refresh_enc = $2, gitea_login = $3 WHERE forge_uid = $1', [m.forge_uid, seal(kek, Buffer.from(t.refresh)), me.login])
    await audit(c, { origin: 'access', actor: user, action: 'forge.credential', resource: `device:${device}`, reason: `gitea:${me.login}; OAuth token until ${t.expiresAt.toISOString()}` })
    return { base_url: cfg.publicUrl, login: me.login, token: t.access, expires_at: t.expiresAt.toISOString(), kind: 'oauth' }
  })
  if ('expired' in out) throw bindingRequired(cfg, 'expired')
  return out
}

/**
 * The member has no Gitea account of their own (POST /v1/access/forge-account, 1.16.0): Cloister makes one, with a
 * suffixed name when Gitea already has one by theirs. Only for a member without a mapping, where Cloister makes accounts.
 */
export async function requestForgeAccount(f: Forge, user: string) {
  const { db, cfg } = f
  if (!cfg.autoProvision) throw new HttpError(403, 'forbidden', 'Cloister does not make Gitea accounts in this organization; bind the account you have')
  if (await mappingOf(db, user)) throw new HttpError(409, 'conflict', 'you already have a Gitea account bound')
  await db.query(`INSERT INTO forge_provision_jobs(org_user_id, allow_suffix) VALUES ($1, true)
    ON CONFLICT (org_user_id) DO UPDATE SET allow_suffix = true, state = NULL, next_attempt_at = now()`, [user])
  await audit(db, { origin: 'access', actor: user, action: 'forge.account_request', resource: `user:${user}` })
  await runProvisionJobs(f, user)
}
