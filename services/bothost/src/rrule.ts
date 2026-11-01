// Occurrences of a daily-tools Schedule (host interface v1 §5): a first time `at`, an IANA timezone and an optional
// RFC 5545 RRULE subset — FREQ=DAILY|WEEKLY|MONTHLY, INTERVAL, BYDAY (weekly), UNTIL, COUNT. Repeats keep the
// local wall-clock time of `at` in the schedule's timezone, across DST changes. A monthly rule on the 31st skips
// months without one (RFC 5545).

export interface Rule { freq: 'DAILY' | 'WEEKLY' | 'MONTHLY'; interval: number; byday?: number[]; until?: number; count?: number }
export interface Sched { at: string; recurrence?: string; timezone: string }

const DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']
const MAX_STEPS = 100000

export function parseRule(text: string): Rule {
  const kv = new Map<string, string>()
  for (const part of text.replace(/^RRULE:/i, '').split(';').filter(Boolean)) {
    const [k, v] = part.split('=')
    if (!k || v === undefined) throw new Error(`bad RRULE part "${part}"`)
    kv.set(k.toUpperCase(), v.toUpperCase())
  }
  const freq = kv.get('FREQ')
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY') throw new Error('FREQ must be DAILY, WEEKLY or MONTHLY')
  const rule: Rule = { freq, interval: 1 }
  for (const [k, v] of kv) {
    switch (k) {
      case 'FREQ': break
      case 'INTERVAL': rule.interval = Number(v); if (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > 1000) throw new Error('INTERVAL must be an integer from 1 to 1000'); break
      case 'COUNT': rule.count = Number(v); if (!Number.isInteger(rule.count) || rule.count < 1 || rule.count > MAX_STEPS) throw new Error(`COUNT must be an integer from 1 to ${MAX_STEPS}`); break
      case 'BYDAY':
        if (freq !== 'WEEKLY') throw new Error('BYDAY is supported with FREQ=WEEKLY only')
        rule.byday = [...new Set(v.split(',').map(d => { const i = DAYS.indexOf(d); if (i < 0) throw new Error(`bad BYDAY "${d}"`); return i }))].sort()
        break
      case 'UNTIL': {
        const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(v)
        if (!m) throw new Error('UNTIL must be YYYYMMDD or YYYYMMDDTHHMMSSZ')
        rule.until = m[4] ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : Date.UTC(+m[1], +m[2] - 1, +m[3], 23, 59, 59)
        break
      }
      default: throw new Error(`RRULE ${k} is not supported`)
    }
  }
  return rule
}

const fmts = new Map<string, Intl.DateTimeFormat>()
function parts(ms: number, tz: string) {
  let f = fmts.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    fmts.set(tz, f)
  }
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(ms)) if (x.type !== 'literal') p[x.type] = Number(x.value)
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute, s: p.second }
}
/**
 * UTC instant of a local wall-clock time in tz. A time that exists twice (DST ends) takes the earlier instant; a
 * time skipped by DST moves forward by the gap (02:30 on a spring-forward night fires at 03:30).
 */
function zoned(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string) {
  const want = Date.UTC(y, mo - 1, d, h, mi, s)
  const off = (t: number) => { const p = parts(t, tz); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - t }
  // The offsets in force a day either side cover both sides of any transition.
  const cands = [...new Set([want - off(want - 86400000), want - off(want + 86400000)])]
  const exact = cands.filter(t => off(t) === want - t)
  return exact.length ? Math.min(...exact) : Math.max(...cands)
}

export function validate(s: Sched) {
  if (Number.isNaN(Date.parse(s.at))) throw new Error('at must be an ISO 8601 time')
  try { new Intl.DateTimeFormat('en-US', { timeZone: s.timezone }) } catch { throw new Error(`unknown timezone ${s.timezone}`) }
  if (s.recurrence) parseRule(s.recurrence)
}

/** Occurrences in time order (UTC ms). */
export function* occurrences(s: Sched): Generator<number> {
  const first = Date.parse(s.at)
  if (!s.recurrence) { yield first; return }
  const r = parseRule(s.recurrence)
  const L = parts(first, s.timezone)
  const ms = ((first % 1000) + 1000) % 1000 // parts() has whole seconds; keep the sub-second part of `at`
  const day0 = Date.UTC(L.y, L.mo - 1, L.d) / 86400000 // local calendar day number of the first occurrence
  let n = 0
  const emit = (dayNo: number) => {
    if (dayNo === day0) return first // the first occurrence is `at` itself, even in a DST overlap
    const d = new Date(dayNo * 86400000)
    return zoned(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), L.h, L.mi, L.s, s.timezone) + ms
  }
  for (let k = 0; k < MAX_STEPS; k++) {
    let batch: number[] = []
    if (r.freq === 'DAILY') batch = [emit(day0 + k * r.interval)]
    else if (r.freq === 'WEEKLY') {
      const wd = (new Date(day0 * 86400000).getUTCDay() + 6) % 7 // 0 = Monday
      const week = day0 - wd + k * 7 * r.interval
      for (const i of r.byday ?? [wd]) if (week + i >= day0) batch.push(emit(week + i))
    } else {
      const m = L.mo - 1 + k * r.interval
      const d = new Date(Date.UTC(L.y, m, L.d))
      if (k === 0) batch = [first]
      else if (d.getUTCDate() === L.d) batch = [zoned(d.getUTCFullYear(), d.getUTCMonth() + 1, L.d, L.h, L.mi, L.s, s.timezone) + ms]
    }
    for (const t of batch) {
      if (t < first) continue
      if (r.until !== undefined && t > r.until) return
      yield t
      if (r.count !== undefined && ++n >= r.count) return
    }
  }
}

/** The first occurrence after `after` (all of them when null), or null when the schedule has no more. */
export function nextAfter(s: Sched, after: number | null): number | null {
  for (const t of occurrences(s)) if (after === null || t > after) return t
  return null
}

/** The latest occurrence in (after, now], or null. Missed occurrences collapse into this one. */
export function latestDue(s: Sched, after: number | null, now: number): number | null {
  let hit: number | null = null
  for (const t of occurrences(s)) {
    if (t > now) break
    if (after === null || t > after) hit = t
  }
  return hit
}
