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
    orchestratorUrl: required('CLOISTER_ORCHESTRATOR_URL').replace(/\/$/, '')
  }
}
export type Config = ReturnType<typeof loadConfig>
