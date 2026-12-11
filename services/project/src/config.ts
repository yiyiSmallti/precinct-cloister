import { readFileSync } from 'node:fs'
import { optionalInstance } from '../../gitea-mcp/instance.mjs'
import { loadBoardMembers } from './board-members.ts'

export interface PreviewConfig {
  mode: 'cookie-switch' | 'subdomain'
  controllerUrl: string
  publicOrigin: string
  enterPath: string
  defaultAppPath: string
}

export function loadConfig(env = process.env) {
  const site = optionalInstance(env)
  function required(name: string) {
    const value = env[name]
    if (!value) throw new Error('missing ' + name)
    return value
  }
  function pem(name: string) {
    return env[name + '_FILE'] ? readFileSync(env[name + '_FILE']!, 'utf8') : env[name]
  }
  const provider = env.CLOISTER_WEB_LOGIN_PROVIDER || 'wecom'
  if (!['wecom', 'gitea'].includes(provider)) throw new Error('unsupported board login provider')
  function forgeSetting(name: string) {
    const value = pem('CLOISTER_WEB_GITEA_' + name)?.trim()
    if (!value) throw new Error('missing CLOISTER_WEB_GITEA_' + name)
    return value
  }
  function forgeUrl(raw: string) {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error('invalid Gitea sign-in origin')
    return url.href.replace(/\/$/, '')
  }
  const boardUrl = env.CLOISTER_WEB_BOARD_URL ?? site?.publicOrigin
  const publicMcp = env.CLOISTER_MCP_PUBLIC_URL ?? (site && site.publicOrigin + '/cloister-mcp')
  const forgeAdminToken = pem('GITEA_ADMIN_TOKEN')?.trim() || undefined
  const forgeEmailDomain = (env.GITEA_PROVISION_EMAIL_DOMAIN || (boardUrl ? new URL(boardUrl).hostname : 'cloister.local')).trim()
  const forgeLogin = provider === 'gitea' ? {
    publicUrl: forgeUrl(pem('CLOISTER_WEB_GITEA_URL') || site?.gitea.webUrl || forgeSetting('URL')),
    apiUrl: forgeUrl(env.CLOISTER_WEB_GITEA_API_URL || site?.gitea.apiUrl || forgeSetting('URL')),
    clientId: forgeSetting('CLIENT_ID'), clientSecret: forgeSetting('CLIENT_SECRET'),
    members: loadBoardMembers(env, site),
    autoProvision: env.CLOISTER_WECOM_AUTO_PROVISION === 'true' && Boolean(forgeAdminToken)
      ? { adminToken: forgeAdminToken!, emailDomain: forgeEmailDomain }
      : undefined
  } : undefined
  const wecomBotEnabled = env.CLOISTER_WECOM_BOT_ENABLED === 'true'
  const wecomEnabled = env.CLOISTER_WECOM_ENABLED === 'true'
    ? true
    : env.CLOISTER_WECOM_ENABLED === 'false'
      ? false
      : Boolean(env.WECOM_CORP_ID) || wecomBotEnabled || !forgeLogin
  const wecomBotName = (env.WECOM_BOT_NAME || '连廊').trim()
  function mcpUrl(raw: string) {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('CLOISTER_MCP_PUBLIC_URL must be https')
    if (url.username || url.password || url.search || url.hash) throw new Error('invalid CLOISTER_MCP_PUBLIC_URL')
    return url.href.replace(/\/$/, '')
  }
  const tokenKeyPem = pem('CLOISTER_SIGNING_PUBLIC_KEY') ?? pem('CLOISTER_SIGNING_KEY')
  if (!tokenKeyPem) throw new Error('missing org_token verification key')
  const previewController = env.CLOISTER_PREVIEW_CONTROLLER_URL ?? site?.preview?.controllerUrl
  const previewMode = (env.CLOISTER_PREVIEW_MODE ?? site?.preview?.mode ?? 'cookie-switch') as 'cookie-switch' | 'subdomain'
  if (!['cookie-switch', 'subdomain'].includes(previewMode)) throw new Error('unsupported CLOISTER_PREVIEW_MODE')
  const preview: PreviewConfig | undefined = previewController ? {
    mode: previewMode,
    controllerUrl: previewController.replace(/\/$/, ''),
    publicOrigin: new URL(env.CLOISTER_PREVIEW_PUBLIC_ORIGIN ?? site?.preview?.publicOrigin ?? boardUrl ?? previewController).origin,
    enterPath: env.CLOISTER_PREVIEW_ENTER_PATH ?? site?.preview?.enterPath ?? '/__preview/enter',
    defaultAppPath: env.CLOISTER_PREVIEW_DEFAULT_APP_PATH ?? site?.preview?.defaultAppPath ?? '/'
  } : undefined
  return {
    host: env.HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? 8085),
    databaseUrl: required('DATABASE_URL'),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    tokenKeyPem,
    serviceToken: required('CLOISTER_SERVICE_TOKEN'),
    bothostUrl: required('CLOISTER_BOTHOST_URL').replace(/\/$/, ''),
    syncUrl: required('CLOISTER_SYNC_URL').replace(/\/$/, ''),
    orchestratorUrl: required('CLOISTER_ORCHESTRATOR_URL').replace(/\/$/, ''),
    // The web board at /board: its public origin (the session cookie is marked Secure on https) and where its sign-in
    // starts (access). Without CLOISTER_WEB_BOARD_URL the board and its sessions are off.
    webBoardUrl: boardUrl ? new URL(boardUrl).origin : undefined,
    receiverArchive: env.CLOISTER_RECEIVER_ARCHIVE,
    receiverTrust: site?.receiver,
    // The remote MCP the board's 接入 Agent page tells members' agents to add. Unset, the page says it is not offered.
    mcpUrl: publicMcp ? mcpUrl(publicMcp) : undefined,
    cloudDispatchEnabled: env.CLOISTER_DISPATCH_CLOUD_ENABLED !== 'false',
    forgeLogin,
    wecomEnabled,
    wecomBotEnabled,
    wecomBotName,
    accessPublicUrl: (env.CLOISTER_ACCESS_PUBLIC_URL ?? boardUrl ?? '').replace(/\/$/, ''),
    // Where project reaches access server-side (the board's 邀请成员 page goes through it); defaults to the public URL.
    accessUrl: (env.CLOISTER_ACCESS_URL ?? site?.accessUrl ?? env.CLOISTER_ACCESS_PUBLIC_URL ?? boardUrl ?? '').replace(/\/$/, ''),
    // Members access lets manage directory invites besides org admins and directory.manage holders (as in access).
    directoryAdmins: (env.CLOISTER_MCP_DIRECTORY_ADMINS ?? '').split(',').map(id => id.trim()).filter(Boolean),
    preview
  }
}
export type Config = ReturnType<typeof loadConfig>
