// Property tests for contract shapes that once refused (or let through) real traffic (contracts/v1/api.schema.json).
// Fixes covered (docs/property-tests.md):
//   B03  a bot change that inserts or updates must carry its row; a delete need not
//   B125 a cloud task.launch carrying the executor and worktree the Router chose was refused as a whole by
//        additionalProperties:false (it must validate, and be refused for its tier by bothost instead)
//   B126 the same for the project block an older device plugin forwards
//   B127 a device dispatch (issue.assigned with primary) was refused as a whole by bothost's validation
// Each property also checks that the object stays closed: an unknown field is still refused.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { loadContracts } from '../index.ts'

const c = loadContracts()
const id = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,20}$/)
const at = fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2027, 0, 1) }).map(t => new Date(t).toISOString())
const extra = fc.constantFrom('executorId', 'cwd', 'unknown', 'x')
const valid = (ref: string, v: unknown) => { const r = c.validate(ref, v); assert.ok(r.ok, `${ref}: ${r.errors.join('; ')}\n${JSON.stringify(v)}`) }
const invalid = (ref: string, v: unknown) => assert.ok(!c.validate(ref, v).ok, `${ref} must refuse ${JSON.stringify(v)}`)

test('task.launch: the Router\'s executor, worktree and project block are accepted, other fields still refused', () => {
  const launch = fc.record({
    taskId: id, ticketId: id, triggerId: id, prompt: fc.string({ minLength: 1, maxLength: 30 }), title: fc.string({ maxLength: 20 }),
    policyVersion: fc.integer({ min: 1, max: 99 }), origin: fc.constantFrom('project', 'daily', 'schedule'),
    executor: fc.oneof(fc.constant('cloud-sandbox'), id),
    worktree: fc.record({ name: fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,20}$/), reuse: id }, { requiredKeys: ['name'] }),
    project: fc.record({ projectId: fc.string(), issueId: fc.string(), generation: fc.integer({ min: 1, max: 1e6 }), deliverable: fc.constantFrom('file', 'code') },
      { requiredKeys: ['projectId', 'issueId', 'generation'] })
  }, { requiredKeys: ['taskId', 'ticketId', 'triggerId', 'prompt', 'title'] }).map(l => ({ ...l, assignmentId: l.taskId }))
  fc.assert(fc.property(launch, extra, (l, k) => {
    valid('api#/$defs/project_task_launch', l)
    invalid('api#/$defs/project_task_launch', { ...l, [k]: 1 })
    if (l.worktree) invalid('api#/$defs/project_task_launch', { ...l, worktree: { ...l.worktree, [k]: 1 } })
  }), { numRuns: 300 })
})

test('issue.assigned: a dispatch to the device or the cloud (primary) is accepted', () => {
  const assigned = fc.record({
    event_id: id, project_id: id, issue_id: id, org_user_id: id, actor: id, generation: fc.integer({ min: 1, max: 2147483647 }), at,
    expected_ticket_id: fc.constant(null), kind: fc.constant('issue.assigned'), title: fc.string({ minLength: 1, maxLength: 20 }),
    text: fc.string({ maxLength: 30 }), deliverable: fc.constantFrom('file', 'answer'), review: fc.boolean(), workspace_id: id,
    primary: fc.constantFrom('device', 'cloud')
  }, { requiredKeys: ['event_id', 'project_id', 'issue_id', 'org_user_id', 'actor', 'generation', 'expected_ticket_id', 'kind', 'title', 'text', 'deliverable', 'review'] })
  fc.assert(fc.property(assigned, a => {
    valid('api#/$defs/project_command', a)
    invalid('api#/$defs/project_command', { ...a, primary: 'elsewhere' })
  }), { numRuns: 300 })
})

test('bot_changes_push: insert and update need their row, delete does not', () => {
  const change = fc.record({
    table: fc.constantFrom('memory', 'trigger', 'decision', 'ticket'), pk: fc.stringMatching(/^[a-z0-9_]{1,12}$/),
    op: fc.constantFrom('insert', 'update', 'delete'), row: fc.option(fc.dictionary(fc.constantFrom('id', 'content', 'kind'), fc.string({ maxLength: 8 })), { nil: undefined }),
    origin_instance: id, at
  }, { requiredKeys: ['table', 'pk', 'op', 'origin_instance', 'at'] })
  fc.assert(fc.property(fc.array(change, { minLength: 1, maxLength: 5 }), id, (changes, lease) => {
    const ok = changes.every(ch => ch.op === 'delete' || ch.row !== undefined)
    const r = c.validate('api#/$defs/bot_changes_push', { lease_token: lease, changes })
    assert.equal(r.ok, ok, `${JSON.stringify(changes)}: ${r.errors.join('; ')}`)
  }), { numRuns: 500 })
})
