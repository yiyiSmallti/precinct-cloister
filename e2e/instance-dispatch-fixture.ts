// The Gitea boundary is synthetic. Cloister handles both OAuth transactions, the board
// session, and every authorization decision against its own production routes and store.
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { Server } from 'node:http'
import { check, expect, http } from './dispatch-approval-fixture.ts'

export const publicOrigin = 'https://cloister.second-instance.test'
export const giteaWeb = 'https://forge.second-instance.test/scm'
export const resource = publicOrigin + '/cloister-mcp'
const oauthPath = '/cloister-mcp/oauth'
export const issuer = publicOrigin + oauthPath
export const humans = {
  owner: { member: 'second-owner', login: 'second-publisher', id: 7101 },
  assignee: { member: 'second-assignee', login: 'second-worker', id: 7102 },
  bystander: { member: 'second-bystander', login: 'second-reader', id: 7103 }
}
export const legacyAccount = { login: humans.assignee.login, id: 13 }
const opaque = () => randomBytes(32).toString('base64url')
const pkce = (value: string) => createHash('sha256').update(value).digest('base64url')
type Response = Awaited<ReturnType<typeof http>>

export async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + (server.address() as { port: number }).port
}

export function close(server: Server) {
  return new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

export async function startForge() {
  const clientId = opaque(), clientSecret = opaque()
  const callback = publicOrigin + '/v1/project/web/gitea/callback'
  const prefix = new URL(giteaWeb).pathname
  const codes = new Map<string, { account: { id: number; login: string }; challenge: string }>()
  const tokens = new Map<string, { id: number; login: string }>()
  const accounts = [...Object.values(humans), legacyAccount]
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, giteaWeb)
    const fail = () => res.writeHead(400).end()
    const json = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.method === 'GET' && url.pathname === prefix + '/login/oauth/authorize') {
      const q = url.searchParams
      const account = accounts.find(a => String(a.id) === req.headers['x-fixture-gitea-account'])
      const challenge = q.get('code_challenge')
      const state = q.get('state')
      if (!account || !state || !challenge || !/^[\w-]{43}$/.test(challenge) ||
          q.get('client_id') !== clientId || q.get('redirect_uri') !== callback ||
          q.get('response_type') !== 'code' || q.get('scope') !== 'read:user' ||
          q.get('code_challenge_method') !== 'S256') return fail()
      const code = opaque()
      codes.set(code, { account, challenge })
      const location = new URL(callback)
      location.search = new URLSearchParams({ code, state }).toString()
      return res.writeHead(302, { location: location.href }).end()
    }
    if (req.method === 'POST' && url.pathname === prefix + '/login/oauth/access_token') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
      const code = form.get('code') ?? ''
      const grant = codes.get(code)
      if (!grant || form.get('grant_type') !== 'authorization_code' || form.get('client_id') !== clientId ||
          form.get('client_secret') !== clientSecret || form.get('redirect_uri') !== callback ||
          pkce(form.get('code_verifier') ?? '') !== grant.challenge) return fail()
      codes.delete(code)
      const token = opaque()
      tokens.set(token, grant.account)
      return json({ access_token: token })
    }
    if (req.method === 'GET' && url.pathname === prefix + '/api/v1/user') {
      const token = req.headers.authorization?.slice('Bearer '.length) ?? ''
      const account = tokens.get(token)
      if (!account) return fail()
      tokens.delete(token)
      return json({ ...account, active: true, prohibit_login: false })
    }
    res.writeHead(404).end()
  })
  const local = await listen(server)
  return { local, apiUrl: local + prefix, clientId, clientSecret, close: () => close(server) }
}

