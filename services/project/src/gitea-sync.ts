import { matchesGlob } from 'node:path'
import type pg from 'pg'
import { tx } from '@precinct/cloister-access/db'
import { digest, GiteaClient, json, protection } from './gitea-client.ts'
import type { GiteaCallback, GiteaEvent } from './gitea-events.ts'
import { Problem } from './access.ts'

export const marker = (row: any) =>
  '<!-- cloister:' + digest(JSON.stringify([row.issue_id, row.generation, row.ticket_id])) + ' -->'
export function ours(pr: any, row: any, client: GiteaClient) {
  return (
    pr.head?.ref === row.branch &&
    pr.base?.ref === 'main' &&
    String(pr.base.repo?.id) === String(row.upstream_id) &&
    String(pr.head.repo?.id) === String(row.upstream_id) &&
    pr.user?.login?.toLowerCase() === client.config.bot.toLowerCase() &&
    pr.body?.includes(marker(row))
  )
}
// The caller holds the Issue lock, so reassignment cannot race remote closure.
export async function retirePrevious(
  q: pg.PoolClient,
  client: GiteaClient,
  callback: GiteaCallback,
  issue: { id: string; generation: number }
) {
  const previous = await q.query(
    'SELECT generation FROM gitea_pulls WHERE issue_id=$1 AND generation<$2 AND terminal IS NULL ORDER BY generation',
    [issue.id, issue.generation]
  )
  for (const old of previous.rows) await snapshot(q, client, callback, issue.id, old.generation)
}
export async function snapshot(
  q: pg.PoolClient,
  client: GiteaClient,
  callback: GiteaCallback,
  issue: string,
  generation: number
) {
  // Use the same Issue -> PR lock order as worker pushes and PR creation.
  await q.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue])
  const row = (
    await q.query(
      `SELECT p.*,r.upstream_id,i.assignee,i.creator,i.title,i.generation AS current_generation,i.ticket_id AS current_ticket,i.state AS issue_state,j.auto_merge
    FROM gitea_pulls p JOIN project_repos r USING(project_id,repo) JOIN issues i ON i.id=p.issue_id
    JOIN projects j ON j.id=p.project_id WHERE p.issue_id=$1 AND p.generation=$2 AND p.terminal IS NULL FOR UPDATE OF p`,
      [issue, generation]
    )
  ).rows[0]
  if (!row) return
  const superseded = row.generation !== row.current_generation || row.ticket_id !== row.current_ticket
  if (!superseded && row.issue_state === 'completed') return
  const base = '/repos/' + row.repo,
    pullPath = base + '/pulls/'
  let pr
  if (row.pr) pr = await client.request(pullPath + row.pr)
  else pr = (await client.pages(base + '/pulls?state=all&sort=recentupdate')).find((x) => ours(x, row, client))
  if (pr && !ours(pr, row, client)) throw new Problem(409, 'Gitea PR assignment identity changed')
  if (row.issue_state === 'closed') {
    // Closing a PR and cancelling Gitea's queued auto-merge are separate operations.
    // Retry both after a partial failure, including when the PR is already closed.
    if (pr) {
      const path = pullPath + pr.number
      const cancelled = await client.response(path + '/merge', { method: 'DELETE' })
      if (cancelled.status !== 204 && cancelled.status !== 404)
        throw new Problem(502, 'Gitea auto-merge cancellation returned ' + cancelled.status)
      if (pr.state !== 'closed') pr = await client.request(path, json('PATCH', { state: 'closed' }))
      if (pr.state !== 'closed' || !ours(pr, row, client)) throw new Problem(502, 'Gitea PR closure unconfirmed')
    }
    await q.query(
      `UPDATE gitea_pulls SET terminal=$3,pr=$4,approval_key=NULL
      WHERE issue_id=$1 AND generation=$2`,
      [issue, generation, pr?.merged ? 'withdrawn_merged' : 'withdrawn', pr?.number ?? null]
    )
    // A queue may have finished on the remote side before it could be cancelled.
    // Preserve the local withdrawal and surface the observed merge on the board.
    await q.query(
      `UPDATE issues SET anomaly=CASE
      WHEN EXISTS(SELECT FROM gitea_pulls WHERE issue_id=$1 AND terminal IS NULL) THEN 'gitea_retirement_pending'
      WHEN EXISTS(SELECT FROM gitea_pulls WHERE issue_id=$1 AND terminal='withdrawn_merged') THEN 'gitea_withdrawn_pr_merged'
      WHEN anomaly='gitea_retirement_pending' THEN NULL ELSE anomaly END WHERE id=$1`,
      [issue]
    )
    return
  }
  if (superseded) {
    if (pr?.state === 'open') await client.request(pullPath + pr.number, json('PATCH', { state: 'closed' }))
    // A legacy in-flight generation may have inherited the same branch on upgrade.
    // Keep the ref in that case. The old PR identity is still retired permanently.
    await q.query(
      `UPDATE gitea_pulls p SET terminal='superseded',pr=$3,sha=$4,
      cleanup_pending=($4::text IS NOT NULL AND NOT EXISTS (
        SELECT FROM gitea_pulls newer WHERE newer.issue_id=p.issue_id AND newer.generation>p.generation
        AND newer.branch=p.branch AND newer.project_id=p.project_id AND newer.repo=p.repo))
      WHERE issue_id=$1 AND generation=$2`,
      [issue, generation, pr?.number ?? null, pr?.head?.sha ?? null]
    )
    return
  }
  if (!pr) return
  const sha = pr.head.sha
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Problem(502, 'invalid upstream PR head')
  const moved = row.sha !== sha
  const epoch = row.head_epoch + (moved ? 1 : 0)
  const head = {
    project_id: row.project_id,
    issue_id: issue,
    generation,
    ticket_id: row.ticket_id,
    repo: row.repo,
    branch: row.branch,
    pr: pr.number,
    url: client.config.url + '/' + row.repo + '/pulls/' + pr.number,
    sha
  }
  const emit = async (
    type: Exclude<GiteaEvent['type'], 'review_ready'>,
    key: string,
    extra: Partial<Pick<GiteaEvent, 'actor' | 'body' | 'ci'>> = {}
  ) => {
    // Comments are PR-wide. CI, reviews and transitions belong to this visit
    // to a head; the same upstream IDs may be valid again after a force push.
    const identity = [issue, generation, pr.number, type, key]
    if (type !== 'comment' && epoch > 0) identity.push(epoch)
    const id = 'gitea:' + digest(JSON.stringify(identity))
    if (!(await q.query('INSERT INTO gitea_effects(id) VALUES ($1) ON CONFLICT DO NOTHING', [id])).rowCount)
      return
    await callback(q, { ...head, id, type, actor: 'project', ...extra })
  }
  if (moved) {
    await emit(row.sha ? 'sync' : 'opened', sha)
    await q.query(
      'UPDATE gitea_pulls SET pr=$3,sha=$4,head_epoch=$5,ci=NULL,approval_key=NULL WHERE issue_id=$1 AND generation=$2',
      [issue, generation, pr.number, sha, epoch]
    )
    row.ci = null
    row.approval_key = null
  }
  const members = (
    await q.query(
      'SELECT user_id FROM project_members JOIN users ON org_user_id=user_id WHERE project_id=$1 AND left_at IS NULL',
      [row.project_id]
    )
  ).rows
  const actor = (login: string) =>
    members.find((m) => client.login(m.user_id).toLowerCase() === login?.toLowerCase())?.user_id
  const reviews = await client.pages(pullPath + pr.number + '/reviews')
  for (const comment of await client.pages(base + '/issues/' + pr.number + '/comments')) {
    if (comment.body && actor(comment.user?.login))
      await emit('comment', String(comment.id), { body: comment.body, actor: actor(comment.user.login) })
  }
  for (const review of reviews) {
    if (!actor(review.user?.login)) continue
    if (review.state === 'COMMENT' && review.body)
      await emit('comment', 'review:' + review.id, { body: review.body, actor: actor(review.user.login) })
    if (review.comments_count > 0) {
      for (const c of await client.pages(pullPath + pr.number + '/reviews/' + review.id + '/comments'))
        await emit('comment', 'line:' + c.id, { body: c.body, actor: actor(review.user.login) })
    }
  }
  // Closed PRs are authoritative even when Git has already removed the head branch.
  if (pr.state === 'closed') {
    const state = pr.merged ? 'merged' : 'closed'
    await emit(state, String(pr.number), { actor: actor(pr.merged_by?.login) ?? 'project' })
    await q.query('UPDATE gitea_pulls SET terminal=$3,cleanup_pending=$4 WHERE issue_id=$1 AND generation=$2', [
      issue,
      generation,
      state,
      !!pr.merged
    ])
    return
  }
  const contexts = await protection(client, row.repo)
  const statuses = await client.pages(base + '/commits/' + sha + '/statuses')
  const latest = new Map<string, any>()
  for (const s of statuses.sort((a, b) => b.id - a.id)) if (!latest.has(s.context)) latest.set(s.context, s)
  const required = contexts.map((pattern) =>
    [...latest.values()].filter((s) => matchesGlob(s.context, pattern) || s.context === pattern)
  )
  const selected = required.flat()
  const ci = selected.some((s) => ['failure', 'error'].includes(s.status))
    ? 'failure'
    : required.every((group) => group.length && group.every((s) => s.status === 'success'))
      ? 'success'
      : 'pending'
  if (ci !== row.ci) {
    await emit('ci', sha + ':' + selected.map((s) => s.id).join(',') + ':' + ci, {
      ci,
      body: selected
        .map((s) => s.context + ': ' + s.status + (s.description ? ' — ' + s.description : ''))
        .join('\n')
    })
    await q.query('UPDATE gitea_pulls SET ci=$3 WHERE issue_id=$1 AND generation=$2', [issue, generation, ci])
  }
  const current = new Map<string, any>()
  for (const review of reviews.sort((a, b) => a.id - b.id)) {
    if (
      review.commit_id !== sha ||
      review.dismissed ||
      review.stale ||
      !actor(review.user?.login) ||
      review.user.login.toLowerCase() === client.config.bot.toLowerCase()
    )
      continue
    if (['REQUEST_CHANGES', 'REQUESTED_CHANGES', 'APPROVED'].includes(review.state))
      current.set(review.user.login, review)
  }
  const objections = [...current.values()].filter((r) => r.state !== 'APPROVED')
  const decisions = objections.length
    ? objections
    : [...current.values()].filter((r) => r.official && r.state === 'APPROVED')
  for (const r of decisions) {
    await emit(r.state === 'APPROVED' ? 'approved' : 'rejected', String(r.id), {
      actor: actor(r.user.login),
      body: r.body
    })
  }
  // A CI rerun or a dismissed review can unblock this same head without a new
  // push or approval event. Reconcile the board even if an older projector has
  // already consumed every webhook. The Issue lock serializes this comparison.
  if (ci === 'success' && !objections.length) {
    const reviewState = decisions.length ? 'approved' : 'open'
    const latestDelivery = (
      await q.query(
        `SELECT d.id, d.reference, d.state, i.state AS issue_state
       FROM deliveries d JOIN issues i ON i.id=d.issue_id
       WHERE d.issue_id=$1 AND d.generation=$2 ORDER BY d.round DESC LIMIT 1`,
        [issue, generation]
      )
    ).rows[0]
    if (
      latestDelivery?.reference.sha === sha &&
      latestDelivery.reference.pr === pr.number &&
      (latestDelivery.issue_state !== 'review' || latestDelivery.state !== reviewState)
    ) {
      await callback(q, {
        ...head,
        id: 'review:' + latestDelivery.id,
        type: 'review_ready',
        actor: 'project',
        reviewState
      })
    }
  }
  const policy = (
    await q.query(
      "SELECT rules#>'{projects,code,auto_merge}' AS allowed FROM policy_layers WHERE level='edition' AND rules#>>'{projects,enabled}' IS DISTINCT FROM 'false'"
    )
  ).rows[0]?.allowed
  if (row.auto_merge && policy === true && ci !== 'failure' && !objections.length && decisions.length) {
    const key = sha + ':' + decisions.map((r) => r.id).join(',')
    if (row.approval_key !== key) {
      const res = await client.response(
        pullPath + pr.number + '/merge',
        json('POST', { Do: 'merge', head_commit_id: sha, merge_when_checks_succeed: true, force_merge: false })
      )
      if (res.ok)
        await q.query('UPDATE gitea_pulls SET approval_key=$3 WHERE issue_id=$1 AND generation=$2', [
          issue,
          generation,
          key
        ])
      else if (![405, 409, 422].includes(res.status)) throw new Problem(502, 'Gitea merge returned ' + res.status)
    }
  }
}
export async function cleanup(client: GiteaClient) {
  const pending = (await client.db.query('SELECT issue_id,generation FROM gitea_pulls WHERE cleanup_pending')).rows
  for (const item of pending)
    await tx(client.db, async (q) => {
      // Webhook and sweep can both finish the same PR. Only one deletes the ref.
      const row = (
        await q.query(
          `SELECT p.*,r.upstream_id FROM gitea_pulls p JOIN project_repos r USING(project_id,repo)
      WHERE p.issue_id=$1 AND p.generation=$2 AND p.cleanup_pending FOR UPDATE OF p`,
          [item.issue_id, item.generation]
        )
      ).rows[0]
      if (!row) return
      // A reassigned worker can reuse the name. Never delete a replacement branch.
      const identity = await client.request('/repos/' + row.repo)
      if (String(identity.id) !== row.upstream_id) throw new Problem(409, 'repository identity changed')
      const path = '/repos/' + row.repo + '/branches/' + row.branch
      const res = await client.response(path)
      if (res.status !== 404) {
        if (!res.ok) throw new Problem(502, 'Gitea branch lookup failed')
        const b = (await res.json()) as any
        if (b.commit.id === row.sha) {
          // receive-pack compares old SHA and updates the ref under Git's lock. Gitea's
          // DELETE branch API accepts only a name and could delete a concurrent push.
          const ref = 'refs/heads/' + row.branch
          const line = row.sha + ' ' + '0'.repeat(40) + ' ' + ref + '\0report-status\n'
          const packet = (Buffer.byteLength(line) + 4).toString(16).padStart(4, '0') + line + '0000'
          const auth = Buffer.from(client.config.bot + ':' + (await client.token())).toString('base64')
          const deleted = await fetch(client.config.url + '/' + row.repo + '.git/git-receive-pack', {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(15000),
            body: packet,
            headers: { authorization: 'Basic ' + auth, 'content-type': 'application/x-git-receive-pack-request' }
          })
          if (!deleted.ok || !(await deleted.text()).includes('ok ' + ref + '\n'))
            throw new Problem(502, 'merged branch cleanup pending')
        }
      }
      await q.query('UPDATE gitea_pulls SET cleanup_pending=false WHERE issue_id=$1 AND generation=$2', [
        row.issue_id,
        row.generation
      ])
    })
}
export async function reconcile(client: GiteaClient, callback: GiteaCallback) {
  const active = (
    await client.db.query('SELECT p.issue_id,p.generation FROM gitea_pulls p WHERE p.terminal IS NULL')
  ).rows
  if (
    !active.length &&
    !(await client.db.query('SELECT 1 FROM gitea_pulls WHERE cleanup_pending LIMIT 1')).rowCount
  )
    return
  const api = await client.authorized(),
    errors = []
  for (const p of active)
    try {
      await tx(client.db, (q) => snapshot(q, api, callback, p.issue_id, p.generation))
    } catch (err) {
      errors.push(err)
    }
  await cleanup(api)
  if (errors.length) throw new AggregateError(errors, 'Gitea reconciliation failed')
}
