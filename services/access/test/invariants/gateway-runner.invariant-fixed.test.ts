// 已修复的反例 CEX-A5（原 gateway-runner.invariant-cex.test.ts，修复后转正）：云端 daily 回合进程的 gateway.token 在成员退出期间被拒（成立），但成员退出、清理完成、再加入后，
// 退出前签发的旧令牌又能解析成功——设备上的网关令牌在退出时被删除、永远失效，云端令牌却只看“现在”有没有
// 活跃云端实例和 left_at，不看令牌签发时间、也不绑定回合进程。
// 修复：cloudRunnerToken 拒绝 iat 不晚于该成员最近一次退出（leave_jobs.created_at）的令牌。
// 运行（应通过）：node --test services/access/test/invariants/gateway-runner.invariant-fixed.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { ADMIN_TOKEN, GATEWAY_SECRET, ORG, accessApp, call, ed25519, enroll, freshDatabase, migrateAll, orchestratorToken, pgAvailable, type TestDb } from '../../../../invariants/harness/cloister.ts'

describe('CEX-A5 云端回合进程网关令牌跨成员身份复活', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb, access: any
  const org = ed25519(), biz = ed25519()
  before(async () => {
    t = await freshDatabase('gwcex')
    await migrateAll(t.db)
    access = (await accessApp(t, { signingKeyPem: org.privatePem, bizPublicKeyPem: biz.publicPem })).app
  })
  after(async () => { await access?.close(); await t?.drop() })

  // bothost 的 ensureCloud（services/bothost/src/bot.ts）建的云端实例
  const ensureCloud = (user: string) => t.db.query(`INSERT INTO bot_instances(instance_id, org_user_id, kind, state) VALUES ($1, $2, 'cloud', 'active') ON CONFLICT DO NOTHING`, [`bi_cloud_${user}`, user])
  const resolve = (token: string) => call(access, 'POST', '/v1/gateway/resolve', { token: GATEWAY_SECRET, body: { token } })

  test('退出前签发的云端 gateway.token 在再次加入后不应再被接受', async () => {
    const m = await enroll(access, 'zhang')
    await ensureCloud('zhang')
    // 编排器为成员 daily 回合进程签的令牌（tokens.Keep：scope gateway，task_id dr_*，TTL ≤ 1 h）
    const old = orchestratorToken(biz.privateKey, { sub: 'zhang', org_id: ORG, task_id: 'dr_aaaa', scope: 'gateway' })
    assert.equal((await resolve(old)).status, 200)

    // 成员退出：access 置 left_at；bothost 的 LeaveWorker 删掉 bot_instances 等，编排器清掉回合进程
    assert.equal((await call(access, 'POST', '/v1/access/leave', { token: m.token })).status, 204)
    assert.equal((await resolve(old)).status, 401, '退出期间被拒（这一半成立）')
    await t.db.query("DELETE FROM bot_instances WHERE org_user_id = 'zhang'")
    await t.db.query("UPDATE leave_jobs SET state = 'done', done_at = now() WHERE org_user_id = 'zhang'")

    // 几分钟后再加入（新邀请码），bothost 首次使用时重建云端实例
    await enroll(access, 'zhang', 'new-laptop')
    await ensureCloud('zhang')
    const r = await resolve(old)
    // 期望：401（令牌属于上一段成员身份、已被清理的回合进程）。实际：200，解析成新成员身份的云端实例。
    assert.equal(r.status, 401, `旧令牌复活：${r.status} ${JSON.stringify(r.json)}`)
    // 新成员身份里签发的令牌照常可用（iat 取整秒，等过退出那一秒）
    await new Promise(res => setTimeout(res, 1100))
    const fresh = orchestratorToken(biz.privateKey, { sub: 'zhang', org_id: ORG, task_id: 'dr_bbbb', scope: 'gateway' })
    assert.equal((await resolve(fresh)).status, 200)
  })

  test('对照：设备上的 bot 网关令牌退出时被删除，再加入后仍然失效', async () => {
    const m = await enroll(access, 'li')
    const gw = await call(access, 'POST', '/v1/access/bot-gateway-token', { token: m.token })
    assert.equal(gw.status, 200)
    assert.equal((await call(access, 'POST', '/v1/access/leave', { token: m.token })).status, 204)
    await t.db.query("UPDATE leave_jobs SET state = 'done', done_at = now() WHERE org_user_id = 'li'")
    await enroll(access, 'li', 'new')
    assert.equal((await resolve(gw.json.gateway_token)).status, 401)
    void ADMIN_TOKEN
  })
})
