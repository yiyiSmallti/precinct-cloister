// Property test for relaying a linked cloud task's events to the local task it stands for (cloudtask.ts relayCloud).
// Fix covered (docs/property-tests.md):
//   B97 a cloud task that ended and was then resumed from its snapshot left its local task ended, so task.stop could no
//       longer reach the sandbox; within one batch the last end or resume must decide, and an end the engine asked for
//       (task.stop) must never be undone.
// Also: a project task (dispatched with issue_id) that stands for a local task card relays its structured reports, a
// ready one with its deliverable, as the project worker relay does; a run that finishes without a ready report fails.
// The database is a small in-memory stand-in that understands the three statements relayCloud runs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { ends, relayCloud, toTaskUpdate, type CloudEvent } from '../src/cloudtask.ts'

type Task = { state: 'accepted' | 'ended'; reason: string | null }

/** `project` makes the linked cloud task a project task of that kind; `events` are its earlier events. */
function fakeDb(task: Task, project?: { kind: string; events: any[] }) {
  const updates = new Map<string, unknown>()
  let notified = 0
  const q = {
    async query(sql: string, params: any[] = []) {
      const s = sql.replace(/\s+/g, ' ').trim()
      if (s.startsWith("SELECT spec->'project'->>'kind' AS kind FROM tasks"))
        return project ? { rowCount: 1, rows: [{ kind: project.kind }] } : { rowCount: 0, rows: [] }
      if (s.startsWith('SELECT 1 FROM task_events')) {
        const ready = project?.events.some(e => e.seq < params[1] && String(e.run) === String(params[2]) && e.report?.state === 'ready')
        return { rowCount: ready ? 1 : 0, rows: ready ? [{}] : [] }
      }
      if (s.startsWith('INSERT INTO bot_local_task_updates')) {
        if (updates.has(params[2])) return { rowCount: 0, rows: [] }
        updates.set(params[2], params[3]); return { rowCount: 1, rows: [] }
      }
      if (s.startsWith('UPDATE bot_local_tasks')) {
        const [, set, where] = /^UPDATE bot_local_tasks SET (.*) WHERE (.*)$/.exec(s)!
        const to = /state = '(\w+)'/.exec(set)![1] as Task['state']
        const from = /state = '(\w+)'/.exec(where)![1]
        if (task.state !== from) return { rowCount: 0, rows: [] }
        const reasonParam = /reason = \$(\d)/.exec(where)
        if (reasonParam && task.reason !== params[Number(reasonParam[1]) - 1]) return { rowCount: 0, rows: [] }
        task.state = to
        const setReason = /reason = (\$\d|NULL)/.exec(set)
        if (setReason) task.reason = setReason[1] === 'NULL' ? null : params[Number(setReason[1].slice(1)) - 1]
        return { rowCount: 1, rows: [] }
      }
      if (s.startsWith("SELECT pg_notify('cloister_bot_wake'")) { notified++; return { rowCount: 1, rows: [] } }
      throw new Error('unexpected statement: ' + s)
    }
  }
  return { q: q as any, updates, notified: () => notified }
}

const TYPES: CloudEvent['type'][] = ['started', 'progress', 'waiting', 'approval_request', 'question', 'blocked', 'paused', 'resumed', 'finished', 'failed', 'dropped']
const op = fc.oneof(
  { weight: 4, arbitrary: fc.array(fc.constantFrom(...TYPES), { minLength: 1, maxLength: 5 }).map(types => ({ kind: 'batch' as const, types })) },
  { weight: 1, arbitrary: fc.constant({ kind: 'stop' as const }) })

test('the local task follows the cloud task\'s last end or resume; an engine stop is final', async () => {
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 12 }), async ops => {
    const task: Task = { state: 'accepted', reason: null }
    const db = fakeDb(task)
    let seq = 0, stoppedByEngine = false, expected: Task['state'] = 'accepted'
    for (const o of ops) {
      if (o.kind === 'stop') {
        // The engine's task.stop (daily.ts) ends an accepted task with its own reason.
        if (task.state === 'accepted') { task.state = 'ended'; task.reason = 'stopped by the engine'; stoppedByEngine = true; expected = 'ended' }
        continue
      }
      const events: CloudEvent[] = o.types.map(type => ({ task_id: 'task_c', seq: ++seq, type, summary: type }))
      const notifiedBefore = db.notified()
      const added = await relayCloud(db.q, 'u1', 'lt_1', events)
      assert.equal(added, events.filter(e => toTaskUpdate(e)).length, 'every new event is relayed once')
      assert.equal(db.notified() - notifiedBefore, added ? 1 : 0, 'the engine is woken when something was added')
      // The batch's last word: its last event that ends the task, or a resume.
      const last = [...events].reverse().find(e => e.type === 'resumed' || ends({ id: '', ...toTaskUpdate(e)! } as any))
      if (!stoppedByEngine && last) expected = last.type === 'resumed' ? 'accepted' : 'ended'
      assert.equal(task.state, expected, `after ${JSON.stringify(o.types)}`)
      if (stoppedByEngine) assert.equal(task.reason, 'stopped by the engine')
    }
  }), { numRuns: 300 })
})

test('a linked project task relays its structured reports with the deliverable, and a run without a ready report fails', async () => {
  const kinds = ['file', 'code']
  const ev = fc.oneof(
    fc.record({ type: fc.constant('report' as const), state: fc.constantFrom('progress', 'ready', 'ready', 'blocked'), kind: fc.constantFrom(...kinds) }),
    fc.record({ type: fc.constantFrom('started' as const, 'progress' as const, 'finished' as const, 'paused' as const) }))
  await fc.assert(fc.asyncProperty(fc.constantFrom(...kinds), fc.array(ev, { minLength: 1, maxLength: 8 }), async (kind, drawn) => {
    let seq = 0
    const events: any[] = drawn.map(d => d.type === 'report'
      ? { task_id: 'task_p', seq: ++seq, run: 1, type: 'report', report: { state: d.state, summary: `r${seq}`,
        ...(d.state === 'ready' ? { deliverable: { kind: d.kind, paths: [`out${seq}.md`] } } : {}) } }
      : { task_id: 'task_p', seq: ++seq, run: 1, type: d.type, summary: d.type })
    const db = fakeDb({ state: 'accepted', reason: null }, { kind, events })
    await relayCloud(db.q, 'u1', 'lt_1', events)
    const relayed = [...db.updates.values()] as any[]
    const expected: any[] = []
    for (const e of events) {
      if (e.type === 'report') {
        if (e.report.state === 'ready' && e.report.deliverable.kind !== kind) continue
        expected.push({ id: `task_p:${e.seq}`, kind: 'report', text: e.report.summary, state: e.report.state, final: e.report.state === 'ready',
          ...(e.report.deliverable ? { deliverable: e.report.deliverable } : {}) })
      } else if (e.type === 'finished') {
        const ready = events.some(p => p.seq < e.seq && p.report?.state === 'ready')
        if (!ready) expected.push({ id: `task_p:${e.seq}`, kind: 'failed', reason: 'the project worker exited without reporting a deliverable' })
      } else if (e.type === 'paused') expected.push({ id: `task_p:${e.seq}`, kind: 'report', state: 'waiting', final: false, text: e.summary })
      else expected.push({ id: `task_p:${e.seq}`, ...toTaskUpdate(e)! })
    }
    assert.deepEqual(relayed, expected, JSON.stringify(drawn))
  }), { numRuns: 300 })
})
