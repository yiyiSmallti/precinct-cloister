// Property tests for the schedule recurrence (rrule.ts). Fixes covered (docs/property-tests.md):
//   B32 a first time with milliseconds lost its sub-second part on repeats
//   B33 a local time skipped by DST must move forward by the gap
//   B42 an explicit first instant inside a DST overlap must be kept as given (not moved to the earlier instant)
//   B43 INTERVAL and COUNT must be bounded (an unbounded rule could spin the scheduler)
// The oracle below finds local wall-clock instants by brute force over every UTC offset in quarter hours, independent
// of rrule.ts's two-candidate search.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { occurrences, parseRule } from '../src/rrule.ts'

const ZONES = ['America/New_York', 'Europe/London', 'Europe/Berlin', 'Australia/Sydney', 'Australia/Lord_Howe',
  'America/Santiago', 'America/St_Johns', 'America/Havana', 'Pacific/Auckland', 'Asia/Shanghai', 'UTC']
const DAY = 86400000

const fmts = new Map<string, Intl.DateTimeFormat>()
function local(t: number, tz: string) {
  let f = fmts.get(tz)
  if (!f) fmts.set(tz, f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }))
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(t)) if (x.type !== 'literal') p[x.type] = Number(x.value)
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second }
}
const offsetAt = (t: number, tz: string) => { const p = local(t, tz); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000 }
const pad = (n: number, w = 2) => String(Math.abs(n)).padStart(w, '0')

