#!/usr/bin/env node
// Keeps the e2e cloud up for a driver that lives in another repository: precinct-dovetail's cloister plugin runs its
// own end-to-end tests (plugins/alcove/cloister/internal/core/real*_test.go: join, approval, policy, turns, org
// workspaces, local tasks, leaving) against real access, sync and bothost. The orchestrator is the stand-in, so this
// needs neither containerd nor root, unless CLOISTER_E2E_SANDBOX=1: then cloud tasks run in real sandboxes (the
// orchestrator itself, with e2e/sandbox/runner.js as the runner; root, containerd and Go, as for C3), the stand-in only
// takes the member's daily runner, and the variables say CLOISTER_E2E_TASKS=1. Run as root through sudo, the variables
// file is handed to the user who ran sudo.
//
// Usage: node serve.ts <env-file>     Needs DATABASE_URL.
// CLOISTER_E2E_GATEWAY_URL, when set, is the gateway address devices are told: a driver that runs a real Gatehouse
// picks where it will listen first, starts this, then starts Gatehouse there with the access address and
// CLOISTER_E2E_GATEWAY_SECRET from <env-file>. Unset, devices are told an address nothing answers at.
// CLOISTER_E2E_DAILY_IDLE_S, when set, is how long the member's cloud engine stays without traffic (CLOISTER_DAILY_IDLE_S).
// CLOISTER_E2E_ENGINE=1 makes the member's cloud bot real: when the bot host asks the orchestrator for the member's
// daily runner, the daily-tools engine (built from DOVETAIL_DIR, or the package CLOISTER_E2E_DAILY_TGZ packed from it,
// in the dsh under DSH_NODE_MODULES; real-engine.ts)
// starts where the runner would, on a fake model that sets a reminder for "N 秒后提醒我…", takes "派到云端：…" as work
// (a Ticket, which goes to the member's device as a local task card while one is online, where the member may send it
// to the cloud), tells the member a worker's result and what it asks of them, and otherwise answers "收到：…". Building it takes a minute or two before anything else starts. Unset, no runner ever starts. The fake
// model is at CLOISTER_E2E_MODEL then: GET /_fake/requests?from=N gives {count, bodies}, the model requests from the
// N-th on as the engine sent them.
// CLOISTER_E2E_LOG_DIR, when set, is where every service's log and each cloud engine's stderr are written once this
// stops (<service>.log, engine-<n>.log), for telling what the cloud did in a run that failed.
// The fake WeCom is at CLOISTER_E2E_WECOM: a driver says something as the member and reads what was sent there
// (fake-wecom.ts, /_fake/say, /_fake/click and /_fake/sent).
// CLOISTER_E2E_REAL_BOT=<file with WECOM_BOT_ID and WECOM_BOT_SECRET> puts a real smart bot in its place for trying the
// chain by hand in real WeCom, with CLOISTER_E2E_MEMBER the userid of whoever talks to it (enrolled as usual, e.g. with
// an invite code) and usually CLOISTER_E2E_ENGINE=1, so the member's cloud bot answers.
// Once every service is healthy it writes the variables those tests read to <env-file> as `export NAME='value'`
// lines (written to a temporary name and renamed, so a driver waiting for the file never reads half of it), then
// waits for SIGTERM or SIGINT, stops the services and drops its database.
import { chownSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCloud, type CloudEnv } from './cloud-env.ts'
import { hostToken } from './engine.ts'
import { launchEngine, prepareEngine, startFakeModel, type EngineKit, type RunningEngine, type ToolCall } from './real-engine.ts'

