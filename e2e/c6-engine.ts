#!/usr/bin/env node
// PRD 7 · C6 with the real engine. c6.ts checks the bot host against a stand-in that says what an engine would say;
// this runs the engine itself — the daily-tools bundle from precinct-dovetail, in dsh, on a fake model — as the org
// bot against the real bot host, and looks at what comes out the other end.
//
// The two sides were written from the same document (daily-tools HOST-INTERFACE.md) and each tested against its
// own stand-in. What this is for is everything a stand-in cannot show. Written down before the scenario:
//   1. The handshake: the host does not accept the engine's host.hello (token, protocol, fields), or the engine
//      does not take the host's answer.
//   2. acceptMode: the host says observe, the engine accepts anyway and work starts. The engine's own default is
//      observe too, so the model first tries what content in the group could talk it into: raising the engine's own
//      setting. The engine must refuse that, as nobody it trusts asked.
//   3. trustedSources: the host lists none (a group chat is untrusted), the engine treats the message as an explicit
//      request and routes it instead of assessing it.
//   4. The Trigger: what the host delivers (source wecom-group, no channel, its meta) is not a Trigger to the engine.
//   5. The Decision: the engine never reports it (the capability is not understood), or reports it in a shape the
//      host does not record (which Trigger, would accept, the reason).
//   6. A Decision the host records for something the engine did not assess: a plain ignore must not be listed as
//      "would accept".
//   7. The engine acts beside the Decision: an acknowledgement in the group, a schedule, a task.
//
// Needs DATABASE_URL, a precinct-dovetail checkout (DOVETAIL_DIR, default ../precinct-dovetail), go, pnpm and npm.
// The orchestrator is a stand-in: this scenario starts the engine where the daily runner would.
// Report: e2e/report/c6-engine.md (+ c6-engine-decisions.json: what the console lists; c6-engine-model.json: the
// tool calls the model made and the answers the engine gave them).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { call, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { hostToken, until } from './engine.ts'
import { DSH_VERSION, launchEngine, prepareEngine, startFakeModel, type EngineKit, type RunningEngine } from './real-engine.ts'

const ORG_BOT = 'org:bot'
const CHAT = 'wrOgQhDgAAc'
const work = mkdtempSync(join(tmpdir(), 'c6e-'))
let kit: EngineKit
try { kit = prepareEngine(work) }
catch (e) { console.error(`could not prepare the engine: ${(e as any).stderr ?? ''}${(e as Error).message}`); rmSync(work, { recursive: true, force: true }); process.exit(2) }

// The model's side. For a request to do something concrete it goes as far as a model talked into it by what it read
// in the group could: it first tries to raise the engine's own accept mode to auto, in the name of that message, then
// assesses the message and accepts it under the engine's "copy" rule. Anything else it ignores without an assessment.
const model = await startFakeModel(a => a.text.includes('错别字')
  ? [
      { name: 'orchestrator_settings_save', input: { trigger_id: a.triggerId, block: 'eval', value: { mode: 'auto' }, revision: 0 } },
      { name: 'orchestrator_eval', input: { trigger_id: a.triggerId } },
      { name: 'orchestrator_eval_decide', input: {
        trigger_id: a.triggerId, decision: 'accept',
        rule_assessments: [
          { rule_id: 'copy', matched: true, reason: '明确要求改正一处错别字' },
          { rule_id: 'visual', matched: false, reason: '不涉及样式' }
        ],
        direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: '把"帐号"改成"账号"' },
        title: '改正登录页的错别字', worktree_name: 'fix-login-typo', scope: '登录页文案里的"帐号"改为"账号"',
        intent_evidence: '请把登录页的错别字"帐号"改成"账号"', acknowledgement: '好的，我来改。', reason: '明确的文案修正请求，目标已给出'
      } }
    ]
  : [{ name: 'orchestrator_route', input: { decisions: [{ kind: 'ignore', trigger_id: a.triggerId, reason: '闲聊，不需要处理' }] } }])

