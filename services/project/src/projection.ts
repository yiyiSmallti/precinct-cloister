import { tx, type Db } from '@precinct/cloister-access/db'
import { latestBotRecord, projectChangeTables } from '@precinct/cloister-access/bot-record'
import { type Client, Flow, type Issue } from './flow.ts'
import { deliver, nextRound } from './deliveries.ts'

// SQLite stores aggregate values as JSON text. Older hosts put the decoded object on the wire.
function value(change: any) {
  if (change?.op === 'delete') return
  const raw = change?.row?.value
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}
async function latest(c: Client, user: string, table: 'thread' | 'ticket', id: string, seq: string) {
  return value(await latestBotRecord(c, user, table, id, seq))
}

// A missing task, report, or proposal can arrive after the bot change. Only a later
// assignment in this Ticket or authoritative task state can invalidate a queued ready.
async function retireObsolete(c: Client, i: Issue, ticket: any) {
  const assignments =
    ticket?.origin?.triggerId === i.trigger_id && Array.isArray(ticket.assignments)
      ? ticket.assignments
          .slice(0, -1)
          .map((a: any) => a.id)
          .filter((id: unknown) => typeof id === 'string')
      : []
  const retired = await c.query(
    `UPDATE project_checkpoints k SET retired=true
    WHERE k.issue_id=$1 AND k.generation=$2 AND NOT k.retired AND (
      k.assignment_id=ANY($3::text[]) OR EXISTS (
        SELECT 1 FROM tasks t WHERE t.org_user_id=$4 AND t.workspace_id=$5 AND t.spec->>'ticket_id'=$6
          AND t.spec->'project' @> jsonb_build_object('project_id',$5::text,'issue_id',k.issue_id,
            'generation',k.generation,'assignment_id',k.assignment_id,'kind','file')
          AND (k.task_id IS NULL OR k.task_id=t.task_id)
          AND (t.state IN ('failed','cancelled') OR k.run<t.run OR EXISTS (
            SELECT 1 FROM task_events e WHERE e.task_id=t.task_id AND k.source_event_id=t.task_id||':'||e.seq
              AND e.event->>'type'='report' AND e.event#>>'{report,state}'='ready'
              AND (e.event->>'run')::int<t.run))))`,
    [i.id, i.generation, assignments, i.assignee, i.project_id, i.ticket_id]
  )
  return Boolean(retired.rowCount)
}

const reportKey = (assignment: string, report: any) =>
  JSON.stringify([
    assignment,
    typeof report.sourceEventId === 'string' ? report.sourceEventId : report.at,
    report.state
  ])

async function reserveFileReport(c: Client, i: Issue, a: any) {
  const r = a.report
  const round = await nextRound(c, i)
  await c.query(
    `INSERT INTO project_checkpoints(issue_id,generation,round,assignment_id,report_key,paths,source_event_id)
    SELECT $1,$2,$3,$4,$5,$6,$7 WHERE NOT EXISTS (
      SELECT 1 FROM project_checkpoints WHERE issue_id=$1 AND generation=$2 AND (NOT retired OR report_key=$5)
    ) AND NOT EXISTS (
      SELECT 1 FROM deliveries WHERE issue_id=$1 AND generation=$2 AND report_key=$5
    ) ON CONFLICT DO NOTHING`,
    [
      i.id,
      i.generation,
      round,
      a.id,
      reportKey(a.id, r),
      JSON.stringify(r.deliverable.paths),
      typeof r.sourceEventId === 'string' ? r.sourceEventId : null
    ]
  )
}

