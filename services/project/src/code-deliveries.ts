import { type Client, Flow, lockIssue } from './flow.ts'
import { deliver, nextRound } from './deliveries.ts'
import type { GiteaEvent } from './gitea-events.ts'
import type { PreviewConfig } from './config.ts'
import { reconcileDeliveryPreview } from './previews.ts'

// Gitea owns the PR head and its approval/CI state. The worker's ready report alone
// cannot advance a code Issue or resurrect a rejected/merged head.
export async function applyGiteaEvent(
  c: Client,
  flow: Flow,
  e: GiteaEvent,
  forgeUrl = process.env.GITEA_PUBLIC_URL || process.env.GITEA_URL,
  preview?: PreviewConfig
) {
  const i = await lockIssue(c, e.project_id, e.issue_id)
  if (
    i.kind !== 'code' ||
    i.generation !== e.generation ||
    i.ticket_id !== e.ticket_id ||
    i.repo !== e.repo ||
    ['closed', 'completed'].includes(i.state)
  )
    return
  const ref = {
    repo: e.repo,
    branch: e.branch,
    pr: e.pr,
    sha: e.sha,
    kind: 'code',
    ...(forgeUrl
      ? { url: forgeUrl.replace(/\/$/, '') + '/' + e.repo + '/pulls/' + e.pr }
      : {})
  }
  let d = (
    await c.query(
      'SELECT * FROM deliveries WHERE issue_id=$1 AND generation=$2 ORDER BY round DESC LIMIT 1',
      [i.id, i.generation]
    )
  ).rows[0]
  if (!d || ((e.type === 'opened' || e.type === 'sync') && d.reference.sha !== e.sha)) {
    if (d) {
      const superseded = (
        await c.query(
          "UPDATE deliveries SET state='changes_requested' WHERE id=$1 AND state IN ('approved','open') RETURNING *",
          [d.id]
        )
      ).rows[0]
      if (superseded) await reconcileDeliveryPreview(c, i, superseded, preview)
    }
    await deliver(c, flow, i, await nextRound(c, i), e.id, ref)
    d = (
      await c.query(
        'SELECT * FROM deliveries WHERE issue_id=$1 AND generation=$2 ORDER BY round DESC LIMIT 1',
        [i.id, i.generation]
      )
    ).rows[0]
  }
  if (!d || d.reference.pr !== e.pr || d.reference.sha !== e.sha) return
  const detail = { delivery_id: d.id, pr: e.pr, sha: e.sha }
  switch (e.type) {
    case 'ci':
      await c.query('UPDATE deliveries SET ci=$2 WHERE id=$1', [d.id, e.ci])
      if (e.ci === 'failure') {
        await c.query("UPDATE deliveries SET state='changes_requested' WHERE id=$1", [d.id])
        await flow.rework(c, i, 'project', e.body || 'Gitea CI 检查失败，请修复后推送。', false, 'ci_failed')
      } else await flow.record(c, i, i.state, 'ci', e.actor, { ...detail, ci: e.ci })
      break
    case 'rejected':
      await c.query("UPDATE deliveries SET state='changes_requested' WHERE id=$1", [d.id])
      await flow.rework(c, i, e.actor, e.body || 'Gitea 评审要求修改。', true)
      break
    case 'comment':
      await flow.record(c, i, i.state, 'comment', e.actor, { ...detail, text: e.body })
      await flow.command(c, i, 'issue.comment', e.actor, { text: e.body || 'Gitea PR 评论' })
      break
    case 'approved':
      if (d.ci !== 'failure') await c.query("UPDATE deliveries SET state='approved' WHERE id=$1", [d.id])
      await flow.record(c, i, d.ci === 'failure' ? i.state : 'review', 'approved', e.actor, detail)
      break
    case 'review_ready':
      await c.query('UPDATE deliveries SET state=$2 WHERE id=$1', [d.id, e.reviewState])
      await flow.record(c, i, 'review', 'review_ready', e.actor, { ...detail, review_state: e.reviewState })
      break
    case 'merged':
    case 'closed':
      await c.query('UPDATE deliveries SET state=$2 WHERE id=$1', [d.id, e.type])
      await flow.finish(c, i, e.type, e.actor, detail)
      break
  }
  const latestDelivery = (await c.query('SELECT * FROM deliveries WHERE id=$1', [d.id])).rows[0]
  const latestIssue = (await c.query('SELECT id,project_id,state FROM issues WHERE id=$1', [i.id])).rows[0]
  if (latestDelivery && latestIssue) await reconcileDeliveryPreview(c, latestIssue, latestDelivery, preview)
}
