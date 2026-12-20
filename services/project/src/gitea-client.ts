import { createHash, createHmac, createPublicKey } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { optionalInstance } from '../../gitea-mcp/instance.mjs'
import type { Db } from '@precinct/cloister-access/db'
import { Problem } from './access.ts'
import { loadBoardMembers } from './board-members.ts'

// Historical xjr service accounts for deployments without an instance profile.
export const legacyMachineUsers = new Set([2, 3, 4, 13, 20, 24])

export interface GiteaConfig {
  url: string
  publicUrl: string
  browserUrl?: string
  reviewAuthors?: ReadonlyMap<number, { member: string; login: string }>
  setupBots?: { ci?: { id: number; login: string }; reviewer?: { id: number; login: string } }
  /** First-line prefix of the review bot's reports (gitea-codex-review's markerPrefix); defaultReviewBotMarker if unset. */
  reviewBotMarker?: string
  botId?: number
  bot: string
  readonlyPat: string
  key: Buffer
  businessKey: KeyObject
  orgId: string
  logins: Record<string, string>
}
function projectReviewAuthors(env: NodeJS.ProcessEnv, site: ReturnType<typeof optionalInstance>,
  logins: Record<string, string>, bot: string, botId?: number) {
  const hasBoardMapping = Boolean(env.CLOISTER_WEB_GITEA_MEMBERS_FILE) ||
    env.CLOISTER_WEB_GITEA_MEMBERS !== undefined || site?.boardMembers !== undefined
  if (!site && !hasBoardMapping) return undefined

  const authors = new Map<number, { member: string; login: string }>()
  for (const human of site?.gitea.humans ?? []) authors.set(human.id, human)
  if (!hasBoardMapping) return authors

  // Board membership can identify a Project author without granting any MCP Git capability.
  const serviceIds = new Set<number>(site ? site.gitea.readerIds : legacyMachineUsers)
  const serviceLogins = new Set([bot.toLowerCase()])
  if (botId !== undefined) serviceIds.add(botId)
  if (site) {
    for (const account of [site.gitea.reviewer, site.gitea.ci, site.gitea.projectReader]) {
      if (!account) continue
      serviceIds.add(account.id)
      serviceLogins.add(account.login.toLowerCase())
    }
  }
  for (const [uid, member] of Object.entries(loadBoardMembers(env, site))) {
    const id = Number(uid)
    if (authors.has(id) || serviceIds.has(id)) continue
    const login = Object.hasOwn(logins, member) ? logins[member] : member
    if (typeof login !== 'string' || !login) throw Error('invalid GITEA_USER_MAP login')
    if (!serviceLogins.has(login.toLowerCase())) authors.set(id, { member, login })
  }
  return authors
}

export function giteaConfigFromEnv(env = process.env): GiteaConfig | undefined {
  const site = optionalInstance(env)
  const reader = site?.gitea.projectReader
  const useInstanceReader = reader && (env.GITEA_READONLY_PAT_FILE || env.GITEA_READONLY_PAT)
  if (!env.GITEA_URL_FILE && !(env.GITEA_URL ?? useInstanceReader)) return undefined
  function value(name: string, fallback?: string) {
    const s = env[name + '_FILE'] ? readFileSync(env[name + '_FILE']!, 'utf8').trim() : (env[name] || fallback)
    if (!s) throw Error('missing ' + name)
    return s
  }
  const publicUrl = value('CLOISTER_PROJECT_PUBLIC_URL', site?.publicOrigin).replace(/\/$/, '')
  const bot = value('GITEA_BOT', reader?.login)
  const botId = env.GITEA_BOT_UID === undefined ? reader?.id : Number(env.GITEA_BOT_UID)
  if ((site ? !reader : botId === 1) || (botId !== undefined && (!Number.isSafeInteger(botId) || botId <= 0)) ||
      (reader && (bot !== reader.login || botId !== reader.id)))
    throw Error('configure a matching Gitea project reader login and UID')
  const logins = JSON.parse(env.GITEA_USER_MAP ?? '{}')
  function collaborator(key: string) {
    const login = env[key + '_LOGIN'], id = Number(env[key + '_UID'])
    if (!login && !env[key + '_UID']) return undefined
    if (!login || !Number.isSafeInteger(id) || id <= 1) throw Error('invalid ' + key + ' identity')
    return { id, login: slug(login) }
  }
  return {
    url: value('GITEA_URL', site?.gitea.apiUrl).replace(/\/$/, ''),
    publicUrl,
    browserUrl: (env.GITEA_PUBLIC_URL || site?.gitea.webUrl)?.replace(/\/$/, ''),
    bot, botId,
    setupBots: { ci: site?.gitea.ci ?? collaborator('GITEA_REPO_CI'), reviewer: site?.gitea.reviewer ?? collaborator('GITEA_REPO_REVIEWER') },
    reviewBotMarker: reviewBotMarker(env.GITEA_REVIEW_BOT_MARKER),
    readonlyPat: value('GITEA_READONLY_PAT'),
    key: Buffer.from(value('GITEA_TOKEN_KEY'), 'base64'),
    businessKey: createPublicKey(value('CLOISTER_BIZ_PUBLIC_KEY')),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    reviewAuthors: projectReviewAuthors(env, site, logins, bot, botId),
    logins
  }
}
// The live review bot's marker. A report counts only if its first line starts with it, so a member's comment that
// quotes the bot never becomes rework input.
export const defaultReviewBotMarker = '<!-- workbench-review:rules'
function reviewBotMarker(v?: string) {
  const marker = v?.trim() || defaultReviewBotMarker
  if (!marker.startsWith('<!--') || marker.includes('-->') || /[\r\n]/.test(marker) || marker.length > 100)
    throw Error('invalid GITEA_REVIEW_BOT_MARKER')
  return marker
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
        me?.is_admin !== false || !Number.isSafeInteger(me?.id) || me.id <= 0 ||
        (me.id === 1 && this.config.botId !== 1) ||
        (this.config.botId !== undefined && me.id !== this.config.botId))
      throw new Problem(503, 'Gitea read credential must belong to the configured non-admin bot')
    return me.id as number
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
