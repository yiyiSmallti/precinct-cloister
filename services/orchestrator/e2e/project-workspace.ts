import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect } from '@precinct/cloister-access/db'
import { sleep, startCloud } from '../../../e2e/cloud-env.ts'

process.env.CLOISTER_CODE_WRAPPER ??= fileURLToPath(new URL('../../project/worker/cloister-cli.mjs', import.meta.url))
const projectRunner = await readFile(new URL('./project-runner.cjs', import.meta.url))
process.env.SANDBOX_PROJECT_CMD = "/usr/local/bin/node --eval eval(Buffer.from('" + projectRunner.toString('base64') + "','base64').toString())"
const env = await startCloud('project-workspace')
const db = connect(env.databaseUrl)
const project = randomUUID()
const checks: string[] = []
const evidence: Record<string, unknown> = {}

async function sync(method: string, path: string, status: number, body?: unknown) {
  const response = await fetch(env.sync + path, { method, headers: {
    authorization: 'Bearer ' + env.serviceToken,
    'x-cloister-on-behalf-of': 'project:' + project,
    ...(body === undefined ? {} : { 'content-type': 'application/json' })
  }, body: JSON.stringify(body) })
  const result = await response.json()
  assert.equal(response.status, status, JSON.stringify(result))
  return result
}

async function orch(method: string, path: string, status: number, body?: unknown) {
  const response = await env.svc(method, '/internal/v1/tasks' + path, body)
  assert.equal(response.status, status, JSON.stringify(response.json))
  return response.json
}

async function waitState(task: string, run: number, state: string) {
  for (const until = Date.now() + 20000; Date.now() < until; await sleep(100)) {
    const got = await orch('GET', '/' + task, 200)
    if (got.run === run && got.state === state) return got
    assert.notEqual(got.state, 'failed', JSON.stringify(got))
  }
  assert.fail(task + ' did not reach ' + state)
}

const taskBody = (task: string, prompt: string, kind = 'file') => ({
  spec: {
    task_id: task, org_id: 'org_e2e', org_user_id: 'member', ticket_id: 'ticket_' + task, workspace_id: project,
    executor: { kind: 'cloud', tier: 'standard' },
    profile: 'worker', dsh_version: 'worker-e2e', data_class: 'internal', prompt,
    env_policy: 'strip_secrets', workspace_source: { kind: 'sync', workspace_id: project, revision: 0 },
    tokens: { gateway_key_ref: 'orchestrator:' + task, business_tokens: [] },
    project: { project_id: project, issue_id: 'issue_' + task, assignment_id: 'asg_' + task, generation: 1, kind,
      ...(kind === 'code' ? { repo: 'acme/backend' } : {}) }
  }
})

const request = (task: string, run: number, round: number) => ({
  project_id: project, issue_id: 'issue_' + task, assignment_id: 'asg_' + task, expected_run: run, round
})
const promote = async (p: any) => (await db.query(
  'SELECT * FROM sync_promote_project_revision($1,$2,$3,$4,$5,$6,$7,$8)',
  [p.project_id, p.workspace_id, p.issue_id, p.task_id, p.assignment_id, p.run, p.round, p.proposal_id]
)).rows[0]

const ctr = (...args: string[]) => execFileSync('ctr', ['--address',
  process.env.CONTAINERD_ADDRESS ?? '/run/containerd/containerd.sock', '--namespace', env.namespace, ...args
], { encoding: 'utf8' })
function mountedWorkspace(task: string, run: number): string {
  const container = JSON.parse(ctr('containers', 'info', task + '-r' + run))
  return (container.Spec ?? container.spec).mounts.find((mount: any) => mount.destination === '/workspace').source
}
function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'safe.directory=' + dir, '-c', 'user.name=Project Worker',
    '-c', 'user.email=worker@example.test', '-C', dir, ...args], { encoding: 'utf8' })
}