export function publicFetch(project: string, mcp: string, forge: string, access: string): typeof fetch {
  const nativeFetch = globalThis.fetch
  return async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if ([project, mcp, forge, access].includes(url.origin)) return nativeFetch(request)
    let target: string
    if (url.origin === publicOrigin) {
      target = url.pathname.startsWith('/cloister-mcp') || url.pathname.startsWith('/.well-known/') ? mcp : project
    } else {
      check(url.origin === new URL(giteaWeb).origin && url.pathname.startsWith('/scm/'),
        'fixture refuses to route an unknown public destination')
      target = forge
    }
    const response = await nativeFetch(target + url.pathname + url.search, {
      method: request.method, headers: request.headers, body: request.body, duplex: 'half', redirect: 'manual', signal: request.signal
    } as RequestInit)
    check(request.redirect !== 'error' || response.status < 300 || response.status >= 400,
      'unexpected redirect from a mapped service')
    return response
  }
}

// Fetch uses the connection target as Host. Model the reverse proxy's Host header over raw loopback HTTP.
export function proxyHostStatus(local: string, path: string, origin: string) {
  const url = new URL(path, local)
  check(url.origin === local && url.hostname === '127.0.0.1', 'proxy request stays on loopback')
  return new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(url, { headers: { Host: new URL(origin).host }, signal: AbortSignal.timeout(6000) }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.on('error', reject).end()
  })
}

export function location(response: Response, base = publicOrigin) {
  const value = response.headers.get('location')
  check(value, 'expected a redirect')
  return new URL(value, base)
}

export function secureCookie(response: Response, name: string) {
  const cookie = response.headers.getSetCookie().findLast(line => line.startsWith(name + '='))
  check(cookie && /;\s*Secure(?:;|$)/i.test(cookie) && !/;\s*Domain=/i.test(cookie), 'expected a secure host-only cookie')
  const pair = cookie.split(';')[0]
  check(pair.length > name.length + 1, 'expected a live cookie')
  return pair
}

export function hidden(response: Response, field: string) {
  const result = response.text.match(new RegExp('name="' + field + '" value="([A-Za-z0-9_-]+)"'))?.[1]
  check(result, 'expected a hidden ' + field + ' field')
  return result
}

