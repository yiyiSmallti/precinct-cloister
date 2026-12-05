// bothost 企微出站队列的不变量（真实 WecomChannel，多副本共享一个 Postgres，假企微接口）。运行：
//   node --test services/bothost/test/invariants/wecom.invariant.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import fc from 'fast-check'
import { WecomChannel, inHours, optionsOf, renderCard } from '../../src/wecom.ts'
import { freshDatabase, migrateAll, pgAvailable, type TestDb } from '../../../../invariants/harness/cloister.ts'
import { drain, fakeWecom, wecomConfig } from './wecom-fake.ts'

const msg = (id: string, card: boolean) => ({
  id, kind: 'notice', text: `${id}\n正文`, channel: { source: 'wecom' },
  actions: card ? [{ id: 'ok', kind: 'confirm', label: '同意' }, { id: 'no', kind: 'reject', label: '拒绝' }] : []
})

// 卡片按 task_id 送达；task_id → message id
const cardIds = new Map<string, string>()
let lostCards = 0, dupReplies = 0

describe('企微出站队列', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb
  before(async () => { t = await freshDatabase('wecom'); await migrateAll(t.db, ['access', 'bothost']) })
  after(async () => { await t?.drop() })

  test('INV-B1 多副本并发发送 + 随机失败/应答丢失：每条恰好送达一次（卡片靠 42014 去重），同一成员按入队顺序送达，全部落到 sent', async () => {
    let run = 0
    await fc.assert(fc.asyncProperty(
      fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), fc.boolean()), { minLength: 1, maxLength: 24 }),
      fc.integer({ min: 0, max: 2 ** 31 - 1 }),
      async (plan, seed) => {
        run++
        let s = seed
        const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
        // 卡片：30% 送达但应答丢失（重发时企微回 42014）；文本：30% 没送达就失败（文本没有幂等键，应答丢失时重复是设计如此，不测）
        const wx = await fakeWecom(({ msgtype, already }) => {
          if (already) { dupReplies++; return 'dup' }
          const r = rnd() < 0.3 ? (msgtype === 'template_card' ? 'lost' : 'fail') : 'ok'
          if (r === 'lost') lostCards++
          return r
        })
        try {
          const cfg = wecomConfig(t.url, wx.base)
          const replicas = [0, 1, 2].map(() => new WecomChannel({ cfg, db: t.db, log: () => {}, onText: async () => {}, onAction: async () => ({ ok: true, label: 'x' }) }))
          const users = [0, 1, 2, 3].map(i => `r${run}u${i}`)
          const queued: { user: string; id: string; card: boolean }[] = []
          for (const [k, [u, card]] of plan.entries()) {
            const id = `r${run}m${k}`
            assert.equal(await replicas[0].queue(t.db, users[u], users[u], msg(id, card)), true)
            assert.equal(await replicas[0].queue(t.db, users[u], users[u], msg(id, card)), false) // 同一条再入队：不重复
            queued.push({ user: users[u], id, card })
            if (card) cardIds.set(renderCard(users[u], msg(id, card), optionsOf(msg(id, card))).task_id, id)
          }
          for (let round = 0; round < 200; round++) {
            await Promise.all(replicas.map(drain))
            const open = (await t.db.query(`SELECT count(*)::int n FROM bot_wecom_out WHERE org_user_id LIKE $1 AND state IN ('pending','sending')`, [`r${run}u%`])).rows[0].n
            if (!open) break
          }
          const rows = (await t.db.query(`SELECT message_id, state FROM bot_wecom_out WHERE org_user_id LIKE $1`, [`r${run}u%`])).rows
          assert.deepEqual(rows.filter(r => r.state !== 'sent'), [])
          // 每条恰好一次：按成员看送达序列
          for (const u of users) {
            const want = queued.filter(q => q.user === u).map(q => q.id)
            const seen: string[] = []
            for (const d of wx.delivered.filter(d => d.touser === u)) {
              const id = d.msgtype === 'template_card' ? cardIds.get(d.key) : d.key
              seen.push(id ?? `?${d.key}`)
            }
            assert.deepEqual(seen, want, `成员 ${u} 收到的顺序/次数不对`)
          }
          const prompts = (await t.db.query(`SELECT message_id, mode FROM bot_wecom_prompts WHERE org_user_id LIKE $1 ORDER BY message_id`, [`r${run}u%`])).rows
          assert.deepEqual(prompts.map(p => p.message_id).sort(), queued.filter(q => q.card).map(q => q.id).sort())
          assert.ok(prompts.every(p => p.mode === 'card'))
          await Promise.all(replicas.map(r => r.stop()))
        } finally { await wx.close() }
      }), { numRuns: 12 })
    // 确认确实走到了“应答丢失 → 重发 → 42014”这条路径
    assert.ok(lostCards > 0 && dupReplies > 0, `lost=${lostCards} dup=${dupReplies}`)
  })

  test('INV-B2 inHours：正常的 HH:MM-HH:MM 窗口（时 < 24、分 < 60、起止不同）恰好在 [起, 止) 分钟内为真（跨午夜同理）', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 1439 }), fc.integer({ min: 0, max: 1439 }), fc.integer({ min: 0, max: 1439 }), (a, b, cur) => {
      fc.pre(a !== b)
      const hm = (x: number) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`
      // 上海无夏令时：UTC = 本地 - 8h
      const now = Date.UTC(2026, 11, 1, 0, 0) + ((cur - 480 + 1440) % 1440) * 60_000 + 30_000
      const want = a < b ? cur >= a && cur < b : cur >= a || cur < b
      assert.equal(inHours(`${hm(a)}-${hm(b)}`, 'Asia/Shanghai', now), want)
    }), { numRuns: 20000 })
  })
})

