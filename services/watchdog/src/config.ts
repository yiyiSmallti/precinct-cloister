// Watchdog configuration, from environment variables.
export interface Config {
  databaseUrl: string
  /** Shared bearer for Cloister services (orchestrator internal API, bot host internal API). */
  serviceToken: string
  orchestratorUrl: string
  bothostUrl: string
  /** How often running tasks are looked at. */
  tickMs: number
  /** This many progress events in a row with the same tool call (or the same summary) count as spinning. */
  repeatN: number
  /** A running task that is not waiting for anyone and reported nothing for this long counts as stalled. */
  stallS: number
  /** A member bot's ticket whose running assignment has not reported for this long counts as silent. */
  ticketSilentS: number
  /** This many worker turns ended in a row without a new report count as going nowhere. */
  ticketTurnsN: number
  /** A device runs the bot within reach while its event-stream presence is younger than this (bothost's window). */
  presenceWindowS: number
  /** Health probes: how often, and how many failures in a row turn a target down. */
  healthMs: number
  healthFails: number
  /** name → health URL. Bot host and orchestrator are always probed; access, sync and Gatehouse when configured. */
  targets: Record<string, string>
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`missing required environment variable ${name}`)
  return v
}
const base = (u: string) => u.replace(/\/$/, '')

export function loadConfig(env = process.env): Config {
  const orchestratorUrl = base(need(env, 'CLOISTER_ORCHESTRATOR_URL')), bothostUrl = base(need(env, 'CLOISTER_BOTHOST_URL'))
  const targets: Record<string, string> = { bothost: `${bothostUrl}/v1/health`, orchestrator: `${orchestratorUrl}/internal/v1/health` }
  if (env.CLOISTER_ACCESS_URL) targets.access = `${base(env.CLOISTER_ACCESS_URL)}/v1/health`
  if (env.CLOISTER_SYNC_URL) targets.sync = `${base(env.CLOISTER_SYNC_URL)}/v1/health`
  if (env.GATEHOUSE_HEALTH_URL) targets.gatehouse = env.GATEHOUSE_HEALTH_URL
  return {
    databaseUrl: need(env, 'DATABASE_URL'),
    serviceToken: need(env, 'CLOISTER_SERVICE_TOKEN'),
    orchestratorUrl, bothostUrl,
    tickMs: Number(env.WATCHDOG_TICK_MS ?? 15000),
    repeatN: Math.max(2, Number(env.WATCHDOG_REPEAT_N ?? 5)),
    stallS: Number(env.WATCHDOG_STALL_S ?? 900),
    ticketSilentS: Number(env.WATCHDOG_TICKET_SILENT_S ?? 1800),
    ticketTurnsN: Math.max(2, Number(env.WATCHDOG_TICKET_TURNS_N ?? 8)),
    presenceWindowS: Number(env.CLOISTER_PRESENCE_WINDOW_S ?? 60),
    healthMs: Number(env.WATCHDOG_HEALTH_MS ?? 30000),
    healthFails: Math.max(1, Number(env.WATCHDOG_HEALTH_FAILS ?? 3)),
    targets
  }
}