const file = process.argv[2]
if (!file) { console.error('usage: node serve.ts <env-file>'); process.exit(2) }
// CLOISTER_E2E_MEMBER is the member's WeCom userid, for a real smart bot (CLOISTER_E2E_REAL_BOT, cloud-env.ts): the
// one who talks to it in WeCom. The driver enrolls them as usual.
const USER = process.env.CLOISTER_E2E_MEMBER || 'zhangsan'
// A driver that gives up (its own timeout, an interrupt) may stop this while the services are still coming up. By
// then startCloud has created the database and started some of them, so the signal is only noted until it returns;
// then everything it started is stopped as usual. Without a handler Node would exit at once and leave them behind.
let env: CloudEnv | undefined
let stopping = false, asked = false
let bot: { kit: EngineKit; work: string; model: Awaited<ReturnType<typeof startFakeModel>>; engine?: RunningEngine; watch?: NodeJS.Timeout } | undefined
/** Every engine started, for CLOISTER_E2E_LOG_DIR. */
const engines: RunningEngine[] = []
/** The time of day, before each line this prints about the engine. */
const at = () => new Date().toISOString().slice(11, 23)
/** Writes the logs to CLOISTER_E2E_LOG_DIR; best effort, a run that failed is not to fail again here. */
const keepLogs = () => {
  const dir = process.env.CLOISTER_E2E_LOG_DIR
  if (!dir) return
  try {
    mkdirSync(dir, { recursive: true })
    for (const r of env?.procs ?? []) writeFileSync(join(dir, `${r.name}.log`), r.log)
    engines.forEach((e, i) => writeFileSync(join(dir, `engine-${i + 1}.log`), e.stderr()))
  } catch (e) { console.error(`could not keep the logs in ${dir}: ${(e as Error).message}`) }
}
const stop = async (code: number) => {
  if (stopping || !env) return
  stopping = true
  if (bot) {
    clearInterval(bot.watch)
    await bot.engine?.stop().catch(e => { console.error(e); code = 1 })
    await bot.model.close()
    rmSync(bot.work, { recursive: true, force: true })
  }
  await env.stop().catch(e => { console.error(e); code = 1 })
  keepLogs()
  process.exit(code)
}
const onSignal = () => { asked = true; void stop(0) }
process.on('SIGTERM', onSignal)
process.on('SIGINT', onSignal)

if (process.env.CLOISTER_E2E_ENGINE === '1') {
  const work = mkdtempSync(join(tmpdir(), 'serve-bot-'))
  let kit: EngineKit
  // Synchronous builds: a signal that comes meanwhile is handled once this returns.
  try { kit = prepareEngine(work) }
  catch (e) {
    console.error(`could not prepare the engine: ${(e as any).stderr ?? ''}${(e as Error).message}`)
    rmSync(work, { recursive: true, force: true })
    process.exit(2)
  }
  if (asked) { rmSync(work, { recursive: true, force: true }); process.exit(0) }
  /** The threads a finished ticket followed, read once its result went out, by report cue. */
  const following = new Map<string, string[]>()
  const model = await startFakeModel(a => {
    const reply = (text: string): ToolCall => ({ name: 'orchestrator_reply', input: { trigger_id: a.triggerId, purpose: 'answer', text } })
    const done: ToolCall = { name: 'orchestrator_route', input: { decisions: [{ kind: 'ignore', trigger_id: a.triggerId, reason: '已答复' }] } }
    if (a.report) {
      // A worker's report relayed to the bot: a result and a question for the member go out, progress does not.
      const r = a.report, ticket = r.ticket?.ticket_id
      // Told the result, the bot is done with the work. The ticket follows the threads of the message it came from, the
      // member's own conversations (a WeCom message is on the member's main thread and their WeCom one), where it would
      // take every later message as its own (a person's message resumes an ended ticket that follows the thread, and only
      // its worker may answer it). So the bot reads which threads the ticket follows and lets go of each before it tells
      // the member: once the result is in WeCom, the member's next message is nobody's (it may come at once, and a new
      // candidate ends this plan).
      if (r.kind === 'worker_report' && r.state === 'ready') {
        if (a.calls === 1 && !following.has(a.triggerId)) {
          let threads: string[] = []
          try { threads = (JSON.parse(a.lastResult).threads ?? []).map((t: { thread: string }) => t.thread) } catch {}
          following.set(a.triggerId, threads)
        }
        const left = following.get(a.triggerId)
        return [{ name: 'orchestrator_read', input: { resource: `ticket/${ticket}` } },
          ...(left ?? []).map(thread => ({ name: 'orchestrator_thread_unsubscribe', input: { thread } })),
          ...(left ? [{ name: 'orchestrator_reply', input: { ticket_id: ticket, purpose: 'result', text: `任务「${r.ticket?.title}」做完了：${r.summary}` } }] : [])]
      }
      if (r.kind === 'worker_attention' && r.ticket?.attention?.question)
        return [{ name: 'orchestrator_reply', input: { ticket_id: ticket, purpose: 'attention', human_action: r.ticket.attention.question, text: r.ticket.attention.question } }]
      return []
    }
    const work = /^派到云端[:：]\s*(.+)$/.exec(a.text.trim())
    if (work) return [{ name: 'orchestrator_route', input: { decisions: [{ kind: 'accept', trigger_id: a.triggerId, title: work[1], worktree_name: 'cloud-task',
      acknowledgement: `好的，「${work[1]}」交给工作任务去做，你在客户端上确认在哪儿跑。` }] } }]
    const m = /(\d+)\s*秒后提醒我(.+?)[。.!！]?$/.exec(a.text.trim())
    if (!m) return [reply(`收到：${a.text.trim()}`), done]
    // The time is worked out when the model asks for the reminder, as a model reading the clock would.
    const at = new Date(Date.now() + Number(m[1]) * 1000).toISOString()
    return [{ name: 'schedule_create', input: { at, timezone: 'Asia/Shanghai', kind: 'notify', text: `提醒：${m[2]}`, trigger_id: a.triggerId } },
      reply(`好的，${m[1]} 秒后提醒你${m[2]}。`), done]
  })
  bot = { kit, work, model }
}

