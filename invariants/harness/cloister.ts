// 不变量测试的公共夹具：每个测试文件一个全新的 Postgres 数据库，按服务启动时的方式跑全部迁移，
// 再用仓库里真实的 buildApp（access、sync）在进程内起服务（Fastify inject，不开端口）。
//
// 需要一个可连接的 Postgres（超级用户，用来 CREATE DATABASE）：
//   INV_DATABASE_URL=postgres://postgres@127.0.0.1:55437/postgres   （默认值）
// 没有 Postgres 时 pgAvailable() 为 false，依赖它的测试会 skip，不会变红。
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const ADMIN_URL = process.env.INV_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55437/postgres'

export async function pgAvailable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 1500 })
  try { await c.connect(); await c.end(); return true } catch { return false }
}

/** 服务的迁移目录，按各服务 main 里 migrate() 的顺序：access 先，然后各服务自己的。 */
export const MIGRATION_DIRS = {
  access: join(REPO, 'services/access/migrations'),
  sync: join(REPO, 'services/sync/migrations'),
  orchestrator: join(REPO, 'services/orchestrator/migrations'),
  bothost: join(REPO, 'services/bothost/migrations'),
  watchdog: join(REPO, 'services/watchdog/migrations'),
  project: join(REPO, 'services/project/migrations')
}

export interface TestDb { name: string; url: string; db: pg.Pool; drop(): Promise<void> }