export async function login(fetch: typeof globalThis.fetch, accountId: number, legacyResource: string,
  oldOrigin: string, approved: boolean) {
  const call = (method: string, path: string, options?: Parameters<typeof http>[3]) =>
    http(publicOrigin, method, path, { ...options, fetch })
  const oldIssuer = legacyResource + '/oauth'
  const redirect = 'http://127.0.0.1:43175/callback'
  const verifier = opaque(), state = opaque()
  const registration = await expect(call('POST', oauthPath + '/register', { body: {
    client_name: 'Second instance dispatch acceptance',
    redirect_uris: [redirect], token_endpoint_auth_method: 'none'
  } }), 201, 'register a public loopback client')
  const client = registration.json.client_id
  check(typeof client === 'string' && client, 'dynamic registration returned a client id')
  const fields = new URLSearchParams({
    client_id: client, redirect_uri: redirect, response_type: 'code', scope: 'mcp',
    code_challenge_method: 'S256', code_challenge: pkce(verifier), state, resource
  })
  const authorize = () => call('GET', oauthPath + '/authorize?' + fields)
  fields.set('resource', legacyResource)
  const invalid = await expect(authorize(), 400, 'request for the xjr resource is rejected')
  check(invalid.json?.error === 'invalid_target', 'authorization checks the configured resource')
  fields.set('resource', resource)
  const started = await expect(authorize(), 303, 'start real Cloister OAuth')
  const consent = location(started)
  check(consent.href === issuer + '/consent', 'consent redirect belongs to the configured HTTPS issuer')
  let binding = secureCookie(started, 'cloister_mcp_oauth')
  const page = await expect(call('GET', consent.href, { headers: { Cookie: binding } }), 200, 'render client consent')
  check(page.text.includes(resource) && !page.text.includes(oldIssuer), 'consent identifies the second instance')
  const decision = new URLSearchParams({ decision: 'allow', csrf: hidden(page, 'csrf') })
  const consentPost = (origin: string) => call('POST', consent.href, {
    headers: { Origin: origin, Cookie: binding }, form: decision
  })
  await expect(consentPost(oldOrigin), 403, 'xjr origin cannot post the second instance consent form')
  const accepted = await expect(consentPost(publicOrigin), 303, 'second instance consent succeeds')
  binding = secureCookie(accepted, 'cloister_mcp_oauth')
  const continueToLogin = await expect(call('GET', location(accepted).href, { headers: { Cookie: binding } }),
    303, 'unauthenticated consent continues to the board login')
  binding = secureCookie(continueToLogin, 'cloister_mcp_oauth')
  const boardLogin = location(continueToLogin)
  check(boardLogin.origin === publicOrigin && boardLogin.pathname === '/v1/project/web/login',
    'board login continuation stays on the second instance')
  const boardStart = await expect(call('GET', boardLogin.href), 302, 'Project starts Gitea OAuth')
  const forge = location(boardStart)
  check(forge.origin + forge.pathname === giteaWeb + '/login/oauth/authorize', 'Project selects the configured Gitea web base')
  const nonce = secureCookie(boardStart, 'cloister_login')
  const forgeReply = await expect(http(new URL(giteaWeb).origin, 'GET', forge.href, {
    fetch, headers: { 'x-fixture-gitea-account': String(accountId) }
  }), 302, 'Gitea fixture validates authorization parameters and returns its code')
  const callback = location(forgeReply)
  check(callback.origin === publicOrigin && callback.pathname === '/v1/project/web/gitea/callback',
    'Gitea sends its code to the second instance callback')
  const signedIn = await expect(call('GET', callback.href, { headers: { Cookie: nonce } }), 302,
    'Project exchanges the Gitea code and evaluates membership')
  const handoff = location(signedIn)
  if (!approved) {
    check(handoff.pathname === oauthPath + '/denied', 'unmapped Gitea UID has no board session')
    const denied = await expect(call('GET', handoff.href, { headers: { Cookie: binding } }), 303, 'OAuth denies the unmapped UID')
    const returned = location(denied)
    check(returned.origin + returned.pathname === redirect && returned.searchParams.get('error') === 'access_denied' &&
      returned.searchParams.get('iss') === issuer && returned.searchParams.get('state') === state &&
      !returned.searchParams.has('code'), 'unmapped UID receives a bound denial without a code')
    return
  }
  check(handoff.pathname === oauthPath + '/finish', 'approved Project login returns to MCP OAuth')
  const boardCookie = secureCookie(signedIn, 'cloister_board')
  const confirmed = await expect(call('GET', handoff.href, { headers: { Cookie: binding + '; ' + boardCookie } }),
    200, 'Cloister OAuth asks to confirm the signed-in member')
  binding = secureCookie(confirmed, 'cloister_mcp_oauth')
  const finish = await expect(call('POST', oauthPath + '/finish', {
    headers: { Origin: publicOrigin, Cookie: binding + '; ' + boardCookie },
    form: new URLSearchParams({ decision: 'allow', csrf: hidden(confirmed, 'csrf') })
  }), 303, 'issue a code to the registered client')
  const returned = location(finish)
  const code = returned.searchParams.get('code')
  check(returned.origin + returned.pathname === redirect && returned.searchParams.get('iss') === issuer &&
    returned.searchParams.get('state') === state && code, 'callback preserves the second instance issuer and client state')
  const tokenFields = new URLSearchParams({
    grant_type: 'authorization_code', client_id: client, redirect_uri: redirect,
    code, code_verifier: verifier, resource: legacyResource
  })
  const exchange = () => call('POST', oauthPath + '/token', { form: tokenFields })
  const wrongTarget = await expect(exchange(), 400, 'code exchange rejects the xjr resource')
  check(wrongTarget.json?.error === 'invalid_target', 'token endpoint checks the same configured resource')
  tokenFields.set('resource', resource)
  const token = await expect(exchange(), 200, 'exchange the code with the correct PKCE verifier and resource')
  check(typeof token.json?.access_token === 'string', 'OAuth grants a bearer token to the approved member')
  await expect(exchange(), 400, 'authorization code cannot be used twice')
  return { tokens: token.json, token: token.json.access_token as string, boardCookie }
}
