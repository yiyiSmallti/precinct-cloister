// The database cluster and all listeners are private to the run. No external identity provider or account is used.
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { buildApp as buildAccess } from '../services/access/src/app.ts'
import { connect, migrate } from '../services/access/src/db.ts'
import { secret, sha256 } from '../services/access/src/crypto.ts'
import { EventHub } from '../services/access/src/events.ts'
import { ensureEdition } from '../services/access/src/policy.ts'
import { buildApp as buildProject } from '../services/project/src/app.ts'
import { loadConfig as loadProjectConfig } from '../services/project/src/config.ts'
import { Flow } from '../services/project/src/flow.ts'
import type { projectClient } from '../services/cloister-mcp/project.mjs'
import { openOAuthStore } from '../services/gitea-mcp/oauth-store.mjs'

export const origin = 'https://xjrckj.com:18081'
const root = resolve(import.meta.dirname, '..')
const sdk = join(root, 'services/cloister-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm')
const loadSdk = (path: string) => import(pathToFileURL(join(sdk, path)).href)
type Tool = (name: string, description: string, shape: unknown, fn: (args: any) => unknown) => void
type ToolContext = { member: string; session: string; project: ReturnType<typeof projectClient>; tool: Tool }
type Register = (ctx: ToolContext) => void
type Cleanup = () => unknown
type ProjectOptions = {
  projectPort?: number
  publicOrigin?: string
  projectEnv?: Record<string, string>
  approvedDevices?: readonly string[]
}

export class AcceptanceError extends Error {}

export function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new AcceptanceError(label)
}

export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string, timeout = 4000) {
  for (const end = Date.now() + timeout; ; await delay(70)) {
    const value = await read()
    if (accept(value)) return value
    check(Date.now() < end, label)
  }
}

type CallOptions = {
  headers?: Record<string, string>; body?: unknown; form?: URLSearchParams; fetch?: typeof fetch
}
export async function http(base: string, method: string, path: string, options: CallOptions = {}) {
  const url = new URL(path, base)
  check(url.origin === new URL(base).origin, 'fixture refuses off-origin requests')
  check(options.fetch || ['127.0.0.1', 'localhost'].includes(url.hostname), 'fixture refuses off-host requests')
  const response = await (options.fetch ?? fetch)(url, {
    method, redirect: 'manual', signal: AbortSignal.timeout(6000),
    headers: { ...(options.body === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers },
    body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body))
  })
  const text = await response.text()
  const json = response.headers.get('content-type')?.includes('application/json') && text ? JSON.parse(text) : undefined
  return { status: response.status, text, json, headers: response.headers }
}

export async function expect(promise: ReturnType<typeof http>, statuses: number | readonly number[], label: string) {
  const response = await promise
  check((Array.isArray(statuses) ? statuses : [statuses]).includes(response.status), label + ' (HTTP ' + response.status + ')')
  return response
}

function parseCookie(headers: Headers, name: string) {
  const item = headers.getSetCookie().find(line => line.startsWith(name + '='))
  check(item, 'native sign-in returned its session cookie')
  return item.slice(name.length + 1, item.indexOf(';'))
}

export function boardHeaders(session: string) {
  return { cookie: 'cloister_board=' + session, 'x-cloister-web': '1' }
}

export async function withProjectFixture<T>(
  run: (fixture: Awaited<ReturnType<typeof openProjectFixture>>) => Promise<T>,
  options: ProjectOptions = {}
) {
  // The production receiver validates every ancestor. macOS's per-user TMPDIR
  // can have a group-writable system ancestor; the OS-owned sticky /tmp is allowed.
  const folder = mkdtempSync(join(realpathSync('/tmp'), 'dispatch-approval-'))
  const cleanups: Cleanup[] = []
  try {
    return await run(await openProjectFixture(folder, cleanups, options))
  } finally {
    for (const close of cleanups.reverse()) { try { await close() } catch { /* Keep diagnostics free of fixture content. */ } }
    rmSync(folder, { recursive: true, force: true })
  }
}