/** 新建一个空库。 */
export async function freshDatabase(tag: string): Promise<TestDb> {
  const name = `inv_${tag.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: ADMIN_URL })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  await admin.end()
  const u = new URL(ADMIN_URL); u.pathname = '/' + name
  const url = u.toString()
  const db = new pg.Pool({ connectionString: url, max: 30 })
  db.on('error', () => {})
  return {
    name, url, db,
    async drop() {
      await db.end().catch(() => {})
      const a = new pg.Client({ connectionString: ADMIN_URL })
      await a.connect()
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {})
      await a.end()
    }
  }
}

/** 按部署时的方式跑迁移（access 的 migrate()，各目录内按文件名排序，共享 schema_migrations）。 */
export async function migrateAll(db: pg.Pool, dirs: (keyof typeof MIGRATION_DIRS)[] = ['access', 'sync', 'orchestrator', 'bothost', 'watchdog']) {
  const { migrate } = await import('../../services/access/src/db.ts')
  for (const d of dirs) await migrate(db, MIGRATION_DIRS[d])
}

export function ed25519() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey, publicKey
  }
}

export const ORG = 'org_inv'
export const ADMIN_TOKEN = 'admin_' + 'x'.repeat(40)
export const GATEWAY_SECRET = 'gw_' + 'y'.repeat(40)
export const SERVICE_TOKEN = 'svc_' + 'z'.repeat(40)

/** 真实 access 应用（services/access/src/app.ts）。 */
export async function accessApp(t: TestDb, opts: { signingKeyPem: string; bizPublicKeyPem?: string; rules?: any; wecom?: any; webBoardUrl?: string } ) {
  const { buildApp } = await import('../../services/access/src/app.ts')
  const { EventHub } = await import('../../services/access/src/events.ts')
  const { ensureEdition } = await import('../../services/access/src/policy.ts')
  await ensureEdition(t.db)
  if (opts.rules) await setRules(t.db, opts.rules)
  const cfg: any = {
    port: 0, host: '127.0.0.1', publicUrl: 'http://127.0.0.1:1', databaseUrl: t.url, orgId: ORG,
    signingKeyPem: opts.signingKeyPem, kek: randomBytes(32), adminToken: ADMIN_TOKEN, wecom: undefined,
    webBoardUrl: opts.webBoardUrl, directoryAdmins: [], clientRedirectAllow: /^http:\/\/127\.0\.0\.1/, gatewaySecret: GATEWAY_SECRET,
    bizPublicKeyPem: opts.bizPublicKeyPem
  }
  const events = new EventHub(t.db, t.url)
  // opts.wecom: a stand-in for the WeCom client (authorizeUrl, memberFromCode), for sign-in paths.
  const app = buildApp({ cfg, db: t.db, events, ...(opts.wecom ? { wecom: opts.wecom } : {}) })
  await app.ready()
  return { app, cfg, events }
}

/** 真实 sync 应用（services/sync/src/app.ts）。 */
export async function syncApp(t: TestDb, opts: { tokenKeyPem: string; leaseTtlS?: number }) {
  const { buildApp } = await import('../../services/sync/src/app.ts')
  const { BlobStore } = await import('../../services/sync/src/blobs.ts')
  const { EventHub } = await import('../../services/access/src/events.ts')
  const blobs = new BlobStore(mkdtempSync(join(tmpdir(), 'inv-blobs-')))
  await blobs.init()
  const cfg: any = { port: 0, host: '127.0.0.1', databaseUrl: t.url, orgId: ORG, tokenKeyPem: opts.tokenKeyPem, blobDir: blobs.dir,
    blobMaxBytes: 1 << 20, leaseTtlS: opts.leaseTtlS ?? 1800, serviceToken: SERVICE_TOKEN }
  const app = buildApp({ cfg, db: t.db, events: new EventHub(t.db, t.url), blobs })
  await app.ready()
  return { app, cfg, blobs }
}

/** 直接改 edition 层规则（与管理员 PUT 等价的 putLayer）。 */
export async function setRules(db: pg.Pool, patch: (rules: any) => any) {
  const { putLayer, layers } = await import('../../services/access/src/policy.ts')
  const cur = (await layers(db)).find(l => l.level === 'edition')!
  const c = await db.connect()
  try { await c.query('BEGIN'); await putLayer(c, 'edition', 'default', patch(structuredClone(cur.rules)), 'test'); await c.query('COMMIT') }
  finally { c.release() }
}

export interface Res { status: number; json: any; body: string }
export async function call(app: any, method: string, url: string, o: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
  const r = await app.inject({
    method, url, payload: o.body === undefined ? undefined : JSON.stringify(o.body),
    headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers }
  })
  let json: any; try { json = r.body ? JSON.parse(r.body) : undefined } catch { json = undefined }
  return { status: r.statusCode, json, body: r.body }
}

/** 用邀请码加入（管理员发码 → 设备加入 → 管理员批准 → refresh 拿 org_token）。返回设备与令牌。 */
export async function enroll(access: any, user: string, deviceName = 'laptop') {
  const inv = await call(access, 'POST', '/v1/admin/invites', { token: ADMIN_TOKEN, body: { org_user_id: user, display_name: user } })
  if (inv.status !== 201) throw new Error(`invite ${inv.status} ${inv.body}`)
  const j = await call(access, 'POST', '/v1/access/join', { body: { invite_code: inv.json.code, device: { name: deviceName, platform: 'linux' } } })
  if (j.status !== 200) throw new Error(`join ${j.status} ${j.body}`)
  return approveAndRefresh(access, j.json)
}

export async function approveAndRefresh(access: any, grant: any) {
  if (grant.device_state !== 'approved') {
    const a = await call(access, 'POST', `/v1/admin/devices/${grant.device_id}/approve`, { token: ADMIN_TOKEN })
    if (a.status !== 200) throw new Error(`approve ${a.status} ${a.body}`)
  }
  const r = await call(access, 'POST', '/v1/access/refresh', { body: { refresh_token: grant.refresh_token } })
  if (r.status !== 200) throw new Error(`refresh ${r.status} ${r.body}`)
  return { device: grant.device_id as string, user: grant.org_user_id as string, token: r.json.org_token as string, refresh: r.json.refresh_token as string, grant: r.json }
}

/** 新加一台设备（同一成员的第二张邀请码不行——用 WeCom 也没有，这里直接再发一张给同一 org_user_id）。 */
export async function addDevice(access: any, user: string, deviceName: string) {
  return enroll(access, user, deviceName)
}

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/**
 * 按编排器 internal/tokens.Issue 的格式签一个业务令牌（EdDSA JWT，头 {"alg":"EdDSA","typ":"JWT"}，
 * iss cloister-orchestrator，iat/exp 秒）。用于把 access 的 verifyRunnerToken 当真实消费方来测。
 */
export function orchestratorToken(privateKey: import('node:crypto').KeyObject, c: { sub: string; org_id: string; task_id: string; scope: string; iat?: number; exp?: number }) {
  const { sign } = require_crypto()
  const now = Math.floor(Date.now() / 1000)
  const claims = { iss: 'cloister-orchestrator', sub: c.sub, org_id: c.org_id, task_id: c.task_id, scope: c.scope, iat: c.iat ?? now, exp: c.exp ?? now + 3600, jti: 'jti_' + randomBytes(10).toString('hex') }
  const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url')
  const signing = b64('{"alg":"EdDSA","typ":"JWT"}') + '.' + b64(JSON.stringify(claims))
  return signing + '.' + b64(sign(null, Buffer.from(signing), privateKey))
}
import * as nodeCrypto from 'node:crypto'
function require_crypto() { return nodeCrypto }