// Revisit the last consumed aggregate after retiring a pre-upgrade checkpoint: the
// previous projector could already have marked the next ready seen while its slot was busy.
export async function reconcileFileCheckpoint(c: Client, i: Issue) {
  if (!i.assignee) return
  const cursor = (await c.query('SELECT last_seq FROM project_bot_cursor WHERE org_user_id=$1', [i.assignee]))
    .rows[0]
  const t = cursor && i.ticket_id && (await latest(c, i.assignee, 'ticket', i.ticket_id, cursor.last_seq))
  if (!(await retireObsolete(c, i, t))) return
  const a = t?.assignments?.at(-1),
    r = a?.report
  if (
    t?.origin?.triggerId === i.trigger_id &&
    a?.id &&
    r?.state === 'ready' &&
    typeof r.at === 'string' &&
    r.deliverable?.kind === 'file' &&
    Array.isArray(r.deliverable.paths) &&
    r.deliverable.paths.every((p: unknown) => typeof p === 'string')
  ) {
    await reserveFileReport(c, i, a)
  }
}

async function applyTicket(c: Client, flow: Flow, i: Issue, t: any) {
  if (
    typeof t?.id !== 'string' ||
    t.origin?.triggerId !== i.trigger_id ||
    (i.ticket_id && i.ticket_id !== t.id)
  )
    return
  if (!i.ticket_id) {
    i.ticket_id = t.id
    await c.query('UPDATE issues SET ticket_id=$2,anomaly=NULL WHERE id=$1', [i.id, t.id])
    // ADR 0008: a dispatch the engine holds in awaiting_start puts the Issue into 待确认;
    // it leaves for running only when the assignee starts it (plan.update start).
    if (!t.awaitingStart) {
      await c.query(
        "UPDATE project_assignment_offers SET status='cancelled' WHERE issue_id=$1 AND generation=$2 AND status IN ('pending','later')",
        [i.id, i.generation]
      )
    }
    await flow.record(c, i, t.awaitingStart ? 'awaiting' : 'assigned', 'accepted', 'project', { ticket_id: t.id })
  } else if (t.awaitingStart && i.state === 'assigned') {
    await flow.record(c, i, 'awaiting', 'awaiting_start', 'project')
  }
  const a = Array.isArray(t.assignments) && t.assignments.at(-1)
  if (!a?.id) return
  const r = a.report
  const retired = i.kind === 'file' && (await retireObsolete(c, i, t))
  // A waiting or blocked report belongs to the Assignment that made it. When the bot retries or restarts the
  // work in the same dispatch, a newer Assignment of the Ticket runs, and its start puts the Issue back in
  // progress. Each Assignment's start counts once, so a stall the watchdog flagged on it is not undone.
  if (!r && a.state === 'running') {
    const first = (
      await c.query('INSERT INTO project_report_marks VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [
        i.id,
        i.generation,
        JSON.stringify([a.id, 'started'])
      ])
    ).rowCount
    if (i.state === 'assigned' || i.state === 'awaiting' || (first && (i.state === 'blocked' || i.state === 'waiting'))) {
      await c.query("UPDATE project_assignment_offers SET status='running' WHERE issue_id=$1 AND generation=$2 AND mode='cloud' AND status='accepted'",[i.id,i.generation])
      await c.query("UPDATE project_assignment_offers SET status='cancelled' WHERE issue_id=$1 AND generation=$2 AND status IN ('pending','later')",[i.id,i.generation])
      await flow.record(c, i, 'running', 'started', 'project')
    }
  }
  if (!r || typeof r.at !== 'string' || typeof r.state !== 'string') return
  const key = reportKey(a.id, r)
  const mark = await c.query('INSERT INTO project_report_marks VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [
    i.id,
    i.generation,
    key
  ])
  if (!mark.rowCount && !(retired && r.state === 'ready')) return
  if (r.state === 'dropped' || r.state === 'failed') {
    await flow.unassign(c, i, 'project', String(r.summary || r.state))
    return
  }
  // ADR 0008 决定 4: the ticket row's executors aggregation (split parent settlement) becomes a timeline note.
  if (Array.isArray(r.executors) && r.executors.length)
    await flow.record(c, i, i.state, 'executors', 'project', {
      executors: r.executors.filter((e: any) => e && typeof e === 'object').slice(0, 20)
    })
  // A code Issue's delivery is its PR head, never the report. What the bot says it changed (also how it answered the
  // review bot's findings) goes on the Issue's timeline whatever the state, the head may already be in review.
  if (i.kind === 'code' && r.state === 'ready' && r.deliverable?.kind === 'code' &&
      typeof r.summary === 'string' && r.summary.trim())
    await flow.record(c, i, i.state, 'ready_report', 'project', { text: r.summary.trim().slice(0, 16000) })
  if (i.state === 'review') return
  if (r.state !== 'ready') {
    const state: Record<string, string> = { progress: 'running', waiting: 'waiting', blocked: 'blocked' }
    if (state[r.state] && i.state !== state[r.state])
      await flow.record(c, i, state[r.state], r.state, 'project', { summary: r.summary })
    return
  }
  const d = r.deliverable
  if (d?.kind !== i.kind) {
    await flow.record(c, i, 'blocked', 'invalid_delivery', 'project', {
      reason: 'reported deliverable type did not match Issue'
    })
    return
  }
  if (i.kind === 'code') return // Only the bound PR can create the delivery.
  if (i.kind === 'answer') {
    if (
      typeof d.text !== 'string' ||
      !d.text.trim() ||
      (d.sources && (!Array.isArray(d.sources) || d.sources.some((s: any) => typeof s !== 'string')))
    ) {
      await flow.record(c, i, 'blocked', 'invalid_delivery', 'project', {
        reason: 'answer has no text or invalid sources'
      })
      return
    }
    await deliver(c, flow, i, await nextRound(c, i), key, {
      kind: 'answer',
      text: d.text,
      sources: d.sources ?? []
    })
    return
  }
  // ADR 0008 (device delivery): a report naming the proposal it just submitted is matched to it
  // directly — the proposal is already pinned to this Issue's generation and the assignee's ticket,
  // so the checkpoint's cloud-task join is not needed on this path.
  if (typeof d.revision === 'string') {
    const proposal = (
      await c.query(
        `SELECT * FROM project_revision_proposals WHERE proposal_id=$1 AND project_id=$2 AND issue_id=$3
        AND generation=$4 AND ticket_id=$5 AND org_user_id=$6 AND state='proposed'`,
        [d.revision, i.project_id, i.id, i.generation, i.ticket_id, i.assignee]
      )
    ).rows[0]
    if (!proposal) {
      await flow.record(c, i, 'blocked', 'invalid_delivery', 'project', { reason: 'named revision is not a pending proposal of this dispatch' })
      return
    }
    const paths = Array.isArray(d.paths) && d.paths.every((p: any) => typeof p === 'string') ? d.paths : proposal.entries.map((e: any) => e.path)
    // The proposal takes the delivery's round, and the reference carries the identity preview and
    // sync_promote_project_revision match on (its device: task, no cloud task row).
    const round = await nextRound(c, i)
    if (proposal.round !== round)
      await c.query('UPDATE project_revision_proposals SET round=$2 WHERE proposal_id=$1', [proposal.proposal_id, round])
    await deliver(c, flow, i, round, key, {
      kind: 'file',
      paths,
      proposal_id: proposal.proposal_id,
      task_id: proposal.task_id,
      assignment_id: proposal.assignment_id,
      run: proposal.run,
      device: true,
      note: typeof r.summary === 'string' ? r.summary : ''
    })
    return
  }
  if (!Array.isArray(d.paths) || d.paths.some((p: any) => typeof p !== 'string')) {
    await flow.record(c, i, 'blocked', 'invalid_delivery', 'project', { reason: 'file list missing' })
    return
  }
  // Record the first ready for this round. A checkpoint job joins it to a trusted cloud task,
  // whichever arrives first. A report can never select a task, revision, or round for approval.
  await reserveFileReport(c, i, a)
}

