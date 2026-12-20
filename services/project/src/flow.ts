import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { EventHub } from '@precinct/cloister-access/events'
import { latestBotRecord } from '@precinct/cloister-access/bot-record'
import { audit } from '@precinct/cloister-access/audit'
import { Problem } from './access.ts'

export interface Issue {
  id: string
  project_id: string
  creator: string
  assignee: string | null
  parent?: string | null
  proposed_by?: string | null
  title: string
  body: string
  kind: 'file' | 'code' | 'answer'
  repo: string | null
  review: boolean
  state: string
  generation: number
  ticket_id: string | null
  trigger_id: string | null
}
export type Client = pg.PoolClient

export async function lockIssue(c: Client, project: string, id: string): Promise<Issue> {
  const row = (await c.query('SELECT * FROM issues WHERE id=$1 AND project_id=$2 FOR UPDATE', [id, project]))
    .rows[0]
  if (!row) throw new Problem(404, 'issue not found')
  return row as Issue
}

export class Flow {
  events: EventHub
  constructor(events: EventHub) {
    this.events = events
  }
  async changed(c: Client, project: string) {
    const devices = await c.query(
      `SELECT d.device_id FROM project_members m JOIN devices d ON d.org_user_id=m.user_id
      WHERE m.project_id=$1 AND d.state='approved' ORDER BY d.device_id`,
      [project]
    )
    for (const { device_id } of devices.rows)
      await this.events.publish(device_id, { type: 'project.changed', project_id: project }, c)
  }
  async record(
    c: Client,
    i: Issue,
    state: string,
    event: string,
    actor: string,
    detail: Record<string, unknown> = {}
  ) {
    i.state = state
    await c.query('UPDATE issues SET state=$2,updated_at=now() WHERE id=$1', [i.id, state])
    await c.query(
      `INSERT INTO issue_events(issue_id,generation,event,actor,state,detail)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [i.id, i.generation, event, actor, state, detail]
    )
    await audit(c, {
      origin: 'project',
      actor,
      action: 'project.' + event,
      resource: 'issue:' + i.id,
      on_behalf_of: i.creator
    })
    await this.changed(c, i.project_id)
  }
  async command(c: Client, i: Issue, kind: string, actor: string, fields: Record<string, unknown> = {}) {
    if (kind === 'issue.assigned') {
      const feedback = (await c.query(
        `SELECT detail->>'text' AS text,detail->>'previous_ticket' AS ticket FROM issue_events WHERE issue_id=$1 AND generation=$2 AND event='plan_revision'`,
        [i.id, i.generation]
      )).rows[0]
      if (feedback && i.assignee) {
        const prior = feedback.ticket && await latestBotRecord(c, i.assignee, 'ticket', feedback.ticket)
        const raw = prior?.row?.value
        let plan
        try { plan = (typeof raw === 'string' ? JSON.parse(raw) : raw)?.startPlan } catch { /* optional context */ }
        fields.text = String(fields.text) + (typeof plan === 'string' ? '\n\n上版方案：' + plan.slice(0, 16000) : '') +
          '\n\n成员要求重新拟定方案：' + feedback.text
      }
    }
    const event_id = randomUUID()
    const payload = {
      kind,
      actor,
      event_id,
      org_user_id: i.assignee,
      project_id: i.project_id,
      issue_id: i.id,
      generation: i.generation,
      expected_ticket_id: i.ticket_id,
      ...(i.trigger_id ? { expected_trigger_id: i.trigger_id } : {}),
      ...fields
    }
    // PostgreSQL delivers the wake-up on commit, so workers never see a rolled-back command.
    await c.query(`WITH queued AS (INSERT INTO project_outbox(issue_id,payload) VALUES ($1,$2) RETURNING seq)
      SELECT pg_notify('cloister_project_outbox', '') FROM queued`, [i.id, payload])
    return event_id
  }
  async offer(c: Client, i: Issue) {
    if (!i.assignee) return
    // ADR 0008 决定 6: a member whose approved device runs a bot instance that connected within the
    // last 14 days is dispatched straight to that device (issue.assigned Trigger; the start decision is
    // the panel's 开工/退回). If the member also registered an external agent-inbox receiver, create an
    // inbox offer in parallel so either end can start and cancel the other.
    const device = (
      await c.query(
        `SELECT bi.instance_id FROM bot_instances bi JOIN devices d ON d.device_id=bi.device_id
        WHERE bi.org_user_id=$1 AND bi.kind='device' AND d.state='approved'
        AND bi.last_seen>now()-interval '14 days' ORDER BY bi.last_seen DESC LIMIT 1`,
        [i.assignee]
      )
    ).rows[0]
    const hasReceiver = !!(
      await c.query('SELECT 1 FROM project_dispatch_receivers WHERE owner_id=$1 AND revoked_at IS NULL LIMIT 1', [i.assignee])
    ).rowCount
    if (device && !i.trigger_id && i.state === 'pending') {
      await this.dispatchDevice(c, i)
      if (!hasReceiver) return
    }
    await c.query('INSERT INTO project_assignment_offers(issue_id,generation,assignee) VALUES ($1,$2,$3)',
      [i.id, i.generation, i.assignee])
  }
  // The device twin of dispatchCloud: no browser consent — confirmation is 决定 2's 待确认 on the panel.
  async dispatchDevice(c: Client, i: Issue) {
    await c.query(
      `INSERT INTO project_bot_cursor(org_user_id,last_seq)
      SELECT org_user_id,last_seq FROM bot_change_heads WHERE org_user_id=$1
      ON CONFLICT (org_user_id) DO NOTHING`,
      [i.assignee]
    )
    const trigger = await this.command(c, i, 'issue.assigned', 'project', {
      title: i.title,
      text: i.body || i.title,
      workspace_id: i.project_id,
      deliverable: i.kind,
      review: i.kind !== 'answer' || i.review,
      primary: 'device',
      ...(i.repo ? { repo: i.repo } : {})
    })
    i.trigger_id = 'trg_project_' + createHash('sha256').update(trigger).digest('hex').slice(0, 32)
    await c.query('UPDATE issues SET trigger_id=$2,accepted_at=NULL,anomaly=NULL WHERE id=$1', [
      i.id,
      i.trigger_id
    ])
    await this.record(c, i, i.state, 'dispatch_device', 'project', {})
  }
  async dispatchCloud(c: Client, i: Issue, actor: string) {
    const consent = await c.query(`SELECT 1 FROM project_assignment_offers WHERE issue_id=$1 AND generation=$2
      AND assignee=$3 AND mode='cloud' AND status='accepted' FOR UPDATE`, [i.id, i.generation, i.assignee])
    if (!consent.rowCount || i.trigger_id || i.state !== 'pending') throw new Problem(409, 'cloud dispatch not confirmed')
    // A member's first project can start years into their bot history. No earlier
    // change could contain a subscription to the Trigger we're about to create.
    await c.query(
      `INSERT INTO project_bot_cursor(org_user_id,last_seq)
      SELECT org_user_id,last_seq FROM bot_change_heads WHERE org_user_id=$1
      ON CONFLICT (org_user_id) DO NOTHING`,
      [i.assignee]
    )
    const trigger = await this.command(c, i, 'issue.assigned', actor, {
      title: i.title,
      text: i.body || i.title,
      workspace_id: i.project_id,
      deliverable: i.kind,
      review: i.kind !== 'answer' || i.review,
      ...(i.repo ? { repo: i.repo } : {})
    })
    i.trigger_id = 'trg_project_' + createHash('sha256').update(trigger).digest('hex').slice(0, 32)
    await c.query('UPDATE issues SET trigger_id=$2,accepted_at=NULL,anomaly=NULL WHERE id=$1', [
      i.id,
      i.trigger_id
    ])
  }
  async stop(c: Client, i: Issue, actor: string, reason: string) {
    await c.query(`UPDATE project_assignment_offers SET status='cancelled' WHERE issue_id=$1 AND generation=$2
      AND status NOT IN ('completed','failed','cancelled')`, [i.id, i.generation])
    if (i.trigger_id) await this.command(c, i, 'thread.stop', actor, { reason })
  }
  async unassign(c: Client, i: Issue, actor: string, reason: string, keepAssignee = false) {
    await this.stop(c, i, actor, reason)
    await c.query("UPDATE deliveries SET state='closed' WHERE issue_id=$1 AND state IN ('approved','open')", [
      i.id
    ])
    await c.query(
      `UPDATE issues SET state='pending',assignee=$2,generation=generation+1,ticket_id=NULL,trigger_id=NULL,accepted_at=NULL,anomaly=NULL WHERE id=$1`,
      [i.id, keepAssignee ? i.assignee : null]
    )
    if (!keepAssignee) i.assignee = null
    i.generation++
    i.ticket_id = null
    i.trigger_id = null
    i.state = 'pending'
    if (!keepAssignee) await this.record(c, i, 'pending', 'unassigned', actor, { reason })
  }
  async finish(
    c: Client,
    i: Issue,
    outcome: 'merged' | 'closed',
    actor: string,
    detail: Record<string, unknown>
  ) {
    await c.query(`UPDATE project_assignment_offers SET status=$3 WHERE issue_id=$1 AND generation=$2
      AND status NOT IN ('completed','failed','cancelled')`, [i.id,i.generation,outcome==='merged'?'completed':'cancelled'])
    if (i.trigger_id) {
      await this.command(c, i, 'thread.closed', actor, { outcome })
    }
    if (i.kind === 'file')
      await c.query('SELECT sync_discard_project_proposals($1,$1,$2)', [i.project_id, i.id])
    await this.record(c, i, outcome === 'merged' ? 'completed' : 'closed', outcome, actor, detail)
    await this.notice(c, i, i.creator, outcome === 'merged' ? '已完成' : '已关闭')
    // ADR 0013 第 8 节: the org bot hears of every completed Issue, however it was delivered (cloud, device or external
    // receiver), with its sessions' summaries, and may draft knowledge from them.
    if (outcome === 'merged') await this.command(c, i, 'issue.completed', 'project', { title: i.title })
    // ADR 0008 决定 3: downstream Issues blocked on this one unblock once every blocker is done.
    if (outcome === 'merged') {
      const dependents = (
        await c.query(`SELECT * FROM issues WHERE state='blocked' AND blocked_by \? $1 FOR UPDATE`, [i.id])
      ).rows
      for (const d of dependents) {
        const blockers = Array.isArray(d.blocked_by) ? d.blocked_by : []
        const open = (
          await c.query(`SELECT id FROM issues WHERE id=ANY($1::text[]) AND state NOT IN ('completed')`, [blockers])
        ).rows.map((r: { id: string }) => r.id)
        if (open.length) {
          await c.query('UPDATE issues SET blocked_reason=$2 WHERE id=$1', [d.id, '等待 ' + open.join('、')])
          continue
        }
        await c.query('UPDATE issues SET blocked_reason=NULL WHERE id=$1', [d.id])
        await this.record(c, d, 'pending', 'unblocked', 'project', { by: i.id })
        await this.offer(c, d)
      }
    }
  }
  async notice(c: Client, i: Issue, recipient: string, status: string) {
    await this.command(c, i, 'issue.notify', 'project', {
      org_user_id: recipient,
      text: i.title + '：' + status
    })
  }
  async rework(
    c: Client,
    i: Issue,
    actor: string,
    text: string,
    human: boolean,
    event = 'changes_requested',
    detail: Record<string, unknown> = { text }
  ) {
    await this.record(c, i, 'running', event, actor, detail)
    if (!i.trigger_id) {
      await this.unassign(c, i, actor, 'new review round', true)
      await this.offer(c, i)
      return
    }
    await this.command(c, i, 'issue.review', actor, { text, human })
    if (i.assignee) await this.notice(c, i, i.assignee, '需要修改')
  }
}
