// Property tests for the watchdog's task rules (watchdog.ts judge). Fixes covered (docs/property-tests.md):
//   B56  a repeated tool call needs the same arguments: the same tool name with no digest of its arguments (five reads
//        of five files) was taken for a task going in circles and paused it
//   B107 a project Worker whose last report hands the next move to a person (waiting / blocked / ready for review) was
//        taken for a stalled task and paused
// The oracle states each rule in terms of what the events say, on random runs drawn from small pools so that repeats,
// near-repeats and quiet spells all occur.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { judge } from '../src/watchdog.ts'

const NOW = Date.UTC(2026, 11, 1, 12)
const TYPES = ['progress', 'progress', 'progress', 'report', 'waiting', 'approval_request', 'question', 'blocked', 'started']
const event = fc.record({
  type: fc.constantFrom(...TYPES),
  summary: fc.constantFrom('read file', 'reading', 'x'),
  tool: fc.option(fc.record({ name: fc.constantFrom('read', 'grep'), args_hash: fc.option(fc.constantFrom('h1', 'h2'), { nil: undefined }) },
    { requiredKeys: ['name'] }), { nil: undefined }),
  report: fc.option(fc.record({ state: fc.constantFrom('running', 'waiting', 'blocked', 'ready', 'failed') }), { nil: undefined }),
  agoS: fc.integer({ min: 0, max: 7200 })
}).map(e => ({ ...e, ts: new Date(NOW - e.agoS * 1000).toISOString() }))

/** Same call: the same tool with the same digest of its arguments, or (no digest) the same tool-or-none and summary. */
function sameCall(a: any, b: any) {
  const da = a.tool?.name && a.tool.args_hash, db = b.tool?.name && b.tool.args_hash
  if (da || db) return !!(da && db && a.tool.name === b.tool.name && a.tool.args_hash === b.tool.args_hash)
  return (a.tool?.name ?? '') === (b.tool?.name ?? '') && a.summary === b.summary
}
const WAITS = new Set(['waiting', 'approval_request', 'question', 'blocked'])
const waitsForPerson = (e: any) => WAITS.has(e?.type) || (e?.type === 'report' && ['waiting', 'blocked', 'ready'].includes(e.report?.state))

test('a task is paused for repeating only when the same call (same arguments) came repeatN times in a row', () => {
  fc.assert(fc.property(fc.array(event, { maxLength: 8 }), fc.integer({ min: 2, max: 4 }), (events, repeatN) => {
    const f = judge(events, repeatN, 600, NOW - 3600_000, NOW)
    const head = events.slice(0, repeatN)
    const repeats = head.length === repeatN && head.every(e => e.type === 'progress' && sameCall(e, head[0]))
    assert.equal(f?.rule === 'repeat', repeats, JSON.stringify(head.map(e => [e.type, e.tool, e.summary])))
  }), { numRuns: 1000 })
})

test('a task is paused for stalling only when nobody but the task is to move next and it has been quiet long enough', () => {
  fc.assert(fc.property(fc.array(event, { maxLength: 6 }), fc.integer({ min: 60, max: 3600 }), fc.integer({ min: 0, max: 7200 }),
    (events, stallS, runAgoS) => {
      const f = judge(events, 50, stallS, NOW - runAgoS * 1000, NOW) // repeatN out of reach: only the stall rule
      const lastAgo = events.length ? events[0].agoS : runAgoS
      const stalls = !waitsForPerson(events[0]) && lastAgo >= stallS
      assert.equal(f?.rule === 'stall', stalls, JSON.stringify({ last: events[0], stallS, runAgoS }))
    }), { numRuns: 1000 })
})