/** `at` as ISO 8601 with the zone's actual offset at that instant, so it names exactly the instant t. */
function isoWithOffset(t: number, tz: string) {
  const p = local(t, tz)
  const offMin = Math.round(offsetAt(t, tz) / 60000)
  const sign = offMin < 0 ? '-' : '+'
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}.${pad(((t % 1000) + 1000) % 1000, 3)}${sign}${pad(Math.trunc(offMin / 60))}:${pad(offMin % 60)}`
}

/** Expected occurrence for a local calendar day (UTC day number) at h:mi:s in tz, by brute force. */
function expectedOn(dayNo: number, h: number, mi: number, s: number, tz: string): { at: number; gap: boolean; hits: number[] } {
  const d = new Date(dayNo * DAY)
  const want = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, mi, s)
  const hits: number[] = []
  for (let q = -14 * 4; q <= 14 * 4; q++) {
    const c = want - q * 15 * 60000
    const p = local(c, tz)
    if (Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) === want) hits.push(c)
  }
  if (hits.length) return { at: Math.min(...hits), gap: false, hits } // a repeated time takes the earlier instant
  // Skipped by DST: the instant the clock would have shown that time had the old offset continued.
  return { at: want - offsetAt(want - DAY, tz), gap: true, hits }
}

/** The instants (to the minute) in 2026-2028 at which tz changes its UTC offset. */
const transitionCache = new Map<string, number[]>()
function transitions(tz: string): number[] {
  let out = transitionCache.get(tz)
  if (out) return out
  out = []
  for (let t = Date.UTC(2026, 0, 1, 12); t < Date.UTC(2029, 0, 1); t += DAY) {
    if (offsetAt(t, tz) === offsetAt(t + DAY, tz)) continue
    let lo = t, hi = t + DAY
    while (hi - lo > 60000) { const mid = lo + Math.floor((hi - lo) / 120000) * 60000; if (offsetAt(mid, tz) === offsetAt(t, tz)) lo = mid; else hi = mid }
    out.push(hi)
  }
  transitionCache.set(tz, out)
  return out
}

// A zone and a first instant: a local wall-clock time near one of the zone's clock changes (that time of day, up to
// a few repeats before the change), so the daily series crosses it; or anywhere for zones without changes. When the
// chosen time happens twice, either instant may be the one given.
const start = fc.record({
  tz: fc.constantFrom(...ZONES),
  which: fc.nat(),
  interval: fc.integer({ min: 1, max: 3 }),
  stepsBefore: fc.integer({ min: 0, max: 4 }),
  deltaMin: fc.integer({ min: -30, max: 90 }),
  second: fc.integer({ min: 0, max: 59 }),
  anyDay: fc.integer({ min: Date.UTC(2026, 0, 1) / DAY, max: Date.UTC(2028, 11, 1) / DAY }),
  ms: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 999 })),
  late: fc.boolean()
}).map(r => {
  const ts = transitions(r.tz)
  let dayNo = r.anyDay, h = Math.abs(r.deltaMin) % 24, mi = r.second
  if (ts.length) {
    const T = ts[r.which % ts.length]
    // The wall clock at T + delta read with the offset before the change: inside the skipped or repeated hour for
    // part of the range.
    const w = new Date(T + r.deltaMin * 60000 + offsetAt(T - 60000, r.tz))
    dayNo = Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate()) / DAY - r.stepsBefore * r.interval; h = w.getUTCHours(); mi = w.getUTCMinutes()
  }
  const e = expectedOn(dayNo, h, mi, r.second, r.tz)
  const base = e.gap ? e.at : (r.late ? Math.max(...e.hits) : Math.min(...e.hits))
  return { tz: r.tz, t0: base + r.ms, interval: r.interval }
})

test('daily occurrences: the first is `at` itself, every later one is the wall-clock time (DST gaps move forward)', () => {
  fc.assert(fc.property(start, ({ tz, t0, interval }) => {
    const at = isoWithOffset(t0, tz)
    assert.equal(Date.parse(at), t0)
    const L = local(t0, tz)
    const day0 = Date.UTC(L.y, L.mo - 1, L.d) / DAY
    const got: number[] = []
    for (const t of occurrences({ at, recurrence: `FREQ=DAILY;INTERVAL=${interval};COUNT=30`, timezone: tz })) got.push(t)
    assert.equal(got.length, 30)
    assert.equal(got[0], t0, 'the first occurrence is the instant given, milliseconds and offset included')
    for (let k = 1; k < got.length; k++) {
      assert.ok(got[k] > got[k - 1], `occurrences increase (${k})`)
      const e = expectedOn(day0 + k * interval, L.h, L.mi, L.s, tz)
      assert.equal(got[k], e.at + (t0 % 1000), `occurrence ${k} of ${at} in ${tz}${e.gap ? ' (DST gap)' : ''}: got ${new Date(got[k]).toISOString()}, want ${new Date(e.at + (t0 % 1000)).toISOString()}`)
      if (e.gap) {
        const p = local(got[k], tz)
        assert.ok(p.h * 3600 + p.mi * 60 + p.s > L.h * 3600 + L.mi * 60 + L.s, 'a skipped time fires later on the clock, never earlier')
      }
    }
  }), { numRuns: 80 })
})

test('the first occurrence of any rule is exactly the instant given, also next to a clock change', () => {
  const instant = fc.record({ tz: fc.constantFrom(...ZONES), which: fc.nat(), deltaS: fc.integer({ min: -3 * 3600, max: 3 * 3600 }),
    ms: fc.integer({ min: 0, max: 999 }), any: fc.integer({ min: Date.UTC(2026, 0, 1) / 1000, max: Date.UTC(2028, 11, 1) / 1000 }) })
    .map(r => { const ts = transitions(r.tz); return { tz: r.tz, t0: (ts.length ? ts[r.which % ts.length] + r.deltaS * 1000 : r.any * 1000) + r.ms } })
  const rule = fc.constantFrom('FREQ=DAILY', 'FREQ=DAILY;INTERVAL=2;COUNT=3', 'FREQ=WEEKLY', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU', 'FREQ=MONTHLY', 'FREQ=MONTHLY;INTERVAL=3')
  fc.assert(fc.property(instant, rule, ({ tz, t0 }, recurrence) => {
    const at = isoWithOffset(t0, tz)
    const first = occurrences({ at, recurrence, timezone: tz }).next().value
    assert.equal(first, t0, `${at} ${recurrence} in ${tz}: got ${new Date(first!).toISOString()}`)
  }), { numRuns: 300 })
})

test('INTERVAL and COUNT are bounded integers; anything else is refused', () => {
  const part = fc.oneof(
    fc.integer({ min: -5, max: 2000 }).map(String),
    fc.integer({ min: 99990, max: 100010 }).map(String),
    fc.constantFrom('1e3', '0x10', '1.5', '', 'NaN', '9007199254740993', '-0', '01'))
  fc.assert(fc.property(fc.constantFrom('INTERVAL', 'COUNT'), part, (k, v) => {
    const n = Number(v)
    const max = k === 'INTERVAL' ? 1000 : 100000
    const ok = v !== '' && Number.isInteger(n) && n >= 1 && n <= max
    let rule
    try { rule = parseRule(`FREQ=DAILY;${k}=${v}`) } catch { rule = undefined }
    if (!ok) assert.equal(rule, undefined, `${k}=${v} must be refused`)
    else assert.equal(k === 'INTERVAL' ? rule!.interval : rule!.count, n)
  }), { numRuns: 300 })
})
