import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gatewayBaseURL, installGatewayFetch } from './gateway.mjs'
import { reportTool } from './report-tool.mjs'
import { snapshot } from './snapshot.mjs'

const emit = event => process.stdout.write(JSON.stringify(event) + '\n')
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(value)
const needed = name => {
  if (!process.env[name]) throw new Error(`Missing ${name}`)
  return process.env[name]
}

function readTask() {
  const task = JSON.parse(readFileSync(needed('CLOISTER_TASK_FILE'), 'utf8'))
  const project = task.project
  if (task.profile !== 'worker' || !id(task.session_id) || typeof task.prompt !== 'string' || !task.prompt.trim() ||
    !project || !id(project.issue_id) || !['file', 'code', 'answer'].includes(project.kind) ||
    (project.kind === 'code' && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(project.repo ?? ''))) {
    throw new Error('The task file does not describe a project Worker')
  }
  return task
}

const task = readTask()
const home = needed('HOME')
const secretsDir = needed('CLOISTER_SECRETS_DIR')
const modules = resolve(process.env.CLOISTER_DSH_NODE_MODULES ?? '/opt/dsh/node_modules')
const dshPackage = JSON.parse(readFileSync(join(modules, '@deepseek-ai/dsh/package.json'), 'utf8'))
if (dshPackage.version !== task.dsh_version || (process.env.DSH_VERSION && process.env.DSH_VERSION !== dshPackage.version)) {
  throw new Error(`The project Worker image contains dsh ${dshPackage.version}, expected ${task.dsh_version}`)
}

const privateDir = join(home, '.cloister')
mkdirSync(privateDir, { recursive: true })
const dshHome = mkdtempSync(join(privateDir, 'project-dsh-'))
process.env.DSH_HOME = dshHome
process.env.DSH_PERMISSION_MODE = 'workspace-write'
process.env.DSH_TELEMETRY_MODE = 'DISABLED'
process.env.DSH_TELEMETRY_DISABLED = '1'
process.env.DEEPSEEK_BASE_URL = gatewayBaseURL
// Only a non-secret provider placeholder is passed to DSH; the socket transport reads the rotating token itself.
process.env.DEEPSEEK_API_KEY = 'cloister-gateway'
installGatewayFetch(needed('CLOISTER_GATEWAY_SOCKET'), join(secretsDir, 'gateway.token'))
if (task.project.kind === 'code') {
  // DSH scrubs ambient SECRET-named variables. Bash needs only this mount path for the existing Git wrapper.
  const bashEnv = join(dshHome, 'project-bash-env')
  writeFileSync(bashEnv, `export CLOISTER_SECRETS_DIR='${secretsDir.replaceAll("'", "'\\''")}'\n`, { mode: 0o600 })
  process.env.BASH_ENV = bashEnv
}

const saved = snapshot(home, dshHome, task.session_id)
const { state, resumeSession } = task.resumed ? saved.restore() : {
  state: { pending: [{ inputId: null, text: task.prompt }], handled: [] }, resumeSession: false,
}
const seen = new Set([...state.handled, ...state.pending.map(input => input.inputId)])
let stopping = false, wake, agent, captureReceipt

function complete(active) {
  state.pending.shift()
  if (active.inputId !== null) state.handled.push(active.inputId)
  saved.saveInbox(state)
}

function captureFile(report, signal) {
  signal.throwIfAborted()
  const active = state.pending[0]
  if (!active || active.captured || captureReceipt) throw new Error('This turn already reported its file delivery')
  return new Promise((resolve, reject) => {
    const abort = () => {
      captureReceipt = undefined
      reject(signal.reason)
    }
    captureReceipt = receipt => {
      captureReceipt = undefined
      signal.removeEventListener('abort', abort)
      state.lastCapture = receipt
      active.captured = true
      saved.saveInbox(state)
      resolve()
    }
    signal.addEventListener('abort', abort, { once: true })
    emit({ type: 'report', capture_ack: true, report })
  })
}

const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity })
stdin.on('line', line => {
  let input
  try { input = JSON.parse(line) } catch { console.error('Project Worker ignored malformed stdin JSON'); return }
  if (input?.type === 'report_captured') {
    const { report_seq: seq, report_capture_id: captureId } = input
    if (Number.isSafeInteger(seq) && seq > (state.lastCapture?.seq ?? 0) && id(captureId) && captureId !== state.lastCapture?.id) {
      captureReceipt?.({ seq, id: captureId })
    }
    return
  }
  if (input?.type !== 'message' || !id(input.input_id) || typeof input.text !== 'string' || !input.text) {
    console.error('Project Worker expected a message with input_id and text')
    return
  }
  if (seen.has(input.input_id)) return
  state.pending.push({ inputId: input.input_id, text: input.text })
  seen.add(input.input_id)
  saved.saveInbox(state)
  wake?.()
})
stdin.once('close', () => {
  stopping = true
  agent?.cancel({ kind: 'user' }, { keepInbox: false })
  wake?.()
})
saved.saveInbox(state)
if (!task.resumed) saved.saveSession()

