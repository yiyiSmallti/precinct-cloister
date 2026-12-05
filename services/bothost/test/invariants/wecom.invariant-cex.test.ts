// 反例 CEX-B1：发送超时被别的副本接手后，原副本迟到的失败结果覆盖了新一次的成功。
//
// wecom.ts claim()：state='sending' 且 claimed_at 早于 sendTimeoutS 的行被放回队列（注释：企微发送没有幂等键，
// 停掉的发送者那次可能已经发出，宁可重复也不丢）。但 sendOne() 结束时 finish()/退避的 UPDATE 只按 seq，不检查这一行
// 是否仍是自己那次领取（claimed_at / attempts），失败分支还删掉 settled_at IS NULL 的 prompt。于是：
//   A 领取 → 企微很慢（超过 sendTimeoutS）→ B 放回并重新领取、送达、记 sent →
//   A 的请求最后失败 → A 把这行改回 pending（attempts 用 A 手里的旧值）并删掉 prompt → 再发一次。
// 结果：A 那次根本没送达，成员却收到两次；已 sent 的行被改回 pending（attempts 用尽时甚至改成 dropped）；
// 卡片的情况下，成员手里那张已送达卡片的 prompt 被删，点按钮在重发之前不被理解（cardEvent 找不到 prompt 就忽略）。
// 运行（期望失败 = 复现）：node --test services/bothost/test/invariants/wecom.invariant-cex.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { WecomChannel } from '../../src/wecom.ts'
import { freshDatabase, migrateAll, pgAvailable, sleep, type TestDb } from '../../../../invariants/harness/cloister.ts'
import { drain, fakeWecom, wecomConfig } from './wecom-fake.ts'

describe('CEX-B1 迟到的失败覆盖新的成功', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb
  before(async () => { t = await freshDatabase('wecomcex'); await migrateAll(t.db, ['access', 'bothost']) })
  after(async () => { await t?.drop() })

  for (const card of [false, true]) test(card ? '卡片：已送达卡片的 prompt 被删' : '文本：只送达过一次的消息被改回 pending 并再发一次', async () => {
    const user = card ? 'cardu' : 'textu'
    // 第一次调用（副本 A）：2.5 s 后失败、没有送达；之后的调用正常
    const wx = await fakeWecom(async ({ n }) => { if (n === 1) { await sleep(2500); return 'fail' } return 'ok' })
    // breakerThreshold 1：A 失败一次后本副本暂停，便于看清 A 刚写完时库里的样子（不影响 B）
    const cfg = wecomConfig(t.url, wx.base, { sendTimeoutS: 1, breakerThreshold: 1, breakerOpenS: 60 })
    const mk = () => new WecomChannel({ cfg, db: t.db, log: () => {}, onText: async () => {}, onAction: async () => ({ ok: true, label: 'x' }) })
    const [A, B] = [mk(), mk()]
    const m = { id: `msg_${user}`, kind: 'notice', text: `问题 ${user}`, channel: { source: 'wecom' },
      actions: card ? [{ id: 'ok', kind: 'confirm', label: '同意' }] : [] }
    await A.queue(t.db, user, user, m)
    const aDone = drain(A)
    await sleep(1300)
    await drain(B) // 放回队列（这一事务里还没到期）
    await drain(B) // 领取并送达
    const mid = (await t.db.query('SELECT state FROM bot_wecom_out WHERE org_user_id = $1', [user])).rows[0]
    assert.equal(mid.state, 'sent')
    assert.equal(wx.delivered.length, 1)
    await aDone // A 的请求失败返回
    const rowAfterA = (await t.db.query('SELECT state, attempts FROM bot_wecom_out WHERE org_user_id = $1', [user])).rows[0]
    const promptAfterA = (await t.db.query('SELECT 1 FROM bot_wecom_prompts WHERE org_user_id = $1', [user])).rowCount
    await drain(B) // 被改回 pending 的行由 B 再发一次
    const report = { rowAfterA, promptAfterA, deliveries: wx.delivered.length, calls: [...wx.calls.values()] }
    await wx.close()
    // 期望：B 已送达并记为 sent，A 迟到的失败不改变它；只送达一次；卡片的 prompt 一直在
    assert.equal(rowAfterA.state, 'sent', `A 的迟到失败把 sent 改成了 ${rowAfterA.state}：${JSON.stringify(report)}`)
    if (card) assert.equal(promptAfterA, 1, `已送达卡片的 prompt 被删：${JSON.stringify(report)}`)
    assert.equal(wx.delivered.length, 1, `送达了 ${wx.delivered.length} 次：${JSON.stringify(report)}`)
  })
})
