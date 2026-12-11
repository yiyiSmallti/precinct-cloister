#!/usr/bin/env node
// Invite codes (API 1.8.0): an organization without WeCom sign-in — no self-built app whose callback domain WeCom
// trusts, e.g. one that talks to members through a smart bot only — adds members with single-use codes the admin
// makes. The access service runs here without any WeCom configuration.
//
// Ways this could look right while being wrong, and the step that rules each out:
//   - a code that works more than once, or twice at the same moment → reuse and two parallel joins;
//   - a join that fails after taking the code, leaving the member with a dead code → the device limit refuses the
//     join and the code still works once the limit is lifted;
//   - revoked or expired codes that still work → both refused;
//   - the code readable afterwards (database, audit, listing) → the listing has no code, the audit names only the
//     invite, the table holds no code;
//   - an invite that skips device approval → the device is pending until the admin approves it;
//   - telling a guesser which codes exist → a made-up code gets the same answer as a used one.
//
// 1.15.0 adds, against a stand-in Gitea: the invited member gets a Gitea account after the join, each approved device
// gets its own Gitea token (forge-credential), and the member's next Alcove joins with a code their approved device
// issued for that Alcove's mesh identity — auto-approved, single-use, bound to that identity.
//
// Needs DATABASE_URL only. Report: e2e/report/invite.md.
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { call, conforms, resetClock, sleep, startCloud, step, steps, writeReport } from './cloud-env.ts'
import { fakeGitea } from '../services/access/test/fake-gitea.ts'

const gitea = await fakeGitea()
const env = await startCloud('invite', { sandbox: false, wecomSignIn: false, accessEnv: {
  GITEA_ADMIN_TOKEN: gitea.adminToken, CLOISTER_GITEA_ADMIN_URL: gitea.url, CLOISTER_GITEA_PUBLIC_URL: 'https://git.e2e.test', CLOISTER_WECOM_AUTO_PROVISION: 'true'
} })
const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const admin = (method: string, path: string, body?: unknown) => call(method, env.access + path, { token: env.adminToken, body })
const join = (body: unknown) => call('POST', `${env.access}/v1/access/join`, { body })
const device = (name: string) => ({ name, platform: 'macos' })
const invite = async (org_user_id: string, display_name: string, extra: Record<string, unknown> = {}) =>
  (await admin('POST', '/v1/admin/invites', { org_user_id, display_name, ...extra }))
const listed = async (id: string) => ((await admin('GET', '/v1/admin/invites?state=all')).json as any[]).find(i => i.invite_id === id)
async function setRules(change: (r: any) => void) {
  const layer = (await admin('GET', '/v1/admin/policy/layers')).json.find((l: any) => l.level === 'edition')
  const rules = structuredClone(layer.rules); change(rules)
  return admin('PUT', `/v1/admin/policy/layers/edition/${layer.target}`, { rules })
}

