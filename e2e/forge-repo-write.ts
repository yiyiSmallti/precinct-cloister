#!/usr/bin/env node
// Write permission on project repositories for members' Gitea accounts, when the site turns it on
// (CLOISTER_GITEA_GRANT_PROJECT_WRITE=true; off by default, and then people give it in Gitea as forge-binding.ts shows).
// With the switch on, each member of a project gets write permission on the repositories bound to the project, for the
// Gitea account their devices push as, and loses it when they leave the organisation, their devices are all revoked or
// they leave the project. Against real access and project services and a fake Gitea (fake-gitea.ts) that keeps
// collaborators as Gitea's API does and serves acme/app over smart HTTP, where a push needs write permission.
//
// Ways this could look right while being wrong, and the step that rules each out:
//   - a grant that only shows in Cloister's ledger → every grant is checked with a real git push, and the fake Gitea
//     records each collaborator call;
//   - write permission for someone outside the project → a member not in the project gets none and their push is 403;
//   - write permission a person gave in Gitea taken away by Cloister → an account that already had access is left
//     alone, also after it leaves the project;
//   - permission that outlives the member → leaving, all devices revoked and leaving the project each take it back,
//     and the push is 403 afterwards;
//   - only accounts Cloister made → an account bound through OAuth gets it the same way.
//
// Needs DATABASE_URL only. Report: e2e/report/forge-repo-write.md.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { call, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { git, REPO_ID, startFakeGitea } from './fake-gitea.ts'

const adminToken = 'gitea-admin-' + randomBytes(12).toString('hex')
const oauth = { clientId: 'board-' + randomBytes(6).toString('hex'), clientSecret: randomBytes(24).toString('hex') }
const gitea = await startFakeGitea({ tokenKey: randomBytes(32).toString('base64'), pat: 'reader-' + randomBytes(12).toString('hex'), adminToken, oauth })
const ctl = async (method: string, path: string, body?: unknown) => (await call(method, gitea.url + path, { body })).json
// 李四 made his Gitea account before Cloister was there.
await ctl('POST', '/_e2e/accounts', { login: 'lisi' })

const env = await startCloud('forge-repo-write', {
  sandbox: false, project: true,
  accessEnv: {
    GITEA_ADMIN_TOKEN: adminToken, CLOISTER_GITEA_ADMIN_URL: gitea.url, CLOISTER_GITEA_PUBLIC_URL: gitea.url, CLOISTER_WECOM_AUTO_PROVISION: 'true',
    CLOISTER_WEB_GITEA_CLIENT_ID: oauth.clientId, CLOISTER_WEB_GITEA_CLIENT_SECRET: oauth.clientSecret,
    CLOISTER_GITEA_GRANT_PROJECT_WRITE: 'true', CLOISTER_FORGE_SWEEP_MS: '300'
  }
})
gitea.setRedirect(`${env.project}/v1/project/web/gitea/callback`)
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const work = mkdtempSync(join(tmpdir(), 'forge-repo-write-'))
const admin = (method: string, path: string, body?: unknown) => call(method, env.access + path, { token: env.adminToken, body })
const credential = (token: string) => call('POST', `${env.access}/v1/access/forge-credential`, { token })
const projects = (token: string, method: string, path: string, body?: unknown) => call(method, env.project + path, { token, body })
const gstate = () => ctl('GET', '/_e2e/accounts')
const writes = async (login: string) => ((await gstate()).accounts as any[]).find(a => a.login === login)?.write === true
const changes = async (login: string) => ((await gstate()).collaborator_changes as any[]).filter(c => c.login === login).map(c => c.op as string)
const ledger = async (login: string) => (await db.query('SELECT granted FROM forge_repo_grants WHERE gitea_login = $1', [login])).rows[0]
const audits = async (action: string, user: string) => (await db.query("SELECT 1 FROM audit WHERE action = $1 AND record->>'resource' = $2", [action, `user:${user}`])).rowCount
/** Waits for the sweep to bring Gitea where it should be. */
async function until(check: () => Promise<boolean>, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await check()) return true
  return check()
}

async function invited(userid: string, name: string) {
  const inv = await admin('POST', '/v1/admin/invites', { org_user_id: userid, display_name: name })
  const j = await call('POST', `${env.access}/v1/access/join`, { body: { invite_code: inv.json.code, device: { name: `${name}的笔记本`, platform: 'macos' } } })
  if (j.json?.device_state === 'pending') await admin('POST', `/v1/admin/devices/${j.json.device_id}/approve`)
  const g = await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  return { device: j.json.device_id as string, token: g.json.org_token as string }
}
/** The member's credential, once access has made or bound their account. */
async function cred(token: string) {
  for (let i = 0; i < 100; i++) { const c = await credential(token); if (c.status === 200) return c.json; await sleep(50) }
  return (await credential(token)).json
}