const sandbox = process.env.CLOISTER_E2E_SANDBOX === '1'
env = await startCloud('serve', {
  bothost: true, project: true, sandbox, fakeOrch: true, fastPresence: true,
  members: [{ userid: USER, name: '张三', department: [2] }],
  gatewayUrl: process.env.CLOISTER_E2E_GATEWAY_URL || undefined,
  // A caller that needs the member's cloud engine gone between turns (CLOISTER_DAILY_IDLE_S, default 300).
  ...process.env.CLOISTER_E2E_DAILY_IDLE_S ? { bothostEnv: { CLOISTER_DAILY_IDLE_S: process.env.CLOISTER_E2E_DAILY_IDLE_S } } : {}
})
if (asked) await stop(0)
// From here on everything is up, so nothing may fail without taking it down again: a variables file that cannot be
// written (a folder that is not there, no permission) would otherwise leave the services and the database behind.
try {
  // The fake WeCom signs in this member for every authorize round trip the driver makes.
  env.wecom.setLogin(USER)
  const vars: Record<string, string> = {
    CLOISTER_E2E_PROJECT: env.project!, CLOISTER_E2E_ACCESS: env.access, CLOISTER_E2E_BOT: env.bothost!, CLOISTER_E2E_SYNC: env.sync, CLOISTER_E2E_ADMIN: env.adminToken,
    CLOISTER_E2E_USER: USER, CLOISTER_E2E_GATEWAY_SECRET: env.gatewaySecret, CLOISTER_E2E_DAILY_HOST: env.dailyHost,
    CLOISTER_E2E_SERVICE_TOKEN: env.serviceToken, CLOISTER_E2E_ORG: 'org_e2e', CLOISTER_E2E_WECOM: env.wecom.url,
    ...bot ? { CLOISTER_E2E_MODEL: bot.model.url } : {},
    ...sandbox ? { CLOISTER_E2E_TASKS: '1' } : {}
  }
  const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`
  writeFileSync(file + '.tmp', Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}\n`).join(''), { mode: 0o600 })
  // Under sudo the driver is the user who ran it.
  if (process.env.SUDO_UID) chownSync(file + '.tmp', Number(process.env.SUDO_UID), Number(process.env.SUDO_GID ?? process.env.SUDO_UID))
  renameSync(file + '.tmp', file)
  console.log(`cloud up: access ${env.access}, bothost ${env.bothost}, sync ${env.sync}; variables in ${file}`)
} catch (e) {
  console.error(`could not publish the variables to ${file}: ${(e as Error).message}`)
  await stop(1)
}

// The member's runner: started when the bot host asks for it, stopped when it says to stop. One member, one engine.
if (bot) {
  const b = bot, orch = env.fakeOrch!
  let asks = 0, stops = 0, runs = 0, busy = false
  b.watch = setInterval(async () => {
    if (busy || stopping) return
    busy = true
    try {
      if (orch.dailyStopped.length > stops) {
        stops = orch.dailyStopped.length
        await b.engine?.stop()
        b.engine = undefined
      }
      if (orch.dailyAsked.length > asks) {
        asks = orch.dailyAsked.length
        if (!b.engine || b.engine.p.exitCode !== null) {
          const e = b.engine = await launchEngine(b.kit, { cwd: join(b.work, 'bot'), dailyHost: env!.dailyHost, token: hostToken(env!.serviceToken, USER, `dr_${USER}_${++runs}`), modelUrl: b.model.url })
          engines.push(e)
          console.log(`${at()} daily engine ${runs} attached for ${USER}`)
          void e.exited.then(code => { if (!stopping && b.engine === e) console.error(`${at()} daily engine exited (${code}):\n${e.stderr().slice(-4000)}`) })
        } else console.log(`${at()} daily runner asked for ${USER} while engine ${runs} still runs: none started`)
      }
    } catch (e) {
      console.error(`${at()} daily engine: ${(e as Error).message}`)
    } finally { busy = false }
  }, 200)
}

// A service that dies takes the run with it: the driver would otherwise wait on a dead endpoint.
for (const r of env.procs) void r.exited.then(() => { if (!stopping) { console.error(`${r.name} exited:\n${r.log.slice(-4000)}`); void stop(1) } })
