// Ordinary Alcove workspace task. Project Issues use project-runner.mjs instead.
import { readFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gatewayBaseURL, installGatewayFetch } from './gateway.mjs'
import { snapshot } from './snapshot.mjs'

const task = JSON.parse(readFileSync(process.env.CLOISTER_TASK_FILE, 'utf8'))
if (task.project != null || task.profile !== 'worker' || typeof task.prompt !== 'string' || !task.prompt.trim() ||
    typeof task.session_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(task.session_id)) {
  throw new Error('Expected an ordinary workspace task')
}
const selection = task.cloud_environment
if (selection?.runtime === 'index' || selection?.runtime === 'codex') {
  const { sdkSession } = await import('./index-session.mjs')
  await sdkSession(task)
  await new Promise(resolve => process.stdout.write('', resolve))
  process.exit(0)
}
if (selection && selection.runtime !== 'dsh') throw new Error('Unsupported cloud runtime')

const home = process.env.HOME
const modules = resolve(process.env.CLOISTER_DSH_NODE_MODULES ?? '/opt/dsh/node_modules')
const { version } = JSON.parse(readFileSync(join(modules, '@deepseek-ai/dsh/package.json'), 'utf8'))
if (version !== task.dsh_version || version !== process.env.DSH_VERSION) throw new Error('Cloud session dsh version mismatch')

const privateDir = join(home, '.cloister')
mkdirSync(privateDir, { recursive: true })
const dshHome = mkdtempSync(join(privateDir, 'session-dsh-'))
Object.assign(process.env, {
  DSH_HOME: dshHome, DSH_PERMISSION_MODE: 'workspace-write', DSH_TELEMETRY_MODE: 'DISABLED',
  DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_BASE_URL: gatewayBaseURL, DEEPSEEK_API_KEY: 'cloister-gateway',
})
installGatewayFetch(process.env.CLOISTER_GATEWAY_SOCKET, join(process.env.CLOISTER_SECRETS_DIR, 'gateway.token'), selection?.effort)
const saved = snapshot(home, dshHome, task.session_id)
const { resumeSession } = task.resumed ? saved.restore() : { resumeSession: false }
saved.saveInbox({ pending: [], handled: [] })
if (!task.resumed) saved.saveSession()

const installed = createRequire(join(dirname(modules), 'package.json'))
const load = spec => import(pathToFileURL(installed.resolve(spec)).href)
const [{ runProfile }, { createLaunchEnvironmentSnapshot }, { createUserMessage }] = await Promise.all([
  load('@deepseek-ai/dsh/profile-boot'), load('@deepseek-ai/dsh-launch-environment'), load('@deepseek-ai/dsh-llm'),
])
const environment = createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }])
const { ctx, shutdown } = await runProfile({ environment, profile: 'worker', fromDefaultProfile: 'sdk', args: [],
  patchFiles: [fileURLToPath(new URL('./project-worker.patch.yml', import.meta.url))] })
let agent, fault, answer, stopping = false, status = 1
const stop = () => { stopping = true; agent?.cancel({ kind: 'user' }, { keepInbox: false }) }
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
const capture = ctx.on('session/event', (session, event) => {
  if (session.id !== task.session_id || event.type !== 'assistant/message') return
  const blocks = event.data.message.content
  answer = blocks.some(b => b.type === 'tool_use') ? '' :
    blocks.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
})
const errors = ctx.on('agent/error', event => { if (event.agent === agent) fault = event.error })
try {
  const agentOptions = { provider: 'deepseek-official', model: selection?.model ?? process.env.CLOISTER_DSH_MODEL ?? 'deepseek-v4-flash',
    ...(selection?.effort ? { reasoningEffort: selection.effort } : {}) }
  await ctx.llm.resolveCallConfig(agentOptions)
  const handle = resumeSession
    ? await ctx.agents.resume({ resumeSessionId: task.session_id, agentOptions })
    : await ctx.agents.create({ sessionId: task.session_id, meta: { cwd: process.cwd() }, agentOptions })
  agent = handle.agent
  await ctx.sessionPersistence.flush()
  saved.saveSession()
  if (!stopping) {
    const text = resumeSession ? '继续暂停前未完成的任务。检查已有进度，避免重复已经完成的操作。' : task.prompt
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    for (;;) {
      await agent.whenIdle()
      const seq = agent.session.seq
      const children = await ctx.subagents?.waitForChildren(agent)
      if (!children && agent.status === 'idle' && agent.session.seq === seq) break
    }
    await ctx.sessionPersistence.flush()
    saved.saveSession()
    if (!stopping && !fault && answer) {
      const reply = Array.from(answer)
      if (reply.length > 11000) answer = reply.slice(0, 11000).join('') + '\n…（回复过长，已截断）'
      const line = JSON.stringify({ type: 'progress', session_answer: answer }) + '\n'
      await new Promise((resolve, reject) => process.stdout.write(line, err => err ? reject(err) : resolve()))
      status = 0
    }
  }
} finally {
  errors()
  capture()
  process.exitCode = status
  await shutdown.shutdown(status)
}
