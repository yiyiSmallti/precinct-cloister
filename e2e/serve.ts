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
// CLOISTER_E2E_GITEA=1 adds an organisation code Issue's Gitea side (ADR 0011 C5; fake-gitea.ts): a fake Gitea that
// owns one repository acme/app (a real bare repository, default branch main, a tiny Go module), the project service
// wired to it (GITEA_URL, so /v1/projects/{p}/issues/{id}/branch and /v1/project/gitea/webhook exist), a second
// member, the creator and reviewer A (WeCom userid lisi, Gitea alice; enrolled here with a device of their own), and a
// project `app` with A as owner, the member above as B (Gitea bob) and acme/app bound (reviewer A). Then the variables
// file also has:
//   CLOISTER_E2E_GITEA           the fake Gitea's base URL; its control endpoints are under /_e2e/ (fake-gitea.ts:
//                                POST /_e2e/pulls, /_e2e/pulls/{n}/reviews, /_e2e/pulls/{n}/merge, /_e2e/pulls/{n}/close,
//                                /_e2e/sync, GET /_e2e/state, and POST /_e2e/creator-token below)
//   CLOISTER_E2E_REPO            acme/app
//   CLOISTER_E2E_REPO_DIR        the bare repository's folder (git push <dir> HEAD:refs/heads/issue-… works as well as
//                                the clone_url /branch answers, <gitea>/acme/app.git, over smart HTTP)
//   CLOISTER_E2E_APP_PROJECT     the project's id
//   CLOISTER_E2E_CREATOR_ID      A's user id; CLOISTER_E2E_MEMBER_ID B's (= CLOISTER_E2E_USER), for assigning
//   CLOISTER_E2E_CREATOR_TOKEN   an org token of A's device for the project API (create, assign, review). It lasts 15
//                                minutes: POST <gitea>/_e2e/creator-token answers {token} with a fresh one.
//   CLOISTER_E2E_DATABASE_URL    this run's database, for drivers that assert on state no API shows (project_outbox)
// B is a project member before B ever joins (their users row is made here; joining fills in the rest). Gitea logins:
// GITEA_USER_MAP {lisi: alice, <B>: bob}, so a review by alice on the PR's head counts as A's. The site's review bot
// is codex (uid 3, GITEA_REPO_REVIEWER_*, as on the live site): its marked reports go back to B's bot as rework.
// CLOISTER_E2E_FORGE=1 gives members Gitea accounts through access (API 1.15.0/1.16.0; forge-binding.ts): the fake
// Gitea (started for this if CLOISTER_E2E_GITEA is not set) keeps accounts, personal tokens and an OAuth app, and
// access makes accounts (CLOISTER_WECOM_AUTO_PROVISION) and binds the ones members have through that app, whose
// callback is the board's (the project service hands binding states on to access). Then the variables file also has
// CLOISTER_E2E_FORGE=1, CLOISTER_E2E_GITEA and CLOISTER_E2E_REPO; a driver makes accounts, signs the member's browser
// in and grants write permission on acme/app with the fake's control endpoints (fake-gitea.ts: /_e2e/accounts,
// /_e2e/browser, /_e2e/collaborators).
// Once every service is healthy it writes the variables those tests read to <env-file> as `export NAME='value'`
// lines (written to a temporary name and renamed, so a driver waiting for the file never reads half of it), then
// waits for SIGTERM or SIGINT, stops the services and drops its database.
import { randomBytes } from 'node:crypto'
import { chownSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { call, startCloud, type CloudEnv } from './cloud-env.ts'
import { GITEA_USERS, REVIEW_BOT, startFakeGitea } from './fake-gitea.ts'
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
/** CLOISTER_E2E_GITEA=1: the fake Gitea, and A, the second member who creates and reviews the code Issue. */
let gitea: Awaited<ReturnType<typeof startFakeGitea>> | undefined
const CREATOR = USER === 'lisi' ? 'wangwu' : 'lisi'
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
  await gitea?.close().catch(e => { console.error(e); code = 1 })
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
// The project service reads the integration at start, so the fake Gitea comes first; webhooks go to it once it is up.
let projectEnv: Record<string, string> | undefined, accessEnv: Record<string, string> | undefined
const forge = process.env.CLOISTER_E2E_FORGE === '1'
const forgeAdmin = 'e2e-gitea-admin-' + randomBytes(12).toString('hex')
const forgeApp = { clientId: 'e2e-board-' + randomBytes(6).toString('hex'), clientSecret: randomBytes(24).toString('hex') }
const tokenKey = randomBytes(32).toString('base64'), pat = 'e2e-reader-' + randomBytes(16).toString('hex')
if (process.env.CLOISTER_E2E_GITEA === '1' || forge) {
  gitea = await startFakeGitea({ tokenKey, pat, routes: { 'POST /_e2e/creator-token': async () => ({ token: await creatorToken() }) },
    ...forge ? { adminToken: forgeAdmin, oauth: forgeApp } : {} })
}
if (gitea && forge) accessEnv = {
  GITEA_ADMIN_TOKEN: forgeAdmin, CLOISTER_GITEA_ADMIN_URL: gitea.url, CLOISTER_GITEA_PUBLIC_URL: gitea.url, CLOISTER_WECOM_AUTO_PROVISION: 'true',
  CLOISTER_GITEA_OAUTH_CLIENT_ID: forgeApp.clientId, CLOISTER_GITEA_OAUTH_CLIENT_SECRET: forgeApp.clientSecret
}
if (gitea && process.env.CLOISTER_E2E_GITEA === '1') {
  projectEnv = {
    GITEA_URL: gitea.url, GITEA_PUBLIC_URL: gitea.url, GITEA_BOT: 'cloister-bot', GITEA_BOT_UID: '7', GITEA_READONLY_PAT: pat, GITEA_TOKEN_KEY: tokenKey,
    GITEA_USER_MAP: JSON.stringify({ [CREATOR]: GITEA_USERS.alice.login, [USER]: GITEA_USERS.bob.login }),
    GITEA_REPO_REVIEWER_LOGIN: REVIEW_BOT.login, GITEA_REPO_REVIEWER_UID: String(REVIEW_BOT.id)
  }
}
/** A's refresh token; each refresh hands out the next one, so refreshes take turns. */
let creatorRefresh = '', refreshing: Promise<string> = Promise.resolve('')
const creatorToken = () => refreshing = refreshing.catch(() => '').then(async () => {
  const g = await call('POST', `${env!.access}/v1/access/refresh`, { body: { refresh_token: creatorRefresh } })
  if (g.status !== 200) throw new Error(`refreshing the creator's token: ${g.status} ${g.bytes}`)
  creatorRefresh = g.json.refresh_token
  return g.json.org_token as string
})
try {
  env = await startCloud('serve', {
    bothost: true, project: true, sandbox, fakeOrch: true, fastPresence: true,
    members: [{ userid: USER, name: '张三', department: [2] }, ...projectEnv ? [{ userid: CREATOR, name: '李四', department: [2] }] : []],
    ...projectEnv ? { projectEnv } : {},
    ...accessEnv ? { accessEnv } : {},
    gatewayUrl: process.env.CLOISTER_E2E_GATEWAY_URL || undefined,
    // A caller that needs the member's cloud engine gone between turns (CLOISTER_DAILY_IDLE_S, default 300).
    ...process.env.CLOISTER_E2E_DAILY_IDLE_S ? { bothostEnv: { CLOISTER_DAILY_IDLE_S: process.env.CLOISTER_E2E_DAILY_IDLE_S } } : {}
  })
} catch (e) {
  // startCloud has stopped what it started; the fake Gitea is this file's.
  await gitea?.close().catch(() => {})
  throw e
}
if (asked) await stop(0)
// From here on everything is up, so nothing may fail without taking it down again: a variables file that cannot be
// written (a folder that is not there, no permission) would otherwise leave the services and the database behind.
try {
  let app: Record<string, string> = {}
  if (gitea && forge) {
    gitea.setRedirect(`${env.project}/v1/project/web/gitea/callback`)
    app = { CLOISTER_E2E_FORGE: '1', CLOISTER_E2E_GITEA: gitea.url, CLOISTER_E2E_REPO: gitea.repo }
  }
  if (gitea && projectEnv) {
    gitea.setHook(`${env.project}/v1/project/gitea/webhook`)
    // A joins with a device of their own (the WeCom sign-in below is B's from then on), creates the project, makes B a
    // member and the operator binds acme/app to it, as Gitea knows it (upstream id), with A as its reviewer.
    const a = await env.enroll(CREATOR, '李四的笔记本')
    creatorRefresh = a.refresh
    const created = await call('POST', `${env.project}/v1/projects`, { token: a.token, body: { name: 'app' } })
    if (created.status !== 201) throw new Error(`creating project app: ${created.status} ${created.bytes}`)
    const db = new pg.Client({ connectionString: env.databaseUrl })
    await db.connect()
    try {
      await db.query("INSERT INTO users(org_user_id, display_name, department) VALUES ($1, '张三', '2') ON CONFLICT DO NOTHING", [USER])
      const added = await call('POST', `${env.project}/v1/projects/${created.json.id}/members`, { token: a.token, body: { user_id: USER } })
      if (added.status !== 200) throw new Error(`adding ${USER} to project app: ${added.status} ${added.bytes}`)
      await db.query('INSERT INTO project_repos(project_id, repo, upstream_id, reviewer) VALUES ($1, $2, $3, $4)', [created.json.id, gitea.repo, gitea.repoId, CREATOR])
    } finally { await db.end() }
    app = { ...app, CLOISTER_E2E_GITEA: gitea.url, CLOISTER_E2E_REPO: gitea.repo, CLOISTER_E2E_REPO_DIR: gitea.dir, CLOISTER_E2E_APP_PROJECT: created.json.id,
      CLOISTER_E2E_CREATOR_ID: CREATOR, CLOISTER_E2E_CREATOR_TOKEN: a.token, CLOISTER_E2E_MEMBER_ID: USER, CLOISTER_E2E_DATABASE_URL: env.databaseUrl }
  }
  // The fake WeCom signs in this member for every authorize round trip the driver makes.
  env.wecom.setLogin(USER)
  const vars: Record<string, string> = {
    CLOISTER_E2E_PROJECT: env.project!, CLOISTER_E2E_ACCESS: env.access, CLOISTER_E2E_BOT: env.bothost!, CLOISTER_E2E_SYNC: env.sync, CLOISTER_E2E_ADMIN: env.adminToken,
    CLOISTER_E2E_USER: USER, CLOISTER_E2E_GATEWAY_SECRET: env.gatewaySecret, CLOISTER_E2E_DAILY_HOST: env.dailyHost,
    CLOISTER_E2E_SERVICE_TOKEN: env.serviceToken, CLOISTER_E2E_ORG: 'org_e2e', CLOISTER_E2E_WECOM: env.wecom.url,
    ...bot ? { CLOISTER_E2E_MODEL: bot.model.url } : {},
    ...sandbox ? { CLOISTER_E2E_TASKS: '1' } : {},
    ...app
  }
  const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`
  writeFileSync(file + '.tmp', Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}\n`).join(''), { mode: 0o600 })
  // Under sudo the driver is the user who ran it.
  if (process.env.SUDO_UID) chownSync(file + '.tmp', Number(process.env.SUDO_UID), Number(process.env.SUDO_GID ?? process.env.SUDO_UID))
  renameSync(file + '.tmp', file)
  console.log(`cloud up: access ${env.access}, bothost ${env.bothost}, sync ${env.sync}; variables in ${file}`)
} catch (e) {
  console.error(`could not set up or publish the variables to ${file}: ${(e as Error).message}`)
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
