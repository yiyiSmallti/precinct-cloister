// Shared harness for the cloud-sandbox scenarios (C3, C5): a throwaway database, access + sync + orchestrator
// (+ bothost) as real processes, a fake WeCom, a fake upstream for the sandbox gateway that verifies business
// tokens, a sandbox rootfs, and the step/report helpers.
//
// Needs root, a running containerd (CONTAINERD_ADDRESS, default /run/containerd/containerd.sock), Go (to build
// the orchestrator) and DATABASE_URL pointing at a Postgres server where the user may CREATE DATABASE.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { loadContracts } from '@precinct/cloister-contracts'
import { startFakeOrch } from './fake-orch.ts'
import { freePorts } from './ports.ts'
import { startFakeWecom, type FakeMember } from './fake-wecom.ts'

const here = dirname(fileURLToPath(import.meta.url))
export const reportDir = join(here, 'report')
export const contracts = loadContracts()
export const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---------- steps and report ----------
type Step = { name: string; ok: boolean; ms: number; detail?: string }
export const steps: Step[] = []
let t0 = Date.now()
export const resetClock = () => { t0 = Date.now() }
export const step = (name: string, ok: boolean, detail?: unknown) => {
  const ms = Date.now() - t0; t0 = Date.now()
  steps.push({ name, ok, ms, detail: ok ? undefined : JSON.stringify(detail)?.slice(0, 800) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)?.slice(0, 800)}`)
}
export const conforms = (ref: string, data: unknown) => {
  const r = contracts.validate(ref, data)
  if (!r.ok) step(`conforms to ${ref}`, false, r.errors)
  return r.ok
}
export function writeReport(file: string, title: string, artifacts: string) {
  const failed = steps.some(s => !s.ok)
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(join(reportDir, file), [
    `# ${title}`, '',
    `运行于 ${new Date().toISOString()} · 结果：${failed ? '**失败**' : '**通过**'} · ${steps.filter(s => s.ok).length}/${steps.length} 步`, '',
    '| # | 步骤 | 结果 | 耗时 ms |', '| --- | --- | --- | --- |',
    ...steps.map((s, i) => `| ${i + 1} | ${s.name} | ${s.ok ? '通过' : '失败：' + (s.detail ?? '').replace(/\|/g, '\\|')} | ${s.ms} |`), '',
    artifacts, ''
  ].join('\n'))
  return failed
}

// ---------- HTTP ----------
export async function call(method: string, url: string, opts: { token?: string; body?: unknown; raw?: Buffer; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  let payload: BodyInit | undefined
  if (opts.raw) { headers['content-type'] = 'application/octet-stream'; payload = new Uint8Array(opts.raw) }
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(opts.body) }
  const r = await fetch(url, { method, headers, body: payload, redirect: 'manual' })
  const bytes = Buffer.from(await r.arrayBuffer())
  let json: any; try { json = bytes.length ? JSON.parse(bytes.toString()) : undefined } catch {}
  return { status: r.status, json, bytes, headers: r.headers }
}

/** Opens a device's event stream (access SSE) and collects its frames. */
export function openStream(access: string, token: string) {
  const frames: any[] = []
  const ac = new AbortController()
  const done = (async () => {
    try {
      const r = await fetch(`${access}/v1/access/stream`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal })
      const dec = new TextDecoder(); let buf = ''
      for await (const chunk of r.body as any as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2)
          const data = frame.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n')
          if (data) try { frames.push(JSON.parse(data)) } catch {}
        }
      }
    } catch {}
  })()
  return {
    frames,
    async waitFor(pred: (f: any) => boolean, ms = 30000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const f = frames.find(pred); if (f) return f }
      return undefined
    },
    async close() { ac.abort(); await done }
  }
}