async function openProjectFixture(folder: string, cleanups: Cleanup[], options: ProjectOptions) {
  const publicOrigin = options.publicOrigin ?? origin
  check(process.getuid?.() !== 0, 'Postgres fixture requires a non-root local account')
  const pgBinary = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  function pg(name: string, args: string[]) {
    execFileSync(join(pgBinary, name), args, { stdio: 'ignore' })
  }
  const data = join(folder, 'pg')
  pg('initdb', ['-D', data, '-A', 'trust', '-U', 'dispatchqa', '--no-locale', '-E', 'UTF8'])
  pg('pg_ctl', ['-D', data, '-l', join(folder, 'postgres.log'), '-o',
    `-k ${folder} -c listen_addresses='' -c log_statement=none -c log_min_error_statement=panic`, '-w', 'start'])
  cleanups.push(() => pg('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']))
  const databaseUrl = 'postgresql://dispatchqa@localhost/postgres?host=' + encodeURIComponent(folder)
  const db = connect(databaseUrl)
  cleanups.push(() => db.end())
  await migrate(db)
  await ensureEdition(db)
  await migrate(db, join(root, 'services/sync/migrations'))
  await migrate(db, join(root, 'services/bothost/migrations'))
  await migrate(db, join(root, 'services/project/migrations'))

  const pair = generateKeyPairSync('ed25519')
  const signingKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const adminToken = secret('qa_admin')
  const orgId = 'isolated-dispatch-approval'
  const events = new EventHub(db, databaseUrl)
  await events.start()
  cleanups.push(() => events.stop())
  const accessApp = buildAccess({ cfg: {
    port: 0, host: '127.0.0.1', databaseUrl, orgId, signingKeyPem, adminToken,
    publicUrl: publicOrigin, webBoardUrl: publicOrigin, kek: randomBytes(32), clientRedirectAllow: /^http:\/\/127\.0\.0\.1/
  }, db, events })
  const access = await accessApp.listen({ port: 0, host: '127.0.0.1' })
  cleanups.push(() => accessApp.close())

  async function enroll(member: string, name = 'isolated device') {
    const admin = { authorization: 'Bearer ' + adminToken }
    const invitation = await expect(http(access, 'POST', '/v1/admin/invites', { headers: admin,
      body: { org_user_id: member, display_name: member } }), 201, 'native invite setup')
    const joined = (await expect(http(access, 'POST', '/v1/access/join', {
      body: { invite_code: invitation.json.code, device: { name, platform: 'macos' } }
    }), 200, 'native device join')).json
    await expect(http(access, 'POST', '/v1/admin/devices/' + joined.device_id + '/approve', { headers: admin }),
      200, 'native device approval')
    const grant = (await expect(http(access, 'POST', '/v1/access/refresh', {
      body: { refresh_token: joined.refresh_token }
    }), 200, 'native device grant')).json
    return { id: grant.device_id as string, token: grant.org_token as string }
  }

  for (const member of options.approvedDevices ?? []) await enroll(member)

  const config = loadProjectConfig({
    DATABASE_URL: databaseUrl, HOST: '127.0.0.1', PORT: '0', CLOISTER_ORG_ID: orgId,
    CLOISTER_SIGNING_PUBLIC_KEY: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    CLOISTER_SERVICE_TOKEN: secret('qa_service'),
    CLOISTER_SYNC_URL: 'http://127.0.0.1:1', CLOISTER_BOTHOST_URL: 'http://127.0.0.1:1',
    CLOISTER_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    CLOISTER_WEB_BOARD_URL: publicOrigin, CLOISTER_ACCESS_PUBLIC_URL: access,
    ...options.projectEnv
  })
  const projectApp = buildProject(db, config, new Flow(events))
  let leakedProofHeaders = 0
  projectApp.addHook('onRequest', async req => {
    if (req.headers['x-cloister-receiver-proof'] !== undefined && !req.url.startsWith('/v1/project/dispatch/')) leakedProofHeaders++
  })
  const project = await projectApp.listen({ port: options.projectPort ?? 0, host: '127.0.0.1' })
  cleanups.push(() => projectApp.close())

  async function boardSession(member: string) {
    // This isolated ticket stands in for the external identity provider only. Project issues and verifies the cookie.
    const nonce = secret('wbn'), ticket = secret('wbt')
    await db.query(`INSERT INTO web_tickets (ticket_hash,org_user_id,return_to,nonce_hash,expires_at)
      VALUES ($1,$2,'/board/',$3,now()+interval '30 seconds')`, [sha256(ticket), member, sha256(nonce)])
    const result = await expect(http(project, 'GET', '/v1/project/web/session?ticket=' + ticket, {
      headers: { cookie: 'cloister_login=' + nonce }
    }), 302, 'Project native board-session redemption')
    return parseCookie(result.headers, 'cloister_board')
  }

  return { db, project, access, enroll, boardSession, folder,
    onClose: (cleanup: Cleanup) => { cleanups.push(cleanup) },
    leakedProofHeaders: () => leakedProofHeaders,
    tempReceiverDirectory: () => mkdtempSync(join(folder, 'receiver-'))
  }
}

type ProjectFixture = Awaited<ReturnType<typeof openProjectFixture>>

