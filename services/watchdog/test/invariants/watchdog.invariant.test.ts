// watchdog 的不变量：judge() 的时间边界（纯函数属性测试）与工单视图。运行：
//   node --test services/watchdog/test/invariants/watchdog.invariant.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { judge, ticketView } from '../../src/watchdog.ts'

const T0 = Date.parse('2026-12-01T00:00:00Z')
const ev = (type: string, at: number, extra: any = {}) => ({ type, ts: new Date(at).toISOString(), summary: extra.summary ?? type, ...extra })

test('INV-W2 stall 边界：最后一条事件之后恰好 stallS 秒判停滞（>=），差 1 ms 不判；等待人的事件永不判 stall', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 7200 }), fc.integer({ min: 0, max: 10_000_000 }), fc.constantFrom('progress', 'tool_call', 'waiting', 'approval_request', 'question', 'blocked', 'report'),
    fc.constantFrom('waiting', 'blocked', 'ready', 'working', undefined), (stallS, lag, type, rstate) => {
      const last = T0 + lag
      const events = [ev(type, last, type === 'report' ? { report: { state: rstate } } : {})]
      const waiting = ['waiting', 'approval_request', 'question', 'blocked'].includes(type) || (type === 'report' && ['waiting', 'blocked', 'ready'].includes(rstate as string))
      const at = judge(events, 5, stallS, T0, last + stallS * 1000)
      const before = judge(events, 5, stallS, T0, last + stallS * 1000 - 1)
      assert.equal(before, undefined)
      if (waiting) assert.equal(at, undefined)
      else assert.equal(at?.rule, 'stall')
    }), { numRuns: 5000 })
})

test('INV-W2b stall 单调：某时刻判停滞，则之后任一时刻也判（事件不变时）', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 3600 }), fc.array(fc.integer({ min: 0, max: 100000 }), { maxLength: 6 }), fc.integer({ min: 0, max: 1e7 }), fc.integer({ min: 0, max: 1e7 }),
    (stallS, gaps, a, b) => {
      let at = T0
      const events = gaps.map(g => ev('progress', (at += g), { summary: `s${g}` })).reverse()
      const [n1, n2] = [at + Math.min(a, b), at + Math.max(a, b)]
      const f1 = judge(events, 5, stallS, T0, n1), f2 = judge(events, 5, stallS, T0, n2)
      if (f1?.rule === 'stall') assert.equal(f2?.rule === 'stall' || f2?.rule === 'repeat', true)
    }), { numRuns: 3000 })
})

test('INV-W2c repeat 只看同一调用：repeatN 条同名同参 progress 判 repeat；参数摘要不同不判', () => {
  fc.assert(fc.property(fc.integer({ min: 2, max: 8 }), fc.array(fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 1, maxLength: 3 }), { minLength: 2, maxLength: 8 }), (n, hashes) => {
    const same = Array.from({ length: n }, (_, i) => ev('progress', T0 + i, { tool: { name: 'read', args_hash: 'h' } }))
    assert.equal(judge(same, n, 1e9, T0, T0 + n)?.rule, 'repeat')
    const distinct = new Set(hashes.slice(0, n)).size > 1
    const varied = hashes.slice(0, n).map((h, i) => ev('progress', T0 + i, { tool: { name: 'read', args_hash: h } }))
    if (varied.length === n && distinct) assert.equal(judge(varied, n, 1e9, T0, T0 + n), undefined)
  }), { numRuns: 2000 })
})

test('INV-W3 工单时间戳按文本比较 = 按时间比较（daily-tools 把时间统一成 toISOString，watchdog 在 SQL 里比较 text）', () => {
  fc.assert(fc.property(fc.date({ min: new Date('1970-01-01'), max: new Date('9999-12-31'), noInvalidDate: true }), fc.date({ min: new Date('1970-01-01'), max: new Date('9999-12-31'), noInvalidDate: true }), (a, b) => {
    const x = a.toISOString(), y = b.toISOString()
    assert.equal(x < y, a.getTime() < b.getTime())
    assert.equal(x > '', true) // '' 是“还没报告过”，比任何时间都早
  }), { numRuns: 10000 })
})

test('INV-W4 ticketView：只有未结束、最新分派在跑、没人要回应、报告未落定的工单才被盯', () => {
  const settled = ['waiting', 'ready', 'blocked', 'failed', 'dropped']
  fc.assert(fc.property(fc.boolean(), fc.constantFrom('running', 'done', 'failed'), fc.boolean(), fc.boolean(), fc.option(fc.constantFrom(...settled, 'working')), (ended, state, attention, delivery, rs) => {
    const v = ticketView({ ended, attention: attention ? {} : undefined, delivery: delivery ? {} : undefined, assignments: [{ id: 'a1', state, report: rs ? { state: rs, at: '2026-01-01T00:00:00.000Z' } : undefined }] })
    assert.ok(v)
    assert.equal(v.watched, !ended && state === 'running' && !attention && !delivery && !settled.includes(rs as string))
  }))
})
