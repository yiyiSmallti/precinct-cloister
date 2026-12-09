#!/usr/bin/env node
// serve.ts with CLOISTER_E2E_GITEA=1 (ADR 0011 C5), checked the way the Alcove end-to-end test will use it, as plain
// HTTP and git: A (the creator) makes a code Issue in project app for B; B's device bot takes it (this script plays
// B's device engine over Sync, as c12.ts does: a ticket row awaiting start, 开工, then the Assignment running); B asks
// /branch where to push, clones the clone_url it is given and pushes a commit there; B opens the PR on the fake Gitea;
// the project service records a delivery and the Issue is in review; A requests changes on Gitea and the Issue is back
// to running with an issue.review command for B's bot on the same ticket and generation; B pushes again (straight
// into the bare repository) and the watcher's synchronized webhook makes a second delivery round; A approves and
// merges, and the Issue completes. Then SIGTERM stops everything and leaves no database or repository behind.
//
// Ways this can fail, each a step below: the variables are missing; the project service has no Gitea routes (no
// /branch); someone other than the assignee is told where to push; the clone_url cannot be cloned or pushed to; the
// webhook is refused (signature, unbound repository); the PR is not discovered from its branch, so no delivery; a
// review by A does not count (login mapping) or does not reach B's bot; a push after review records no new round;
// the merge does not finish the Issue; the launcher leaves things behind.
//
// Needs DATABASE_URL. Prints a pass/fail table.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { call, sleep } from './cloud-env.ts'
import { git } from './fake-gitea.ts'