export async function withFixture<T>(
  run: (fixture: Awaited<ReturnType<typeof openMcpFixture>>) => Promise<T>,
  options: { register?: Register; projectEnv?: Record<string, string> } = {}
) {
  return withProjectFixture(async fixture => {
    setInstanceFile(fixture, join(root, 'deploy/xjr-cloister/instance.json'))
    return run(await openMcpFixture(fixture, options.register))
  }, options)
}

export function setInstanceFile(fixture: ProjectFixture, path: string) {
  const previous = process.env.CLOISTER_INSTANCE_FILE
  process.env.CLOISTER_INSTANCE_FILE = path
  fixture.onClose(() => {
    if (previous === undefined) delete process.env.CLOISTER_INSTANCE_FILE
    else process.env.CLOISTER_INSTANCE_FILE = previous
  })
}

export async function connectMcp(
  endpoint: string, token: string, options: { proof?: string; fetch?: typeof fetch } = {}
) {
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    loadSdk('client/index.js'), loadSdk('client/streamableHttp.js')
  ])
  const client = new Client({ name: 'dispatch acceptance', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: options.fetch,
    requestInit: { headers: {
      authorization: 'Bearer ' + token,
      ...(options.proof === undefined ? {} : { 'X-Cloister-Receiver-Proof': options.proof })
    } }
  })
  await client.connect(transport)
  return {
    close: () => client.close(),
    async tools() { return (await client.listTools()).tools as { name: string; inputSchema: unknown }[] },
    async call(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args })
      if (result.isError) return { error: true, value: undefined }
      const text = result.content?.[0]?.text
      check(typeof text === 'string', 'MCP text JSON response')
      return { error: false, value: JSON.parse(text) }
    }
  }
}

async function openMcpFixture(fixture: ProjectFixture, register?: Register) {
  const { project, folder, onClose } = fixture
  const [{ createMcpExpressApp }, { McpServer }, { StreamableHTTPServerTransport },
    { installAuth }, { projectClient, registerProjectTools }] = await Promise.all([
      loadSdk('server/express.js'), loadSdk('server/mcp.js'), loadSdk('server/streamableHttp.js'),
      import('../services/cloister-mcp/auth.mjs'), import('../services/cloister-mcp/project.mjs')
    ])
  const app = createMcpExpressApp({allowedHosts: ['127.0.0.1']})
  const key = randomBytes(32)
  writeFileSync(join(folder, 'oauth-key'), key, { mode: 0o600 })
  const sqlite = new DatabaseSync(':memory:')
  onClose(() => sqlite.close())
  const auth = installAuth(app, { database: sqlite, secretDir: folder, projectUrl: project })
  onClose(() => auth.close())
  const store = openOAuthStore(sqlite, key, origin + '/cloister-mcp', { boardSessions: true })
  app.post('/cloister-mcp', async (req: any, res: any) => {
    const grant = await auth.resolveBearer((req.headers.authorization ?? '').replace(/^Bearer /, ''))
    if (!grant) { res.status(401).end(); return }
    const server = new McpServer({ name: 'dispatch-approval-fixture', version: '1.0.0' })
    const ctx: ToolContext = { ...grant, project: projectClient(grant.session, project, req.headers['x-cloister-receiver-proof']), tool(name, description, inputSchema, execute) {
      server.registerTool(name, { description, inputSchema }, async (args: any) => {
        try { return { content: [{ type: 'text', text: JSON.stringify(await execute(args) ?? null) }] } }
        catch { return { isError: true, content: [{ type: 'text', text: 'fixture tool request rejected' }] } }
      })
    } }
    registerProjectTools(ctx)
    register?.(ctx)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.once('close', () => { void transport.close(); void server.close() })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  })
  const listener = app.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  onClose(() => new Promise<void>(done => listener.close(() => done())))
  const mcp = 'http://127.0.0.1:' + (listener.address() as {port: number}).port + '/cloister-mcp'

  async function mcpClient(member: string, session: string, proof?: string) {
    const me = (await expect(http(project, 'GET', '/v1/project/web/me', {
      headers: boardHeaders(session)
    }), 200, 'native Project webMember')).json
    check(me.user_id === member, 'native member identity matches MCP grant')
    const clientId = randomUUID()
    store.addClient({ client_id: clientId, client_name: 'isolated client', redirect_uris: ['http://127.0.0.1:12345/cb'] })
    const token = store.createGrant(clientId, member, {
      session, until: Math.floor(Date.parse(me.session_expires_at) / 1000)
    }).access_token as string
    const client = await connectMcp(mcp, token, { proof })
    onClose(client.close)
    return client
  }

  return { ...fixture, mcpClient }
}
