// sync 租约的已修复反例（原 leases.invariant-cex.test.ts，修复后转正）。运行（应通过）：
//   node --test services/sync/test/invariants/leases.invariant-fixed.test.ts
// 修复：CEX-S2 续约用取锁后的 clock_timestamp() 且 GREATEST(原到期时间, …)；CEX-S1 DELETE /v1/sync/bot 把租约置 released
// 而不删行（generation 延续）；CEX-S7 强制 reclaim 签发的那一代带 reclaimed_by（发起者的 org_user_id）。
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { SERVICE_TOKEN, accessApp, call, ed25519, enroll, freshDatabase, migrateAll, pgAvailable, sleep, syncApp, type TestDb } from '../../../../invariants/harness/cloister.ts'

/**
 * 把 pg.Pool 包一层：事务里第一次取租约的 advisory 锁之前，可以按需停一会儿。只改变调度（BEGIN 与取锁之间的
 * 间隔，现实里是事件循环/网络的延迟），不改变任何 SQL。
 */
function gatedPool(pool: any) {
  const gate = { hold: undefined as undefined | Promise<void> }
  const wrapClient = (c: any) => new Proxy(c, {
    get(target, prop) {
      if (prop === 'query') return async (sql: any, params?: any) => {
        if (typeof sql === 'string' && sql.includes('pg_advisory_xact_lock') && gate.hold) { const h = gate.hold; gate.hold = undefined; await h }
        return target.query(sql, params)
      }
      const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v
    }
  })
  const wrapped = new Proxy(pool, {
    get(target, prop) {
      if (prop === 'connect') return async () => wrapClient(await target.connect())
      const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v
    }
  })
  return { wrapped, gate }
}

describe('sync 租约反例', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb, access: any, sync: any, gate: { hold: undefined | Promise<void> }
  const keys = ed25519()
  let dev: { device: string; token: string; user: string }
  before(async () => {
    t = await freshDatabase('synccex')
    await migrateAll(t.db)
    access = (await accessApp(t, { signingKeyPem: keys.privatePem })).app
    const g = gatedPool(t.db); gate = g.gate
    sync = (await syncApp({ ...t, db: g.wrapped }, { tokenKeyPem: keys.publicPem })).app
    dev = await enroll(access, 'renewer')
  })
  after(async () => { await sync?.close(); await access?.close(); await t?.drop() })

  test('CEX-S2 续约单调：先开事务、后拿到锁的续约把 expires_at 往回拨', async () => {
    const L = `/v1/leases/${encodeURIComponent('workspace:w1')}`
    const a = await call(sync, 'POST', `${L}/acquire`, { token: dev.token, body: { holder: { kind: 'device', id: dev.device }, ttl_s: 600 } })
    assert.equal(a.status, 200)
    let release!: () => void
    gate.hold = new Promise(r => { release = r })
    // R1：BEGIN（now() 定格为 t1）后在取锁前停 1.5 s
    const r1 = call(sync, 'POST', `${L}/renew`, { body: { lease_token: a.json.lease_token }, token: dev.token })
    await sleep(500)
    // R2：t2 = t1 + 0.5 s 开始，正常完成，expires_at = t2 + ttl
    const r2 = await call(sync, 'POST', `${L}/renew`, { body: { lease_token: a.json.lease_token }, token: dev.token })
    assert.equal(r2.status, 200)
    setTimeout(release, 1000)
    const r1r = await r1
    assert.equal(r1r.status, 200)
    const final = (await t.db.query("SELECT expires_at FROM leases WHERE resource = 'workspace:w1'")).rows[0].expires_at as Date
    // 期望：后完成的续约不会让到期时间早于已经提交过的到期时间。实际：回拨了约 0.5 s（R1 用的是它事务开始时的 now()）。
    assert.ok(final.getTime() >= new Date(r2.json.expires_at).getTime(),
      `expires_at 回拨：已提交 ${r2.json.expires_at}，最终 ${final.toISOString()}（R1 应答 ${r1r.json.expires_at}）`)
  })

  test('CEX-S1 代数只增：成员 bot 工作区被清除（DELETE /v1/sync/bot）后，下一次 acquire 的 generation 从 1 重新开始', async () => {
    const user = dev.user
    const R = `/v1/leases/${encodeURIComponent(`bot:${user}`)}`
    const a1 = await call(sync, 'POST', `${R}/acquire`, { token: dev.token, body: { holder: { kind: 'device', id: dev.device } } })
    const t1 = await call(sync, 'POST', `${R}/transfer`, { token: dev.token, body: { lease_token: a1.json.lease_token, to: { kind: 'device', id: dev.device } } })
    assert.equal(t1.json.generation, 2)
    const purge = await call(sync, 'DELETE', '/v1/sync/bot', { token: SERVICE_TOKEN, headers: { 'x-cloister-on-behalf-of': user } })
    assert.equal(purge.status, 200)
    const a2 = await call(sync, 'POST', `${R}/acquire`, { token: dev.token, body: { holder: { kind: 'device', id: dev.device } } })
    assert.equal(a2.status, 200)
    // lease.schema：generation "Increments on every acquire, transfer, or forced reclaim"
    assert.ok(a2.json.generation > t1.json.generation, `generation 倒退：${t1.json.generation} → ${a2.json.generation}`)
  })

  test('CEX-S7 契约字段可达：reclaim 之后 reclaimed_by / state=reclaimed（api.md：“state reclaimed 后新租约”）从不出现', async () => {
    const L = `/v1/leases/${encodeURIComponent('workspace:w2')}`
    await call(sync, 'POST', `${L}/acquire`, { token: dev.token, body: { holder: { kind: 'device', id: dev.device } } })
    const r = await call(sync, 'POST', `${L}/reclaim`, { token: dev.token, body: { to: { kind: 'device', id: dev.device }, reason: 'take back' } })
    assert.equal(r.status, 200)
    const row = (await t.db.query("SELECT state, reclaimed_by FROM leases WHERE resource = 'workspace:w2'")).rows[0]
    assert.ok(row.reclaimed_by !== null || r.json.reclaimed_by, `reclaim 后 reclaimed_by 为空：${JSON.stringify(row)} / ${JSON.stringify(r.json)}`)
  })
})
