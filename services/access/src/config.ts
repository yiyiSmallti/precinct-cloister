// Access service configuration, from environment variables.
import { readFileSync } from 'node:fs'
import type { ForgeConfig } from './forge.ts'

export interface Config {
  port: number
  host: string
  /** Public base URL of this service, used to build the WeCom callback URL. */
  publicUrl: string
  databaseUrl: string
  orgId: string
  /** Ed25519 private key (PKCS#8 PEM) that signs org_token. */
  signingKeyPem: string
  /** 32-byte key-encryption key (base64) for workspace keys at rest. */
  kek: Buffer
  /** Bearer token for /v1/admin/* until console login lands. */
  adminToken: string
  /** The self-built app for WeCom sign-in; unset when the organization has none (members join with invite codes). */
  wecom?: {
    corpId: string
    agentId: string
    secret: string
    apiBase: string
    openBase: string
    loginBase: string
  }
  /** Where services/project serves the web board (origin, no path); unset turns web sign-in off. */
  webBoardUrl?: string
  /** When true, unbound active WeCom members in this corp receive a short-lived provision ticket for the board. */
  wecomAutoProvision?: boolean
  /** Organization member IDs explicitly allowed to manage directory invitations. */
  directoryAdmins?: readonly string[]
  /** Allowed client redirect targets after the WeCom round trip. */
  clientRedirectAllow: RegExp
  /** Initial edition policy rules (JSON file), loaded when no edition layer exists. */
  editionPolicyFile?: string
  /** Bearer secret gatehouse-cloister presents on /v1/gateway/*; unset disables those routes (503). */
  gatewaySecret?: string
  /** Org gateway base URL handed to devices with a gateway_token. */
  gatewayUrl?: string
  /** Orchestrator business-token public key: resolves the gateway.token of a member's cloud daily runner. */
  bizPublicKeyPem?: string
  /** How long a member claim (POST /v1/access/member-claim) holds, in seconds; default 12 h. */
  memberClaimTtlS?: number
  /** Gitea administration (API 1.15.0): accounts for invited members and per-device tokens; unset turns both off. */
  forge?: ForgeConfig
}

function need(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`missing required environment variable ${name}`)
  return v
}

/** CLOISTER_MEMBER_CLAIM_TTL_S: a whole number of seconds from 60 to 7 days; unset is 12 h. */
function claimTtl(v: string | undefined): number {
  if (!v) return 12 * 3600
  const n = Number(v)
  if (!Number.isInteger(n) || n < 60 || n > 7 * 86400) throw new Error('CLOISTER_MEMBER_CLAIM_TTL_S must be whole seconds from 60 to 604800')
  return n
}

function origin(raw: string, name: string): string {
  const u = new URL(raw)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error(`invalid ${name}`)
  return u.href.replace(/\/$/, '')
}

/** GITEA_ADMIN_TOKEN(_FILE) plus a Gitea API origin turn on Gitea administration in access; an OAuth app, binding. */
function forgeConfig(env: NodeJS.ProcessEnv, publicUrl: string, boardUrl?: string): ForgeConfig | undefined {
  const token = (env.GITEA_ADMIN_TOKEN_FILE ? readFileSync(env.GITEA_ADMIN_TOKEN_FILE, 'utf8') : env.GITEA_ADMIN_TOKEN)?.trim()
  const api = env.CLOISTER_GITEA_ADMIN_URL || env.CLOISTER_WEB_GITEA_API_URL || env.GITEA_URL
  if (!token || !api) return undefined
  const apiUrl = origin(api, 'CLOISTER_GITEA_ADMIN_URL')
  // Members bind an account they already have through a Gitea OAuth app: by default the board's sign-in app, whose
  // registered callback (the board's) passes this flow on to access, so the app needs no second redirect URI.
  const setting = (name: string) => (env[name + '_FILE'] ? readFileSync(env[name + '_FILE']!, 'utf8') : env[name])?.trim() || undefined
  const clientId = setting('CLOISTER_GITEA_OAUTH_CLIENT_ID') ?? setting('CLOISTER_WEB_GITEA_CLIENT_ID')
  const clientSecret = setting('CLOISTER_GITEA_OAUTH_CLIENT_SECRET') ?? setting('CLOISTER_WEB_GITEA_CLIENT_SECRET')
  const redirectUri = env.CLOISTER_GITEA_OAUTH_REDIRECT_URL || `${new URL(boardUrl ?? publicUrl).origin}/v1/project/web/gitea/callback`
  return {
    apiUrl,
    publicUrl: origin(env.CLOISTER_GITEA_PUBLIC_URL || env.CLOISTER_WEB_GITEA_URL || env.GITEA_PUBLIC_URL || apiUrl, 'CLOISTER_GITEA_PUBLIC_URL'),
    adminToken: token,
    emailDomain: (env.GITEA_PROVISION_EMAIL_DOMAIN || new URL(boardUrl ?? publicUrl).hostname).trim(),
    autoProvision: env.CLOISTER_WECOM_AUTO_PROVISION === 'true',
    grantProjectWrite: env.CLOISTER_GITEA_GRANT_PROJECT_WRITE === 'true',
    ...clientId && clientSecret ? { oauth: { clientId, clientSecret, redirectUri: new URL(redirectUri).toString() } } : {}
  }
}

