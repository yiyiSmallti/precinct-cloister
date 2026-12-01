#!/usr/bin/env node
// PRD 7 · C7: watchdog. A cloud task that goes in circles (the same tool call over and over) is paused; the owner's
// Router gets a `watchdog` Trigger and the owner is told on the client and on WeCom; it is audited, and done once per
// run. A task that reports nothing for too long is paused as stalled, while a task that works normally or waits for
// a person is left alone. The member bot's tickets, as the bot-workspace change stream says them: one whose worker has
// not reported for too long, and one whose worker ends turn after turn without reporting, are told to the Router and
// the owner (nothing is stopped), once per quiet spell; a ticket that reports, or waits for someone, is left alone.
// The watchdog also probes the services and records one going down.
//
// As root with containerd (and Go) the tasks are real sandboxes run by the orchestrator (see cloud-env.ts; the test
// runner plays the spinning task). Otherwise a stand-in orchestrator keeps the tasks in the orchestrator's tables and
// this script plays the runner; the watchdog, bot host, access and sync are the real services either way.
// Report: e2e/report/c7.md (+ c7-events.json, c7-audit.json).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { call, conforms, openStream, reportDir, resetClock, sha, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { Engine, until } from './engine.ts'

const real = process.getuid?.() === 0 && process.env.C7_ORCH !== 'fake'
const STALL_S = 4, REPEAT_N = 5, SILENT_S = 4, TURNS_N = 3
const env = await startCloud('c7', {
  bothost: true, sandbox: real, fakeOrch: !real, fastPresence: true,
  watchdog: { WATCHDOG_TICK_MS: '500', WATCHDOG_REPEAT_N: String(REPEAT_N), WATCHDOG_STALL_S: String(STALL_S), WATCHDOG_HEALTH_MS: '500', WATCHDOG_HEALTH_FAILS: '2',
    WATCHDOG_TICKET_SILENT_S: String(SILENT_S), WATCHDOG_TICKET_TURNS_N: String(TURNS_N) }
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

  // ---------- member bot tickets (the change stream) ----------
  {
    const bl = await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('bot:zhangsan')}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
    const now = () => new Date().toISOString()
    const ticket = (id: string, a: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      table: 'ticket', pk: id, op: 'update', origin_instance: 'bi_dev_c7', at: now(),
      row: { id, value: JSON.stringify({ id, title: id, assignments: [{ id: `as_${id}`, state: 'running', createdAt: now(), startedAt: now(), ...a }], inputs: [], undelivered: [], channels: [],
        createdAt: now(), updatedAt: now(), origin: { triggerId: 'trg_c7', triggerIds: ['trg_c7'] }, ...extra }) }
    })
    const push = (changes: any[]) => call('POST', `${env.sync}/v1/sync/bot/changes`, { token: A.token, body: { lease_token: bl.json?.lease_token, changes } })
    const said = now()
    const first = await push([
      ticket('tk_silent', { report: { state: 'progress', summary: '开始整理', at: said } }),
      ticket('tk_wait', { report: { state: 'waiting', summary: '等用户回复', at: said } }),
      ticket('tk_asked', { report: { state: 'progress', summary: '查资料', at: said } }, { attention: { id: 'att_1', question: '要哪个版本？' } }),
      ticket('tk_busy', { report: { state: 'progress', summary: 'step 0', at: said } }),
      ticket('tk_turns', { report: { state: 'progress', summary: '开始', at: said } })
    ])
    // tk_turns: three turns end, no new report. tk_busy: a new report every second.
    for (let i = 1; i <= TURNS_N; i++) { await sleep(150); await push([ticket('tk_turns', { report: { state: 'progress', summary: '开始', at: said }, idleAt: now() })]) }
    const t0 = Date.now()
    for (let i = 1; Date.now() - t0 < (SILENT_S + 3) * 1000; i++) { await sleep(1000); await push([ticket('tk_busy', { report: { state: 'progress', summary: `step ${i}`, at: now() } })]) }
    const told = (id: string) => eng.triggers.filter(t => t.meta?.cloisterSource === 'watchdog' && t.meta.ticket_id === id && !t.meta.task_id)
    const quiet = s.frames.filter(f => f.type === 'outbox.message' && f.message.kind === 'notice' && f.message.text.includes('没有进展'))
    await until(async () => told('tk_silent').length && told('tk_turns').length ? true : undefined, 10000)
    step(`a bot ticket whose worker reported nothing for ${SILENT_S} s is told (rule silent); one whose worker ended ${TURNS_N} turns without a report is told at once (rule turns)`,
      first.status === 200 && told('tk_silent')[0]?.meta.rule === 'silent' && told('tk_turns')[0]?.meta.rule === 'turns' && told('tk_turns')[0].text.includes('没有停下'), [first.json, told('tk_silent'), told('tk_turns')])
    await sleep(3000)
    const notes = s.frames.filter(f => f.type === 'outbox.message' && f.message.kind === 'notice' && f.message.text.includes('没有进展'))
    const tAudit = ((await admin('/v1/admin/audit?action=watchdog.ticket')).json ?? []) as any[]
    step('the owner gets a notice per ticket (no task link: nothing was paused), audited (watchdog.ticket), and only once per quiet spell',
      notes.length === 2 && quiet.length <= 2 && told('tk_silent').length === 1 && told('tk_turns').length === 1 && tAudit.length === 2 && tAudit.every(r => conforms('audit-record', r)) &&
      notes.every(f => !f.message.actions?.length), { notes: notes.map(f => f.message.text), audit: tAudit })
    step('a ticket that keeps reporting, one waiting for the person (waiting report, open question) is left alone',
      !told('tk_busy').length && !told('tk_wait').length && !told('tk_asked').length, eng.triggers.filter(t => t.meta?.cloisterSource === 'watchdog').map(t => t.meta))
    await push([ticket('tk_silent', { report: { state: 'progress', summary: '整理完一半', at: now() } })])
    const again = await until(async () => told('tk_silent').length === 2 ? true : undefined, (SILENT_S + 6) * 1000)
    step('a new report starts a new quiet spell: silent again, told again', !!again && told('tk_silent')[1].meta.rule === 'silent', told('tk_silent').map(t => t.meta))

    // Notices claimed while the bot host could not be reached wait in watchdog_ticket_actions. By the time it is back,
    // the spell may be over: tk_silent reported since (its mark now is a later report's), tk_gone is no ticket any more.
    // Those are not sent.
    const wdb = new pg.Client({ connectionString: env.databaseUrl }); await wdb.connect()
    try {
      await wdb.query(`INSERT INTO watchdog_ticket_actions(org_user_id, ticket_id, assignment_id, mark, rule, detail, state) VALUES
        ('zhangsan', 'tk_silent', 'as_tk_silent', '2000-01-01T00:00:00.000Z', 'silent', '已经 30 分钟没有报告进展', 'claimed'),
        ('zhangsan', 'tk_gone', 'as_tk_gone', $1, 'turns', '连续 8 个回合没有报告进展', 'claimed')`, [said])
      const silentBefore = told('tk_silent').length
      const settled = await until(async () => {
        const rows = (await wdb.query("SELECT ticket_id, state FROM watchdog_ticket_actions WHERE (ticket_id, mark) IN (('tk_silent', '2000-01-01T00:00:00.000Z'), ('tk_gone', $1))", [said])).rows
        return rows.length === 2 && rows.every(r => r.state !== 'claimed') ? rows : undefined
      }, 10000)
      step('a notice claimed while the bot host was away is dropped when the spell is over by then (the ticket reported since, or is gone): nobody is told a moving ticket is stuck',
        !!settled && settled.every((r: any) => r.state === 'dropped') && told('tk_silent').length === silentBefore && !told('tk_gone').length, { settled, silent: told('tk_silent').length, silentBefore, gone: told('tk_gone').length })
    } finally { await wdb.end() }

    // The member's bot workspace is purged (as on leaving, DELETE /v1/sync/bot by the bot host): the stream starts over
    // at seq 1. What the watchdog projected from the old one goes with it, so the new stream is read from its start and
    // the old tickets are not told about again.
    const purge = await fetch(`${env.sync}/v1/sync/bot`, { method: 'DELETE', headers: { authorization: `Bearer ${env.serviceToken}`, 'x-cloister-on-behalf-of': 'zhangsan' } })
    const bl2 = await call('POST', `${env.sync}/v1/leases/${encodeURIComponent('bot:zhangsan')}/acquire`, { token: A.token, body: { holder: { kind: 'device', id: A.device } } })
    const push2 = (changes: any[]) => call('POST', `${env.sync}/v1/sync/bot/changes`, { token: A.token, body: { lease_token: bl2.json?.lease_token, changes } })
    const fresh = now()
    const restarted = await push2([ticket('tk_after', { report: { state: 'progress', summary: '重新开始', at: fresh } })])
    for (let i = 1; i <= TURNS_N; i++) { await sleep(150); await push2([ticket('tk_after', { report: { state: 'progress', summary: '重新开始', at: fresh }, idleAt: now() })]) }
    const after = await until(async () => told('tk_after').length ? true : undefined, 10000)
    await sleep((SILENT_S + 3) * 1000)
    step('the member\'s bot workspace is purged and starts over (seq from 1): a ticket on the new stream is told (rule turns), the old stream\'s tickets are not told about again',
      purge.status === 200 && restarted.status === 200 && restarted.json?.last_seq <= TURNS_N + 1 && !!after && told('tk_after')[0].meta.rule === 'turns' &&
      told('tk_silent').length === 2 && told('tk_turns').length === 1,
      { purge: purge.status, last_seq: restarted.json?.last_seq, after: told('tk_after').map(t => t.meta), silent: told('tk_silent').length, turns: told('tk_turns').length })
  }

  if (env.fakeOrch && !real) {
    const f = env.fakeOrch
    const waiting: string[] = []
    for (const state of ['waiting', 'blocked', 'ready']) {
      const task = await f.addTask('zhangsan', 'ws_c7_report_' + state, 'tkt_c7_report_' + state)
      await f.emit(task, {type:'report', summary:state, report:{state, summary:state,
        ...(state === 'ready' ? {deliverable:{kind:'answer',text:'待评审答复'}} : {})}})
      waiting.push(task)
    }
    const working = await f.addTask('zhangsan', 'ws_c7_report_progress', 'tkt_c7_report_progress')
    await f.emit(working, {type:'report', summary:'working', report:{state:'progress',summary:'working'}})
    const stalled = await until(async () => (await stateOf(working)) === 'paused', 15000)
    const states = await Promise.all(waiting.map(stateOf))
    step('structured waiting, blocked and ready remain running without a pause; a silent progress report still stalls',
      !!stalled && states.every(s => s === 'running') && !f.pauses.some(p => waiting.includes(p.task)), {states, stalled})
    for (const task of waiting) await f.finish(task)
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
