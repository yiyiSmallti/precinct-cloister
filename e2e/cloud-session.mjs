// Real DSH and optionally Index and Codex, sandbox-style Unix socket, deterministic model responses.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.env.CLOISTER_DSH_NODE_MODULES ?? '/opt/dsh/node_modules'
const version = JSON.parse(readFileSync(join(modules, '@deepseek-ai/dsh/package.json'))).version
const entry = fileURLToPath(new URL('../services/project/worker/session-runner.mjs', import.meta.url))
const root = mkdtempSync('/tmp/cloister-session.')
const socket = join(root, 'gate.sock')
const workspace = join(root, 'workspace')
mkdirSync(workspace)
writeFileSync(join(root, 'gateway.token'), 'fixture')
let selection, reply, calls = 0
const gateway = createServer(async (req, res) => {
  assert.equal(req.url.split('?')[0], '/gatehouse/v1/messages')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) body += chunk
  assert.equal(Number(req.headers['content-length']), Buffer.byteLength(body))
  const input = JSON.parse(body)
  if (selection) {
    assert.equal(input.model, selection.model)
    assert.equal(input.thinking.type, 'enabled')
    if (selection.runtime !== 'dsh') assert.equal(input.thinking.budget_tokens, selection.effort === 'high' ? 16384 : 2048)
    assert.equal(input.output_config.effort, selection.effort)
  }
  assert.match(JSON.stringify(input.messages), /1935/)
  assert(!input.tools?.some(tool => tool.name === 'orchestrator_report'))
  if (reply === null) {
    calls++
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'test model unavailable' } }))
    return
  }
  const ev = (type, data) => res.write('event: '+type+'\ndata: '+JSON.stringify({ type, ...data })+'\n\n')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  ev('message_start', { message: { id: 'msg_' + ++calls, type: 'message', role: 'assistant', model: input.model,
    content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } })
  ev('content_block_stop', { index: 0 })
  ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })
  ev('message_stop', {})
  res.end()
})
async function run(name, resumed, expected) {
  const home = join(root, name)
  mkdirSync(home, { recursive: true })
  const path = join(home, 'task.json')
  writeFileSync(path, JSON.stringify({ profile: 'worker', cloud_environment: selection, session_id: 's_task_cloud', resumed,
    prompt: '只回复 1935 + 27 的结果', dsh_version: version }))
  const child = spawn(process.execPath, [entry], { cwd: workspace, timeout: 45000, env: {
    CLOISTER_CODEX_ROOT: process.env.CLOISTER_CODEX_ROOT, CLOISTER_INDEX_ROOT: process.env.CLOISTER_INDEX_ROOT, PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', DSH_VERSION: version, DSH_PROFILE: 'worker',
    CLOISTER_DSH_NODE_MODULES: modules, CLOISTER_TASK_FILE: path, CLOISTER_SECRETS_DIR: root,
    CLOISTER_GATEWAY_SOCKET: socket } })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', s => { stdout += s })
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s })
  const [code, signal] = await once(child, 'exit')
  assert.equal(signal, null)
  assert.equal(code, expected, stderr.slice(-1500) + stdout.slice(-300))
  if (!expected) assert.equal(JSON.parse(stdout.trim()).session_answer, reply)
  else assert(!stdout.includes('session_answer'))
  assert.deepEqual(readdirSync(workspace), [])
}
gateway.listen(socket)
await once(gateway, 'listening')
try {
  reply = 'ALCOVE-CLOUD-1962'
  await run('normal', false, 0)
  reply = '恢复成功'
  await run('normal', true, 0)
  reply = '   '
  await run('empty', false, 1)
  reply = null
  await run('model-error', false, 1)
  assert(calls >= 4)
  const runtimes = ['dsh']
  if (process.env.CLOISTER_INDEX_ROOT) runtimes.push('index')
  if (process.env.CLOISTER_CODEX_ROOT) runtimes.push('codex')
  for (const runtime of runtimes) {
    selection = { runtime, model: 'opencode-go/deepseek-v4.1-flash', effort: 'high', name: '开发', cpu: 3, memory_gib: 5 }
    reply = 'first'
    await run(runtime, false, 0)
    reply = 'again'
    await run(runtime, true, 0)
    selection.effort = 'low'
    await run(runtime + '-low', false, 0)
    reply = null
    await run(runtime + '-error', false, 1)
  }
  console.log('PASS', runtimes, 'cloud answer, session restore, empty reply and model failure, untouched workspace')
} finally {
  gateway.close()
  rmSync(root, { recursive: true, force: true })
}