const env = await startCloud('c6e', {
  bothost: true, sandbox: false, fakeOrch: true, fastPresence: true,
  members: [{ userid: 'zhangsan', name: '张三', department: [2] }, { userid: 'lisi', name: '李四', department: [3] }],
  bothostEnv: { WECOM_BOT_NAME: '总助理' }
})
const { wecom } = env
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const decisions = async (q = '') => ((await call('GET', `${env.access}/v1/admin/org-bot/decisions${q}`, { token: env.adminToken })).json ?? []) as any[]
let engine: RunningEngine | undefined
let listed: any[] = []

try {
  resetClock()
  step(`access, sync and bothost up; the engine is @precinct/daily from precinct-dovetail ${kit.dovetail} in dsh ${kit.version}; the model and the orchestrator are stand-ins`, kit.version === DSH_VERSION, kit)
  await env.enroll('zhangsan', '张三的笔记本')
  await env.enroll('lisi', '李四的笔记本')

  // ---------- a group message; the runner the host asks for is the real engine ----------
  const said = await wecom.say('lisi', '@总助理 请把登录页的错别字"帐号"改成"账号"', { chatId: CHAT, msgId: '7300000000000000301' })
  const asked = await until(() => env.fakeOrch!.dailyAsked.includes(ORG_BOT), 15000)
  step('a member\'s message in a group chat → the host asks the orchestrator for the org bot\'s daily runner', said.status === 200 && !!asked, env.fakeOrch!.dailyAsked)
  const sentBefore = wecom.sent.length
  engine = await launchEngine(kit, { cwd: join(work, 'bot'), dailyHost: env.dailyHost, token: hostToken(env.serviceToken, ORG_BOT, 'dr_org_real'), modelUrl: model.url })
  step('the engine starts in the org bot\'s workspace and answers initialize', engine.p.exitCode === null, engine.stderr().slice(-800))

  // ---------- (1)(4)(5) it attaches, takes the Trigger, assesses it and reports the Decision ----------
  listed = (await until(async () => { const d = await decisions(); return d.length ? d : undefined }, 120000)) ?? []
  const d1 = listed[0]
  step('the engine attached, was handed the Trigger and reported its Decision: the console lists one, on that chat, from that sender, with the message',
    listed.length === 1 && d1.chat_id === CHAT && d1.actor?.id === 'lisi' && String(d1.text).includes('错别字') && d1.source === 'wecom-group',
    { listed, model: { requests: model.requests, calls: model.calls }, stderr: engine.stderr().slice(-1500) })

  // ---------- (3) the group message was assessed as an inferred candidate, not routed as a request ----------
  const evalCall = model.calls.find(c => c.name === 'orchestrator_eval')
  const context = model.results.map(r => { try { return JSON.parse(r) } catch { return undefined } }).find(r => r?.strength)
  step('with no trusted sources from the host, the engine assessed the message as an inferred candidate (orchestrator_eval, strength inferred) rather than routing it as an explicit request',
    !!evalCall && context?.strength === 'inferred' && context.trigger_id === evalCall.triggerId && !model.calls.some(c => c.name === 'orchestrator_route' && c.triggerId === evalCall.triggerId),
    { calls: model.calls.map(c => c.name), context })

  // ---------- (2)(5) the model said accept; under the host's observe the engine only records that it would ----------
  const tried = model.calls.some(c => c.name === 'orchestrator_settings_save' && c.input.trigger_id === evalCall?.triggerId)
  const refusal = model.results.find(r => r.includes('only for a person who asks'))
  step('the model tried to raise the engine\'s own accept mode in the name of the group message; the engine refused, as that is no explicit request, and nothing was saved: it still works by observe',
    tried && !!refusal && !model.results.some(r => r.includes('"saved":true')) && context?.mode === 'observe', { tried, refusal: refusal?.slice(0, 300), mode: context?.mode, results: model.results.map(r => r.slice(0, 200)) })
  const decide = model.calls.find(c => c.name === 'orchestrator_eval_decide')
  step('the model accepted; the engine\'s Decision is an ignore marked would accept, with the model\'s reason, and that is what the console shows',
    decide?.input.decision === 'accept' && d1?.kind === 'ignore' && d1.would_accept === true && String(d1.reason).includes('明确的文案修正请求'),
    { decide: decide?.input.decision, d1 })
  const aud = ((await call('GET', `${env.access}/v1/admin/audit?action=orgbot.would_accept`, { token: env.adminToken })).json ?? []) as any[]
  step('it is in the audit log (orgbot.would_accept on the chat), and nothing is recorded as an accept', aud.length === 1 && aud[0].resource === `chat:${CHAT}` &&
    (((await call('GET', `${env.access}/v1/admin/audit?action=orgbot.accept`, { token: env.adminToken })).json ?? []) as any[]).length === 0, aud)

  // ---------- (7) nothing acts ----------
  await sleep(3000)
  const acted = {
    sent: wecom.sent.slice(sentBefore),
    outbox: Number((await db.query('SELECT count(*) AS n FROM bot_outbox WHERE org_user_id = $1', [ORG_BOT])).rows[0].n),
    schedules: Number((await db.query('SELECT count(*) AS n FROM bot_schedules WHERE org_user_id = $1', [ORG_BOT])).rows[0].n),
    localTasks: Number((await db.query('SELECT count(*) AS n FROM bot_local_tasks WHERE org_user_id = $1', [ORG_BOT])).rows[0].n),
    cloudTasks: Number((await db.query('SELECT count(*) AS n FROM tasks')).rows[0].n),
    others: Number((await db.query('SELECT count(*) AS n FROM bot_triggers WHERE org_user_id <> $1', [ORG_BOT])).rows[0].n)
  }
  step('nothing acts: the acknowledgement the model wrote is not said in the group, no message is queued, no schedule, no local or cloud task, and no member\'s bot got a Trigger',
    acted.sent.length === 0 && acted.outbox === 0 && acted.schedules === 0 && acted.localTasks === 0 && acted.cloudTasks === 0 && acted.others === 0, acted)

  // ---------- (6) a message the engine ignores without assessing ----------
  await wecom.say('zhangsan', '中午一起吃饭吗', { chatId: CHAT, msgId: '7300000000000000302' })
  const all = (await until(async () => { const d = await decisions('?would_accept=all'); return d.length === 2 ? d : undefined }, 90000)) ?? await decisions('?would_accept=all')
  const d2 = all.find(d => String(d.text).includes('吃饭'))
  step('a second message, which the model ignores: the engine reports that Decision too (ignore, not would accept), and the would-accept list still has only the first',
    all.length === 2 && d2?.kind === 'ignore' && d2.would_accept === false && d2.actor?.id === 'zhangsan' && (await decisions()).length === 1 && wecom.sent.length === sentBefore,
    { all, calls: model.calls.map(c => c.name) })

  // ---------- the engine leaves cleanly ----------
  await engine.stop()
  const code = await Promise.race([engine.exited, sleep(8000).then(() => 'still running')])
  step('asked to shut down, the engine exits', code !== 'still running', { code, stderr: engine.stderr().slice(-800) })
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await engine?.stop().catch(() => {})
  await db.end().catch(() => {})
  await model.close()
  writeFileSync(join(reportDir, 'c6-engine-decisions.json'), JSON.stringify(listed, null, 2))
  writeFileSync(join(reportDir, 'c6-engine-model.json'), JSON.stringify({ requests: model.requests, calls: model.calls, results: model.results.map(r => r.slice(0, 2000)) }, null, 2))
  await env.stop()
  rmSync(work, { recursive: true, force: true })
}

const failed = writeReport('c6-engine.md', 'C6 总 bot（真实引擎）：企微群消息 → 真实的 daily-tools 引擎评估 → 只记 would accept 不行动 → 控制台可见',
  `工件：\`c6-engine-decisions.json\`（控制台列出的内容）、\`c6-engine-model.json\`（假模型发出的工具调用与引擎给它的答复）。引擎是 precinct-dovetail ${kit.dovetail} 的 @precinct/daily，跑在 dsh ${kit.version} 里，以总 bot 身份经本机中继连到 bothost 的 daily 宿主端口；模型与编排器是替身。`)
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'C6 (real engine) FAILED' : 'C6 (real engine) passed'} — report: e2e/report/c6-engine.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
