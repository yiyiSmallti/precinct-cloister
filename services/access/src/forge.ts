// Gitea for members who join with an invite (API 1.15.0): their account is made after the join commits (a job,
// retried until it succeeds, so a Gitea outage never fails a join), and each approved device gets its own access
// token (POST /v1/access/forge-credential), named after the device and deleted once the device is revoked.
import { audit } from './audit.ts'
import { seal, unseal } from './crypto.ts'
import { type Db, type Queryable, tx } from './db.ts'
import { deleteGiteaToken, GiteaAuthError, mintGiteaToken, provisionGiteaAccount, resetGiteaPassword } from './gitea-admin.ts'
import { HttpError } from './http-error.ts'

export interface ForgeConfig {
  /** Gitea API origin access calls (may be internal). */
  apiUrl: string
  /** Gitea web origin handed to devices for git over HTTPS. */
  publicUrl: string
  adminToken: string
  emailDomain: string
  /** Make accounts for members who join with an invite (CLOISTER_WECOM_AUTO_PROVISION=true). */
  autoProvision: boolean
}

const MAX_BACKOFF_S = 3600
export const forgeTokenName = (deviceId: string) => `alcove-${deviceId}`

/** In the join transaction: the member needs an account unless one is mapped already. */
export async function queueProvision(c: Queryable, orgUserId: string) {
  await c.query(`INSERT INTO forge_provision_jobs(org_user_id) SELECT $1
    WHERE NOT EXISTS (SELECT 1 FROM forge_member_mappings WHERE lower(org_user_id) = lower($1))
    ON CONFLICT (org_user_id) DO UPDATE SET next_attempt_at = now()`, [orgUserId])
}

/**
 * Works off due provision jobs (or the one of `only`, due or not). Each job is held with a row lock while Gitea is
 * called, so two replicas never make two accounts for one member. Returns how many accounts were made.
 */
export async function runProvisionJobs(db: Db, cfg: ForgeConfig, kek: Buffer, only?: string, log?: (e: unknown) => void): Promise<number> {
  let made = 0
  for (let i = 0; i < 20; i++) {
    const done = await tx(db, async c => {
      const job = (await c.query(`SELECT j.org_user_id, j.attempts, u.display_name, u.left_at FROM forge_provision_jobs j
        LEFT JOIN users u USING (org_user_id)
        WHERE ${only ? 'j.org_user_id = $1' : 'j.next_attempt_at <= now()'} ORDER BY j.next_attempt_at LIMIT 1
        FOR UPDATE OF j SKIP LOCKED`, only ? [only] : [])).rows[0]
      if (!job) return 'none'
      const mapped = (await c.query('SELECT 1 FROM forge_member_mappings WHERE lower(org_user_id) = lower($1)', [job.org_user_id])).rowCount
      if (mapped || job.display_name == null || job.left_at) {
        await c.query('DELETE FROM forge_provision_jobs WHERE org_user_id = $1', [job.org_user_id])
        return 'skipped'
      }
      try {
        const user = await provisionGiteaAccount(cfg, { wecomUserId: job.org_user_id, name: job.display_name })
        await c.query('INSERT INTO forge_member_mappings(forge_uid, org_user_id, gitea_login, password_enc) VALUES ($1, $2, $3, $4)',
          [user.uid, job.org_user_id, user.login, seal(kek, Buffer.from(user.password))])
        await c.query('DELETE FROM forge_provision_jobs WHERE org_user_id = $1', [job.org_user_id])
        await audit(c, { origin: 'access', actor: 'access', action: 'forge.provision', resource: `user:${job.org_user_id}`, reason: `gitea:${user.uid}/${user.login}` })
        return 'made'
      } catch (e) {
        log?.(e)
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

/** Deletes the Gitea tokens of devices that are no longer in use (revoked, rejected, or the member left). */
export async function revokeForgeTokens(db: Db, cfg: ForgeConfig, kek: Buffer, log?: (e: unknown) => void) {
  const rows = (await db.query(`SELECT t.device_id, t.gitea_login, t.token_name, m.password_enc FROM forge_device_tokens t
    LEFT JOIN devices d USING (device_id) LEFT JOIN forge_member_mappings m ON lower(m.org_user_id) = lower(t.org_user_id)
    WHERE d.device_id IS NULL OR d.state IN ('revoked', 'rejected') LIMIT 100`)).rows
  for (const r of rows) {
    try {
      if (r.password_enc) await deleteGiteaToken(cfg.apiUrl, r.gitea_login, unseal(kek, r.password_enc).toString(), r.token_name)
      await db.query('DELETE FROM forge_device_tokens WHERE device_id = $1', [r.device_id])
      await audit(db, { origin: 'access', actor: 'access', action: 'forge.token_revoke', resource: `device:${r.device_id}`, reason: `gitea:${r.gitea_login}` })
    } catch (e) { log?.(e) }
  }
}

/** A Gitea access token for this device's member, replacing the one this device had. */
export async function forgeCredential(db: Db, cfg: ForgeConfig, kek: Buffer, user: string, device: string, log?: (e: unknown) => void) {
  let m = (await db.query('SELECT org_user_id, gitea_login, password_enc FROM forge_member_mappings WHERE lower(org_user_id) = lower($1)', [user])).rows[0]
  if (!m && (await db.query('SELECT 1 FROM forge_provision_jobs WHERE org_user_id = $1', [user])).rowCount) {
    // Still waiting for its account: try now rather than at the next round.
    await runProvisionJobs(db, cfg, kek, user, log)
    m = (await db.query('SELECT org_user_id, gitea_login, password_enc FROM forge_member_mappings WHERE lower(org_user_id) = lower($1)', [user])).rows[0]
  }
  if (!m) throw new HttpError(409, 'forge_not_ready', 'your Gitea account is not ready yet; try again in a minute')
  const login: string = m.gitea_login
  const name = forgeTokenName(device)
  const resetPassword = async () => {
    const pw = await resetGiteaPassword(cfg, login)
    await db.query('UPDATE forge_member_mappings SET password_enc = $2 WHERE org_user_id = $1', [m.org_user_id, seal(kek, Buffer.from(pw))])
    return pw
  }
  let password = m.password_enc ? unseal(kek, m.password_enc).toString() : await resetPassword()
  let token: string
  try { token = await mintGiteaToken(cfg.apiUrl, login, password, name) } catch (e) {
    if (!(e instanceof GiteaAuthError)) throw new HttpError(502, 'forge_unavailable', `Gitea: ${(e as Error).message}`)
    // The password changed in Gitea since: Cloister made this account, so it sets a new one.
    password = await resetPassword()
    token = await mintGiteaToken(cfg.apiUrl, login, password, name)
  }
  await db.query(`INSERT INTO forge_device_tokens(device_id, org_user_id, gitea_login, token_name) VALUES ($1, $2, $3, $4)
    ON CONFLICT (device_id) DO UPDATE SET gitea_login = EXCLUDED.gitea_login, token_name = EXCLUDED.token_name, created_at = now()`, [device, m.org_user_id, login, name])
  await audit(db, { origin: 'access', actor: user, action: 'forge.credential', resource: `device:${device}`, reason: `gitea:${login}; token ${name}` })
  return { base_url: cfg.publicUrl, login, token }
}
