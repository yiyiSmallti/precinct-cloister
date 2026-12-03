// Only the fixed MCP continuation and local board routes may receive the signed-in browser.
export function boardPath(value: unknown) {
  if (value === '/cloister-mcp/oauth/finish') return value
  return typeof value === 'string' && /^\/board(\/[\w-]+)*\/?(#[\w\-/]*)?$/.test(value) ? value : '/board/'
}

export function loginRefusalPath(returnTo: unknown, reason: string) {
  return returnTo === '/cloister-mcp/oauth/finish' ? '/cloister-mcp/oauth/denied' : '/board/?login_error=' + encodeURIComponent(reason)
}
