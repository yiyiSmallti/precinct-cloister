// The real daily engine for scenarios that want it instead of the stand-in (engine.ts): the @precinct/daily package
// built from a precinct-dovetail checkout, installed into a daily profile the way Alcove does it, run by the dsh
// version Alcove ships, and pointed at a fake model. In production the engine runs in the user's daily runner and
// reaches the bot host through the orchestrator; here it runs on this machine and a small relay stands in for that
// path, since the engine dials a local socket (daily-tools host interface v1) and the bot host listens on TCP.
//
// Needs go, pnpm and npm (to build the package and fetch dsh), and DOVETAIL_DIR (default ../precinct-dovetail).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
/** The dsh the daily package supports and Alcove ships (precinct-alcove installer/stage-runtime.sh). A prerelease of
 *  another patch version is outside the package's engines.dsh range, so this is not a floor. */
export const DSH_VERSION = '0.2.1-rc.5'

/** `conversationLog`: the checkout's engine replicates its main Session (host interface 4.3 `replica.log.*`, Dovetail
 *  daily-tools 0.1.0-alpha.8 on); older checkouts, such as a main that has not taken that change yet, do not. */
export interface EngineKit { dsh: string; home: string; dovetail: string; version: string; conversationLog: boolean }

/** Builds the daily package and a dsh home holding the daily profile with it installed. Slow (a minute or two).
 *  CLOISTER_E2E_DAILY_TGZ names a daily package packed already (from the same checkout): then nothing is built, which
 *  is what a cloud started as root (CLOISTER_E2E_SANDBOX) needs, since the checkout belongs to the calling user. */
export function prepareEngine(work: string): EngineKit {
  const dovetail = resolve(process.env.DOVETAIL_DIR ?? join(here, '../../precinct-dovetail'))
  if (!existsSync(join(dovetail, 'plugins/alcove/daily/build.sh'))) throw new Error(`no precinct-dovetail checkout at ${dovetail} (set DOVETAIL_DIR)`)
  const sh = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
    execFileSync(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20 })
  let tgz = process.env.CLOISTER_E2E_DAILY_TGZ
  if (!tgz) {
    const out = join(work, 'out')
    sh(join(dovetail, 'plugins/alcove/daily/build.sh'), [out])
    // Since precinct-dovetail #56 (ADR 0009 phase 4), plugins/alcove/daily is the standalone Alcove package (no dsh
    // bundle); build.sh emits the cloud dsh bundle separately as precinct-daily-dsh-*.tgz. Fall back to dovetail pack
    // only for older checkouts that predate the split.
    const dshTgz = existsSync(out) ? readdirSync(out).find(f => /^precinct-daily-dsh-.*\.tgz$/.test(f)) : undefined
    if (dshTgz) {
      tgz = join(out, dshTgz)
    } else {
      sh('go', ['build', '-o', join(work, 'dovetail'), './registry/cli'], { cwd: dovetail })
      sh(join(work, 'dovetail'), ['pack', join(dovetail, 'plugins/alcove/daily'), '-o', out])
      tgz = join(out, readdirSync(out).find(f => /^precinct-daily-.*\.tgz$/.test(f))!)
    }
  }
  let modules = process.env.DSH_NODE_MODULES
  if (!modules) {
    mkdirSync(join(work, 'dsh'), { recursive: true })
    sh('npm', ['init', '-y'], { cwd: join(work, 'dsh') })
    sh('npm', ['i', '--silent', '--no-audit', '--no-fund', `@deepseek-ai/dsh@${DSH_VERSION}`], { cwd: join(work, 'dsh') })
    modules = join(work, 'dsh/node_modules')
  }
  const pkg = JSON.parse(readFileSync(join(modules, '@deepseek-ai/dsh/package.json'), 'utf8'))
  const dsh = join(modules, '@deepseek-ai/dsh', pkg.bin.dsh)
  const home = join(work, 'dsh-home')
  const env = { ...process.env, DSH_HOME: home }
  sh(process.execPath, [dsh, '--profile', 'daily', '--from-default-profile', 'sdk', '--dump-config'], { env })
  sh(process.execPath, [dsh, 'plugin', '--profile', 'daily', 'add', tgz], { env })
  const dumped = sh(process.execPath, [dsh, '--profile', 'daily', '--dump-config'], { env })
  if (!dumped.includes('@precinct/daily-tools')) {
    throw new Error(`daily profile did not activate @precinct/daily-tools after adding ${tgz} (pass precinct-daily-dsh-*.tgz, not the standalone Alcove package)`)
  }
  const conversationLog = readFileSync(join(dovetail, 'bundles/daily-tools/protocol/types.ts'), 'utf8').includes("'replica.log.push'")
  return { dsh, home, dovetail: sh('git', ['-c', 'safe.directory=*', 'rev-parse', '--short', 'HEAD'], { cwd: dovetail }).trim(), version: pkg.version, conversationLog }
}

