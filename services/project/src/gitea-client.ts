import { createHash, createHmac, createPublicKey } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Db } from '@precinct/cloister-access/db'
import { Problem } from './access.ts'

export interface GiteaConfig {
  url: string
  publicUrl: string
  browserUrl?: string
  bot: string
  readonlyPat: string
  key: Buffer
  businessKey: KeyObject
  orgId: string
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
    browserUrl: env.GITEA_PUBLIC_URL?.replace(/\/$/, ''),
    bot: value('GITEA_BOT'),
    readonlyPat: value('GITEA_READONLY_PAT'),
    key: Buffer.from(value('GITEA_TOKEN_KEY'), 'base64'),
    businessKey: createPublicKey(value('CLOISTER_BIZ_PUBLIC_KEY')),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    logins: JSON.parse(env.GITEA_USER_MAP ?? '{}')
  }
}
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
    if (config.key.length !== 32 || config.businessKey.asymmetricKeyType !== 'ed25519' ||
        !/^[A-Za-z0-9_.~-]{20,512}$/.test(config.readonlyPat))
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
  async authorized() {
    return this
  }
  async verifyIdentity() {
    const me = await this.request('/user')
    if (me?.login?.toLowerCase() !== this.config.bot.toLowerCase() ||
        me?.is_admin !== false || !Number.isSafeInteger(me?.id) || me.id === 1)
      throw new Problem(503, 'Gitea read credential must belong to the configured non-admin bot')
  }
  async response(path: string, init: RequestInit = {}) {
    if ((init.method && init.method !== 'GET') || init.body != null)
      throw humanGiteaAction()
    if (!path.startsWith('/') || path.startsWith('//'))
      throw new Problem(400, 'invalid Gitea API path')
    return fetch(this.config.url + '/api/v1' + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { authorization: 'token ' + this.config.readonlyPat, accept: 'application/json' }
    })
  }
  async request(path: string, init: RequestInit = {}) {
    const res = await this.response(path, init)
    if (!res.ok)
      throw new Problem(502, 'Gitea GET ' + path.split('?')[0] + ' returned ' + res.status)
    return res.status === 204 ? null : await res.text().then((s) => (s ? JSON.parse(s) : null))
  }
  async uploadPack(repo: string, discovery: boolean, body?: Buffer<ArrayBuffer>, encoding?: string) {
    const path = discovery ? '/info/refs?service=git-upload-pack' : '/git-upload-pack'
    const auth = Buffer.from(this.config.bot + ':' + this.config.readonlyPat).toString('base64')
    return fetch(this.config.url + '/' + repo + '.git' + path, {
      method: discovery ? 'GET' : 'POST',
      headers: {
        authorization: 'Basic ' + auth,
        ...(encoding ? { 'content-encoding': encoding } : {}),
        ...(discovery ? {} : { 'content-type': 'application/x-git-upload-pack-request' })
      },
      body: discovery ? undefined : body,
      redirect: 'error',
      signal: AbortSignal.timeout(120000)
    })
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
export function humanGiteaAction() {
  return new Problem(403, 'This Gitea action requires a human account in the Gitea web interface')
}

export async function ciContexts(client: GiteaClient, repo: string, base = 'main') {
  const branch = await client.request('/repos/' + repo + '/branches/' + encodeURIComponent(base))
  // Branch protection settings require repository administration. Effective
  // status contexts are also available in the read-only branch response.
  if (branch.protected !== true || branch.enable_status_check !== true || !Array.isArray(branch.status_check_contexts))
    return []
  return branch.status_check_contexts.filter((s: unknown): s is string => typeof s === 'string' && !!s.trim())
}
