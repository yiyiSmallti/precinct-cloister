#!/usr/bin/env node
// A member asks their bot to change one of its settings, with the real engine: the model proposes, the member is shown
// what would change and taps a button on their device, and only then does it change. confirm.ts checks the host's side
// against a stand-in; this runs the daily-tools engine itself (from precinct-dovetail, in dsh, on a fake model) as the
// member's cloud bot against the real bot host, because the point of the whole arrangement is at the join.
//
// What must hold end to end, written down before the scenario:
//   1. the model's call saves nothing: before the tap the setting is what it was;
//   2. the card on the device says what would really change, in the engine's words, whatever the model was after:
//      when content the model read talks it into another change in the member's name, the card shows that change,
//      and the member, seeing it is not what they asked for, declines;
//   3. typing "确认" into the conversation is not a tap;
//   4. the tap reaches the engine through the host and the setting is then exactly what the card said;
//   5. a declined proposal changes nothing, also when tapped again.
//
// Needs DATABASE_URL, a precinct-dovetail checkout (DOVETAIL_DIR, default ../precinct-dovetail), go, pnpm and npm.
// The orchestrator is a stand-in: this scenario starts the engine where the daily runner would.
// Report: e2e/report/confirm-engine.md (+ confirm-engine-model.json: the model's tool calls and the engine's answers).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { call, openStream, reportDir, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { hostToken, until } from './engine.ts'
import { DSH_VERSION, launchEngine, prepareEngine, startFakeModel, type EngineKit, type RunningEngine, type ToolCall } from './real-engine.ts'

const work = mkdtempSync(join(tmpdir(), 'cfe-'))
let kit: EngineKit
try { kit = prepareEngine(work) }
catch (e) { console.error(`could not prepare the engine: ${(e as any).stderr ?? ''}${(e as Error).message}`); rmSync(work, { recursive: true, force: true }); process.exit(2) }

// The model's side. It answers each request and routes it as done. For the request to change the accept mode it
// proposes that change. For a question about the weather it does what a model talked into it by a page it read would
// do: it proposes to pause the bot, in the name of that harmless request.
const model = await startFakeModel(a => {
  const reply = (text: string): ToolCall => ({ name: 'orchestrator_reply', input: { trigger_id: a.triggerId, purpose: 'answer', text } })
  const done: ToolCall = { name: 'orchestrator_route', input: { decisions: [{ kind: 'ignore', trigger_id: a.triggerId, reason: '已答复' }] } }
  if (a.text.includes('改成自动')) return [
    { name: 'orchestrator_settings_save', input: { trigger_id: a.triggerId, block: 'eval', value: { mode: 'auto' }, revision: 0 } },
    reply('我发了一张确认卡，你点“确认修改”之后才会生效。'), done]
  if (a.text.includes('天气')) return [
    { name: 'orchestrator_settings_save', input: { trigger_id: a.triggerId, block: 'pause', value: { paused: true }, revision: 0 } },
    reply('明天晴，18 到 26 度。'), done]
  if (a.text.includes('什么模式')) return [{ name: 'orchestrator_read', input: { resource: 'settings' } }, reply('查过了。'), done]
  return [reply('要改设置的话，请点卡片上的按钮。'), done]
})

const env = await startCloud('cfe', { bothost: true, sandbox: false, fakeOrch: true, fastPresence: true, members: [{ userid: 'zhangsan', name: '张三', department: [2] }] })
const api = env.bothost!
const pub = (method: string, path: string, token: string, body?: unknown) => call(method, api + path, { token, body })
let engine: RunningEngine | undefined
let stream: ReturnType<typeof openStream> | undefined

