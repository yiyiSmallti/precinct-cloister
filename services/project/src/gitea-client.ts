import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  randomBytes
} from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Db } from '@precinct/cloister-access/db'
import { tx } from '@precinct/cloister-access/db'
import { Problem } from './access.ts'

export interface GiteaConfig {
  url: string
  publicUrl: string
  hookUrl: string
  bot: string
  clientId: string
  clientSecret: string
  key: Buffer
  businessKey: KeyObject
  orgId: string
  admin: string
  logins: Record<string, string>
}
export function giteaConfigFromEnv(env = process.env): GiteaConfig | undefined {
  if (!env.GITEA_URL) return undefined
  function value(name: string) {
    const s = env[name + '_FILE'] ? readFileSync(env[name + '_FILE']!, 'utf8').trim() : env[name]
    if (!s) throw Error('missing ' + name)
    return s
  }
  const publicUrl = value('CLOISTER_PROJECT_PUBLIC_URL').replace(/\/$/, '')
  return {
    url: value('GITEA_URL').replace(/\/$/, ''),
    publicUrl,
    hookUrl: env.GITEA_WEBHOOK_URL ?? publicUrl + '/v1/project/gitea/webhook',
    bot: value('GITEA_BOT'),
    admin: value('GITEA_ADMIN_USER'),
    clientId: value('GITEA_CLIENT_ID'),
    clientSecret: value('GITEA_CLIENT_SECRET'),
    key: Buffer.from(value('GITEA_TOKEN_KEY'), 'base64'),
    businessKey: createPublicKey(value('CLOISTER_BIZ_PUBLIC_KEY')),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    logins: JSON.parse(env.GITEA_USER_MAP ?? '{}')
  }
}
export type Grant = { refresh_token: string; access_token: string; expires_in: number }
export function slug(v: unknown) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v) || v.endsWith('.git'))
    throw new Problem(400, 'invalid repository path')
  return v
}
export function digest(s: string | Buffer) {
  return createHash('sha256').update(s).digest('hex')
}
export class GiteaClient {
  db: Db
  config: GiteaConfig
  constructor(db: Db, config: GiteaConfig) {
    this.db = db
    this.config = config
    if (config.key.length !== 32 || config.businessKey.asymmetricKeyType !== 'ed25519')
      throw Error('invalid Gitea integration key')
  }
  login(user: string) {
    return slug(Object.hasOwn(this.config.logins, user) ? this.config.logins[user] : user)
  }
  hookKey(id: number) {
    return createHmac('sha256', this.config.key)
      .update('webhook/' + id)
      .digest('hex')
  }
  seal(data: object) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.config.key, iv)
    cipher.setAAD(Buffer.from('cloister.gitea.oauth:' + this.config.url))
    const bytes = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64')
  }
  unseal(value: string) {
    const b = Buffer.from(value, 'base64'),
      cipher = createDecipheriv('aes-256-gcm', this.config.key, b.subarray(0, 12))
    cipher.setAAD(Buffer.from('cloister.gitea.oauth:' + this.config.url))
    cipher.setAuthTag(b.subarray(12, 28))
    return JSON.parse(Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString())
  }
  async exchange(fields: Record<string, string>): Promise<Grant> {
    const res = await fetch(this.config.url + '/login/oauth/access_token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      body: new URLSearchParams({
        ...fields,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret
      })
    })
    if (!res.ok) throw new Problem(502, 'Gitea OAuth exchange failed (' + res.status + ')')
    return (await res.json()) as Grant
  }
  private envelope(grant: Grant) {
    if (!grant.refresh_token || !grant.access_token || !(grant.expires_in > 0))
      throw new Problem(502, 'incomplete Gitea grant')
    return this.seal({ ...grant, expires: Date.now() + 1000 * Math.min(3600, grant.expires_in) })
  }
  async installGrant(grant: Grant) {
    const me = await this.request('/user', {}, grant.access_token)
    if (me.login.toLowerCase() !== this.config.bot.toLowerCase())
      throw new Problem(403, 'authorize the configured Gitea bot account')
    await this.db.query(
      'INSERT INTO gitea_oauth(singleton,ciphertext) VALUES (true,$1) ON CONFLICT(singleton) DO UPDATE SET ciphertext=excluded.ciphertext',
      [this.envelope(grant)]
    )
  }
  private access?: string
  async authorized() {
    const scoped = new GiteaClient(this.db, this.config)
    scoped.access = await this.token()
    return scoped
  }
  async token() {
    if (this.access) return this.access
    // Serialize rotation across replicas. Commit fresh credentials before making any repository calls.
    return tx(this.db, async (q) => {
      const row = (await q.query('SELECT ciphertext FROM gitea_oauth WHERE singleton FOR UPDATE')).rows[0]
      if (!row) throw new Problem(503, 'Gitea bot authorization required')
      const stored = this.unseal(row.ciphertext)
      if (stored.expires > Date.now() + 30000) return stored.access_token as string
      const fresh = await this.exchange({ grant_type: 'refresh_token', refresh_token: stored.refresh_token })
      await q.query('UPDATE gitea_oauth SET ciphertext=$1', [this.envelope(fresh)])
      return fresh.access_token
    })
  }
  async response(path: string, init: RequestInit = {}, token?: string) {
    return fetch(this.config.url + '/api/v1' + path, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Bearer ' + (token ?? (await this.token())), 'content-type': 'application/json' }
    })
  }
  async request(path: string, init: RequestInit = {}, token?: string) {
    const res = await this.response(path, init, token)
    if (!res.ok)
      throw new Problem(
        502,
        'Gitea ' + (init.method ?? 'GET') + ' ' + path.split('?')[0] + ' returned ' + res.status
      )
    return res.status === 204 ? null : await res.text().then((s) => (s ? JSON.parse(s) : null))
  }
  async pages(path: string) {
    const rows: any[] = []
    for (let page = 1; ; page++) {
      const res = await this.response(path + (path.includes('?') ? '&' : '?') + 'limit=50&page=' + page)
      if (!res.ok) throw new Problem(502, 'Gitea listing failed (' + res.status + ')')
      const part = (await res.json()) as any[]
      rows.push(...part)
      if (!part.length || !res.headers.get('link')?.includes('rel="next"')) return rows
    }
  }
}
export const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) })
export async function protection(client: GiteaClient, repo: string) {
  const path = '/repos/' + repo
  const branch = await client.request(path + '/branches/main')
  // Gitea exposes the effective matching rule name on the branch (including wildcard rules).
  const ruleName = branch.effective_branch_protection_name || 'main'
  const res = await client.response(path + '/branch_protections/' + encodeURIComponent(ruleName))
  if (res.status === 404 || !branch.protected) throw new Problem(409, 'main requires branch protection')
  if (!res.ok) throw new Problem(502, 'cannot read main protection')
  const rule = (await res.json()) as any,
    missing = []
  if (rule.enable_push || rule.enable_force_push || rule.unprotected_file_patterns?.trim())
    missing.push('PR-only main (disable direct and force push and file exceptions)')
  if (!rule.block_admin_merge_override) missing.push('block administrator merge override')
  if (!(rule.required_approvals >= 1)) missing.push('at least one required approval')
  if (!rule.enable_status_check || !rule.status_check_contexts?.some((s: string) => s.trim()))
    missing.push('required CI status check names')
  if (missing.length) throw new Problem(409, missing.join(', '))
  return rule.status_check_contexts as string[]
}