try {
  await sync('PUT', '/v1/sync/workspaces/' + project, 201, { name: 'Project', data_class: 'internal' })
  await orch('POST', '', 201, taskBody('finished_task', 'ready and exit'))
  const done = await waitState('finished_task', 1, 'finished')
  assert.ok(done.project_archive?.proposal_id)
  const exitedReady = (await env.waitEvent('finished_task', 'report')).e
  assert.ok(exitedReady.report_capture_id)
  const first = await orch('POST', '/finished_task/project/propose', 201, {
    ...request('finished_task', 1, 1), report_seq: exitedReady.seq
  })
  assert.equal(first.parent, 0)
  assert.equal(first.assignment_id, 'asg_finished_task')
  await sync('GET', '/v1/sync/workspaces/' + project + '/revisions/latest', 404)
  assert.equal((await promote(first)).revision, 1)
  evidence.finishedWorker = { task: 'finished_task', run: 1, reportSeq: exitedReady.seq, proposalId: first.proposal_id }
  checks.push('container writes to project /workspace and natural exit can be checkpointed later')

  const live = await orch('POST', '', 201, taskBody('live_task', 'wait for review'))
  assert.equal(live.base_revision, 1)
  const event = await env.waitEvent('live_task', 'report')
  assert.equal(event.e.report.summary, 'first ready')
  assert.equal(event.e.run, 1)
  assert.ok(event.e.report_capture_id)
  assert.notEqual(event.e.report_capture_id, 'worker_supplied_capture')
  await env.svc('POST', '/internal/v1/tasks/live_task/input', { type: 'message', input_id: 'edit', text: 'edit after ready' })
    .then(r => assert.equal(r.status, 204))
  const edited = await env.waitEvent('live_task', 'progress')
  assert.equal(edited.e.summary, 'workspace now has the second draft')
  const firstReport = { ...request('live_task', 1, 1), report_seq: event.e.seq }
  const ready = await orch('POST', '/live_task/project/propose', 201, firstReport)
  assert.equal(ready.parent, 1)
  assert.equal(ready.report_seq, event.e.seq)
  assert.equal(ready.report_capture_id, event.e.report_capture_id)
  const readyParams = new URLSearchParams({
    issue_id: ready.issue_id, task_id: ready.task_id, assignment_id: ready.assignment_id,
    run: String(ready.run), round: String(ready.round)
  })
  const firstDiff = await sync('GET', '/internal/v1/sync/projects/' + project + '/workspaces/' + project +
    '/proposals/' + ready.proposal_id + '/diff?' + readyParams, 200)
  const lines = firstDiff.files.find((f: any) => f.path === 'notes.md').lines
  assert.ok(lines.some((line: any) => line.op === 'add' && line.line === 'first delivery\n'))
  assert.ok(!lines.some((line: any) => line.line.includes('second draft')))
  evidence.readyThenEdited = {
    task: 'live_task', run: event.e.run, reportSeq: event.e.seq, subsequentEditSeq: edited.e.seq,
    proposalId: ready.proposal_id, reportCaptureId: ready.report_capture_id,
    reviewedLines: lines.filter((line: any) => line.op === 'add').map((line: any) => line.line),
  }
  const replay = await orch('POST', '/live_task/project/propose', 201, firstReport)
  assert.equal(replay.proposal_id, ready.proposal_id)
  await orch('POST', '/live_task/project/propose', 409, { ...firstReport, round: 2 })
  await orch('POST', '/live_task/project/propose', 404, { ...firstReport, report_seq: edited.e.seq, round: 2 })
  checks.push('file ready freezes an immutable report; a later input can edit the workspace before round assignment without changing its diff')
  await orch('POST', '/live_task/project/propose', 404, { ...request('live_task', 1, 1), assignment_id: 'other' })
  await orch('POST', '', 201, taskBody('concurrent_task', 'move the formal head'))
  await waitState('concurrent_task', 1, 'finished')
  const later = await orch('POST', '/concurrent_task/project/propose', 201, request('concurrent_task', 1, 1))
  assert.equal((await promote(later)).revision, 2)
  assert.equal((await promote(ready)).status, 'conflict')
  const rebase = await orch('POST', '/live_task/project/rebase', 200, request('live_task', 1, 1))
  assert.equal(rebase.run, 2)
  assert.equal(rebase.base_revision, 2)
  assert.equal(rebase.session_id, live.session_id)
  await orch('POST', '/live_task/project/propose', 409, firstReport)
  assert.equal((await promote(ready)).status, 'stale')
  await waitState('live_task', 2, 'finished')
  const latest = await orch('POST', '/live_task/project/propose', 201, request('live_task', 2, 2))
  const params = new URLSearchParams({ issue_id: latest.issue_id, task_id: latest.task_id,
    assignment_id: latest.assignment_id, run: String(latest.run), round: String(latest.round) })
  const diff = await sync('GET', '/internal/v1/sync/projects/' + project + '/workspaces/' + project +
    '/proposals/' + latest.proposal_id + '/diff?' + params, 200)
  const resumed = diff.files.find((f: any) => f.path === 'resume-check.txt')
  assert.ok(resumed?.lines.some((line: any) => /prior_session_lines=[1-9]/.test(line.line)))
  assert.equal((await promote(latest)).revision, 3)
  evidence.rebase = { task: rebase.task_id, session: rebase.session_id, run: rebase.run, base: rebase.base_revision, promoted: 3 }
  checks.push('live checkpoints, conflict, rebase to the latest workspace and restored session fence earlier runs')

  const code = await orch('POST', '', 201, taskBody('code_task', 'wait for PR', 'code'))
  assert.equal(code.run, 1)
  const shell = ctr('tasks', 'exec', '--exec-id', 'inspect-code-wrapper', 'code_task-r1',
    '/usr/local/bin/node', '-e', `const fs=require('node:fs')
      const paths=['/usr/local/bin/cloister-cli','/usr/local/bin/git-remote-cloister']
      const mounts=fs.readFileSync('/proc/self/mountinfo','utf8').split(String.fromCharCode(10)).map(l=>l.split(' '))
      for (const p of paths) {
        if (!(fs.statSync(p).mode & 0o111)) throw Error('wrapper is not executable')
        if (!mounts.some(m=>m[4]===p && m[5].split(',').includes('ro'))) throw Error('wrapper mount is not read-only')
      }
      process.stdout.write('wrappers mounted')`)
  assert.equal(shell, 'wrappers mounted')
  const directory = join(env.secretsRoot, 'code_task-r1', 'business')
  const scopes = ['repo.pr', 'repo.push']
  assert.deepEqual((await readdir(directory)).sort(), scopes.map(s => s + '_' + project + '_acme_backend.token'))
  for (const scope of scopes) {
    const token = await readFile(join(directory, scope + '_' + project + '_acme_backend.token'), 'utf8')
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    assert.equal(claims.scope, scope + ':' + project + '/acme/backend')
    assert.equal(claims.assignment_id, 'asg_code_task')
    assert.equal(claims.generation, 1)
    assert.equal(claims.run, 1)
    assert.equal(claims.task_id, 'code_task')
  }
  const worktree = mountedWorkspace('code_task', 1)
  git(worktree, 'init', '--initial-branch=issue-code')
  await writeFile(join(worktree, 'tracked.txt'), 'local commit\n')
  git(worktree, 'add', 'tracked.txt')
  git(worktree, 'commit', '-m', 'unpushed commit')
  const commit = git(worktree, 'rev-parse', 'HEAD').trim()
  await writeFile(join(worktree, 'tracked.txt'), 'staged delta\n')
  git(worktree, 'add', 'tracked.txt')
  await writeFile(join(worktree, 'tracked.txt'), 'unstaged delta\n')
  const privateText = 'private-untracked-' + randomUUID()
  await writeFile(join(worktree, 'private.sh'), privateText, { mode: 0o751 })
  await mkdir(join(worktree, 'empty'))
  await chmod(join(worktree, 'empty'), 0o710)
  await symlink('tracked.txt', join(worktree, 'source-link'))
  const status = git(worktree, 'status', '--porcelain=v1')

  // Watchdog uses this same pause endpoint with expected_run.
  const paused = await orch('POST', '/code_task/pause', 200, { expected_run: 1 })
  await assert.rejects(readdir(directory), { code: 'ENOENT' })
  await assert.rejects(stat(worktree), { code: 'ENOENT' })
  const advance = await orch('POST', '', 201, taskBody('advance_while_paused', 'advance the public workspace'))
  assert.equal(advance.base_revision, 3)
  await waitState('advance_while_paused', 1, 'finished')
  const newer = await orch('POST', '/advance_while_paused/project/propose', 201, request('advance_while_paused', 1, 1))
  assert.equal((await promote(newer)).revision, 4)

  await orch('POST', '/code_task/project/resume', 404, { ...request('code_task', 1, 0), project_id: randomUUID() })
  const resumedCode = await orch('POST', '/code_task/project/resume', 200, request('code_task', 1, 0))
  assert.equal(resumedCode.session_id, paused.session_id)
  assert.equal(resumedCode.run, 2)
  const worktreeAgain = mountedWorkspace('code_task', 2)
  assert.notEqual(worktreeAgain, worktree)
  await stat(join(worktreeAgain, '.git', 'HEAD'))
  assert.equal(resumedCode.base_revision, 3)
  assert.equal(git(worktreeAgain, 'rev-parse', 'HEAD').trim(), commit)
  assert.equal(git(worktreeAgain, 'branch', '--show-current').trim(), 'issue-code')
  assert.equal(git(worktreeAgain, 'show', ':tracked.txt'), 'staged delta\n')
  assert.equal(git(worktreeAgain, 'status', '--porcelain=v1'), status)
  assert.equal(await readFile(join(worktreeAgain, 'tracked.txt'), 'utf8'), 'unstaged delta\n')
  assert.equal(await readFile(join(worktreeAgain, 'private.sh'), 'utf8'), privateText)
  assert.equal(await readlink(join(worktreeAgain, 'source-link')), 'tracked.txt')
  assert.deepEqual(await readdir(join(worktreeAgain, 'empty')), [])
  assert.equal((await stat(join(worktreeAgain, 'private.sh'))).mode & 0o777, 0o751)
  assert.equal((await stat(join(worktreeAgain, 'empty'))).mode & 0o777, 0o710)
  const checkWorker = JSON.parse(ctr('tasks', 'exec', '--user', '1000:1000', '--exec-id', 'inspect-restored-checkout',
    'code_task-r2', '/usr/local/bin/node', '-e', `const fs=require('node:fs')
      const task=JSON.parse(fs.readFileSync('/home/dsh/.cloister/task.json','utf8'))
      const session=fs.readFileSync('/home/dsh/sessions/'+task.session_id+'.jsonl','utf8')
      process.stdout.write(JSON.stringify({source:fs.readFileSync('/workspace/source-link','utf8'),session}))`))
  assert.equal(checkWorker.source, 'unstaged delta\n')
  assert.match(checkWorker.session, /"text":"wait for PR"/)
  const sha = createHash('sha256').update(privateText).digest('hex')
  for (const user of ['project:' + project, 'member', 'other_member', 'project:' + randomUUID()]) {
    const res = await fetch(env.sync + '/v1/sync/blobs/' + sha, { headers: {
      authorization: 'Bearer ' + env.serviceToken, 'x-cloister-on-behalf-of': user
    } })
    assert.equal(res.status, 404, user)
    await res.body?.cancel()
  }
  const ref = (await db.query('SELECT namespace FROM code_snapshot_blob_refs WHERE sha256=$1', [sha])).rows[0]
  const privateBlob = (namespace: string) => env.sync + '/internal/v1/sync/code-snapshots/' + namespace + '/blobs/' + sha
  const member = await env.enroll('zhangsan', 'Code snapshot privacy check')
  const denied = await fetch(privateBlob(ref.namespace), { headers: { authorization: 'Bearer ' + member.token } })
  assert.equal(denied.status, 401)
  await denied.body?.cancel()
  const unrelated = await fetch(privateBlob('a'.repeat(64)), { headers: { authorization: 'Bearer ' + env.serviceToken } })
  assert.equal(unrelated.status, 404)
  await unrelated.body?.cancel()
  assert.equal((await db.query("SELECT 1 FROM project_revision_proposals WHERE task_id='code_task'")).rowCount, 0)
  const head = await sync('GET', '/v1/sync/workspaces/' + project + '/revisions/latest', 200)
  assert.equal(head.revision, 4)
  assert.ok(!head.entries.some((entry: any) => entry.path === 'private.sh' || entry.path.startsWith('.git/')))
  const replayResume = await orch('POST', '/code_task/project/resume', 200, request('code_task', 1, 0))
  assert.equal(replayResume.run, 2)

  const pausedAgain = await orch('POST', '/code_task/pause', 200, { expected_run: 2 })
  const original = (await db.query('SELECT entries FROM code_workspace_snapshots WHERE snapshot_id=$1', [pausedAgain.snapshot_id])).rows[0].entries
  const file = original.find((entry: any) => entry.path === 'tracked.txt')
  for (const damaged of [
    { ...file, path: '../outside-code-worktree' },
    { ...file, path: 'source-link/child.txt' },
    { path: 'external', kind: 'symlink', mode: 0o777, target: '../../outside-code-worktree' }
  ]) {
    await db.query('UPDATE code_workspace_snapshots SET entries=$2 WHERE snapshot_id=$1',
      [pausedAgain.snapshot_id, JSON.stringify([...original, damaged])])
    const refusal = await orch('POST', '/code_task/project/resume', 500, request('code_task', 2, 0))
    assert.match(refusal.message, /invalid code snapshot entry|unsafe code snapshot symlink|has no directory parent/)
    assert.equal((await orch('GET', '/code_task', 200)).state, 'paused')
  }
  await db.query('UPDATE code_workspace_snapshots SET entries=$2 WHERE snapshot_id=$1', [pausedAgain.snapshot_id, JSON.stringify(original)])

  // Emulate a pre-migration snapshot row, which contained the session but no worktree.
  const legacy = 'snap_legacy_code'
  await db.query("INSERT INTO task_snapshots(snapshot_id,task_id,org_user_id,snapshot) VALUES ($1,'code_task','member',$2)",
    [legacy, { ...pausedAgain, snapshot_id: legacy }])
  await db.query("UPDATE tasks SET snapshot_id=$1 WHERE task_id='code_task'", [legacy])
  const legacyResult = await orch('POST', '/code_task/project/resume', 409, request('code_task', 2, 0))
  assert.equal(legacyResult.error, 'code_workspace_unavailable')
  assert.equal((await orch('GET', '/code_task', 200)).state, 'paused')
  await orch('POST', '/code_task/cancel', 200)
  evidence.codePauseResume = {
    beforeRun: 1, resumedRun: resumedCode.run, originalBase: resumedCode.base_revision, formalHead: head.revision,
    localCommit: commit, gitStatus: status.trimEnd(), historicalResume: legacyResult.error,
  }
  checks.push('code watchdog pause and resume restore the private Git worktree and session across project head advances')
  checks.push('code snapshots keep unpushed work out of project revisions and member blob namespaces, and old snapshots fail explicitly')
  checks.push('workers cannot restore tampered paths, escaping symlinks, or children of symlinks')
} finally {
  await db.end()
  await env.stop()
}

const report = JSON.stringify({ status: 'passed', checks, evidence }, null, 2) + '\n'
if (process.env.CLOISTER_E2E_REPORT) await writeFile(process.env.CLOISTER_E2E_REPORT, report)
process.stdout.write(report)