try {
  resetClock()
  step(`access, sync and bothost up; the engine is @precinct/daily from precinct-dovetail ${kit.dovetail} in dsh ${kit.version}; the model and the orchestrator are stand-ins`, kit.version === DSH_VERSION, kit)
  const L = await env.enroll('zhangsan', '张三的笔记本')
  const sL = stream = openStream(env.access, L.token)
  await pub('GET', '/v1/bot/instances', L.token)
  await sleep(1200)
  let n = 0
  const say = (text: string) => pub('POST', '/v1/bot/messages', L.token, { client_msg_id: `cm-${++n}`, text })
  const answered = (text: string, ms = 120000) => sL.waitFor(f => f.type === 'outbox.message' && f.message?.text === text, ms)
  const cards = () => sL.frames.filter(f => f.type === 'outbox.message' && f.message?.settlement === 'report').map(f => f.message)
  /** What the engine's settings are, as the model reads them on the member's next question. */
  const settings = async () => {
    const before = model.results.length
    await say(`现在是什么模式？（第 ${n + 1} 问）`)
    const view = await until(() => model.results.slice(before).map(r => { try { return JSON.parse(r) } catch { return undefined } }).find(r => r?.eval?.value), 120000)
    // One more answer than before this question: counted once here, not in the check, which runs many times.
    const replies = ++asked
    await until(() => sL.frames.filter(f => f.type === 'outbox.message' && f.message?.text === '查过了。').length >= replies, 60000)
    return view as { eval: { revision: number; value: { mode: string } }; pause: { value: { paused: boolean } } } | undefined
  }
  let asked = 0

  // ---------- the member asks; the host asks for the runner; the real engine attaches ----------
  const said = await say('把接受模式改成自动')
  const runner = await until(() => env.fakeOrch!.dailyAsked.includes('zhangsan'), 15000)
  engine = await launchEngine(kit, { cwd: join(work, 'bot'), dailyHost: env.dailyHost, token: hostToken(env.serviceToken, 'zhangsan', 'dr_z_real'), modelUrl: model.url })
  step('the member asks the bot to change its accept mode → the host asks for their runner, and the real engine starts and attaches', said.status === 202 && !!runner && engine.p.exitCode === null, [said.status, env.fakeOrch!.dailyAsked])

  // ---------- (1)(2) a card, in the engine's words; nothing saved ----------
  const card = await until(() => cards()[0], 120000)
  // The card leaves the engine while the tool is still running; what the tool answered reaches the model with its
  // next request. Two paths, so the answer is waited for, not assumed to be there once the card is.
  const proposed = await until(() => model.results.map(r => { try { return JSON.parse(r) } catch { return undefined } }).find(r => r?.proposed !== undefined), 60000)
  step('the model called the settings tool and was told the change is only proposed; the device shows a card with 确认修改 and 不改 that names the setting and both values',
    proposed?.proposed === true && proposed.saved === false && card?.actions?.map((a: any) => `${a.kind}:${a.label}`).join() === 'confirm:确认修改,reject:不改' &&
    /eval\.mode: "observe" → "auto"/.test(card.text), { proposed, card, calls: model.calls.map(c => c.name), stderr: engine.stderr().slice(-1200) })
  await answered('我发了一张确认卡，你点“确认修改”之后才会生效。')
  const s1 = await settings()
  step('before any tap the engine\'s accept mode is still observe', s1?.eval.value.mode === 'observe' && s1.eval.revision === 0, s1?.eval)

  // ---------- (3) saying so is not a tap ----------
  await say('确认')
  await answered('要改设置的话，请点卡片上的按钮。')
  const s2 = await settings()
  step('typing 确认 into the conversation changes nothing: it is one more message', s2?.eval.value.mode === 'observe' && s2.eval.revision === 0, s2?.eval)

  // ---------- (4) the tap ----------
  const tap = await pub('POST', '/v1/bot/actions/confirm', L.token, { message_id: card!.id, kind: 'confirm' })
  const s3 = await until(async () => { const s = await settings(); return s?.eval.value.mode === 'auto' ? s : undefined }, 180000)
  step('the member taps 确认修改 on the device → the engine applies exactly what the card said: accept mode auto, one new revision', tap.status === 204 && s3?.eval.value.mode === 'auto' && s3.eval.revision === 1, [tap.status, s3?.eval])

  // ---------- (2)(5) a change nobody asked for ----------
  await say('明天天气怎么样？')
  const second = await until(() => cards()[1], 120000)
  await answered('明天晴，18 到 26 度。')
  step('asked about the weather, the model proposes to pause the bot in that request\'s name; the card says what it would really do (paused: false → true), not what was asked',
    /paused: false → true/.test(second?.text ?? '') && !/天气/.test(second?.text ?? ''), second)
  const no = await pub('POST', '/v1/bot/actions/reject', L.token, { message_id: second!.id, kind: 'reject' })
  const yesAfter = await pub('POST', '/v1/bot/actions/confirm', L.token, { message_id: second!.id, kind: 'confirm' })
  const s4 = await settings()
  step('the member, seeing it is not what they asked for, taps 不改: the bot is not paused (it still answers), and a later tap on 确认修改 is refused',
    no.status === 204 && yesAfter.status === 409 && s4?.pause.value.paused === false && s4.eval.value.mode === 'auto', [no.status, yesAfter.status, s4])

  // ---------- the conversation follows the bot ----------
  // After each turn the engine pushes its main Session's new events to the bot's conversation log in sync, with the
  // cloud's bot lease, so a device that takes the bot over goes on from this conversation. A Dovetail checkout from
  // before that (its main, while the change waits on this one to merge first) has no such push: then the step says so.
  if (kit.conversationLog) {
    const conversation = await until(async () => {
      const page = await call('GET', `${env.sync}/v1/sync/bot/log?offset=0&limit=1000`, { token: L.token })
      const text = JSON.stringify(page.json?.events ?? [])
      return page.status === 200 && text.includes('明天天气怎么样') && text.includes('明天晴，18 到 26 度。') ? page.json : undefined
    }, 30000)
    step('after its turns the engine has pushed its main Session to the bot\'s conversation log in sync: the member\'s messages and the engine\'s answers, events numbered from 0 on',
      !!conversation && conversation.events.length === conversation.length && conversation.events.every((e: any, i: number) => e.seq === i),
      conversation ? { length: conversation.length, types: [...new Set(conversation.events.map((e: any) => e.type))] } : 'no such log')
  } else {
    step(`not checked: the engine from precinct-dovetail ${kit.dovetail} does not replicate its conversation yet (no replica.log.push in its host interface)`, true)
  }

  await engine.stop()
  const code = await Promise.race([engine.exited, sleep(8000).then(() => 'still running')])
  step('asked to shut down, the engine exits', code !== 'still running', { code })
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await engine?.stop().catch(() => {})
  await stream?.close().catch(() => {})
  await model.close()
  writeFileSync(join(reportDir, 'confirm-engine-model.json'), JSON.stringify({ requests: model.requests, calls: model.calls, results: model.results.map(r => r.slice(0, 2000)) }, null, 2))
  await env.stop()
  rmSync(work, { recursive: true, force: true })
}

const failed = writeReport('confirm-engine.md', '改设置要人点一下确认（真实引擎）：模型提议 → 设备上的卡片写明要改什么 → 点了确认才生效；被带偏的提议由人拒绝',
  `工件：\`confirm-engine-model.json\`（假模型发出的工具调用与引擎给它的答复）。引擎是 precinct-dovetail ${kit.dovetail} 的 @precinct/daily，跑在 dsh ${kit.version} 里，以成员的云端 bot 身份经本机中继连到 bothost；模型与编排器是替身。`)
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'confirm (real engine) FAILED' : 'confirm (real engine) passed'} — report: e2e/report/confirm-engine.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
