import { createHash, randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { EventHub } from '@precinct/cloister-access/events'
import { audit } from '@precinct/cloister-access/audit'
import { Problem } from './access.ts'

export interface Issue {
  id: string
  project_id: string
  creator: string
  assignee: string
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
    await c.query('INSERT INTO project_outbox(issue_id,payload) VALUES ($1,$2)', [i.id, payload])
    return event_id
  }
  async offer(c: Client, i: Issue) {
    await c.query('INSERT INTO project_assignment_offers(issue_id,generation,assignee) VALUES ($1,$2,$3)',
      [i.id, i.generation, i.assignee])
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
  async unassign(c: Client, i: Issue, actor: string, reason: string) {
    await this.stop(c, i, actor, reason)
    await c.query("UPDATE deliveries SET state='closed' WHERE issue_id=$1 AND state IN ('approved','open')", [
      i.id
    ])
    await c.query(
      `UPDATE issues SET generation=generation+1,ticket_id=NULL,trigger_id=NULL,accepted_at=NULL,anomaly=NULL WHERE id=$1`,
      [i.id]
    )
    i.generation++
    i.ticket_id = null
    i.trigger_id = null
    await this.record(c, i, 'pending', 'unassigned', actor, { reason })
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
    event = 'changes_requested'
  ) {
    await this.record(c, i, 'running', event, actor, { text })
    if (!i.trigger_id) {
      await this.unassign(c, i, actor, 'new review round')
      await this.offer(c, i)
      return
    }
    await this.command(c, i, 'issue.review', actor, { text, human })
    await this.notice(c, i, i.assignee, '需要修改')
  }
}