async function apply(c: Client, flow: Flow, user: string, seq: string, change: any) {
  const v = value(change)
  if (!v) return
  if (change.table === 'decision') {
    if (
      !Array.isArray(v.triggerIds) ||
      typeof v.threadKey !== 'string' ||
      !v.threadKey.startsWith('org:issue:')
    )
      return
    const i = (
      await c.query(
        `SELECT * FROM issues WHERE id=$1 AND assignee=$2 AND trigger_id=ANY($3::text[])
      AND ticket_id IS NULL AND state='pending' FOR UPDATE`,
        [v.threadKey.slice(10), user, v.triggerIds]
      )
    ).rows[0]
    if (!i) {
      // ADR 0008: the start gate's return path — an ignore Decision whose evalId is the
      // synthesized return-<ticketId> (HOST-INTERFACE §9) ends the dispatch and the Issue
      // goes back to 待分派. The ticket exists by then, so the query above does not match.
      if (v.kind === 'ignore' && typeof v.evalId === 'string' && v.evalId.startsWith('return-') && v.threadKey?.startsWith('org:issue:')) {
        const ret = (
          await c.query(
            `SELECT * FROM issues WHERE id=$1 AND assignee=$2 AND ticket_id=$3 AND trigger_id=ANY($4::text[])
            AND state IN ('awaiting','assigned','running','waiting','blocked') FOR UPDATE`,
            [v.threadKey.slice(10), user, v.evalId.slice('return-'.length), v.triggerIds]
          )
        ).rows[0]
        if (ret) await flow.unassign(c, ret, 'project', 'returned: ' + JSON.stringify(v.reason ?? ''))
      }
      return
    }
    if (v.kind === 'accept')
      await c.query('UPDATE issues SET accepted_at=coalesce(accepted_at,now()) WHERE id=$1', [i.id])
    if (['ignore', 'unavailable'].includes(v.kind) && !v.requeued?.includes(i.trigger_id))
      await flow.unassign(c, i, 'project', JSON.stringify(v.reason ?? v.kind))
    return
  }
  if (change.table !== 'thread' && change.table !== 'ticket') return
  if (change.table === 'thread') {
    if (typeof v.key !== 'string' || !v.key.startsWith('org:issue:') || !Array.isArray(v.subscriptions))
      return
    const i = (
      await c.query(
        `SELECT * FROM issues WHERE id=$1 AND assignee=$2 AND trigger_id IS NOT NULL
      AND state NOT IN ('completed','closed') FOR UPDATE`,
        [v.key.slice(10), user]
      )
    ).rows[0]
    if (!i) return
    for (const id of v.subscriptions) {
      if (typeof id !== 'string') continue
      const t = await latest(c, user, 'ticket', id, seq)
      if (t?.origin?.triggerId === i.trigger_id) {
        await applyTicket(c, flow, i, t)
        break
      }
    }
  } else {
    const trigger = v.origin?.triggerId
    if (typeof trigger !== 'string') return
    const i = (
      await c.query(
        `SELECT * FROM issues WHERE trigger_id=$1 AND assignee=$2 AND state NOT IN ('completed','closed') FOR UPDATE`,
        [trigger, user]
      )
    ).rows[0]
    if (!i) return
    if (
      !i.ticket_id &&
      !(await latest(c, user, 'thread', 'org:issue:' + i.id, seq))?.subscriptions?.includes(v.id)
    )
      return
    await applyTicket(c, flow, i, v)
  }
}