try {
  resetClock()
  const auth = await call('GET', `${env.access}/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:53682/cb')}&state=s`)
  const byCode = await join({ code: 'anything', device: device('x') })
  step('access 没配企微自建应用也能启动：扫码登录入口 404 并说明改用邀请码，拿企微 code 加入是 400',
    auth.status === 404 && /invite code/.test(auth.json?.message) && byCode.status === 400, [auth.status, auth.json, byCode.status])

  // ---------- make one ----------
  const noAuth = await call('POST', `${env.access}/v1/admin/invites`, { body: { org_user_id: 'zhangsan', display_name: '张三' } })
  const badId = await invite('张 三', '张三')
  step('只有管理员能发邀请码；userid 要像企微通讯录里的帐号（字母数字与 _.@-）', noAuth.status === 401 && badId.status === 400, [noAuth.status, badId.status])
  const z = await invite('zhangsan', '张三', { department: '销售部' })
  const code: string = z.json?.code
  step('管理员给张三发邀请码：201，码形如 XXXX-XXXX-XXXX-XXXX-XXXX，默认 7 天有效，符合契约',
    z.status === 201 && /^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/.test(code) && z.json.state === 'open' && conforms('api#/$defs/invite', z.json) &&
    Math.abs(new Date(z.json.expires_at).getTime() - Date.now() - 7 * 86400e3) < 60e3, z.json)
  const row = (await db.query('SELECT * FROM org_invites WHERE invite_id = $1', [z.json.invite_id])).rows[0]
  const auditRows = (await db.query("SELECT record FROM audit WHERE action = 'invite.create'")).rows
  const inList = await listed(z.json.invite_id)
  const link = new URL(z.json?.join_link ?? 'x:')
  step('应答带一点就加入的 Alcove 链接（1.14.0）：组织插件的 join 链接，带本连廊的公开地址和这个码',
    link.protocol === 'alcove:' && z.json.join_link.startsWith('alcove://plugin/@precinct/cloister/join?') &&
    link.searchParams.get('invite') === code && /^https?:\/\/[^/]+/.test(link.searchParams.get('server') ?? '') &&
    !link.searchParams.get('server')!.endsWith('/'), z.json?.join_link)
  step('码只出现在这一次应答里：表里只有哈希，审计只记邀请 id，列表里没有码',
    !JSON.stringify(row).includes(code.replace(/-/g, '')) && !JSON.stringify(row).includes(code) && auditRows.length === 1 &&
    auditRows[0].record.resource === `invite:${z.json.invite_id}` && !JSON.stringify(auditRows).includes(code) &&
    inList?.state === 'open' && !('code' in inList) && !('join_link' in inList), { row, auditRows, inList })

  // ---------- join with it ----------
  const typed = code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o')
  const j = await join({ invite_code: ` ${typed} `, device: device('张三的笔记本') })
  step('张三在客户端输入邀请码（大小写、空格、把 0 打成 o 都不要紧）加入：得到待审批的设备，身份是管理员写的 userid、名字和部门',
    j.status === 200 && conforms('api#/$defs/token_grant', j.json) && j.json.device_state === 'pending' && !j.json.org_token &&
    j.json.org_user_id === 'zhangsan' && j.json.display_name === '张三' && j.json.department === '销售部', [j.status, j.json])
  const pending = await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: j.json.refresh_token } })
  await admin('POST', `/v1/admin/devices/${j.json.device_id}/approve`)
  const g = await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: pending.json?.refresh_token ?? j.json.refresh_token } })
  const pol = await call('GET', `${env.access}/v1/access/policy`, { token: g.json?.org_token })
  const reg = (await db.query("SELECT record FROM audit WHERE action = 'device.register' AND record->>'resource' = $1", [`device:${j.json.device_id}`])).rows[0]?.record
  step('邀请码不跳过设备审批：批准前刷新是 403 device_pending，批准后拿到 org_token 和策略；登记审计注明用的是哪张邀请',
    pending.status === 403 && pending.json?.error === 'device_pending' && g.status === 200 && !!g.json.org_token && pol.status === 200 &&
    reg?.reason?.includes(`joined with invite ${z.json.invite_id}`), [pending.status, g.status, pol.status, reg])

  // ---------- once only ----------
  const again = await join({ invite_code: code, device: device('另一台') })
  const madeUp = await join({ invite_code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ', device: device('猜的') })
  const used = await listed(z.json.invite_id)
  step('同一个码再用一次是 401；编出来的码也是 401，提示一字不差（不透露哪些码存在）；列表里这张是 used，记着登记的设备',
    again.status === 401 && madeUp.status === 401 && again.json?.message === madeUp.json?.message && used?.state === 'used' && used.used_by_device === j.json.device_id,
    [again.status, madeUp.status, again.json, madeUp.json, used])
  const both = await join({ code: 'x', invite_code: code, device: device('x') })
  step('加入请求里 code 和 invite_code 只能给一个', both.status === 400, both.json)

  const l = await invite('lisi', '李四')
  const race = await Promise.all([join({ invite_code: l.json.code, device: device('李四的台式机') }), join({ invite_code: l.json.code, device: device('李四的笔记本') })])
  const lisiDevices = Number((await db.query("SELECT count(*) AS n FROM devices WHERE org_user_id = 'lisi'")).rows[0].n)
  step('两台设备同时用同一个码：只有一台成功，另一台 401，李四名下只有一台设备',
    race.map(r => r.status).sort().join(',') === '200,401' && lisiDevices === 1, [race.map(r => [r.status, r.json?.error]), lisiDevices])

  // ---------- revoked, expired ----------
  const w = await invite('wangwu', '王五')
  const rv = await admin('DELETE', `/v1/admin/invites/${w.json.invite_id}`)
  const afterRevoke = await join({ invite_code: w.json.code, device: device('王五的电脑') })
  const rv2 = await admin('DELETE', `/v1/admin/invites/${w.json.invite_id}`)
  const rvUsed = await admin('DELETE', `/v1/admin/invites/${z.json.invite_id}`)
  const rvNone = await admin('DELETE', '/v1/admin/invites/inv_nonexistent')
  const revAudit = (await db.query("SELECT 1 FROM audit WHERE action = 'invite.revoke'")).rowCount
  step('撤销：撤销后的码不能用（401），再撤销一次也是 204；已经用过的不能撤销（409，去撤销它登记的设备），不存在的 404；撤销记审计',
    rv.status === 204 && afterRevoke.status === 401 && rv2.status === 204 && rvUsed.status === 409 && rvNone.status === 404 && revAudit === 1 &&
    (await listed(w.json.invite_id))?.state === 'revoked', [rv.status, afterRevoke.status, rv2.status, rvUsed.status, rvNone.status, revAudit])
  const zl = await invite('zhaoliu', '赵六', { expires_in_s: 60 })
  await db.query("UPDATE org_invites SET expires_at = now() - interval '1 second' WHERE invite_id = $1", [zl.json.invite_id])
  const expired = await join({ invite_code: zl.json.code, device: device('赵六的电脑') })
  step('过期的码不能用（401），列表里是 expired', expired.status === 401 && (await listed(zl.json.invite_id))?.state === 'expired', [expired.status])

  // ---------- a refused join leaves the code usable ----------
  await setRules(r => { r.devices = { ...(r.devices ?? {}), max_devices_per_user: 1 } })
  const z2 = await invite('zhangsan', '张三', { department: '销售部' })
  const over = await join({ invite_code: z2.json.code, device: device('张三的第二台') })
  const stillOpen = await listed(z2.json.invite_id)
  const denied = (await db.query("SELECT 1 FROM audit WHERE action = 'device.register' AND record->>'result' = 'denied'")).rowCount
  step('策略限每人一台设备时，张三用新码加第二台被拒（403，记审计）；这次失败不消耗邀请码，它仍是 open',
    over.status === 403 && over.json?.error === 'forbidden' && stillOpen?.state === 'open' && denied === 1, [over.status, over.json, stillOpen, denied])
  await setRules(r => { delete r.devices.max_devices_per_user })
  await sleep(200)
  const later = await join({ invite_code: z2.json.code, device: device('张三的第二台') })
  step('限制放开后，同一个码照常能用', later.status === 200 && later.json.org_user_id === 'zhangsan', [later.status, later.json])

  // ---------- listing: filter first, then the limit; pages ----------
  const old = await invite('sunqi', '孙七')
  for (const u of ['zhou1', 'zhou2', 'zhou3']) { const x = await invite(u, u); await admin('DELETE', `/v1/admin/invites/${x.json.invite_id}`) }
  const openPage = (await admin('GET', '/v1/admin/invites?state=open&limit=2')).json as any[]
  const p1 = (await admin('GET', '/v1/admin/invites?state=all&limit=2')).json as any[]
  const p2 = (await admin('GET', `/v1/admin/invites?state=all&limit=2&before=${p1[1]?.invite_id}`)).json as any[]
  const everything = (await admin('GET', '/v1/admin/invites?state=all')).json as any[]
  const bogus = await admin('GET', '/v1/admin/invites?state=bogus')
  step('列表先筛再取条数：最新的几张都撤销了，state=open&limit=2 仍列出更早的孙七；按 before 翻页不重不漏；state 写错 400',
    openPage.length === 1 && openPage[0].invite_id === old.json.invite_id &&
    p1.length === 2 && p2.length === 2 && [...p1, ...p2].map(i => i.invite_id).join() === everything.slice(0, 4).map(i => i.invite_id).join() &&
    bogus.status === 400, { open: openPage.map(i => i.org_user_id), p1: p1.map(i => i.org_user_id), p2: p2.map(i => i.org_user_id), bogus: bogus.status })

  // ---------- 1.15.0: Gitea account, forge credential, device enrollment ----------
  await setRules(r => { r.devices = { ...(r.devices ?? {}), require_admin_approval: true } })
  const q = await invite('qianba', '钱八')
  const qj = await join({ invite_code: q.json.code, device: device('钱八的笔记本') })
  await admin('POST', `/v1/admin/devices/${qj.json.device_id}/approve`)
  const qg = await call('POST', `${env.access}/v1/access/refresh`, { body: { refresh_token: qj.json.refresh_token } })
  const qt = qg.json?.org_token
  let mapped: any
  for (let i = 0; i < 100 && !mapped; i++) { mapped = (await db.query("SELECT gitea_login FROM forge_member_mappings WHERE org_user_id = 'qianba'")).rows[0]; if (!mapped) await sleep(50) }
  step('邀请加入后，连廊在 Gitea 给钱八开了账号（加入成功之后做，失败会重试，不影响加入）',
    qj.status === 200 && mapped?.gitea_login === 'qianba' && gitea.users.has('qianba'), [qj.status, mapped])
  const fc1 = await call('POST', `${env.access}/v1/access/forge-credential`, { token: qt })
  const fc2 = await call('POST', `${env.access}/v1/access/forge-credential`, { token: qt })
  const toks = gitea.users.get('qianba')?.tokens
  step('已批准的设备取 Gitea 凭据（1.15.0）：{ base_url, login, token }，令牌以设备命名，再取一次换新的、旧的作废，符合契约',
    fc1.status === 200 && conforms('api#/$defs/forge_credential', fc1.json) && fc1.json.base_url === 'https://git.e2e.test' && fc1.json.login === 'qianba' &&
    toks?.size === 1 && toks.get(`alcove-${qj.json.device_id}`)?.sha1 === fc2.json?.token && fc1.json.token !== fc2.json?.token, [fc1.status, fc1.json?.login, toks?.size])

  const meshId = 'mesh-' + randomBytes(6).toString('hex'), meshKey = randomBytes(32).toString('base64')
  const en = await call('POST', `${env.access}/v1/access/device-enrollments`, { token: qt, body: { mesh_device_id: meshId, mesh_public_key: meshKey, name: '钱八的台式机' } })
  const enRow = JSON.stringify((await db.query("SELECT * FROM device_enrollments WHERE org_user_id = 'qianba'")).rows)
  step('已批准的设备为钱八的另一台 Alcove 开登记码：201，10 分钟有效，库里只有哈希，符合契约',
    en.status === 201 && conforms('api#/$defs/device_enrollment', en.json) && !enRow.includes(en.json.enrollment_code) &&
    Math.abs(new Date(en.json.expires_at).getTime() - Date.now() - 600e3) < 60e3, [en.status, en.json?.expires_at])
  const wrongMesh = await join({ enrollment_code: en.json.enrollment_code, mesh: { device_id: 'mesh-other', public_key: meshKey }, device: device('别人的电脑') })
  const enJoin = await join({ enrollment_code: en.json.enrollment_code, mesh: { device_id: meshId, public_key: meshKey }, device: device('钱八的台式机') })
  const enAgain = await join({ enrollment_code: en.json.enrollment_code, mesh: { device_id: meshId, public_key: meshKey }, device: device('再来') })
  const enDev = (await db.query('SELECT state, decided_by, mesh_device_id FROM devices WHERE device_id = $1', [enJoin.json?.device_id])).rows[0]
  step('另一台 Alcove 带登记码加入：mesh 身份不符 401；相符则直接批准、算在钱八名下、decided_by 是担保的设备；码只能用一次',
    wrongMesh.status === 401 && enJoin.status === 200 && enJoin.json.device_state === 'approved' && !!enJoin.json.org_token && enJoin.json.org_user_id === 'qianba' &&
    enDev?.decided_by === `device:${qj.json.device_id}` && enDev?.mesh_device_id === meshId && enAgain.status === 401, [wrongMesh.status, enJoin.status, enDev, enAgain.status])
} catch (err) {
  step('scenario ran to completion', false, String((err as Error).stack ?? err))
} finally {
  await db.end().catch(() => {})
  await env.stop()
  await gitea.close()
}

const failed = writeReport('invite.md', '邀请码加入（没有企微扫码登录的组织）',
  '访问服务不带任何企微配置启动。邀请码只在创建的应答里出现，场景里核对了数据库、审计和列表里都没有它。')
if (failed) for (const r of env.procs) console.error(`\n${r.name} log:\n${r.log.slice(-4000)}`)
console.log(`\n${failed ? 'INVITE FAILED' : 'INVITE passed'} — report: e2e/report/invite.md (${steps.length} steps)`)
process.exit(failed ? 1 : 0)
