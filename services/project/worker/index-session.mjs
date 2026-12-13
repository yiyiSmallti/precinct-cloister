import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { gatewayBaseURL } from './gateway.mjs'
import { snapshot } from './snapshot.mjs'

// Only a server-installed entry point can run. Task data is never a command.
export async function sdkSession(task) {
  const { model, effort } = task.cloud_environment
  const codex = task.cloud_environment.runtime === 'codex'
  const codexRoot = process.env.CLOISTER_CODEX_ROOT ?? '/opt/alcove-codex'
  const sessionId = task.session_id
  const home = process.env.HOME
  const root = process.env.CLOISTER_INDEX_ROOT ?? '/opt/alcove'
  mkdirSync(join(home, '.cloister'), { recursive: true })
  const work = mkdtempSync(join(home, '.cloister/sdk-'))
  const saved = snapshot(home, work, sessionId)
  if (!task.resumed) saved.saveSession()
  const resume = task.resumed && saved.restore().resumeSession
  // Only persist native rollouts and the adapter's thread map. Do not
  // archive the runtime's configuration, local caches or SQLite logs.
  const map = join(work, 'session-map.json')
  const savedMap = join(work, 'attachments/session-map.json')
  if (codex && resume) copyFileSync(savedMap, map)
  saved.saveInbox({ pending: [], handled: [] })
  // Use the same managed adapter as the desktop. Never import a personal
  // Codex home, auth file, endpoint, or local CLI session into the sandbox.
  const entry = codex ? [join(codexRoot, 'adapter/codex/bin.js')] : [join(root, 'index/bin.js'), '--home', work]
  const child = spawn(process.execPath, ['--import', new URL('./index-gateway.mjs', import.meta.url).href,
    ...entry], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, CLOISTER_SESSION_EFFORT: effort, ALCOVE_RUNTIME_MODULES: join(root, 'node_modules'),
      ...(codex ? { PRECINCT_RUNTIME_STATE: work,
        PRECINCT_RUNTIME_BIN: join(codexRoot, 'codex'), ALCOVE_PERMISSION: 'workspace',
        PATH: join(codexRoot, 'codex-path') + ':' + process.env.PATH } : {}),
      DEEPSEEK_API_KEY: 'gateway-placeholder', DEEPSEEK_BASE_URL: gatewayBaseURL },
  })
  const pending = new Map()
  let next = 0, answer = '', completed = false, stopped = false
  const lines = createInterface({ input: child.stdout })
  const stop = () => { stopped = true; child.kill('SIGTERM') }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  const closed = once(child, 'close')
  const rejectPending = () => {
    for (const { reject } of pending.values()) reject(new Error('Runtime terminated before replying'))
    pending.clear()
  }
  child.stdin.on('error', rejectPending)
  child.on('error', rejectPending)
  child.on('close', rejectPending)
  function call(method, params) {
    if (stopped || !child.stdin.writable) throw new Error('Runtime stopped')
    return new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve, reject })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  lines.on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.method === 'session.event' && message.params?.sessionId === sessionId) {
      const event = message.params.event
      if (event.type === 'assistant/message') {
        const text = event.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
        if (text) answer = text
      }
      if (event.type === 'turn/end') completed = event.data.reason?.kind === 'completed'
    } else if (message.method && message.id != null && child.stdin.writable) {
      // There is no interactive host in this sandbox. Never grant permissions automatically.
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id,
        error: { code: -32601, message: 'Interactive host unavailable' } }) + '\n')
    } else if (!message.method && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error('Runtime rejected cloud session request'))
      else resolve(message.result)
    }
  })
  try {
    await call('initialize', { cwd: process.cwd(), provider: 'deepseek-official', model, reasoningEffort: effort })
    if (resume) await call('session/resume', { sessionId })
    const text = resume ? '继续暂停前未完成的任务，避免重复已完成的操作。' : task.prompt
    await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
    await call('session/wait', { sessionId })
    if (!completed || !answer || stopped) throw new Error('Runtime returned no completed answer')
    await call('shutdown', {})
  } finally {
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    try { await closed } finally {
      clearTimeout(kill)
      process.off('SIGTERM', stop)
      process.off('SIGINT', stop)
      if (codex && existsSync(map)) {
        mkdirSync(join(work, 'attachments'), { recursive: true })
        copyFileSync(map, savedMap)
      }
      saved.saveSession()
    }
  }
  const chars = Array.from(answer)
  if (chars.length > 11000) answer = chars.slice(0, 11000).join('') + '\n…（回复过长，已截断）'
  process.stdout.write(JSON.stringify({ type: 'progress', session_answer: answer }) + '\n')
}
