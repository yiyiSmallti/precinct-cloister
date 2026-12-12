import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const modules = process.env.CLOISTER_DSH_NODE_MODULES ?? '/opt/dsh/node_modules'
const version = JSON.parse(readFileSync(join(modules, '@deepseek-ai/dsh/package.json'), 'utf8')).version
const entry = fileURLToPath(new URL('../services/project/worker/project-runner.mjs', import.meta.url))
const gitWrapper = fileURLToPath(new URL('../services/project/worker/cloister-cli.mjs', import.meta.url))
const root = mkdtempSync('/tmp/cloister-worker.')
const socket = join(root, 'gate.sock')
const workspace = join(root, 'workspace')
const secrets = join(root, 'secrets')
const bin = join(root, 'bin')
mkdirSync(bin)
symlinkSync(gitWrapper, join(bin, 'cloister-cli'))
mkdirSync(workspace); mkdirSync(secrets)
let fixtureToken = ['d6', 'gateway', 'fixture'].join('-')
const tokenPath = join(secrets, 'gateway.token')
writeFileSync(tokenPath, fixtureToken)
const prFixture = ['local', 'pr', 'fixture'].join('-')
const pushFixture = ['local', 'push', 'fixture'].join('-')
const assignedBranch = 'issue-iss_code-g2'
mkdirSync(join(secrets, 'business'))
writeFileSync(join(secrets, 'business', 'repo.pr_proj_e2e_team_repo.token'), prFixture)
writeFileSync(join(secrets, 'business', 'repo.push_proj_e2e_team_repo.token'), pushFixture)
const requests = [], errors = [], running = new Set()
const captures = []
let sequence = 0, captureSeq = 0, prCalls = 0

const file = (summary, paths = ['deliverable.txt']) => ({ name: 'orchestrator_report',
  arguments: { state: 'ready', summary, deliverable: { kind: 'file', paths } } })
const code = (summary, repo = 'team/repo', branch = assignedBranch) => ({ name: 'orchestrator_report',
  arguments: { state: 'ready', summary, deliverable: { kind: 'code', repo, branch, pr: 17 } } })
