import assert from 'node:assert/strict'
import { test } from 'node:test'
import { latestDue, nextAfter, occurrences, parseRule } from '../src/rrule.ts'

const take = (s: Parameters<typeof occurrences>[0], n: number) => {
  const out: string[] = []
  for (const t of occurrences(s)) { out.push(new Date(t).toISOString()); if (out.length >= n) break }
  return out
}

test('one-shot schedule has a single occurrence', () => {
  assert.deepEqual(take({ at: '2026-11-02T01:00:00Z', timezone: 'Asia/Shanghai' }, 5), ['2026-11-02T01:00:00.000Z'])
})

test('daily keeps the local time; interval and count', () => {
  assert.deepEqual(take({ at: '2026-11-02T09:00:00+08:00', recurrence: 'FREQ=DAILY;INTERVAL=2;COUNT=3', timezone: 'Asia/Shanghai' }, 10),
    ['2026-11-02T01:00:00.000Z', '2026-11-04T01:00:00.000Z', '2026-11-06T01:00:00.000Z'])
})

test('daily across a DST change keeps the wall-clock time', () => {
  // New York leaves DST on 2026-11-01: 09:00 local is 13:00Z before, 14:00Z after.
  assert.deepEqual(take({ at: '2026-10-31T09:00:00-04:00', recurrence: 'RRULE:FREQ=DAILY', timezone: 'America/New_York' }, 3),
    ['2026-10-31T13:00:00.000Z', '2026-11-01T14:00:00.000Z', '2026-11-02T14:00:00.000Z'])
})

test('a first time with milliseconds keeps its first occurrence', () => {
  assert.deepEqual(take({ at: '2026-11-02T09:00:00.123+08:00', recurrence: 'FREQ=DAILY;COUNT=2', timezone: 'Asia/Shanghai' }, 5),
    ['2026-11-02T01:00:00.123Z', '2026-11-03T01:00:00.123Z'])
})

test('a local time skipped by DST moves forward; a repeated one takes the first', () => {
  // New York springs forward on 2026-03-08 (02:00 → 03:00) and falls back on 2026-11-01 (02:00 → 01:00).
  assert.deepEqual(take({ at: '2026-03-07T02:30:00-05:00', recurrence: 'FREQ=DAILY', timezone: 'America/New_York' }, 3),
    ['2026-03-07T07:30:00.000Z', '2026-03-08T07:30:00.000Z', '2026-03-09T06:30:00.000Z'])
  assert.deepEqual(take({ at: '2026-10-31T01:30:00-04:00', recurrence: 'FREQ=DAILY', timezone: 'America/New_York' }, 2),
    ['2026-10-31T05:30:00.000Z', '2026-11-01T05:30:00.000Z'])
})

test('an explicit first instant in a DST overlap is kept', () => {
  // 01:30 happens twice in New York on 2026-11-01; -05:00 is the second one.
  assert.deepEqual(take({ at: '2026-11-01T01:30:00-05:00', recurrence: 'FREQ=DAILY;COUNT=2', timezone: 'America/New_York' }, 5),
    ['2026-11-01T06:30:00.000Z', '2026-11-02T06:30:00.000Z'])
})

test('weekly BYDAY starts from the first time and walks the weeks', () => {
  // 2026-11-04 is a Wednesday.
  assert.deepEqual(take({ at: '2026-11-04T08:30:00+08:00', recurrence: 'FREQ=WEEKLY;BYDAY=MO,WE,FR', timezone: 'Asia/Shanghai' }, 4),
    ['2026-11-04T00:30:00.000Z', '2026-11-06T00:30:00.000Z', '2026-11-09T00:30:00.000Z', '2026-11-11T00:30:00.000Z'])
  assert.deepEqual(take({ at: '2026-11-04T08:30:00+08:00', recurrence: 'FREQ=WEEKLY;INTERVAL=2', timezone: 'Asia/Shanghai' }, 2),
    ['2026-11-04T00:30:00.000Z', '2026-11-18T00:30:00.000Z'])
})

test('monthly on the 31st skips short months; UNTIL is inclusive', () => {
  assert.deepEqual(take({ at: '2027-01-31T10:00:00+08:00', recurrence: 'FREQ=MONTHLY;UNTIL=20270531T020000Z', timezone: 'Asia/Shanghai' }, 10),
    ['2027-01-31T02:00:00.000Z', '2027-03-31T02:00:00.000Z', '2027-05-31T02:00:00.000Z'])
})

test('next and latest due', () => {
  const s = { at: '2026-11-02T09:00:00+08:00', recurrence: 'FREQ=DAILY', timezone: 'Asia/Shanghai' }
  const d = (x: string) => Date.parse(x)
  assert.equal(nextAfter(s, null), d('2026-11-02T01:00:00Z'))
  assert.equal(nextAfter(s, d('2026-11-02T01:00:00Z')), d('2026-11-03T01:00:00Z'))
  // Three missed days collapse into the latest one.
  assert.equal(latestDue(s, null, d('2026-11-04T12:00:00Z')), d('2026-11-04T01:00:00Z'))
  assert.equal(latestDue(s, d('2026-11-04T01:00:00Z'), d('2026-11-04T12:00:00Z')), null)
  assert.equal(nextAfter({ at: '2026-11-02T01:00:00Z', timezone: 'UTC' }, d('2026-11-02T01:00:00Z')), null)
})

test('unsupported parts are refused', () => {
  assert.throws(() => parseRule('FREQ=YEARLY'))
  assert.throws(() => parseRule('FREQ=MONTHLY;BYDAY=MO'))
  assert.throws(() => parseRule('FREQ=DAILY;BYHOUR=9'))
  assert.throws(() => parseRule('FREQ=DAILY;INTERVAL=1000000000'))
})
