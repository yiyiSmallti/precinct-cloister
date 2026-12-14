import { createHash } from 'node:crypto'
import type { Client } from './flow.ts'
import type { PreviewConfig } from './config.ts'

export type DeliveryPreviewState = 'ready' | 'revoked'

export function buildPrPreviewTarget(pr: number, sha: string, round: number, deliveryId = '') {
  const shortSha = sha.toLowerCase().replace(/[^a-f0-9]/g, '').slice(0, 8)
  const scope = deliveryId ? createHash('sha256').update(deliveryId).digest('hex').slice(0, 8) : ''
  return scope ? `pr-${pr}-r${round}-${scope}-${shortSha}` : `pr-${pr}-r${round}-${shortSha}`
}

export function buildSessionPreviewTarget(taskId: string) {
  return `session-${taskId}`
}

export function buildPreviewUrl(preview: PreviewConfig | undefined, targetId: string, appPath?: string) {
  if (!preview) return null
  const path = appPath ?? preview.defaultAppPath ?? '/'
  if (preview.mode === 'subdomain') {
    // Route through the main origin handoff so host-only cloister_board cookies can mint a scoped subdomain ticket.
    const handoff = new URL('/__preview/handoff', preview.publicOrigin)
    handoff.searchParams.set('target', targetId)
    if (path && path !== '/') handoff.searchParams.set('next', path)
    return handoff.href
  }
  const enter = new URL(preview.enterPath, preview.publicOrigin)
  enter.searchParams.set('target', targetId)
  if (path && path !== '/') enter.searchParams.set('next', path)
  return enter.href
}

async function enqueuePreviewEvent(c: Client, issueId: string, payload: Record<string, unknown>) {
  await c.query('INSERT INTO project_outbox(issue_id, payload) VALUES ($1, $2::jsonb)', [
    issueId,
    JSON.stringify(payload)
  ])
}

/**
 * Reconciles the pre-merge preview gate for a code delivery.
 *
 * A PR delivery is eligible for preview ONLY when:
 *   1. kind === 'code'
 *   2. ci === 'success'
 *   3. still awaiting review or approved (merge policy is independent)
 *   4. its parent Issue is still open (not closed / completed)
 *
 * Any transition out of this state (new commit SHA, CI failure, review rejection,
 * merge, or close) revokes the preview and enqueues a revoke notification.
 */
export async function reconcileDeliveryPreview(
  c: Client,
  issue: { id: string; project_id: string; state: string },
  delivery: { id: string; round: number; kind: string; state: string; ci: string | null; reference: Record<string, any> },
  preview?: PreviewConfig
) {
  if (delivery.kind !== 'code') return
  const ref = delivery.reference ?? {}
  const repo = typeof ref.repo === 'string' ? ref.repo : ''
  const pr = Number(ref.pr)
  const sha = typeof ref.sha === 'string' ? ref.sha : ''
  if (!repo || !Number.isInteger(pr) || pr <= 0 || !sha) return

  const eligible =
    delivery.ci === 'success' &&
    ['open', 'approved'].includes(delivery.state) &&
    !['closed', 'completed'].includes(issue.state)

  if (eligible) {
    // Revoke any superseded ready previews for the same issue first.
    const superseded = (
      await c.query(
        `UPDATE delivery_previews
            SET state='revoked', updated_at=now(), revoked_at=now()
          WHERE project_id=$1 AND issue_id=$2 AND delivery_id<>$3 AND state='ready'
          RETURNING delivery_id, target_id, repo, pr, sha`,
        [issue.project_id, issue.id, delivery.id]
      )
    ).rows
    for (const old of superseded) {
      await enqueuePreviewEvent(c, issue.id, {
        kind: 'preview.revoke',
        project_id: issue.project_id,
        issue_id: issue.id,
        delivery_id: old.delivery_id,
        target_id: old.target_id,
        repo: old.repo,
        pr: old.pr,
        sha: old.sha,
        reason: 'superseded'
      })
    }

    const targetId = buildPrPreviewTarget(pr, sha, delivery.round, delivery.id)
    const previewUrl = buildPreviewUrl(preview, targetId)
    const existing = (
      await c.query('SELECT state FROM delivery_previews WHERE delivery_id=$1', [delivery.id])
    ).rows[0]

    await c.query(
      `INSERT INTO delivery_previews(delivery_id, project_id, issue_id, repo, pr, sha, target_id, state, preview_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'ready',$8)
       ON CONFLICT (delivery_id) DO UPDATE
         SET state='ready', preview_url=COALESCE(EXCLUDED.preview_url, delivery_previews.preview_url),
             updated_at=now(), revoked_at=NULL`,
      [delivery.id, issue.project_id, issue.id, repo, pr, sha, targetId, previewUrl]
    )

    if (!existing || existing.state !== 'ready') {
      await enqueuePreviewEvent(c, issue.id, {
        kind: 'preview.open',
        project_id: issue.project_id,
        issue_id: issue.id,
        delivery_id: delivery.id,
        target_id: targetId,
        repo,
        branch: typeof ref.branch === 'string' ? ref.branch : '',
        pr,
        sha,
        preview_url: previewUrl
      })
    }
    return
  }

  // Not eligible: revoke this delivery's preview (and on merged/closed, any remaining ready previews on this issue).
  const revokeAll = ['merged', 'closed'].includes(delivery.state) || ['closed', 'completed'].includes(issue.state)
  const revoked = (
    await c.query(
      revokeAll
        ? `UPDATE delivery_previews
              SET state='revoked', updated_at=now(), revoked_at=now()
            WHERE project_id=$1 AND issue_id=$2 AND state='ready'
            RETURNING delivery_id, target_id, repo, pr, sha`
        : `UPDATE delivery_previews
              SET state='revoked', updated_at=now(), revoked_at=now()
            WHERE delivery_id=$1 AND state='ready'
            RETURNING delivery_id, target_id, repo, pr, sha`,
      revokeAll ? [issue.project_id, issue.id] : [delivery.id]
    )
  ).rows

  for (const row of revoked) {
    await enqueuePreviewEvent(c, issue.id, {
      kind: 'preview.revoke',
      project_id: issue.project_id,
      issue_id: issue.id,
      delivery_id: row.delivery_id,
      target_id: row.target_id,
      repo: row.repo,
      pr: row.pr,
      sha: row.sha,
      reason: delivery.state
    })
  }
}

export async function revokeIssuePreviews(c: Client, projectId: string, issueId: string, reason = 'closed') {
  const revoked = (
    await c.query(
      `UPDATE delivery_previews
          SET state='revoked', updated_at=now(), revoked_at=now()
        WHERE project_id=$1 AND issue_id=$2 AND state='ready'
        RETURNING delivery_id, target_id, repo, pr, sha`,
      [projectId, issueId]
    )
  ).rows
  for (const row of revoked) {
    await enqueuePreviewEvent(c, issueId, {
      kind: 'preview.revoke',
      project_id: projectId,
      issue_id: issueId,
      delivery_id: row.delivery_id,
      target_id: row.target_id,
      repo: row.repo,
      pr: row.pr,
      sha: row.sha,
      reason
    })
  }
}
