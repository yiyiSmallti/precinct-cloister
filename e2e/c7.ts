#!/usr/bin/env node
// PRD 7 · C7: watchdog. A cloud task that goes in circles (the same tool call over and over) is paused; the owner's
// Router gets a `watchdog` Trigger and the owner is told on the client and on WeCom; it is audited, and done once per
// run. A task that reports nothing for too long is paused as stalled, while a task that works normally or waits for
// a person is left alone. The watchdog also probes the services and records one going down.
//
// As root with containerd (and Go) the tasks are real sandboxes run by the orchestrator (see cloud-env.ts; the test
// runner plays the spinning task). Otherwise a stand-in orchestrator keeps the tasks in the orchestrator's tables and
// this script plays the runner; the watchdog, bot host, access and sync are the real services either way.
// Report: e2e/report/c7.md (+ c7-events.json, c7-audit.json).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { call, conforms, openStream, reportDir, resetClock, sha, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const real = process.getuid?.() === 0 && process.env.C7_ORCH !== 'fake'
const STALL_S = 4, REPEAT_N = 5
const env = await startCloud('c7', {
  bothost: true, sandbox: real, fakeOrch: !real, fastPresence: true,
  watchdog: { WATCHDOG_TICK_MS: '500', WATCHDOG_REPEAT_N: String(REPEAT_N), WATCHDOG_STALL_S: String(STALL_S), WATCHDOG_HEALTH_MS: '500', WATCHDOG_HEALTH_FAILS: '2' }
})
const api = env.bothost!
const { wecom } = env
let stream: ReturnType<typeof openStream> | undefined
const artifacts: { events: Record<string, any[]>; audit: any[] } = { events: {}, audit: [] }
const admin = (path: string) => call('GET', env.access + path, { token: env.adminToken })
const stateOf = async (task: string) => (await env.svc('GET', `/internal/v1/tasks/${task}`)).json?.state as string | undefined
const eventsOf = async (task: string) => ((await env.svc('GET', `/internal/v1/tasks/${task}/events`)).json ?? []) as any[]

