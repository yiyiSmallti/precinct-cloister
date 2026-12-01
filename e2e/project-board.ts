import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { call, reportDir, sleep, startCloud } from './cloud-env.ts'

// The driver plays Alcove's settings-page host. The sidecar, its membership refresh,
// the HTTP services, the board and its change notifications are the shipped code.
const work = mkdtempSync(join(tmpdir(), 'cloister-board-'))
const tree = resolve(process.env.DOVETAIL_DIR ?? join(import.meta.dirname, '../../precinct-dovetail'))
const binary = join(work, 'cloister-sidecar')
const checks: string[] = []
try {
  execFileSync('go', ['build', '-o', binary, './plugins/alcove/cloister/sidecar'], { cwd: tree })
  const env = await startCloud('board', { bothost: true, project: true, sandbox: false, fakeOrch: true })
  try {
    const owner = await env.enroll('zhangsan', 'board device')
    await env.enroll('lisi', 'project member')
    const stateDir = join(work, 'cloister')
    mkdirSync(stateDir, { mode: 0o700 })
    writeFileSync(
      join(stateDir, 'state.json'),
      JSON.stringify({
        server: env.access,
        device_state: 'approved',
        refresh_token: owner.refresh,
        org_user_id: 'zhangsan',
        org_id: 'org_e2e',
        device_id: owner.device
      }),
      { mode: 0o600 }
    )
    const proc = spawn(binary, [], {
      env: {
        ...process.env,
        ALCOVE_DATA_DIR: work,
        PRECINCT_CLOISTER_URL: env.access,
        PRECINCT_CLOISTER_PROJECT_URL: env.project!,
        PRECINCT_CLOISTER_SYNC_URL: env.sync,
        PRECINCT_CLOISTER_BOT_URL: env.bothost!
      },
      stdio: ['pipe', 'pipe', 'ignore']
    })
    const exited = new Promise<void>((resolve) => proc.on('exit', () => resolve()))
    const pending = new Map<number, (frame: any) => void>()
    let view: any,
      seq = 0
    const send = (frame: object) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    const reader = createInterface({ input: proc.stdout })
    reader.on('line', (line) => {
      const frame = JSON.parse(line)
      if (frame.method) {
        if (frame.method === 'ui.update' && frame.params.id === 'cloister-projects') view = frame.params.data
        if (frame.id !== undefined) send({ id: frame.id, result: {} })
      } else pending.get(frame.id)?.(frame)
    })
    const rpc = (method: string, params: object) =>
      new Promise<any>((ok, fail) => {
        const id = ++seq
        const timer = setTimeout(() => {
          pending.delete(id)
          fail(new Error(method + ' timed out'))
        }, 15000)
        pending.set(id, (frame) => {
          clearTimeout(timer)
          pending.delete(id)
          frame.error ? fail(new Error(frame.error.message)) : ok(frame.result)
        })
        send({ id, method, params })
      })
    const click = (action: string, values: object = {}) =>
      rpc('onUiAction', { contributionId: 'cloister-projects', action, payload: { values } })
    const shows = async (s: string) => {
      const end = Date.now() + 10000
      while (!JSON.stringify(view ?? {}).includes(s)) {
        if (Date.now() > end) throw new Error('project page did not show ' + s)
        await sleep(50)
      }
    }
    try {
      const hello = await rpc('hello', {
        protocol: 1,
        alcoveVersion: '0.1.0',
        grantedCaps: ['settings_page', 'background', 'policy_write']
      })
      assert(hello.uiContributions.some((p: any) => p.id === 'cloister-projects'))
      await click('project.refresh')
      await shows('新建项目')
      await click('project.create', { project_name: '真实项目看板' })
      await shows('真实项目看板')
      const roster = await call('GET', env.project + '/v1/projects', { token: owner.token })
      assert.equal(roster.status, 200)
      const project = roster.json.projects.find((p: any) => p.name === '真实项目看板')
      assert.equal(project.role, 'owner')
      checks.push('approved device opened the project contribution and created a project through the sidecar')
      await click('project.member:' + project.id, { user_id: 'lisi' })
      await shows('lisi')
      await click('issue.create:' + project.id, {
        title: '看板派单验收',
        body: '整理交付',
        assignee: 'lisi',
        kind: 'file',
        review: true
      })
      await shows('看板派单验收')
      const base = env.project + '/v1/projects/' + project.id
      const board = await call('GET', base + '/board', { token: owner.token })
      const issue = board.json.issues.find((i: any) => i.title === '看板派单验收')
      assert.equal(issue.assignee, 'lisi')
      checks.push('owner added a member and assigned a file Issue from the normal board action')
      await click('issue.open:' + issue.id)
      const desk = await call('POST', base + '/issues/' + issue.id + '/comments', {
        token: owner.token,
        body: { text: '跨入口更新这张 Issue' }
      })
      assert.equal(desk.status, 200)
      await shows('跨入口更新这张 Issue')
      checks.push('Access SSE refreshed the open Issue with a comment written through a second HTTP client')
      mkdirSync(reportDir, { recursive: true })
      writeFileSync(
        join(reportDir, 'project-board.json'),
        JSON.stringify(
          {
            result: 'passed',
            checks,
            project: project.id,
            issue: issue.id,
            events: (await call('GET', base + '/issues/' + issue.id, { token: owner.token })).json.events.map(
              (e: any) => e.event
            )
          },
          null,
          2
        ) + '\n'
      )
      console.log('Project board passed:', checks)
    } finally {
      proc.stdin.end()
      proc.kill('SIGTERM')
      await exited
      reader.close()
    }
  } finally {
    await env.stop()
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
