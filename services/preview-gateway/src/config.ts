export interface PreviewGatewayConfig {
  host: string
  port: number
  mode: 'cookie-switch' | 'subdomain'
  projectUrl: string
  serviceToken: string
  defaultUpstream?: string
  runnerUrl?: string
  authHookUrl?: string
  idleTimeoutMs: number
  authCacheTtlMs: number
  clearCookies: string[]
  loginUrl: string
  injectBanner: boolean
  secureCookie: boolean
}

export function loadConfig(env = process.env): PreviewGatewayConfig {
  const required = (name: string) => {
    const v = env[name]?.trim()
    if (!v) throw new Error('missing ' + name)
    return v
  }
  const mode = (env.PREVIEW_MODE ?? 'cookie-switch').trim() as 'cookie-switch' | 'subdomain'
  if (mode !== 'cookie-switch' && mode !== 'subdomain') {
    throw new Error('PREVIEW_MODE must be cookie-switch or subdomain')
  }
  const clearCookies = (env.PREVIEW_CLEAR_COOKIES ?? 'JSESSIONID')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 18089),
    mode,
    projectUrl: required('CLOISTER_PROJECT_URL').replace(/\/$/, ''),
    serviceToken: required('CLOISTER_SERVICE_TOKEN'),
    defaultUpstream: env.PREVIEW_DEFAULT_UPSTREAM?.trim().replace(/\/$/, '') || undefined,
    runnerUrl: env.PREVIEW_RUNNER_URL?.trim().replace(/\/$/, '') || undefined,
    authHookUrl: env.PREVIEW_AUTH_HOOK_URL?.trim().replace(/\/$/, '') || undefined,
    idleTimeoutMs: Number(env.PREVIEW_IDLE_TIMEOUT_MS ?? 30 * 60 * 1000),
    authCacheTtlMs: Number(env.PREVIEW_AUTH_CACHE_TTL_MS ?? 2000),
    clearCookies,
    loginUrl: env.PREVIEW_LOGIN_URL ?? '/board/',
    injectBanner: env.PREVIEW_INJECT_BANNER !== 'false',
    secureCookie: env.PREVIEW_SECURE_COOKIE === 'true'
  }
}