try {
  resetClock()
  step(`access, sync, bothost and watchdog up; orchestrator: ${real ? 'real, containerd sandboxes' : 'stand-in (no containerd here)'}`, true)
  // The edition policy holds proactive WeCom pushes outside 08:00-21:00 (Asia/Shanghai). This scenario is about the
  // watchdog telling the owner, not about that window (e2e/wecom.ts covers it), so it is lifted: otherwise the
  // push below is held, rightly, whenever this runs at night.
  const layer = (await admin('/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  const rules = structuredClone(layer.rules); delete rules.daily_bot.proactive_push_hours
  await call('PUT', `${env.access}/v1/admin/policy/layers/edition/${layer.target}`, { token: env.adminToken, body: { rules } })
  const A = await env.enroll('zhangsan', '张三的笔记本')
  stream = openStream(env.access, A.token)
  const s = stream
  await call('GET', `${api}/v1/bot/instances`, { token: A.token })
  await sleep(1200)
  const eng = new Engine(env.dailyHost, env.serviceToken)
  await eng.hello('zhangsan', 'dr_1')

  const health0 = await until(async () => { const h = (await admin('/v1/admin/health')).json as any[]; return ['access', 'bothost', 'orchestrator', 'sync', 'watchdog'].every(t => h?.find(x => x.target === t)?.ok) ? h : undefined })
  step('health panel (GET /v1/admin/health): access, bothost, orchestrator and sync are up, the watchdog has a heartbeat', !!health0, (await admin('/v1/admin/health')).json)

  // ---------- starting tasks ----------
  /** Starts a cloud task of zhangsan whose runner behaves as `kind` says. */
  const launch = async (kind: 'spin' | 'busy' | 'quiet' | 'wait' | 'nohash' | 'spin_refused' | 'spin_lost'): Promise<string> => {
    const ws = `ws_c7_${kind}`
    if (!real) {
      const f = env.fakeOrch!
      const task = await f.addTask('zhangsan', ws, `tkt_${kind}`)
      await f.emit(task, { type: 'progress', summary: 'runner up' })
      void (async () => {
        if (kind.startsWith('spin')) while ((await stateOf(task)) === 'running') { await f.emit(task, { type: 'progress', summary: 'read notes.md', tool: { name: 'read_file', args_hash: 'h_notes' } }); await sleep(300) }
        if (kind === 'busy') { for (let i = 1; i <= 8; i++) { await f.emit(task, { type: 'progress', summary: `step ${i}`, tool: { name: 'read_file', args_hash: `h_${i}` } }); await sleep(100) } await f.finish(task) }
        if (kind === 'nohash') { for (let i = 1; i <= 6; i++) { await f.emit(task, { type: 'progress', summary: `read file ${i}`, tool: { name: 'read_file' } }); await sleep(100) } await sleep(2000); await f.finish(task) }
        if (kind === 'quiet') await f.emit(task, { type: 'progress', summary: 'thinking' })
        if (kind === 'wait') await f.emit(task, { type: 'waiting', summary: 'waiting for input' })
      })().catch(e => console.error(`runner ${kind}: ${e}`))
      return task
    }
    const res = encodeURIComponent(`workspace:${ws}`)
    const lease = await call('POST', `${env.sync}/v1/leases/${res}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
    const note = Buffer.from(`# ${kind}\n`)
    await call('PUT', `${env.sync}/v1/sync/blobs/${sha(note)}`, { token: A.token, raw: note })
    await call('POST', `${env.sync}/v1/sync/workspaces/${ws}/revisions`, { token: A.token, body: { lease_token: lease.json.lease_token, parent: 0, entries: [{ path: 'notes.md', sha256: sha(note), size: note.length }] } })
    const r = await call('POST', `${api}/v1/tasks`, { token: A.token, body: {
      workspace_id: ws, revision: 1, ticket_id: `tkt_${kind}`, prompt: `C7 ${kind}`, tier: 'standard',
      mandate_ref: { mandate_id: `mdt_${kind}`, policy_version: 1, strength: 'explicit' }, data_class: 'internal'
    } })
    if (r.status !== 201) throw new Error(`dispatch ${kind}: ${r.status} ${JSON.stringify(r.json)}`)
    return r.json.task_id
  }
  const audits = async () => ((await admin('/v1/admin/audit?action=watchdog.pause')).json ?? []) as any[]
  const fromWatchdog = (task: string) => eng.triggers.filter(t => t.meta?.cloisterSource === 'watchdog' && t.meta.task_id === task)
  const notices = (task: string) => s.frames.filter(f => f.type === 'outbox.message' && f.message.actions?.some((a: any) => a.url === `alcove://task/${task}`))

  const busy = await launch('busy')
  const wait = await launch('wait')
  const nohash = await launch('nohash')
  const spin = await launch('spin')
  step('four cloud tasks of zhangsan are running: one working normally, one waiting for input, one whose runner names the tool but gives no digest of the arguments, one calling the same tool with the same arguments again and again', !!busy && !!wait && !!nohash && !!spin)

  // ---------- spinning task ----------
  const paused = await until(async () => (await stateOf(spin)) === 'paused', 60000)
  const evSpin = await eventsOf(spin); artifacts.events.spin = evSpin
  const pausedEv = evSpin.find(e => e.type === 'paused')
  const repeats = evSpin.filter(e => e.tool?.name === 'read_file' && e.tool.args_hash === 'h_notes').length
  step(`the spinning task is paused by the watchdog after ${REPEAT_N} identical tool calls in a row (paused event with a snapshot)`,
    !!paused && !!pausedEv?.snapshot_id && repeats >= REPEAT_N && evSpin.every(e => conforms('event', e)), evSpin.map(e => [e.type, e.summary]))
  const a1 = (await until(async () => { const a = (await audits()).filter(r => r.task_id === spin); return a.length ? a : undefined })) ?? []
  step('the pause is audited: origin watchdog, the task, on behalf of its owner, the rule and what was seen',
    a1.length === 1 && a1[0].origin === 'watchdog' && a1[0].actor === 'watchdog' && a1[0].on_behalf_of === 'zhangsan' && a1[0].resource === `task:${spin}` &&
    /^repeat: /.test(a1[0].reason) && a1[0].reason.includes('read_file') && conforms('audit-record', a1[0]), a1)
  const trg = await eng.waitTrigger(t => t.meta?.cloisterSource === 'watchdog' && t.meta.task_id === spin)
  step('the owner\'s Router gets a watchdog Trigger (not from a person) naming the task, its ticket, the rule and the snapshot',
    !!trg && trg.human === false && trg.meta.rule === 'repeat' && trg.meta.ticket_id === 'tkt_spin' && trg.meta.snapshot_id === pausedEv?.snapshot_id && trg.meta.notified === true &&
    trg.threads.some((t: any) => t.id === 'tkt_spin'), trg)
  const note = await s.waitFor(f => f.type === 'outbox.message' && f.message.actions?.some((a: any) => a.url === `alcove://task/${spin}`))
  const push = await until(() => wecom.sent.find(m => m.touser === 'zhangsan' && m.text?.includes(`alcove://task/${spin}`)))
  step('the owner is told without a model turn: a notice on the client with a link to the task, and a push on WeCom',
    !!note && note.message.kind === 'notice' && note.message.text.includes('已先暂停') && conforms('outbox-message', note.message) && !!push && push.text!.includes('查看任务：'), [note?.message, push])
  if (real) {
    const back = await s.waitFor(f => f.type === 'lease.changed' && f.lease?.resource === 'workspace:ws_c7_spin' && f.lease.holder?.id === A.device && f.lease.lease_token, 15000)
    const pulled = await call('GET', `${api}/v1/snapshots/${pausedEv?.snapshot_id}`, { token: A.token })
    step('the paused task gave the workspace lease back to the laptop, which can fetch the snapshot', !!back && pulled.status === 200 && conforms('snapshot', pulled.json), [back, pulled.json])
  }

  // ---------- stalled task ----------
  const quiet = await launch('quiet')
  const t0 = Date.now()
  const stalled = await until(async () => (await stateOf(quiet)) === 'paused', 60000)
  const aq = (await until(async () => { const a = (await audits()).filter(r => r.task_id === quiet); return a.length ? a : undefined })) ?? []
  const trgQ = await eng.waitTrigger(t => t.meta?.cloisterSource === 'watchdog' && t.meta.task_id === quiet)
  artifacts.events.quiet = await eventsOf(quiet)
  step(`a task that reports nothing for ${STALL_S}s (and is not waiting for anyone) is paused as stalled, audited, and its owner's Router is told`,
    !!stalled && Date.now() - t0 >= STALL_S * 1000 - 500 && /^stall: /.test(aq[0]?.reason ?? '') && trgQ?.meta.rule === 'stall', [aq, trgQ?.meta])

  // ---------- left alone ----------
  await sleep(2000)
  const evBusy = await eventsOf(busy); artifacts.events.busy = evBusy; artifacts.events.wait = await eventsOf(wait)
  step('the task that made eight different tool calls ran to its end and was never paused',
    (await stateOf(busy)) === 'finished' && !evBusy.some(e => e.type === 'paused') && evBusy.filter(e => e.tool).length === 8, evBusy.map(e => [e.type, e.summary]))
  const evNo = await eventsOf(nohash); artifacts.events.nohash = evNo
  step('six calls of one tool reported without args_hash, each with its own summary, are not taken for the same call: that task ran to its end too',
    (await until(async () => (await stateOf(nohash)) === 'finished', 10000)) === true && !evNo.some(e => e.type === 'paused') && evNo.filter(e => e.tool && !e.tool.args_hash).length === 6, evNo.map(e => [e.type, e.summary]))
  step(`the task waiting for input is still running long after ${STALL_S}s: waiting for a person is not a stall`,
    (await stateOf(wait)) === 'running' && Date.now() - new Date(artifacts.events.wait.at(-1).ts).getTime() > STALL_S * 1000, artifacts.events.wait.map(e => [e.type, e.ts]))
  const all = await audits(); artifacts.audit = all
  step('each paused run was acted on once: one audit record, one Trigger and one notice per task, also many ticks later',
    all.filter(r => r.task_id === spin).length === 1 && all.filter(r => r.task_id === quiet).length === 1 && all.length === 2 &&
    fromWatchdog(spin).length === 1 && fromWatchdog(quiet).length === 1 && notices(spin).length === 1 && notices(quiet).length === 1,
    { audit: all.length, triggers: [fromWatchdog(spin).length, fromWatchdog(quiet).length], notices: [notices(spin).length, notices(quiet).length] })

  // ---------- the pause is tied to the run, and a pause that was made is not lost ----------
  if (!real) {
    const f = env.fakeOrch!
    step('the watchdog names the run it wants paused (expected_run 1)', f.pauses.filter(p => p.task === spin || p.task === quiet).every(p => p.expected_run === 1 && p.status === 200), f.pauses)
    // The orchestrator refuses the first pause; before the watchdog retries, the owner pauses and resumes the task.
    f.faults.refusePauses = 1
    const sr = await launch('spin_refused')
    const refused = await until(() => f.pauses.find(p => p.task === sr && p.status === 503), 20000)
    const own = await env.svc('POST', `/internal/v1/tasks/${sr}/pause`)
    await sleep(600) // the stand-in runner of run 1 notices the pause and stops
    await f.resume(sr)
    await f.emit(sr, { type: 'waiting', summary: 'waiting for input in the resumed run' })
    const retried = await until(() => f.pauses.find(p => p.task === sr && p.expected_run === 1 && p.status === 409), 20000)
    await sleep(1500)
    step('a finding about run 1 does not stop run 2: the owner paused and resumed before the watchdog\'s retry, which is refused for the run (409) and dropped — no pause, audit record, Trigger or notice',
      !!refused && own.status === 200 && !!retried && (await stateOf(sr)) === 'running' && !(await audits()).some(r => r.task_id === sr) && fromWatchdog(sr).length === 0 && notices(sr).length === 0,
      { pauses: f.pauses.filter(p => p.task === sr), state: await stateOf(sr) })
    // The orchestrator makes the pause but its answer is lost; the retry finds the task paused in that run.
    f.faults.loseAnswers = 1
    const sl = await launch('spin_lost')
    const lost = await until(() => f.pauses.find(p => p.task === sl && p.status === 0), 20000)
    const told = await eng.waitTrigger(t => t.meta?.cloisterSource === 'watchdog' && t.meta.task_id === sl, 30000)
    const al = (await until(async () => { const a = (await audits()).filter(r => r.task_id === sl); return a.length ? a : undefined })) ?? []
    await sleep(1500)
    step('a pause whose answer was lost is still followed through: the retry sees the task paused in that run, and the audit record, the Trigger and the notice are made once',
      !!lost && (await stateOf(sl)) === 'paused' && !!told && !!told.meta.snapshot_id && al.length === 1 && (await audits()).filter(r => r.task_id === sl).length === 1 &&
      fromWatchdog(sl).length === 1 && notices(sl).length === 1, { pauses: f.pauses.filter(p => p.task === sl), audit: al })
  }

  // ---------- health ----------
  const syncProc = env.procs.find(p => p.name === 'sync')!
  syncProc.p.kill('SIGTERM'); await syncProc.exited
  const down = await until(async () => ((await admin('/v1/admin/health')).json as any[]).find(x => x.target === 'sync' && x.ok === false), 15000)
  const downAudit = await until(async () => ((await admin('/v1/admin/audit?action=watchdog.health_down')).json as any[]).find(r => r.resource === 'service:sync'))
  const others = (await admin('/v1/admin/health')).json as any[]
  step('sync is stopped: the health panel shows it down while the others stay up, and the change is audited (watchdog.health_down, result error)',
    !!down && !!downAudit && downAudit.result === 'error' && conforms('audit-record', downAudit) && ['access', 'bothost', 'orchestrator', 'watchdog'].every(t => others.find(x => x.target === t)?.ok), [others, downAudit])
  eng.close()
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await stream?.close()
  writeFileSync(join(reportDir, 'c7-events.json'), JSON.stringify(artifacts.events, null, 2))
  writeFileSync(join(reportDir, 'c7-audit.json'), JSON.stringify(artifacts.audit, null, 2))
  await env.stop()
}

const failed = writeReport('c7.md', `C7 watchdog：打转与停滞的任务被暂停，Router 收到 Trigger，用户收到通知；健康探测（编排器：${real ? '真实 containerd 沙盒' : '替身'}）`,
  '工件：`c7-events.json`（四个任务的事件序列）、`c7-audit.json`（watchdog 的暂停审计）。' +
  (real ? '任务是编排器起的真实沙盒，打转由沙盒里的测试 runner 扮演。' : '本次没有 containerd：编排器是替身（任务与事件写在编排器自己的表里，脚本扮演 runner），watchdog、bothost、access、sync 是真实服务。') +
  '引擎是替身，直连 bothost 的 daily 宿主端口。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C7 FAILED' : 'C7 passed'} — report: e2e/report/c7.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
