// Local tasks the user moved to the cloud (API 1.7.0, local_task_answer.cloud_task_id).
//
// The cloud engine's task.launch reaches the user's devices as a local_task card; besides "run it here", a device can
// dispatch the work as a cloud task on one of its org workspaces (POST /v1/tasks with the launch's ticket_id) and
// answer with that task's id. From then on the cloud task stands where a local worker would: its orchestrator events
// become the engine's task.update events (bot_local_task_updates, replayed by daily.ts until the engine answers), so
// the engine follows the work like any other and relays it to the person through the Router (architecture: a cloud
// task's progress, approvals and questions reach the person through the bot, not on their own).
//
// The answer backfills what the task reported before it was linked; the task event pusher (push.ts) relays the rest.
// Both hold the task's push cursor row (task_event_push) while they read, so an event is never between the two.
import type { Queryable } from '@precinct/cloister-access/db'

/** An orchestrator task event (contracts/v1/event.schema.json). */
export interface CloudEvent {
  task_id: string
  seq: number
  type: 'started' | 'progress' | 'waiting' | 'approval_request' | 'question' | 'blocked' | 'paused' | 'resumed' | 'finished' | 'failed' | 'dropped'
  summary?: string
  approval?: { approval_id: string; action: string; detail?: string }
  question?: { question_id: string; prompt: string; options?: string[] }
}
/** A daily-tools host interface task.update event, less its id (HOST-INTERFACE.md `task.update`). */
export type TaskUpdate =
  | { kind: 'started' }
  | { kind: 'report'; text: string; final: boolean; state?: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'; question?: string | null }
  | { kind: 'failed'; reason: string }
  | { kind: 'ended'; reason: string }

/** Whether a worker event ends the local task (the same rule for a device's worker and a cloud task). */
export function ends(e: { kind: string; final?: boolean; state?: string }) {
  return e.kind === 'failed' || e.kind === 'ended' || (e.kind === 'report' && e.final === true && e.state !== 'blocked' && e.state !== 'progress')
}

/** Where the person acts on what a cloud task asks: its card on the device (task.input does not reach the task). */
const ON_CARD = '在客户端的任务卡片上处理'

/**
 * What the engine hears of one cloud task event. The engine keeps `progress` reports to itself and tells the person of
 * the others through the main Session, so routine progress maps one to one; a paused task is waiting (its workspace is
 * back on the device and the person may continue it in the cloud), approvals and questions are blockers that name the
 * card, and every end is a final report so the bot has something to say about it.
 */
export function toTaskUpdate(e: CloudEvent): TaskUpdate | undefined {
  const text = e.summary ?? e.type
  switch (e.type) {
    case 'started': return { kind: 'started' }
    case 'progress': return { kind: 'report', text, final: false, state: 'progress' }
    case 'resumed': return { kind: 'report', text: `在云端继续运行：${text}`, final: false, state: 'progress' }
    case 'waiting': return { kind: 'report', text, final: false, state: 'waiting' }
    case 'paused': return { kind: 'report', text: `已暂停，工作区已拉回本机；可在任务卡片上继续在云端运行（${text}）`, final: false, state: 'waiting' }
    case 'blocked': return { kind: 'report', text, final: false, state: 'blocked' }
    case 'approval_request': {
      const a = e.approval
      return { kind: 'report', text, final: false, state: 'blocked', question: `云端任务要你批准：${a?.action ?? text}${a?.detail ? `（${a.detail}）` : ''}，${ON_CARD}` }
    }
    case 'question': {
      const q = e.question
      return { kind: 'report', text, final: false, state: 'blocked', question: `云端任务在问：${q?.prompt ?? text}${q?.options?.length ? `（选项：${q.options.join('、')}）` : ''}，${ON_CARD}` }
    }
    case 'finished': return { kind: 'report', text, final: true, state: 'ready' }
    case 'dropped': return { kind: 'report', text: `云端任务已取消：${text}`, final: true, state: 'dropped' }
    case 'failed': return { kind: 'failed', reason: text }
    default: return undefined
  }
}

/**
 * What the engine hears of one event of a project task (spec.project): the worker's structured report goes to the
 * Assignment as is, a ready one with its deliverable (only one of the Issue's kind); a run that finishes without a ready
 * report failed; a pause waits. Other events map as for any cloud task.
 */
export async function toProjectUpdate(q: Queryable, taskId: string, kind: string, e: any) {
  if (e.type === 'report') {
    const r = e.report
    if (!r || (r.state === 'ready' && r.deliverable?.kind !== kind)) return undefined
    return { kind: 'report', text: r.summary, state: r.state, final: ['ready', 'failed', 'dropped'].includes(r.state),
      ...(r.question !== undefined ? { question: r.question } : {}), ...(r.deliverable ? { deliverable: r.deliverable } : {}) }
  }
  if (e.type === 'finished') {
    const ready = (await q.query(`SELECT 1 FROM task_events WHERE task_id = $1 AND seq < $2
       AND event->>'run' = $3 AND event->'report'->>'state' = 'ready' LIMIT 1`, [taskId, e.seq, e.run])).rowCount
    return ready ? undefined : { kind: 'failed' as const, reason: 'the project worker exited without reporting a deliverable' }
  }
  if (e.type === 'paused') return { kind: 'report', state: 'waiting', final: false, text: e.summary }
  return toTaskUpdate(e as CloudEvent)
}

/** Why a local task ended when its cloud task reported the end (not the engine's task.stop). */
const CLOUD_ENDED = 'the cloud task ended'

/**
 * Relays a linked cloud task's events to the engine. Idempotent: the update ids are "<cloud task>:<seq>". Returns how
 * many were new; the caller's transaction wakes the replica holding the engine through cloister_bot_wake.
 *
 * The local task follows the cloud task's last word: an end ends it, and a resume (a finished or failed task can be
 * resumed from its snapshot) opens it again, so task.stop still reaches the sandbox. Only an end the task reported
 * itself (reason CLOUD_ENDED) is undone; one the engine asked for (task.stop) stays.
 */
export async function relayCloud(q: Queryable, user: string, localTaskId: string, events: CloudEvent[]) {
  let added = 0
  let last: 'ended' | 'resumed' | undefined
  // A project task (dispatched with issue_id) reports its deliverable in structured reports: relay those as a
  // project worker's, so the Ticket's assignment gets the deliverable and its source event.
  const project = events.length
    ? (await q.query("SELECT spec->'project'->>'kind' AS kind FROM tasks WHERE task_id = $1 AND spec ? 'project'", [events[0].task_id])).rows[0]
    : undefined
  for (const e of events) {
    const u = project ? await toProjectUpdate(q, e.task_id, project.kind, e) : toTaskUpdate(e)
    if (!u) continue
    const event = { id: `${e.task_id}:${e.seq}`, ...u }
    // A project task's updates carry its deliverable: they leave the queue only once the engine replicated them.
    const ins = await q.query(`INSERT INTO bot_local_task_updates(org_user_id, task_id, event_id, event, require_replica)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [user, localTaskId, event.id, event, !!project])
    added += ins.rowCount ?? 0
    if (ends(event)) last = 'ended'
    else if (e.type === 'resumed') last = 'resumed'
  }
  if (last === 'ended') await q.query("UPDATE bot_local_tasks SET state = 'ended', reason = $3 WHERE org_user_id = $1 AND task_id = $2 AND state = 'accepted'",
    [user, localTaskId, CLOUD_ENDED])
  if (last === 'resumed') await q.query("UPDATE bot_local_tasks SET state = 'accepted', reason = NULL WHERE org_user_id = $1 AND task_id = $2 AND state = 'ended' AND reason = $3",
    [user, localTaskId, CLOUD_ENDED])
  if (added) await q.query("SELECT pg_notify('cloister_bot_wake', $1)", [user])
  return added
}

/** Holds the cloud task's push cursor row for the rest of the transaction (see the top of this file). */
export async function lockPush(q: Queryable, cloudTaskId: string) {
  await q.query('INSERT INTO task_event_push(task_id) VALUES ($1) ON CONFLICT DO NOTHING', [cloudTaskId])
  await q.query('SELECT pushed_seq FROM task_event_push WHERE task_id = $1 FOR UPDATE', [cloudTaskId])
}