const installed = createRequire(join(dirname(modules), 'package.json'))
const importDsh = spec => import(pathToFileURL(installed.resolve(spec)).href)
const [{ runProfile }, { createLaunchEnvironmentSnapshot }, { createUserMessage }] = await Promise.all([
  importDsh('@deepseek-ai/dsh/profile-boot'), importDsh('@deepseek-ai/dsh-launch-environment'), importDsh('@deepseek-ai/dsh-llm'),
])
const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }])
const { ctx, shutdown } = await runProfile({ environment, profile: 'worker', fromDefaultProfile: 'sdk', args: [],
  patchFiles: [fileURLToPath(new URL('./project-worker.patch.yml', import.meta.url))] })

let result, fault
try {
  const tools = ctx.tools.register(reportTool(task, captureFile))
  const projectPrompt = ctx.systemPrompt.section({
    name: 'Cloister project delivery',
    order: 100,
    text: () => [
      `This is project Issue ${task.project.issue_id}, run ${task.run}, workspace base revision ${task.base_revision}.`,
      `Complete the requested work, verify it, then call orchestrator_report with state ready and the ${task.project.kind} deliverable.`,
      task.project.kind === 'code' ? 'Run cloister-cli branch to get this assignment’s exact Git branch. Push to that branch, then use the repo, branch and PR returned by cloister-cli pr open in the ready report.' : '',
      'Finish any background work that changes delivery files before reporting ready.',
      'Finish the turn after reporting ready. The project host keeps this session for review and sends requested changes as a follow-up.',
      task.resumed ? 'The workspace may have changed during the pause; check current files and continue from the restored session.' : '',
    ].filter(Boolean).join(' '),
  })
  const capture = ctx.on('session/event', (session, event) => {
    if (session.id !== task.session_id || event.type !== 'tool/result' || event.data.message.isError) return
    const report = event.data.meta?.cloisterProjectReport
    if (report?.state === 'progress') emit({ type: 'report', report })
    else if (report) result = report
  })
  const errors = ctx.on('agent/error', event => {
    if (event.agent === agent) fault = event.error
  })
  try {
    const agentOptions = { provider: 'deepseek-official', model: process.env.CLOISTER_DSH_MODEL ?? 'deepseek-v4-flash' }
    await ctx.llm.resolveCallConfig(agentOptions)
    const handle = resumeSession
      ? await ctx.agents.resume({ resumeSessionId: task.session_id, agentOptions })
      : await ctx.agents.create({ sessionId: task.session_id, meta: { cwd: process.cwd() }, agentOptions })
    agent = handle.agent
    await ctx.sessionPersistence.flush()
    saved.saveSession()
    while (!stopping) {
      const active = state.pending[0]
      if (!active) {
        await new Promise(resolveWake => { wake = resolveWake })
        wake = undefined
        continue
      }
      if (active.captured) { complete(active); continue }
      result = fault = undefined
      agent.followup(createUserMessage({ content: [{ type: 'text', text: active.text }], source: { kind: 'user' } }))
      // Wait like the SDK. A descendant can wake the primary agent just as it reports idle.
      for (;;) {
        await agent.whenIdle()
        const at = agent.session.seq
        const children = await ctx.subagents?.waitForChildren(agent)
        if (!children && agent.status === 'idle' && agent.session.seq === at) break
      }
      await ctx.sessionPersistence.flush()
      saved.saveSession()
      if (!stopping || active.captured) complete(active)
      if (stopping) break
      if (active.captured) continue
      if (fault) emit({ type: 'report', report: { state: 'failed', summary: 'The dsh turn failed before a validated project report.' } })
      else if (result) emit({ type: 'report', report: result })
      else emit({ type: 'waiting', summary: 'The dsh turn ended without a structured project report.' })
    }
    await ctx.sessionPersistence.flush()
    saved.saveSession()
  } finally {
    errors(); capture(); projectPrompt(); tools()
  }
} finally {
  stdin.close()
  process.stdin.pause()
  await shutdown.shutdown(0)
}
