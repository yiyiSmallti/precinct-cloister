import { readFileSync } from 'node:fs'

export function loadConfig(env = process.env) {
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
  const forgeLogin = provider === 'gitea' ? {
    publicUrl: forgeUrl(forgeSetting('URL')),
    apiUrl: forgeUrl(env.CLOISTER_WEB_GITEA_API_URL || forgeSetting('URL')),
    clientId: forgeSetting('CLIENT_ID'), clientSecret: forgeSetting('CLIENT_SECRET'),
    members: JSON.parse(forgeSetting('MEMBERS')) as Record<string, string>
  } : undefined
  if (forgeLogin && (!forgeLogin.members || Array.isArray(forgeLogin.members) || typeof forgeLogin.members !== 'object' ||
      Object.entries(forgeLogin.members).some(([id, user]) => !/^[1-9]\d*$/.test(id) || typeof user !== 'string' || !user.trim())))
    throw new Error('invalid CLOISTER_WEB_GITEA_MEMBERS')
  function mcpUrl(raw: string) {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('CLOISTER_MCP_PUBLIC_URL must be https')
    if (url.username || url.password || url.search || url.hash) throw new Error('invalid CLOISTER_MCP_PUBLIC_URL')
    return url.href.replace(/\/$/, '')
  }
  const tokenKeyPem = pem('CLOISTER_SIGNING_PUBLIC_KEY') ?? pem('CLOISTER_SIGNING_KEY')
  if (!tokenKeyPem) throw new Error('missing org_token verification key')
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
    webBoardUrl: env.CLOISTER_WEB_BOARD_URL ? new URL(env.CLOISTER_WEB_BOARD_URL).origin : undefined,
    receiverArchive: env.CLOISTER_RECEIVER_ARCHIVE,
    // The remote MCP the board's 接入 Agent page tells members' agents to add. Unset, the page says it is not offered.
    mcpUrl: env.CLOISTER_MCP_PUBLIC_URL ? mcpUrl(env.CLOISTER_MCP_PUBLIC_URL) : undefined,
    cloudDispatchEnabled: env.CLOISTER_DISPATCH_CLOUD_ENABLED !== 'false',
    forgeLogin,
    accessPublicUrl: (env.CLOISTER_ACCESS_PUBLIC_URL ?? env.CLOISTER_WEB_BOARD_URL ?? '').replace(/\/$/, '')
  }
}
export type Config = ReturnType<typeof loadConfig>