const here = dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'cloister-gitea-check-'))
const file = join(dir, 'env')
const results: { name: string; ok: boolean; detail?: string }[] = []
const step = (name: string, ok: boolean, detail?: unknown) => {
  results.push({ name, ok, detail: ok ? undefined : JSON.stringify(detail)?.slice(0, 1500) })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)?.slice(0, 1500)}`)
}
const within = async <T>(read: () => Promise<T | undefined>, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await read(); if (v !== undefined && v !== null && v !== false) return v }
  return undefined
}
const now = () => new Date().toISOString()

const p = spawn(process.execPath, [join(here, 'serve.ts'), file], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CLOISTER_E2E_GITEA: '1' } })
let log = ''; p.stdout.on('data', d => { log += d }); p.stderr.on('data', d => { log += d })
const exited = new Promise<number | null>(r => p.once('exit', r))
let db: pg.Client | undefined
let repoDir = ''
try {
  for (let i = 0; i < 600 && !existsSync(file) && p.exitCode === null; i++) await sleep(100)
  const v = existsSync(file) ? Object.fromEntries([...readFileSync(file, 'utf8').matchAll(/^export (\w+)='(.*)'$/gm)].map(m => [m[1], m[2]])) : {}
  const want = ['CLOISTER_E2E_GITEA', 'CLOISTER_E2E_REPO', 'CLOISTER_E2E_REPO_DIR', 'CLOISTER_E2E_APP_PROJECT', 'CLOISTER_E2E_CREATOR_TOKEN', 'CLOISTER_E2E_CREATOR_ID',
    'CLOISTER_E2E_MEMBER_ID', 'CLOISTER_E2E_DATABASE_URL', 'CLOISTER_E2E_PROJECT', 'CLOISTER_E2E_ACCESS', 'CLOISTER_E2E_SYNC', 'CLOISTER_E2E_BOT', 'CLOISTER_E2E_ADMIN']
  step('serve.ts comes up with CLOISTER_E2E_GITEA=1 and writes the Gitea variables', want.every(k => v[k]) && v.CLOISTER_E2E_REPO === 'acme/app',
    { missing: want.filter(k => !v[k]), log: log.slice(-3000) })
  if (!want.every(k => v[k])) throw new Error('no variables')
  repoDir = v.CLOISTER_E2E_REPO_DIR
  const G = v.CLOISTER_E2E_GITEA, P = v.CLOISTER_E2E_PROJECT, app = v.CLOISTER_E2E_APP_PROJECT, B_ID = v.CLOISTER_E2E_MEMBER_ID
  let A = v.CLOISTER_E2E_CREATOR_TOKEN
  db = new pg.Client({ connectionString: v.CLOISTER_E2E_DATABASE_URL }); await db.connect()
  const gitea = (method: string, path: string, body?: object) => call(method, G + path, { body })
  const projects = (method: string, path: string, token: string, body?: object) => call(method, `${P}/v1/projects${path}`, { token, body })

  const fresh = await gitea('POST', '/_e2e/creator-token')
  const board = await projects('GET', `/${app}/board`, fresh.json?.token ?? '')
  step('the creator token works on the project API and POST /_e2e/creator-token hands out a fresh one; project app has A and B and acme/app bound to A',
    fresh.status === 200 && board.status === 200 && board.json.members.map((m: any) => m.user_id).sort().join() === [v.CLOISTER_E2E_CREATOR_ID, B_ID].sort().join() &&
    board.json.repos[0]?.repo === 'acme/app' && board.json.repos[0]?.reviewer === v.CLOISTER_E2E_CREATOR_ID, [fresh.status, board.json])
  A = fresh.json?.token ?? A
  const repo = (await gitea('GET', '/_e2e/state')).json?.repo
  const main = await git(['rev-parse', 'refs/heads/main'], repoDir)
  step('the fake Gitea owns acme/app, a bare repository whose main has the initial Go module', repo?.full_name === 'acme/app' && repo.dir === repoDir &&
    (await git(['show', 'main:greet.go'], repoDir)).includes('return "hello"') && /^[0-9a-f]{40}$/.test(main), repo)

  // ---------- B's device, as the Alcove test enrolls it ----------
  let hop = await call('GET', `${v.CLOISTER_E2E_ACCESS}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
  for (let i = 0; i < 2; i++) hop = await call('GET', hop.headers.get('location')!)
  const joined = await call('POST', `${v.CLOISTER_E2E_ACCESS}/v1/access/join`, { body: { code: new URL(hop.headers.get('location')!).searchParams.get('code'), device: { name: 'B 的笔记本', platform: 'macos' } } })
  await call('POST', `${v.CLOISTER_E2E_ACCESS}/v1/admin/devices/${joined.json.device_id}/approve`, { token: v.CLOISTER_E2E_ADMIN })
  const B = (await call('POST', `${v.CLOISTER_E2E_ACCESS}/v1/access/refresh`, { body: { refresh_token: joined.json.refresh_token } })).json.org_token as string
  const reg = await call('POST', `${v.CLOISTER_E2E_BOT}/v1/bot/instances`, { token: B, body: { device_id: joined.json.device_id } })
  step('B joins as the WeCom sign-in member and registers the device bot', !!B && reg.status < 300, [joined.json, reg.json])

  // ---------- A creates the code Issue for B ----------
  const made = await projects('POST', `/${app}/issues`, A, { title: '让 Greet 说你好', body: 'Greet() 返回 "你好"', assignee: B_ID, kind: 'code', repo: 'acme/app', review: true })
  const id = made.json?.id as string
  const trig = await within(async () => (await db!.query("SELECT trigger FROM bot_triggers WHERE org_user_id=$1 AND trigger->'meta'->>'issue_id'=$2", [B_ID, id])).rows[0]?.trigger)
  step('A creates a kind:code Issue on acme/app assigned to B; it goes to B\'s device bot as issue.assigned', made.status === 201 && trig?.meta?.kind === 'issue.assigned', [made.json, trig])
  const early = await projects('GET', `/${app}/issues/${id}/branch`, B)
  step('/branch answers 409 while the Issue has not started', early.status === 409, early.json)

  // B's device engine (played here over Sync, as c12.ts does): accept and plan, 开工, the Worker runs.
  const lease = await call('POST', `${v.CLOISTER_E2E_SYNC}/v1/leases/bot:${B_ID}/reclaim`, { token: B, body: { to: { kind: 'device', id: joined.json.device_id }, reason: 'gitea check device engine' } })
  const ticket = `tkt_${randomUUID()}`, asg = `asg_${randomUUID()}`, threadKey = `org:issue:${id}`
  const ticketRow = (extra: Record<string, unknown>, assignment: Record<string, unknown>) => ({
    table: 'ticket', pk: { id: ticket }, op: 'update', at: now(),
    row: { id: ticket, value: JSON.stringify({ id: ticket, title: trig.text, decisionId: `dcs_${ticket}`, origin: { triggerId: trig.id, triggerIds: [trig.id] },
      follows: [{ thread: threadKey, own: true }], inputs: [], undelivered: [], channels: [], createdAt: now(), updatedAt: now(),
      executor: 'codex-native', assignments: [{ id: asg, createdAt: now(), ...assignment }], ...extra }) }
  })
  const push = (changes: object[]) => call('POST', `${v.CLOISTER_E2E_SYNC}/v1/sync/bot/changes`, { token: B, body: { lease_token: lease.json?.lease_token,
    changes: changes.map(ch => ({ origin_instance: reg.json?.instance_id, ...ch })) } })
  await push([ticketRow({ awaitingStart: true }, { state: 'pending' }), { table: 'thread', pk: { key: threadKey }, op: 'update', at: now(),
    row: { key: threadKey, value: JSON.stringify({ key: threadKey, ref: { source: 'org', id: `issue:${id}` }, subscriptions: [ticket], correlated: [], pending: [], meta: {}, createdAt: now() }) } }])
  const issue = async () => (await projects('GET', `/${app}/issues/${id}`, A)).json
  const awaiting = await within(async () => (await issue())?.issue?.state === 'awaiting')
  const start = await projects('POST', `/${app}/issues/${id}/start`, B, {})
  await push([ticketRow({}, { state: 'running', startedAt: now() })])
  const running = await within(async () => (await issue())?.issue?.state === 'running')
  const started = await issue()
  step('B\'s engine takes it (ticket awaiting start → 待确认), B starts it, the Assignment runs → running on that ticket, generation 1',
    !!awaiting && start.status < 300 && !!running && started.issue.ticket_id === ticket && started.issue.generation === 1, [lease.status, start.json, started?.issue])

  // ---------- where to push ----------
  const where = await projects('GET', `/${app}/issues/${id}/branch`, B)
  const notA = await projects('GET', `/${app}/issues/${id}/branch`, A)
  step('/branch tells B issue-<id> on acme/app from main, with clone_url and web_url on the fake Gitea; A (not the assignee) gets 403',
    where.status === 200 && where.json.branch === `issue-${id}` && where.json.base === 'main' && where.json.repo?.owner === 'acme' && where.json.repo?.name === 'app' &&
    where.json.repo.clone_url === `${G}/acme/app.git` && where.json.repo.web_url === `${G}/acme/app` && notA.status === 403, [where.json, notA.status])
  const branch = where.json.branch as string

  // B clones what /branch named, commits and pushes (smart HTTP through the fake).
  const work = join(dir, 'work')
  await git(['clone', '-q', where.json.repo.clone_url, work])
  writeFileSync(join(work, 'greet.go'), 'package app\n\n// Greet says hello.\nfunc Greet() string { return "你好" }\n')
  await git(['commit', '-qam', 'Greet 说你好'], work)
  // Anonymous, the push is refused; with B's own credentials (bob) it goes through and is recorded as bob's.
  const anon = await git(['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], work).then(() => 'pushed', (e: Error) => e.message)
  const pw = (await gitea('GET', '/_e2e/credentials')).json?.bob as string
  const withBob = new URL(where.json.repo.clone_url)
  withBob.username = 'bob'
  withBob.password = pw
  await git(['push', '-q', withBob.toString(), `HEAD:refs/heads/${branch}`], work)
  const head1 = await git(['rev-parse', 'HEAD'], work)
  const receive = ((await gitea('GET', '/_e2e/state')).json.requests as { path: string; status: number; user: string }[])
    .filter(q => q.path.includes('git-receive-pack'))
  step('B clones the clone_url; an anonymous push is refused (401), B\'s push with their own credentials goes through as bob; the bare repository has it',
    anon !== 'pushed' && receive.some(q => q.status === 401 && q.user === '') && receive.some(q => q.status === 200 && q.user === 'bob') &&
    await git(['rev-parse', `refs/heads/${branch}`], repoDir) === head1, { anon, receive, head1 })

  // ---------- B opens the PR ----------
  const opened = await gitea('POST', '/_e2e/pulls', { head: branch, title: '让 Greet 说你好', body: `Issue ${id}`, user: 'bob' })
  const first = await within(async () => { const r = await issue(); return r?.deliveries?.length === 1 && r.issue.state === 'review' ? r : undefined })
  const d1 = first?.deliveries?.[0]
  step('B opens the PR: the signed opened webhook is taken (204), the PR is discovered from its branch, delivery round 1 names PR and head, the Issue is in review',
    opened.status === 201 && opened.json.webhook?.status === 204 && opened.json.head_sha === head1 && d1?.round === 1 && d1.reference?.pr === opened.json.number &&
    d1.reference?.sha === head1 && d1.reference?.url === `${G}/acme/app/pulls/${opened.json.number}` && first?.issue?.state === 'review',
    { opened: opened.json, issue: (await issue())?.issue, deliveries: (await issue())?.deliveries })
  const n = opened.json?.number

  // ---------- A requests changes ----------
  const outboxBefore = Number((await db.query('SELECT max(seq) AS s FROM project_outbox WHERE issue_id=$1', [id])).rows[0].s ?? 0)
  const rejected = await gitea('POST', `/_e2e/pulls/${n}/reviews`, { user: 'alice', state: 'REQUEST_CHANGES', body: '请改成「你好，世界」' })
  const back = await within(async () => (await issue())?.issue?.state === 'running' ? await issue() : undefined)
  const review = await within(async () => (await db!.query("SELECT payload FROM project_outbox WHERE issue_id=$1 AND seq>$2 AND payload->>'kind'='issue.review'", [id, outboxBefore])).rows[0]?.payload)
  step('A requests changes on the head: webhook 204, round 1 changes_requested, the Issue is back to running',
    rejected.status === 201 && rejected.json.webhook?.status === 204 && rejected.json.commit_id === head1 && !!back && back.deliveries[0].state === 'changes_requested',
    { rejected: rejected.json, issue: (await issue())?.issue, deliveries: (await issue())?.deliveries })
  step('an issue.review command for B\'s bot is queued, as A, with A\'s text, on the same ticket and generation',
    review?.org_user_id === B_ID && review.actor === v.CLOISTER_E2E_CREATOR_ID && review.human === true && review.text === '请改成「你好，世界」' &&
    review.expected_ticket_id === ticket && review.generation === 1 && review.expected_trigger_id === trig.id, review)
  const relayed = await within(async () => (await db!.query("SELECT sent_at FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='issue.review'", [id])).rows[0]?.sent_at)
  step('the project service hands it to the bot host (project_outbox sent_at set)', !!relayed,
    (await db.query("SELECT attempts, last_error, sent_at FROM project_outbox WHERE issue_id=$1 AND payload->>'kind'='issue.review'", [id])).rows)

  // ---------- B pushes again, straight into the bare repository ----------
  writeFileSync(join(work, 'greet.go'), 'package app\n\n// Greet says hello.\nfunc Greet() string { return "你好，世界" }\n')
  await git(['commit', '-qam', '按评审改成你好，世界'], work)
  await git(['push', '-q', repoDir, `HEAD:refs/heads/${branch}`], work)
  const head2 = await git(['rev-parse', 'HEAD'], work)
  const second = await within(async () => { const r = await issue(); return r?.deliveries?.length === 2 && r.issue.state === 'review' ? r : undefined })
  const syncHook = (await gitea('GET', '/_e2e/state')).json.webhooks.find((w: any) => w.event === 'pull_request_sync')
  step('the watcher sees the new head and sends synchronized (204): delivery round 2 on the new head, same generation, the Issue back in review',
    syncHook?.status === 204 && second?.deliveries?.[1]?.round === 2 && second.deliveries[1].reference.sha === head2 && second.deliveries[1].generation === 1 &&
    second.deliveries[1].state === 'open' && second.issue.ticket_id === ticket,
    { syncHook, issue: (await issue())?.issue, deliveries: (await issue())?.deliveries })

  // ---------- A approves and merges ----------
  const approved = await gitea('POST', `/_e2e/pulls/${n}/reviews`, { user: 'alice', state: 'APPROVED', body: '可以' })
  const merged = await gitea('POST', `/_e2e/pulls/${n}/merge`, { user: 'alice' })
  const done = await within(async () => (await issue())?.issue?.state === 'completed' ? await issue() : undefined)
  step('A approves and merges: a real merge commit on main, the Issue completes with round 2 merged',
    approved.json?.webhook?.status === 204 && merged.status === 200 && merged.json.webhook?.status === 204 &&
    await git(['rev-parse', 'refs/heads/main'], repoDir) === merged.json.merge_commit_sha &&
    (await git(['show', 'main:greet.go'], repoDir)).includes('你好，世界') && done?.deliveries?.[1]?.state === 'merged',
    { approved: approved.json, merged: merged.json, issue: (await issue())?.issue, deliveries: (await issue())?.deliveries })

  const state = (await gitea('GET', '/_e2e/state')).json
  const asked = state.requests.filter((r: any) => r.auth).map((r: any) => `${r.method} ${r.path.split('?')[0]}`)
  step('every webhook was taken (204) and the project service read Gitea only with its reader token (GET /user, the repo, the PR, its reviews)',
    state.webhooks.length >= 5 && state.webhooks.every((w: any) => w.status === 204) && asked.includes('GET /api/v1/user') &&
    asked.includes(`GET /api/v1/repos/acme/app/pulls/${n}`) && asked.includes(`GET /api/v1/repos/acme/app/pulls/${n}/reviews`) &&
    state.requests.filter((r: any) => r.path.startsWith('/api/')).every((r: any) => r.auth && r.method === 'GET'),
    { webhooks: state.webhooks, asked })
} catch (e) {
  step('the check ran to completion', false, String((e as Error).stack ?? e))
} finally {
  await db?.end().catch(() => {})
  if (p.exitCode === null) p.kill('SIGTERM')
  const code = await Promise.race([exited, sleep(60000).then(() => 'still running' as const)])
  step('SIGTERM stops serve.ts with exit 0 and the bare repository is gone', code === 0 && (!repoDir || !existsSync(repoDir)), { code, log: log.slice(-2000) })
  if (p.exitCode === null) { p.kill('SIGKILL'); await exited }
  rmSync(dir, { recursive: true, force: true })
}

const failed = results.some(r => !r.ok)
console.log('\n| # | step | result |\n| --- | --- | --- |')
results.forEach((r, i) => console.log(`| ${i + 1} | ${r.name} | ${r.ok ? 'pass' : 'FAIL'} |`))
if (failed) console.log(`\nserve.ts log (tail):\n${log.slice(-6000)}`)
console.log(`\n${failed ? 'gitea serve check FAILED' : 'gitea serve check passed'} (${results.filter(r => r.ok).length}/${results.length})`)
process.exit(failed ? 1 : 0)