// ---------- environment ----------
export interface CloudEnv {
  access: string; sync: string; orch: string; bothost?: string; project?: string
  /** The bot host's daily-host endpoint (host:port) and the orchestrator's bot workspace root. */
  dailyHost: string; botDir: string
  serviceToken: string; adminToken: string; secretsRoot: string; namespace: string
  /** Secret gatehouse-cloister presents on /v1/gateway/* (CLOISTER_GATEWAY_SECRET); gatewayUrl is handed to devices. */
  gatewaySecret: string; gatewayUrl: string
  /** Requests the sandbox gateway forwarded to the fake upstream. */
  seen: { path: string; task?: string; auth?: boolean }[]
  procs: { name: string; p: ChildProcess; exited: Promise<unknown>; log: string }[]
  enroll(userid: string, name: string): Promise<{ device: string; token: string; refresh: string }>
  /** A single-use WeCom login code for the member, as the client gets it from the authorize round trip. */
  wecomCode(userid: string): Promise<string>
  svc(method: string, path: string, body?: unknown): ReturnType<typeof call>
  waitEvent(taskId: string, type: string, ms?: number): Promise<{ e: any; all: any[] }>
  /** A business token signed like the orchestrator signs them (e.g. inbox.post:<user> for deliveries). */
  bizToken(sub: string, scope: string, ttlS?: number): string
  /** The fake WeCom: what the app sent (sent, cardUpdates), and WeCom's side of the callback (say, click). */
  wecom: Awaited<ReturnType<typeof startFakeWecom>>
  /** Postgres URL of this run's database, for scenarios that look at state no API shows. */
  databaseUrl: string
  /** The stand-in orchestrator (opts.fakeOrch), where the scenario plays the runner. */
  fakeOrch?: Awaited<ReturnType<typeof startFakeOrch>>
  stop(): Promise<void>
}

/** A real smart bot's id and secret from a KEY=value file; the values never reach a log from here. */
function readBotFile(file: string): { WECOM_BOT_ID: string; WECOM_BOT_SECRET: string } {
  const v: Record<string, string> = {}
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) v[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
  }
  const id = v.WECOM_BOT_ID ?? v.BOT_ID, secret = v.WECOM_BOT_SECRET ?? v.SECRET
  if (!id || !secret) throw new Error(`${file} has no WECOM_BOT_ID / WECOM_BOT_SECRET`)
  return { WECOM_BOT_ID: id, WECOM_BOT_SECRET: secret }
}