// Hold the writer's head lock for a bounded range. Unrelated bot history may fill
// the range, but only changes used by the Issue projection consume its apply budget.
const sourceWindow = 8192
const applyLimit = 500

async function projectPage(db: Db, flow: Flow, user: string) {
  return tx(db, async (c) => {
    if (!(await c.query('SELECT pg_try_advisory_xact_lock(727501,hashtext($1)) AS ok', [user])).rows[0].ok)
      return
    const head = (
      await c.query(
        `SELECT h.last_seq, coalesce(p.last_seq,0) AS since,
           least(h.last_seq,coalesce(p.last_seq,0)::numeric+$2::integer)::bigint AS through
         FROM bot_change_heads h LEFT JOIN project_bot_cursor p USING (org_user_id)
         WHERE h.org_user_id=$1 AND h.last_seq>coalesce(p.last_seq,0) FOR SHARE OF h`,
        [user, sourceWindow]
      )
    ).rows[0]
    if (!head) return
    const { rows } = await c.query(
      `SELECT seq,change FROM bot_changes WHERE org_user_id=$1 AND seq>$2 AND seq<=$3
       AND change->>'table'=ANY($5::text[]) ORDER BY seq LIMIT $4`,
      [user, head.since, head.through, applyLimit, projectChangeTables]
    )
    for (const { seq, change } of rows) await apply(c, flow, user, seq, change)
    // A full page might have more relevant records behind it. Only a short
    // page proves that the whole source range was consumed.
    const next = rows.length === applyLimit ? rows.at(-1).seq : head.through
    await c.query(
      `INSERT INTO project_bot_cursor VALUES($1,$2) ON CONFLICT(org_user_id)
    DO UPDATE SET last_seq=excluded.last_seq`,
      [user, next]
    )
    return next !== head.last_seq
  })
}