export function loadConfig(env = process.env): Config {
  const kek = Buffer.from(need('CLOISTER_KEK'), 'base64')
  if (kek.length !== 32) throw new Error('CLOISTER_KEK must be 32 bytes, base64')
  const keyPem = env.CLOISTER_SIGNING_KEY_FILE ? readFileSync(env.CLOISTER_SIGNING_KEY_FILE, 'utf8') : need('CLOISTER_SIGNING_KEY')
  const port = Number(env.PORT ?? 8080)
  const publicUrl = env.CLOISTER_PUBLIC_URL ?? `http://127.0.0.1:${port}`
  return {
    port,
    host: env.HOST ?? '0.0.0.0',
    publicUrl,
    databaseUrl: need('DATABASE_URL'),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    signingKeyPem: keyPem,
    kek,
    adminToken: need('CLOISTER_ADMIN_TOKEN'),
    // WeCom sign-in needs a self-built app whose callback domain WeCom trusts; without one, invite codes only.
    wecom: env.WECOM_CORP_ID ? {
      corpId: need('WECOM_CORP_ID'),
      agentId: need('WECOM_AGENT_ID'),
      secret: need('WECOM_SECRET'),
      apiBase: env.WECOM_API_BASE ?? 'https://qyapi.weixin.qq.com',
      openBase: env.WECOM_OPEN_BASE ?? 'https://open.weixin.qq.com',
      loginBase: env.WECOM_LOGIN_BASE ?? 'https://login.work.weixin.qq.com'
    } : undefined,
    webBoardUrl: env.CLOISTER_WEB_BOARD_URL ? new URL(env.CLOISTER_WEB_BOARD_URL).origin : undefined,
    wecomAutoProvision: env.CLOISTER_WECOM_AUTO_PROVISION === 'true',
    directoryAdmins: (env.CLOISTER_MCP_DIRECTORY_ADMINS ?? '').split(',').map(id => id.trim()).filter(Boolean),
    // Alcove listens on loopback or registers a custom scheme; nothing else may receive a WeCom code.
    clientRedirectAllow: new RegExp(env.CLOISTER_CLIENT_REDIRECT_ALLOW ?? '^(http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?/|alcove://)'),
    editionPolicyFile: env.CLOISTER_EDITION_POLICY_FILE,
    gatewaySecret: env.CLOISTER_GATEWAY_SECRET || undefined,
    gatewayUrl: env.CLOISTER_GATEWAY_URL || undefined,
    bizPublicKeyPem: env.CLOISTER_BIZ_PUBLIC_KEY_FILE ? readFileSync(env.CLOISTER_BIZ_PUBLIC_KEY_FILE, 'utf8') : env.CLOISTER_BIZ_PUBLIC_KEY || undefined,
    memberClaimTtlS: claimTtl(env.CLOISTER_MEMBER_CLAIM_TTL_S),
    forge: forgeConfig(env, publicUrl, env.CLOISTER_WEB_BOARD_URL)
  }
}