/** sandbox: false runs without containerd, Go and root (no orchestrator); fast presence makes device online/offline quick to observe. */
export async function startCloud(name: string, opts: {
  bothost?: boolean; sandbox?: boolean; fastPresence?: boolean; bothostEnv?: Record<string, string>; members?: FakeMember[]
  /** Without sandbox: serve the orchestrator's internal API from a stand-in (fake-orch.ts). With sandbox: the stand-in
   *  takes only the daily runners (the scenario runs its own daily engine) and forwards the rest to the real one. */
  fakeOrch?: boolean
  /** Start the watchdog (needs bothost and an orchestrator, real or stand-in), with these extra variables. */
  watchdog?: Record<string, string>
  /** The gateway address devices are told (gateway_url of a gateway token). Without it, an address nothing answers at. */
  gatewayUrl?: string
  /** false starts access without a self-built app: no WeCom sign-in, members join with invite codes. */
  project?: boolean; projectEnv?: Record<string,string>; accessEnv?: Record<string,string>
  wecomSignIn?: boolean
} = {}): Promise<CloudEnv> {
  const sandbox = opts.sandbox ?? true
  const baseUrl = process.env.DATABASE_URL
  if (!baseUrl) { console.error('DATABASE_URL is required'); process.exit(2) }
  if (sandbox && process.getuid?.() !== 0) { console.error(`${name} runs real containers and must run as root`); process.exit(2) }
  // CLOISTER_E2E_REAL_BOT names a file with a real smart bot's WECOM_BOT_ID and WECOM_BOT_SECRET (BOT_ID and SECRET
  // also do): the bot host then talks to that bot in real WeCom, for trying the chain by hand (serve.ts). The fake
  // WeCom stays up for the sign-in, which a smart bot has none of. Read before anything is created, so a file that is
  // missing or incomplete leaves no database or folder behind.
  let realBot: ReturnType<typeof readBotFile> | undefined
  if (process.env.CLOISTER_E2E_REAL_BOT) {
    try { realBot = readBotFile(process.env.CLOISTER_E2E_REAL_BOT) }
    catch (e) { console.error(`CLOISTER_E2E_REAL_BOT: ${(e as Error).message}`); process.exit(2) }
  }

  const work = mkdtempSync(join(tmpdir(), `cloister-${name}-`))
  const dbName = `cloister_e2e_${randomBytes(4).toString('hex')}`
  const admin = new pg.Client({ connectionString: baseUrl })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${dbName}`)
  const dbUrl = new URL(baseUrl); dbUrl.pathname = `/${dbName}`

  // CLOISTER_E2E_WECOM=aibot runs the WeCom channel as a smart bot on its long connection instead of the app callback.
  const wecomTransport = realBot || process.env.CLOISTER_E2E_WECOM === 'aibot' ? 'aibot' as const : 'app' as const
  const wecom = await startFakeWecom({ ...(opts.members ? { members: opts.members } : {}), transport: wecomTransport })
  // The app's callback Token and EncodingAESKey (43 characters of base64 for 32 bytes).
  const cbToken = randomBytes(12).toString('hex'), cbAesKey = randomBytes(32).toString('base64').slice(0, 43)
  const orgKey = generateKeyPairSync('ed25519')
  const bizKey = generateKeyPairSync('ed25519')
  const port = await freePorts(opts.project ? 7 : 6)
  const access = `http://127.0.0.1:${port}`, sync = `http://127.0.0.1:${port + 1}`, orch = `http://127.0.0.1:${port + 2}`, bothost = `http://127.0.0.1:${port + 3}`
  const project = `http://127.0.0.1:${port + 6}`
  const dailyHost = `127.0.0.1:${port + 4}`, botDir = join(work, 'bots')
  const adminToken = randomBytes(24).toString('hex'), serviceToken = randomBytes(24).toString('hex')
  const gatewaySecret = randomBytes(24).toString('hex'), gatewayUrl = opts.gatewayUrl ?? 'http://gatehouse.e2e.invalid'
  const secretsRoot = `/dev/shm/cloister-${name}-${randomBytes(3).toString('hex')}`
  const namespace = `cloister-e2e-${randomBytes(3).toString('hex')}`

  // Fake Cloister API (org-tools side) and Gatehouse behind the sandbox gateway: verify business tokens.
  const seen: CloudEnv['seen'] = []
  const bizPub = createPublicKey(bizKey.privateKey)
  const checkJwt = (tok: string, scope: string) => {
    const [h, b, s] = tok.split('.')
    if (!s || !verify(null, Buffer.from(`${h}.${b}`), bizPub, Buffer.from(s, 'base64url'))) return 'bad signature'
    const c = JSON.parse(Buffer.from(b, 'base64url').toString())
    if (c.exp * 1000 <= Date.now()) return 'expired'
    if (c.scope !== scope) return 'wrong scope'
    return null
  }
  const upstream = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    seen.push({ path: u.pathname, task: req.headers['x-cloister-task'] as string | undefined, auth: !!req.headers.authorization })
    if (u.pathname === '/v1/health') { res.writeHead(200); return res.end('{"status":"ok"}') }
    const why = checkJwt(String(req.headers.authorization ?? '').replace(/^Bearer /, ''), u.searchParams.get('scope') ?? '')
    res.writeHead(why ? 401 : 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(why ? { error: 'unauthorized', message: why } : { ok: true }))
  })
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`

  const procs: CloudEnv['procs'] = []
  let fakeOrch: CloudEnv['fakeOrch']
  // A real bot's id and secret are masked as the logs come in, so no path that shows or keeps a log (a failed start,
  // CLOISTER_E2E_LOG_DIR) has them. The last few characters stay open to the next chunk: a value split across two
  // chunks is masked once it is whole.
  const hidden = realBot ? [realBot.WECOM_BOT_ID, realBot.WECOM_BOT_SECRET] : []
  const mask = (t: string) => hidden.reduce((x, v) => x.split(v).join('<redacted>'), t)
  const carry = Math.max(0, ...hidden.map(v => v.length - 1))
  const start = (pname: string, cmd: string, args: string[], env: Record<string, string | undefined>, cwd?: string) => {
    const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const rec = { name: pname, p, exited: new Promise(r => p.once('exit', r)), log: '' }
    const add = (d: Buffer) => {
      if (!hidden.length) { rec.log += d; return }
      const done = rec.log.slice(0, Math.max(0, rec.log.length - carry))
      rec.log = done + mask(rec.log.slice(done.length) + d)
    }
    p.stdout!.on('data', add); p.stderr!.on('data', add)
    procs.push(rec)
    return rec
  }
  const ready = async (url: string, rec: CloudEnv['procs'][number], path = '/v1/health') => {
    for (let i = 0; i < 300; i++) {
      try { if ((await fetch(url + path)).ok) return } catch {}
      if (rec.p.exitCode !== null) throw new Error(`${rec.name} exited: ${rec.log}`)
      await sleep(100)
    }
    throw new Error(`${rec.name} did not become healthy: ${rec.log.slice(-2000)}`)
  }
  const stop = async () => {
    for (const r of [...procs].reverse()) if (r.p.exitCode === null) r.p.kill('SIGTERM')
    await Promise.all(procs.map(r => r.exited))
    upstream.close()
    await fakeOrch?.close()
    await wecom.close()
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
    await admin.end()
    rmSync(work, { recursive: true, force: true })
    rmSync(secretsRoot, { recursive: true, force: true })
  }

  try {
    const orgPub = orgKey.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const common = { ...process.env, HOST: '127.0.0.1', DATABASE_URL: dbUrl.toString(), CLOISTER_ORG_ID: 'org_e2e',
      ...(opts.fastPresence ? { CLOISTER_STREAM_PING_MS: '500', CLOISTER_PRESENCE_WINDOW_S: '2' } : {}) }
    const acc = start('access', process.execPath, [join(here, '../services/access/src/main.ts')], {
      ...common, PORT: String(port), CLOISTER_PUBLIC_URL: access,
      CLOISTER_SIGNING_KEY: orgKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      CLOISTER_KEK: randomBytes(32).toString('base64'), CLOISTER_ADMIN_TOKEN: adminToken,
      ...(opts.wecomSignIn === false ? {} : {
        WECOM_CORP_ID: wecom.corpId, WECOM_AGENT_ID: '1000002', WECOM_SECRET: wecom.secret,
        WECOM_API_BASE: wecom.url, WECOM_OPEN_BASE: wecom.url, WECOM_LOGIN_BASE: wecom.url
      }),
      CLOISTER_GATEWAY_SECRET: gatewaySecret, CLOISTER_GATEWAY_URL: gatewayUrl,
      CLOISTER_BIZ_PUBLIC_KEY: bizPub.export({ type: 'spki', format: 'pem' }).toString(),
      ...(opts.project ? { CLOISTER_WEB_BOARD_URL: project } : {}),
      ...opts.accessEnv
    })
    await ready(access, acc)
    const syn = start('sync', process.execPath, [join(here, '../services/sync/src/main.ts')], {
      ...common, PORT: String(port + 1), CLOISTER_BLOB_DIR: join(work, 'blobs'), CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_SIGNING_PUBLIC_KEY: orgPub,
      // The administrator reads the session repository too (GET /v1/sessions as admin).
      CLOISTER_ADMIN_TOKEN: adminToken
    })
    await ready(sync, syn)
    if (sandbox) {
      const rootfs = execFileSync('sh', [join(here, 'sandbox/build-rootfs.sh'), join(work, 'rootfs')], { encoding: 'utf8' }).trim()
      const orchDir = join(here, '../services/orchestrator')
      const bin = join(work, 'orchestrator')
      execFileSync('go', ['build', '-o', bin, './cmd/orchestrator'], { cwd: orchDir, stdio: 'inherit' })
      // Behind the stand-in when it takes the daily runners: the services talk to orch, the stand-in's port.
      const real = opts.fakeOrch ? `http://127.0.0.1:${port + 5}` : orch
      const orc = start('orchestrator', bin, [], {
        ...common, PORT: String(opts.fakeOrch ? port + 5 : port + 2), CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_SYNC_URL: sync,
        CLOISTER_API_URL: upstreamUrl, GATEHOUSE_URL: upstreamUrl,
        ...(opts.project ? { CLOISTER_PROJECT_URL: project } : {}),
        CLOISTER_BIZ_SIGNING_KEY: bizKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        CONTAINERD_ADDRESS: process.env.CONTAINERD_ADDRESS ?? '/run/containerd/containerd.sock', CONTAINERD_NAMESPACE: namespace,
        // Only the e2e image uses the scripted runner.
        SANDBOX_CMD: process.env.SANDBOX_CMD ?? '/usr/local/bin/node /opt/cloister/runner.js',
        SANDBOX_ROOTFS: rootfs, CLOISTER_TASK_DIR: join(work, 'tasks'), CLOISTER_SECRETS_ROOT: secretsRoot,
        ORCHESTRATOR_MIGRATIONS: join(orchDir, 'migrations'),
        SANDBOX_DAILY_CMD: '/usr/local/bin/node /opt/cloister/daily-engine.js', CLOISTER_BOT_DIR: botDir, CLOISTER_DAILY_RUN_DIR: join(work, 'run'), BOTHOST_DAILY_ADDR: dailyHost
      }, orchDir)
      await ready(real, orc, '/internal/v1/health')
      if (opts.fakeOrch) fakeOrch = await startFakeOrch(dbUrl.toString(), port + 2, serviceToken, real)
    }
    if (!sandbox && opts.fakeOrch) fakeOrch = await startFakeOrch(dbUrl.toString(), port + 2, serviceToken)
    if (opts.bothost) {
      const bh = start('bothost', process.execPath, [join(here, '../services/bothost/src/main.ts')], {
        ...common, PORT: String(port + 3), CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_SIGNING_PUBLIC_KEY: orgPub,
        CLOISTER_BIZ_PUBLIC_KEY: bizPub.export({ type: 'spki', format: 'pem' }).toString(),
        CLOISTER_ORCHESTRATOR_URL: orch, CLOISTER_SYNC_URL: sync, DSH_VERSION: '0.2.1-e2e', CLOISTER_DAILY_HOST_PORT: String(port + 4),
        ...(wecomTransport === 'aibot'
          // With a real bot its log (off by default) is the only way to tell the subscription went through.
          ? realBot ? { ...realBot, LOG_LEVEL: 'info' } : { WECOM_BOT_ID: wecom.aibot.botId, WECOM_BOT_SECRET: wecom.aibot.secret, WECOM_BOT_WS_URL: wecom.aibot.wsUrl }
          : { WECOM_CORP_ID: wecom.corpId, WECOM_AGENT_ID: '1000002', WECOM_SECRET: wecom.secret, WECOM_API_BASE: wecom.url,
              WECOM_CALLBACK_TOKEN: cbToken, WECOM_CALLBACK_AES_KEY: cbAesKey }),
        ...(opts.project ? { CLOISTER_PROJECT_URL: project } : {}),
        ...opts.bothostEnv
      })
      await ready(bothost, bh)
      if (realBot) {
        // Real WeCom: only the bot host's log tells whether the subscription was taken.
        const t0 = Date.now()
        while (!/wecom bot: subscribed|subscribe refused/.test(bh.log) && Date.now() - t0 < 20000) await sleep(100)
        if (!bh.log.includes('wecom bot: subscribed')) throw new Error(`the bot host did not subscribe to the real smart bot: ${bh.log.slice(-1500)}`)
      } else if (wecomTransport === 'aibot') {
        // The bot host is up before its long connection is: wait until it has subscribed.
        const t0 = Date.now()
        while (!wecom.aibot.connected() && Date.now() - t0 < 10000) await new Promise(r => setTimeout(r, 100))
        if (!wecom.aibot.connected()) throw new Error(`the bot host never subscribed to the smart bot's long connection: ${JSON.stringify(wecom.aibot.subscriptions)}`)
      }
      wecom.setCallback({ url: `${bothost}/v1/wecom/callback`, token: cbToken, aesKey: cbAesKey, agentId: '1000002' })
    }
    if (opts.project) {
      const prj = start('project', process.execPath, [join(here, '../services/project/src/main.ts')], {
        ...common, PORT: String(port + 6), CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_SIGNING_PUBLIC_KEY: orgPub,
        CLOISTER_BIZ_PUBLIC_KEY: bizPub.export({ type: 'spki', format: 'pem' }).toString(), CLOISTER_PROJECT_URL: project,
        CLOISTER_BOTHOST_URL: bothost, CLOISTER_SYNC_URL: sync, CLOISTER_ORCHESTRATOR_URL: orch,
        CLOISTER_WEB_BOARD_URL: project, CLOISTER_ACCESS_PUBLIC_URL: access,
        // Its own address, which a Gitea integration (GITEA_URL in projectEnv) requires; unread without one.
        CLOISTER_PROJECT_PUBLIC_URL: project,
        ...opts.projectEnv
      })
      await ready(project, prj)
    }
    if (opts.watchdog) {
      const wd = start('watchdog', process.execPath, [join(here, '../services/watchdog/src/main.ts')], {
        ...common, CLOISTER_SERVICE_TOKEN: serviceToken, CLOISTER_ORCHESTRATOR_URL: orch, CLOISTER_BOTHOST_URL: bothost, CLOISTER_ACCESS_URL: access, CLOISTER_SYNC_URL: sync,
        ...opts.watchdog
      })
      for (let i = 0; !wd.log.includes('watchdog up'); i++) {
        if (wd.p.exitCode !== null || i > 300) throw new Error(`watchdog did not start: ${wd.log.slice(-2000)}`)
        await sleep(100)
      }
    }
  } catch (e) {
    for (const r of procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
    await stop()
    throw e
  }

  const svc = (method: string, path: string, body?: unknown) => call(method, orch + path, { token: serviceToken, body })
  const wecomCode = async (userid: string) => {
    wecom.setLogin(userid)
    const a1 = await call('GET', `${access}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
    const a2 = await call('GET', a1.headers.get('location')!)
    const a3 = await call('GET', a2.headers.get('location')!)
    return new URL(a3.headers.get('location')!).searchParams.get('code')!
  }
  return {
    wecom, databaseUrl: dbUrl.toString(), fakeOrch,
    access, sync, orch, project: opts.project ? project : undefined, bothost: opts.bothost ? bothost : undefined, dailyHost, botDir, serviceToken, adminToken, gatewaySecret, gatewayUrl, secretsRoot, namespace, seen, procs, svc, stop,
    wecomCode,
    async enroll(userid, dname) {
      const code = await wecomCode(userid)
      const j = await call('POST', `${access}/v1/access/join`, { body: { code, device: { name: dname, platform: 'windows' } } })
      await call('POST', `${access}/v1/admin/devices/${j.json.device_id}/approve`, { token: adminToken })
      const g = await call('POST', `${access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
      return { device: j.json.device_id as string, token: g.json.org_token as string, refresh: g.json.refresh_token as string }
    },
    bizToken(sub, scope, ttlS = 600) {
      const now = Math.floor(Date.now() / 1000)
      const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
      const signing = `${enc({ alg: 'EdDSA', typ: 'JWT' })}.${enc({ iss: 'cloister-orchestrator', sub, org_id: 'org_e2e', scope, iat: now, exp: now + ttlS, jti: randomBytes(8).toString('hex') })}`
      return `${signing}.${sign(null, Buffer.from(signing), bizKey.privateKey).toString('base64url')}`
    },
    async waitEvent(taskId, type, ms = 60000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
        const r = await svc('GET', `/internal/v1/tasks/${taskId}/events`)
        const e = (r.json ?? []).find((x: any) => x.type === type)
        if (e) return { e, all: r.json as any[] }
      }
      return { e: undefined, all: ((await svc('GET', `/internal/v1/tasks/${taskId}/events`)).json ?? []) as any[] }
    }
  }
}