// ---------- fake model ----------
export interface ToolCall { name: string; input: Record<string, unknown> }
/** What the model was asked about, as the fake reads it from the request: the newest candidate card, how many tool
 *  calls it has made for it, and the latest tool result. When the newest thing the engine showed it is a worker's
 *  report (worker_report or worker_attention, relayed into the main Session), `report` is that relay and `triggerId`
 *  names it instead (report:<ticket>:<kind>:<state>:<n>, n counting the relays, so each relay is a new thing to act on). */
export interface Asked { triggerId: string; text: string; calls: number; lastResult: string; report?: Record<string, any> }

/** A stand-in model endpoint speaking the Anthropic Messages API that dsh's DeepSeek adapter uses (SSE). For the
 *  newest candidate card in the conversation, `plan` returns the tool calls to make, one per request, then it ends
 *  the turn with plain text. `calls` records every tool call it issued and `results` every tool result it was shown. */
export async function startFakeModel(plan: (a: Asked) => ToolCall[]) {
  const calls: (ToolCall & { triggerId: string })[] = []
  const results: string[] = []
  // Every model request as sent, for a driver that checks what the engine told the model (GET /_fake/requests?from=N).
  const bodies: string[] = []
  let requests = 0
  const srv = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', d => chunks.push(d))
    req.on('end', () => {
      if (req.url?.startsWith('/_fake/requests')) {
        const from = Number(new URL(req.url, 'http://x').searchParams.get('from') ?? 0) || 0
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ count: bodies.length, bodies: bodies.slice(from) }))
      }
      if (!req.url?.endsWith('/messages')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}') }
      requests++
      bodies.push(Buffer.concat(chunks).toString())
      let body: any = {}
      try { body = JSON.parse(bodies.at(-1)!) } catch {}
      const asked: Asked = { triggerId: '', text: '', calls: 0, lastResult: '' }
      let reports = 0
      for (const m of body.messages ?? []) {
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b.type === 'text' && typeof b.text === 'string' && b.text.includes('"kind":"candidate"')) {
            try {
              const card = JSON.parse(b.text)
              if (card.trigger_id && card.trigger_id !== asked.triggerId) { asked.triggerId = card.trigger_id; asked.text = String(card.text ?? ''); asked.calls = 0; delete asked.report }
            } catch {}
          } else if (b.type === 'text' && typeof b.text === 'string' && /"kind":"worker_(report|attention)"/.test(b.text)) {
            try {
              const r = JSON.parse(b.text.slice(b.text.indexOf('{'), b.text.lastIndexOf('}') + 1))
              // Each relay is its own thing to act on, even with the same state as the one before (two approvals in a
              // row); the conversation only grows, so its place among the relays names it on every later request.
              const cue = `report:${r.ticket?.ticket_id}:${r.kind}:${r.state}:${reports++}`
              if (cue !== asked.triggerId) { asked.triggerId = cue; asked.text = String(r.summary ?? ''); asked.calls = 0; asked.report = r }
            } catch {}
          } else if (b.type === 'tool_use' && asked.triggerId) asked.calls++
          // A tool result is text, or blocks of it.
          else if (b.type === 'tool_result') asked.lastResult = typeof b.content === 'string' ? b.content
            : Array.isArray(b.content) ? b.content.map((x: any) => typeof x?.text === 'string' ? x.text : JSON.stringify(x)).join('') : JSON.stringify(b.content)
        }
      }
      if (asked.lastResult && results.at(-1) !== asked.lastResult) results.push(asked.lastResult)
      const next = asked.triggerId ? plan(asked)[asked.calls] : undefined
      if (next) calls.push({ ...next, triggerId: asked.triggerId })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      ev('message_start', { type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
      if (next) {
        ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${asked.calls}_${Date.now()}`, name: next.name, input: {} } })
        ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } })
      } else {
        ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } })
      }
      ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: next ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, calls, results, bodies,
    get requests() { return requests },
    close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()) })
  }
}

// ---------- the engine process ----------
export interface RunningEngine { p: ChildProcess; stderr: () => string; exited: Promise<number | null>; stop(): Promise<void> }

/** Starts the engine as the runner would: dsh on the daily profile in the bot workspace, attached to the bot host
 *  with the host token, initialized over the SDK protocol like Alcove's runtime. `dailyHost` is the bot host's
 *  daily-host endpoint (host:port); the engine reaches it through a local socket relayed to it. */
export async function launchEngine(kit: EngineKit, o: { cwd: string; dailyHost: string; token: string; modelUrl: string }): Promise<RunningEngine> {
  mkdirSync(o.cwd, { recursive: true })
  // A short path: a Unix socket path is limited to about 100 bytes.
  const sock = join(tmpdir(), `c6e-${randomBytes(4).toString('hex')}.sock`)
  const [h, port] = o.dailyHost.split(':')
  const relay = net.createServer(c => {
    const up = net.connect(Number(port), h)
    c.pipe(up); up.pipe(c)
    const end = () => { c.destroy(); up.destroy() }
    c.on('error', end); up.on('error', end); c.on('close', end); up.on('close', end)
  })
  await new Promise<void>((r, j) => { relay.once('error', j); relay.listen(sock, r) })
  const p = spawn(process.execPath, [kit.dsh, '--profile', 'daily'], {
    cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: kit.home, DAILY_TOOLS_HOST: sock, DAILY_TOOLS_HOST_TOKEN: o.token, DEEPSEEK_API_KEY: 'sk-e2e-org-bot', DEEPSEEK_BASE_URL: o.modelUrl }
  })
  let err = ''; p.stderr!.on('data', d => { err += d })
  const pending = new Map<number, [(v: any) => void, (e: Error) => void]>(); let id = 0
  // An engine that exits (it does on engine.idle) closes its stdin: a write racing that exit fails with EPIPE, which
  // unhandled would take this whole process down. The exit itself is what callers hear of: what was asked fails now.
  p.stdin!.on('error', () => {})
  const exited = new Promise<number | null>(r => p.once('exit', code => {
    for (const [, ko] of pending.values()) ko(new Error(`the engine exited (${code}); stderr: ${err.slice(-1500)}`))
    pending.clear()
    r(code)
  }))
  const send = (m: unknown) => { if (p.exitCode === null && p.signalCode === null && p.stdin!.writable) p.stdin!.write(JSON.stringify(m) + '\n') }
  createInterface({ input: p.stdout! }).on('line', line => {
    let m: any; try { m = JSON.parse(line) } catch { return }
    if (m.id !== undefined && pending.has(m.id)) { const [ok, ko] = pending.get(m.id)!; pending.delete(m.id); m.error ? ko(new Error(JSON.stringify(m.error))) : ok(m.result) }
    else if (m.id !== undefined && m.method) send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not handled' } })
  })
  const rpc = (method: string, params: unknown, ms: number) => new Promise<any>((ok, ko) => {
    if (p.exitCode !== null || p.signalCode !== null) return ko(new Error(`${method}: the engine has exited (${p.exitCode ?? p.signalCode})`))
    const i = ++id
    const t = setTimeout(() => { pending.delete(i); ko(new Error(`${method} timed out; stderr: ${err.slice(-1500)}`)) }, ms)
    pending.set(i, [v => { clearTimeout(t); ok(v) }, e => { clearTimeout(t); ko(e) }])
    send({ jsonrpc: '2.0', id: i, method, params })
  })
  const stop = async () => {
    if (p.exitCode === null) {
      await Promise.race([rpc('shutdown', null, 3000).catch(() => {}), exited])
      if (p.exitCode === null) p.kill('SIGTERM')
      await Promise.race([exited, new Promise(r => setTimeout(r, 5000))])
      if (p.exitCode === null) p.kill('SIGKILL')
    }
    await new Promise<void>(r => relay.close(() => r()))
  }
  try { await rpc('initialize', { cwd: o.cwd, provider: 'deepseek-official', model: 'deepseek-v4-flash' }, 90000) }
  catch (e) { await stop(); throw e }
  return { p, stderr: () => err, exited, stop }
}