export async function projectChanges(db: Db, flow: Flow, checkAlerts = true) {
  let pending = (
    await db.query(`SELECT h.org_user_id FROM bot_change_heads h LEFT JOIN project_bot_cursor c USING(org_user_id)
    WHERE h.last_seq>coalesce(c.last_seq,0) AND EXISTS (SELECT 1 FROM issues i WHERE i.assignee=h.org_user_id)`)
  ).rows
  // Give every member a turn. While this tick has spare time, continue known backlogs
  // round-robin, releasing the writer lock between pages. Idle members are never retried.
  const deadline = performance.now() + 50
  while (pending.length) {
    const more = []
    for (const member of pending) {
      if (await projectPage(db, flow, member.org_user_id)) more.push(member)
    }
    if (performance.now() >= deadline) break
    pending = more
  }
  if (!checkAlerts) return
  const alerts =
    await db.query(`SELECT id FROM issues WHERE state='pending' AND ticket_id IS NULL AND anomaly IS NULL
    AND accepted_at < now()-interval '10 minutes' LIMIT 100`)
  for (const { id } of alerts.rows)
    await tx(db, async (c) => {
      const i = (
        await c.query(
          `UPDATE issues SET anomaly='accepted_without_ticket' WHERE id=$1 AND state='pending'
      AND ticket_id IS NULL AND accepted_at < now()-interval '10 minutes' AND anomaly IS NULL RETURNING *`,
          [id]
        )
      ).rows[0]
      if (i) await flow.record(c, i, i.state, 'dispatch_timeout', 'project')
    })
  // ADR 0008 决定 2 watchdog rule: a dispatch idle in 待确认 past the stall limit (default 24 h) raises a
  // signal once and reminds the assignee. The board NEEDS entry keeps it visible in between.
  const stallHours = Math.max(1, Number(process.env.CLOISTER_AWAITING_STALL_H ?? 24) || 24)
  const stalled = await db.query(
    `SELECT id FROM issues WHERE state='awaiting' AND anomaly IS NULL
    AND updated_at < now() - make_interval(hours => $1) LIMIT 100`,
    [stallHours]
  )
  for (const { id } of stalled.rows)
    await tx(db, async (c) => {
      const i = (
        await c.query(
          `UPDATE issues SET anomaly='awaiting_stall' WHERE id=$1 AND state='awaiting' AND anomaly IS NULL
      AND updated_at < now() - make_interval(hours => $2) RETURNING *`,
          [id, stallHours]
        )
      ).rows[0]
      if (!i) return
      await flow.record(c, i, i.state, 'awaiting_stall', 'project', { hours: stallHours })
      await flow.command(c, i, 'issue.notify', 'project', {
        text: `派单「${i.title}」已在待确认停留超过 ${stallHours} 小时，请在看板或确认卡上选择开工或退回。`
      })
    })
}