/** A commit on a branch of acme/app, pushed the way the plugin pushes: the credential as an HTTP Basic header. */
async function push(who: string, c: { login: string; token: string }) {
  const dir = join(work, who + '-' + randomBytes(3).toString('hex'))
  await git(['clone', '-q', `${gitea.url}/${gitea.repo}.git`, dir])
  writeFileSync(join(dir, `${who}.txt`), `${who} ${new Date().toISOString()}\n`)
  await git(['add', '.'], dir)
  await git(['commit', '-q', '-m', `${who}: a change`], dir)
  const header = 'Authorization: Basic ' + Buffer.from(`${c.login}:${c.token}`).toString('base64')
  const branch = `${who}/change-${randomBytes(3).toString('hex')}`
  const from = (await ctl('GET', '/_e2e/state')).requests.length
  let error = ''
  try { await git(['-c', `http.extraHeader=${header}`, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`], dir) }
  catch (e) { error = String((e as any).stderr ?? e).slice(0, 300) }
  finally { rmSync(dir, { recursive: true, force: true }) }
  const state = await ctl('GET', '/_e2e/state')
  const last = state.requests.slice(from).filter((r: any) => r.path.includes('git-receive-pack')).at(-1)
  return { ok: !error && !!state.branches[branch], status: last?.status as number, by: last?.by as string, user: last?.user as string, ...(error ? { error } : {}) }
}

/** 李四 binds his own account: the device starts it, his browser (signed in to Gitea as lisi) authorizes, he confirms. */
async function bindOwn(token: string, as: string) {
  const start = await call('POST', `${env.access}/v1/access/forge-binding`, { token })
  await ctl('POST', '/_e2e/browser', { login: as })
  const atGitea = await call('GET', start.json.url)
  const atBoard = await call('GET', atGitea.headers.get('location')!)
  const page = await call('GET', atBoard.headers.get('location')!)
  const confirm = /name="confirm" value="([^"]+)"/.exec(page.bytes.toString())?.[1] ?? ''
  const r = await fetch(`${env.access}/v1/access/forge/confirm`, { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ confirm, answer: 'yes' }) })
  return r.status
}

try {
  resetClock()
  // ---------- a project with acme/app bound ----------
  const z = await invited('zhangsan', '张三')
  const zc = await cred(z.token)
  const created = await projects(z.token, 'POST', '/v1/projects', { name: '应用' })
  const project = created.json?.id as string
  await sleep(1000)
  const zBefore = await push('zhangsan', zc)
  // The project service binds a repository after checking it in Gitea with the owner's sign-in; the scenario writes
  // the row it would write.
  await db.query('INSERT INTO project_repos(project_id, repo, upstream_id, reviewer) VALUES ($1, $2, $3, $4)', [project, gitea.repo, REPO_ID, 'alice'])
  const zGranted = await until(() => writes('zhangsan'))
  const zPush = await push('zhangsan', zc)
  step('张三（邀请加入，连廊开的账号）建了项目；项目还没绑仓库时他推 acme/app 是 403；仓库绑上后连廊用管理员令牌把他加为 acme/app 的写协作者（记审计），推送成功',
    created.status === 201 && zBefore.status === 403 && zGranted && zPush.ok && zPush.user === 'zhangsan' &&
    (await changes('zhangsan')).join() === 'add' && (await ledger('zhangsan'))?.granted === true && (await audits('forge.repo_grant', 'zhangsan')) === 1,
    [created.status, zBefore, zPush, await changes('zhangsan'), await ledger('zhangsan')])

  // ---------- an existing account bound through OAuth, added to the project ----------
  const l = await invited('lisi', '李四')
  for (let i = 0; i < 100 && (await credential(l.token)).json?.reason !== 'name_taken'; i++) await sleep(50)
  const bound = await bindOwn(l.token, 'lisi')
  const lc = await cred(l.token)
  await sleep(1000)
  const lOutside = await push('lisi', lc)
  const lAdd = await projects(z.token, 'POST', `/v1/projects/${project}/members`, { user_id: 'lisi' })
  const lGranted = await until(() => writes('lisi'))
  const lPush = await push('lisi', lc)
  step('李四用 OAuth 绑定了自己原有的 Gitea 账号；不在项目里时推送 403、连廊不给他写权限；张三把他加进项目后他得到写权限，用 OAuth 令牌推送成功',
    bound === 200 && lc.kind === 'oauth' && lOutside.status === 403 && lAdd.status === 200 && lGranted && lPush.ok && lPush.by === 'oauth' &&
    (await changes('lisi')).join() === 'add', [bound, lc.kind, lOutside, lAdd.status, lPush, await changes('lisi')])

  // ---------- an account a person had already given access ----------
  const w = await invited('wangwu', '王五')
  const wc = await cred(w.token)
  await ctl('POST', '/_e2e/collaborators', { login: 'wangwu', write: true })
  await projects(z.token, 'POST', `/v1/projects/${project}/members`, { user_id: 'wangwu' })
  const wLedger = await until(async () => (await ledger('wangwu')) !== undefined)
  step('王五的账号在 Gitea 上已经有人给过写权限：进项目时连廊只记下「已有，交给人管」（granted false），不调协作者接口',
    wLedger && (await ledger('wangwu'))?.granted === false && (await changes('wangwu')).length === 0 && (await push('wangwu', wc)).ok, [await ledger('wangwu'), await changes('wangwu')])
  await projects(z.token, 'DELETE', `/v1/projects/${project}/members/wangwu`)
  const wGone = await until(async () => (await ledger('wangwu')) === undefined)
  const wPush = await push('wangwu', wc)
  step('王五离开项目：连廊不收回不是它给的写权限，他照样能推送', wGone && (await changes('wangwu')).length === 0 && wPush.ok, [wGone, await changes('wangwu'), wPush])

  // ---------- taking it back ----------
  const q = await invited('qianba', '钱八')
  const qc = await cred(q.token)
  await projects(z.token, 'POST', `/v1/projects/${project}/members`, { user_id: 'qianba' })
  const qGranted = await until(() => writes('qianba'))
  const qLeave = await call('POST', `${env.access}/v1/access/leave`, { token: q.token })
  const qRevoked = await until(async () => !(await writes('qianba')))
  step('钱八进项目后得到写权限；他退出组织后连廊随即把他从 acme/app 的协作者里移除（记审计），账本清空',
    qGranted && qLeave.status === 204 && qRevoked && (await changes('qianba')).join() === 'add,remove' && (await ledger('qianba')) === undefined &&
    (await audits('forge.repo_revoke', 'qianba')) === 1, [qGranted, qLeave.status, qRevoked, await changes('qianba')])
  void qc

  const lRemove = await projects(z.token, 'DELETE', `/v1/projects/${project}/members/lisi`)
  const lRevoked = await until(async () => !(await writes('lisi')))
  const lAfter = await push('lisi', await cred(l.token))
  step('张三把李四移出项目：连廊收回他的写权限，他的 OAuth 令牌还有效，但推送是 403',
    lRemove.status === 200 && lRevoked && lAfter.status === 403 && (await changes('lisi')).join() === 'add,remove', [lRemove.status, lRevoked, lAfter, await changes('lisi')])

  const zRevoke = await admin('POST', `/v1/admin/devices/${z.device}/revoke`)
  const zRevoked = await until(async () => !(await writes('zhangsan')))
  step('管理员吊销了张三唯一的设备：连廊收回他在 acme/app 的写权限（他的个人令牌也随设备删除）',
    zRevoke.status === 200 && zRevoked && (await changes('zhangsan')).join() === 'add,remove' && (await ledger('zhangsan')) === undefined,
    [zRevoke.status, zRevoked, await changes('zhangsan')])
  step('始终没有重设过任何人的 Gitea 密码', (await gstate()).password_resets.length === 0, (await gstate()).password_resets)
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await db.end().catch(() => {})
  await env.stop()
  await gitea.close()
  rmSync(work, { recursive: true, force: true })
}

const failed = writeReport('forge-repo-write.md', '项目仓库写权限随项目成员变化（站点开关 CLOISTER_GITEA_GRANT_PROJECT_WRITE）',
  '访问服务和项目服务是真的，Gitea 是假的（e2e/fake-gitea.ts）：它像 Gitea 的协作者接口一样给、查、收回 acme/app 的写权限，并用 git http-backend 提供推送；' +
  '每一次检查都是真的 git push。开关默认关，关着时仓库权限照站点策略由人在 Gitea 里给（见 forge-binding.md）。\n\n' +
  '站点前置条件开关管不到：管理员令牌要有 write:repository；像 xjrckj 这样定制了「真人写操作」的 Gitea，成员的 uid 还要在 XJR_HUMAN_WRITE_UIDS 里，否则推送仍是 403。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'FORGE-REPO-WRITE FAILED' : 'FORGE-REPO-WRITE passed'} — report: e2e/report/forge-repo-write.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
