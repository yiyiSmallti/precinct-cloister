// Bot host configuration, from environment variables.
import { readFileSync } from 'node:fs'

export interface Config {
  port: number
  host: string
  databaseUrl: string
  orgId: string
  /** PEM of the Ed25519 key that verifies org_token: the public key, or the access service's private key. */
  tokenKeyPem: string
  /** PEM of the orchestrator's business-token public key (biz:task.launch callers); unset disables them. */
  bizPublicKeyPem?: string
  /** Shared bearer for Cloister services (orchestrator internal API, sync on behalf of a user). */
  serviceToken: string
  orchestratorUrl: string
  syncUrl: string
  /** dsh version pinned into every TaskSpec. */
  dshVersion: string
  /** Lifetime of each business token a task asks for (TaskSpec tokens.business_tokens[].ttl_s). */
  businessTokenTtlS: number
  /** A device counts as online while its event-stream presence is younger than this (access refreshes it on each ping). */
  presenceWindowS: number
  /** Port of the daily-tools host endpoint the cloud daily runners connect to (through the orchestrator). Internal only. */
  dailyHostPort: number
  /** An attached engine is asked to exit (engine.idle) after this long without traffic and with nothing pending. */
  dailyIdleS: number
  /** How often the host looks for due schedules. */
  scheduleTickMs: number
  /** A reminder fired later than this after its time says when it was due. */
  scheduleLateS: number
  /**
   * Local tasks (task.local): `online` declares the capability to engines that start while one of the user's devices
   * is online, so their tickets run on the device once the user confirms; `off` keeps every ticket in the cloud runner.
   */
  localTasks: 'online' | 'off'
  /** A local task request nobody answered by then counts as declined (expired). */
  localTaskAnswerS: number
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`missing required environment variable ${name}`)
  return v
}
const pem = (env: NodeJS.ProcessEnv, name: string) => env[`${name}_FILE`] ? readFileSync(env[`${name}_FILE`]!, 'utf8') : env[name]

export function loadConfig(env = process.env): Config {
  const tokenKeyPem = pem(env, 'CLOISTER_SIGNING_PUBLIC_KEY') ?? pem(env, 'CLOISTER_SIGNING_KEY')
  if (!tokenKeyPem) throw new Error('missing CLOISTER_SIGNING_PUBLIC_KEY[_FILE] (or CLOISTER_SIGNING_KEY[_FILE])')
  return {
    port: Number(env.PORT ?? 8083),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: need(env, 'DATABASE_URL'),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    tokenKeyPem,
    bizPublicKeyPem: pem(env, 'CLOISTER_BIZ_PUBLIC_KEY'),
    serviceToken: need(env, 'CLOISTER_SERVICE_TOKEN'),
    orchestratorUrl: need(env, 'CLOISTER_ORCHESTRATOR_URL').replace(/\/$/, ''),
    syncUrl: need(env, 'CLOISTER_SYNC_URL').replace(/\/$/, ''),
    dshVersion: env.DSH_VERSION ?? '0.2.1',
    businessTokenTtlS: Math.min(Number(env.CLOISTER_BIZ_TOKEN_TTL_S ?? 3600), 3600),
    presenceWindowS: Number(env.CLOISTER_PRESENCE_WINDOW_S ?? 60),
    dailyHostPort: Number(env.CLOISTER_DAILY_HOST_PORT ?? 8084),
    dailyIdleS: Number(env.CLOISTER_DAILY_IDLE_S ?? 300),
    scheduleTickMs: Number(env.CLOISTER_SCHEDULE_TICK_MS ?? 1000),
    scheduleLateS: Number(env.CLOISTER_SCHEDULE_LATE_S ?? 60),
    localTasks: env.CLOISTER_LOCAL_TASKS === 'off' ? 'off' : 'online',
    localTaskAnswerS: Number(env.CLOISTER_LOCAL_TASK_ANSWER_S ?? 300)
  }
}
