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
  /** Project service, for the org bot's project.read/issue.propose forwarding; unset disables them. */
  projectUrl?: string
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
  /**
   * A switch made elsewhere (another device, WeCom) away from an online device waits this long for that device to hand
   * over what its bot changed (bot.handover); after that it switches anyway and the device's late changes lose to the cloud.
   */
  handOverS: number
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
  /** Time zone of the policy's local-time windows (daily_bot.proactive_push_hours). */
  timezone: string
  /**
   * WeCom channel, over one of two transports; unset leaves the channel off. `app`: a self-built app, messages arrive
   * at its "接收消息" callback URL (needs a domain WeCom trusts). `aibot`: a smart bot (智能机器人) on its long
   * connection, which the bot host dials out (no inbound URL).
   */
  wecom?: ({
    mode: 'app'
    corpId: string; agentId: string; secret: string; apiBase: string
    /** Token and EncodingAESKey of the app's "接收消息" callback. */
    callbackToken: string; callbackAesKey: string
  } | {
    mode: 'aibot'
    /** BotID and the long connection's Secret, from the bot's API settings (连接方式：使用长连接). */
    botId: string; botSecret: string; wsUrl: string
  }) & {
    /** false sends confirm/reject/later as numbered text instead of a button card. */
    buttons: boolean
    /** A send that keeps failing is retried with exponential backoff (base, cap) and dropped after maxAttempts. */
    maxAttempts: number; retryBaseS: number; retryMaxS: number
    /** This many failed sends in a row pause the adapter for breakerOpenS. */
    breakerThreshold: number; breakerOpenS: number
    /** Direct messages from one member above this many a minute are dropped. */
    inboundPerMin: number
    /** A push waiting for the push hours is looked at again after this long. */
    heldRecheckS: number
    /** A message still on its way to WeCom after this long is taken to be the work of a sender that stopped, and queued again. */
    sendTimeoutS: number
    /** Messages of one group chat above this many a minute are not passed to the org bot. */
    groupPerMin: number
    /** The app's name in group chats; a message with @<name> is marked as addressed to the org bot. */
    botName?: string
    /** When true, never send proactive pushes to WeCom (only reply to inbound user messages). */
    silentProactive: boolean
  }
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`missing required environment variable ${name}`)
  return v
}
const pem = (env: NodeJS.ProcessEnv, name: string) => env[`${name}_FILE`] ? readFileSync(env[`${name}_FILE`]!, 'utf8') : env[name]

/** Which WeCom transport the environment configures, if any. Both at once is a mistake, not a choice. */
function wecomTransport(env: NodeJS.ProcessEnv) {
  const app = !!(env.WECOM_CALLBACK_TOKEN && env.WECOM_CALLBACK_AES_KEY)
  const bot = !!(env.WECOM_BOT_ID || env.WECOM_BOT_SECRET)
  if (app && bot) throw new Error('set either WECOM_CALLBACK_TOKEN/WECOM_CALLBACK_AES_KEY (self-built app) or WECOM_BOT_ID/WECOM_BOT_SECRET (smart bot), not both')
  if (bot) return { mode: 'aibot' as const, botId: need(env, 'WECOM_BOT_ID'), botSecret: need(env, 'WECOM_BOT_SECRET'), wsUrl: env.WECOM_BOT_WS_URL ?? 'wss://openws.work.weixin.qq.com' }
  if (app) return {
    mode: 'app' as const, corpId: need(env, 'WECOM_CORP_ID'), agentId: need(env, 'WECOM_AGENT_ID'), secret: need(env, 'WECOM_SECRET'),
    apiBase: env.WECOM_API_BASE ?? 'https://qyapi.weixin.qq.com', callbackToken: env.WECOM_CALLBACK_TOKEN!, callbackAesKey: env.WECOM_CALLBACK_AES_KEY!
  }
  return undefined
}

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
    projectUrl: env.CLOISTER_PROJECT_URL?.replace(/\/$/, '') || undefined,
    dshVersion: env.DSH_VERSION ?? '0.2.1',
    businessTokenTtlS: Math.min(Number(env.CLOISTER_BIZ_TOKEN_TTL_S ?? 3600), 3600),
    presenceWindowS: Number(env.CLOISTER_PRESENCE_WINDOW_S ?? 60),
    dailyHostPort: Number(env.CLOISTER_DAILY_HOST_PORT ?? 8084),
    dailyIdleS: Number(env.CLOISTER_DAILY_IDLE_S ?? 300),
    handOverS: Number(env.CLOISTER_BOT_HANDOVER_S ?? 30),
    scheduleTickMs: Number(env.CLOISTER_SCHEDULE_TICK_MS ?? 1000),
    scheduleLateS: Number(env.CLOISTER_SCHEDULE_LATE_S ?? 60),
    localTasks: env.CLOISTER_LOCAL_TASKS === 'off' ? 'off' : 'online',
    localTaskAnswerS: Number(env.CLOISTER_LOCAL_TASK_ANSWER_S ?? 300),
    timezone: env.CLOISTER_TIMEZONE ?? 'Asia/Shanghai',
    wecom: wecomTransport(env) ? {
      ...wecomTransport(env)!,
      buttons: env.WECOM_BUTTONS !== 'off',
      maxAttempts: Number(env.WECOM_SEND_MAX_ATTEMPTS ?? 8), retryBaseS: Number(env.WECOM_RETRY_BASE_S ?? 2), retryMaxS: Number(env.WECOM_RETRY_MAX_S ?? 300),
      breakerThreshold: Number(env.WECOM_BREAKER_THRESHOLD ?? 5), breakerOpenS: Number(env.WECOM_BREAKER_OPEN_S ?? 30),
      inboundPerMin: Number(env.WECOM_INBOUND_PER_MIN ?? 30),
      heldRecheckS: Number(env.WECOM_HELD_RECHECK_S ?? 60),
      sendTimeoutS: Number(env.WECOM_SEND_TIMEOUT_S ?? 120),
      groupPerMin: Number(env.WECOM_GROUP_PER_MIN ?? 60),
      botName: env.WECOM_BOT_NAME || undefined,
      silentProactive: env.WECOM_SILENT_PROACTIVE === 'true'
    } : undefined
  }
}
