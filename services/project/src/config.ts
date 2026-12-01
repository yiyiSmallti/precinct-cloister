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
    accessPublicUrl: (env.CLOISTER_ACCESS_PUBLIC_URL ?? env.CLOISTER_WEB_BOARD_URL ?? '').replace(/\/$/, '')
  }
}
export type Config = ReturnType<typeof loadConfig>