const plans = {
  INITIAL_WORK: [
    { name: 'write', arguments: { file_path: join(workspace, 'deliverable.txt'), content: 'round one' } },
    file('Invalid workspace path', ['../outside.txt']), file('First delivery'),
  ],
  REVIEW_ONE: [
    { name: 'read', arguments: { file_path: join(workspace, 'deliverable.txt') } },
    { name: 'write', arguments: { file_path: join(workspace, 'deliverable.txt'), content: 'round two' } },
    file('Revised before snapshot'),
  ],
  REVIEW_AFTER_SNAPSHOT: [
    { name: 'read', arguments: { file_path: join(workspace, 'deliverable.txt') } },
    { name: 'write', arguments: { file_path: join(workspace, 'deliverable.txt'), content: 'round three' } },
    file('Revised after snapshot'),
  ],
  APPROVAL_PROBE: [
    { name: 'write', arguments: { file_path: join(root, 'unapproved.txt'), content: 'unexpected write', sandbox_permissions: 'danger-full-access',
      justification: 'Exercise a native dsh escalation request over the unattended project input channel.' } },
    { name: 'orchestrator_report', arguments: { state: 'blocked', summary: 'Approval unavailable' } },
  ],
  CODE_WORK: [
    { name: 'bash', arguments: { description: 'Open the assigned project pull request',
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gitWrapper)} pr open` } },
    code('Wrong repository', 'other/repo'), code('Superseded branch', 'team/repo', 'issue-iss_code'), code('Code delivery'),
  ],
  ANSWER_WORK: [{ name: 'orchestrator_report', arguments: { state: 'ready', summary: 'Answer delivery',
    deliverable: { kind: 'answer', text: 'The requested analysis', sources: ['deliverable.txt'] } } }],
  PLAIN_ONLY: [],
}
const gateway = createServer(async (req, res) => {
  try {
    if (req.url === '/cloister/v1/projects/proj_e2e/repos/team/repo/branch') {
      assert.equal(req.method, 'GET')
      assert.equal(req.headers.authorization, 'Bearer ' + pushFixture)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({branch: assignedBranch}))
      return
    }
    if (req.url === '/cloister/v1/projects/proj_e2e/repos/team/repo/pulls') {
      assert.equal(req.headers.authorization, 'Bearer ' + prFixture)
      assert.equal(req.method, 'POST')
      prCalls++
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({kind:'code', repo:'team/repo', branch:assignedBranch, pr:17}))
      return
    }
    assert.equal(req.headers.authorization, 'Bearer ' + fixtureToken)
    assert.equal(req.headers['x-api-key'], undefined)
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/gatehouse/v1/messages')
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    assert.equal(req.headers['transfer-encoding'], undefined)
    assert.equal(req.headers['content-length'], String(Buffer.byteLength(body)))
    const request = JSON.parse(body)
    assert(request.tools?.some(tool => tool.name === 'orchestrator_report'))
    const messages = request.messages.flatMap(message => message.content)
    let turn = '', call = 0
    for (const block of messages) {
      const cue = block.type === 'text' && Object.keys(plans).find(k => block.text?.includes(k))
      if (cue) { turn = cue; call = 0 }
      else if (turn && block.type === 'tool_use') call++
    }
    assert(turn, 'dsh lost the active user turn')
    const next = plans[turn][call]
    const lastResult = messages.filter(block => block.type === 'tool_result').at(-1)
    if (turn === 'CODE_WORK' && call === 1) {
      assert(!lastResult?.is_error)
      assert.match(JSON.stringify(lastResult?.content), /"pr".*17|\\"pr\\".*17/)
    }
    requests.push({ turn, call, path: req.url, session: req.headers['x-deepseek-harness-session-id'],
      ...(next ? { tool: next.name } : {}), toolResults: messages.filter(block => block.type === 'tool_result').map(block => !!block.is_error),
      ...(turn === 'APPROVAL_PROBE' && call === 1 ? { approvalResult: messages.filter(block => block.type === 'tool_result').at(-1)?.content } : {}),
      prior: Object.keys(plans).filter(cue => messages.some(block => block.type === 'text' && block.text?.includes(cue))) })
    const ev = (name, data) => res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    ev('message_start', { message: { id: 'msg_' + ++sequence, type: 'message', role: 'assistant', model: request.model,
      content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    if (next) {
      ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_' + sequence, name: next.name, input: {} } })
      ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(next.arguments) } })
    } else {
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: turn === 'PLAIN_ONLY'
        ? JSON.stringify(file('Unstructured assistant imitation').arguments) : 'Turn completed.' } })
    }
    ev('content_block_stop', { index: 0 })
    ev('message_delta', { delta: { stop_reason: next ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 10 } })
    ev('message_stop', {})
    res.end()
  } catch (error) {
    errors.push(error.message)
    if (!res.headersSent) res.writeHead(400)
    res.end()
  }
})

function worker(home, task) {
  mkdirSync(home, { recursive: true })
  const taskFile = join(home, 'task.json')
  writeFileSync(taskFile, JSON.stringify(task))
  const child = spawn(process.execPath, [entry], { cwd: workspace,
    env: { PATH: bin + ':' + process.env.PATH, HOME: home, LANG: 'C.UTF-8', DSH_VERSION: version, DSH_PROFILE: 'worker',
      DSH_PERMISSION_MODE: 'danger-full-access', CLOISTER_DSH_NODE_MODULES: modules, CLOISTER_TASK_FILE: taskFile,
      CLOISTER_SECRETS_DIR: secrets, CLOISTER_GATEWAY_SOCKET: socket, CLOISTER_PROJECT_ID: task.project.project_id,
      ...(task.project.repo ? { CLOISTER_REPO: task.project.repo } : {}) } })
  running.add(child)
  child.stdin.on('error', () => {})
  const exited = once(child, 'exit').then(result => { running.delete(child); return result })
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  const events = []
  createInterface({ input: child.stdout }).on('line', line => {
    try { events.push(JSON.parse(line)) } catch { errors.push('non-event stdout: ' + line) }
  })
  const wait = async (find, label) => {
    const deadline = Date.now() + 45_000
    do {
      assert.deepEqual(errors, [])
      const found = events.find(find)
      if (found) return found
      if (child.exitCode !== null) throw new Error(`Worker exited before ${label}: ${stderr.slice(-3000)}`)
      await delay(30)
    } while (Date.now() < deadline)
    throw new Error(`Timed out waiting for ${label}. Events: ${JSON.stringify(events)}. Requests: ${JSON.stringify(requests)}. stderr: ${stderr.slice(-3500)}`)
  }
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  const inbox = join(home, 'sessions', `project-${task.session_id}-inbox.jsonl`)
  const isHandled = inputId => existsSync(inbox) && JSON.parse(readFileSync(inbox, 'utf8')).handled.includes(inputId)
  return { events, wait, isHandled, send: (input_id, text) => send({ type: 'message', input_id, text }),
    ready: summary => wait(e => e.type === 'report' && e.report?.state === 'ready' && e.report.summary === summary, summary),
    capture(event) {
      assert.equal(event.capture_ack, true)
      const report_seq = ++captureSeq
      const report_capture_id = 'capture_' + report_seq
      captures.push({ report_seq, report_capture_id, report: event.report.summary, bytes: readFileSync(join(workspace, 'deliverable.txt'), 'utf8') })
      send({ type: 'report_captured', report_seq, report_capture_id })
    },
    captureReplay(seq) { send({ type: 'report_captured', report_seq: seq, report_capture_id: 'capture_' + seq }) },
    stop: async () => { child.kill('SIGTERM'); assert.deepEqual(await exited, [0, null], stderr) } }
}

async function waitForCheckpoint(worker, inputId) {
  for (let i = 0; i < 200; i++) {
    if (worker.isHandled(inputId)) return
    await delay(30)
  }
  throw new Error('Worker did not checkpoint the handled input ' + inputId)
}

const task = (kind, prompt) => ({ task_id: 'task_' + kind, ticket_id: 'ticket_' + kind, session_id: 'sess_' + kind,
  project: { project_id: 'proj_e2e', issue_id: 'iss_' + kind, generation: kind === 'code' ? 2 : 1, assignment_id: 'asg_' + kind, kind,
    ...(kind === 'code' ? { repo: 'team/repo' } : {}) }, profile: 'worker', dsh_version: version, prompt, run: 1,
  base_revision: 0, resumed: false })

await new Promise((ok, fail) => { gateway.once('error', fail); gateway.listen(socket, ok) })
try {
  const firstHome = join(root, 'first')
  const work = worker(firstHome, task('file', 'INITIAL_WORK'))
  const firstReady = await work.ready('First delivery')
  assert.deepEqual(firstReady.report.deliverable, { kind: 'file', paths: ['deliverable.txt'] })
  assert.equal(readFileSync(join(workspace, 'deliverable.txt'), 'utf8'), 'round one')
  assert(!work.events.some(e => e.report?.summary === 'Invalid workspace path'))
  work.send('input.review:one', 'REVIEW_ONE')
  await delay(200)
  assert(!requests.some(r => r.turn === 'REVIEW_ONE' || (r.turn === 'INITIAL_WORK' && r.call === 3)))
  work.capture(firstReady)
  const revisedReady = await work.ready('Revised before snapshot')
  assert.equal(readFileSync(join(workspace, 'deliverable.txt'), 'utf8'), 'round two')
  work.captureReplay(1)
  await delay(200)
  assert(!requests.some(r => r.turn === 'REVIEW_ONE' && r.call === 3))
  work.capture(revisedReady)
  await waitForCheckpoint(work, 'input.review:one')
  await work.stop()

  const restoredHome = join(root, 'restored')
  mkdirSync(join(restoredHome, 'sessions'), { recursive: true })
  const snapshotFiles = readdirSync(join(firstHome, 'sessions'), { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith('.jsonl')).map(f => f.name)
  assert(snapshotFiles.length > 0, 'orchestrator SaveSessions would find no flat JSONL')
  for (const name of snapshotFiles) cpSync(join(firstHome, 'sessions', name), join(restoredHome, 'sessions', name))
  const restored = worker(restoredHome, { ...task('file', 'INITIAL_WORK'), resumed: true, run: 2, base_revision: 1 })
  fixtureToken += '-rotated'
  writeFileSync(tokenPath, fixtureToken)
  restored.send('input.review:one', 'REVIEW_ONE')
  restored.send('in_review_two', 'REVIEW_AFTER_SNAPSHOT')
  const resumedReady = await restored.ready('Revised after snapshot')
  assert.equal(readFileSync(join(workspace, 'deliverable.txt'), 'utf8'), 'round three')
  const afterSnapshot = requests.find(r => r.turn === 'REVIEW_AFTER_SNAPSHOT')
  assert.equal(afterSnapshot?.session, 'sess_file')
  assert(afterSnapshot?.prior.includes('INITIAL_WORK') && afterSnapshot?.prior.includes('REVIEW_ONE'))
  assert.equal(requests.filter(r => r.turn === 'INITIAL_WORK' && r.call === 0).length, 1)
  assert.equal(requests.filter(r => r.turn === 'REVIEW_ONE' && r.call === 0).length, 1)
  restored.capture(resumedReady)
  await waitForCheckpoint(restored, 'in_review_two')

  restored.send('in_plain', 'PLAIN_ONLY')
  await restored.wait(e => e.type === 'waiting' && e.summary.includes('report'), 'unstructured reply remains a waiting turn')
  assert(!restored.events.some(e => e.report?.summary === 'Unstructured assistant imitation'))
  restored.send('in_protected', 'APPROVAL_PROBE')
  await restored.wait(e => e.type === 'report' && e.report?.state === 'blocked', 'approval probe')
  assert(!existsSync(join(root, 'unapproved.txt')))
  const approval = requests.find(r => r.turn === 'APPROVAL_PROBE' && r.call === 1)
  assert.equal(approval?.toolResults.at(-1), true)
  assert.match(JSON.stringify(approval.approvalResult), /requires approval.*no approval channel is available/i)
  await restored.stop()

  const codeWork = worker(join(root, 'code-home'), task('code', 'CODE_WORK'))
  const codeReady = await codeWork.ready('Code delivery')
  assert.deepEqual(codeReady.report.deliverable,
    { kind: 'code', repo: 'team/repo', branch: assignedBranch, pr: 17 })
  assert.equal(codeReady.capture_ack, undefined)
  assert(!codeWork.events.some(e => e.report?.summary === 'Wrong repository'))
  assert(!codeWork.events.some(e => e.report?.summary === 'Superseded branch'))
  assert.equal(requests.find(r => r.turn === 'CODE_WORK' && r.call === 2)?.toolResults.at(-1), true)
  assert.equal(requests.find(r => r.turn === 'CODE_WORK' && r.call === 3)?.toolResults.at(-1), true)
  assert.equal(prCalls, 1)
  await codeWork.stop()

  const answerWork = worker(join(root, 'answer-home'), task('answer', 'ANSWER_WORK'))
  const answerReady = await answerWork.ready('Answer delivery')
  assert.deepEqual(answerReady.report.deliverable, { kind: 'answer', text: 'The requested analysis', sources: ['deliverable.txt'] })
  assert.equal(answerReady.capture_ack, undefined)
  await answerWork.stop()
  assert.deepEqual(errors, [])

  const result = { result: 'passed', dsh: version, snapshotFiles, requests, captures, prCalls,
    reports: [work, restored, codeWork, answerWork].flatMap(worker => worker.events).filter(e => e.type === 'report'),
    checks: { workspaceChanged: true, restoredNativeTranscript: true, duplicateIgnored: true, approvalDenied: true,
      unstructuredReplyIgnored: true, gatewayUnixSocket: true, gatewayTokenRotated: true, captureAckFencesNextInput: true } }
  const out = resolve(process.argv[2] ?? fileURLToPath(new URL('./report/project-worker-report.json', import.meta.url)))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n')
  console.log('Real dsh project Worker passed: ' + out)
} finally {
  for (const child of running) child.kill('SIGKILL')
  gateway.closeAllConnections()
  await new Promise(resolveClose => gateway.close(resolveClose))
  rmSync(root, { recursive: true, force: true })
}
