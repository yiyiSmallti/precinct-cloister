import { matchesGlob } from 'node:path'
import type pg from 'pg'
import { tx } from '@precinct/cloister-access/db'
import { ciContexts, defaultReviewBotMarker, digest, GiteaClient, legacyMachineUsers } from './gitea-client.ts'
import type { GiteaCallback, GiteaEvent } from './gitea-events.ts'
import { Problem } from './access.ts'

export const marker = (row: any) =>
  '<!-- cloister:' + digest(JSON.stringify([row.issue_id, row.generation, row.ticket_id])) + ' -->'
export function ours(pr: any, row: any, client: GiteaClient) {
  // Machine rows predate per-repo default branches and stay on the legacy 'main' check. Human rows compare
  // against the base recorded at discovery: a Gitea PR's target branch can be edited after opening.
  const bound =
    pr.head?.ref === row.branch &&
    (row.opened_by_human ? pr.base?.ref === row.base : pr.base?.ref === 'main') &&
    String(pr.base.repo?.id) === String(row.upstream_id) &&
    String(pr.head.repo?.id) === String(row.upstream_id)
  if (!bound) return false
  // ADR 0008: members push and open the PR themselves (no machine credential exists). Discovery binds
  // branch+generation on first discovery, so author and marker checks apply only to machine-opened rows.
  if (row.opened_by_human) return true
  return (
    pr.user?.login?.toLowerCase() === client.config.bot.toLowerCase() &&
    pr.body?.includes(marker(row))
  )
}
// The review bot's report on head sha (gitea-codex-review): its first line is
// `<marker> head=<sha> merge-base=<sha>[ mention=<id>] -->` and the summary follows. Anything else (another head,
// no marker, a member quoting the bot) is not a report.
function botReportBody(body: unknown, marker: string, sha: string) {
  if (typeof body !== 'string' || !body.startsWith(marker + ' ')) return
  const nl = body.indexOf('\n')
  const first = (nl < 0 ? body : body.slice(0, nl)).trimEnd()
  if (!first.endsWith('-->') || / head=([0-9a-f]{40})\b/.exec(first.slice(marker.length))?.[1] !== sha) return
  return nl < 0 ? '' : body.slice(nl + 1).trim()
}
interface BotReport { key: string; id: number; review: boolean; body: string; inline: string[] }
// A report says 「未发现高置信度 P0–P2 问题」 when it has nothing to fix; with findings it has line comments, or names
// them (「已在对应代码行附上 N 条」, a 跨文件 / 汇总问题, 本地规则阻断项 or folded 行内问题明细 section).
const findingSection = /^(?:#{2,6}\s*(?:跨文件 \/ 汇总问题|本地规则阻断项|行内问题明细)|已在对应代码行附上)/m
const hasFindings = (r: BotReport) =>
  r.inline.length > 0 || (!r.body.includes('未发现高置信度') && findingSection.test(r.body))
function findingsText(r: BotReport) {
  const text = [r.body, r.inline.length ? '行内意见：\n' + r.inline.join('\n') : ''].filter(Boolean).join('\n\n')
  return text.length > 16000 ? text.slice(0, 16000) + '\n…（已截断）' : text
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
      `SELECT p.*,r.upstream_id,i.generation AS current_generation,i.ticket_id AS current_ticket,i.state AS issue_state
    FROM gitea_pulls p JOIN project_repos r USING(project_id,repo) JOIN issues i ON i.id=p.issue_id
    WHERE p.issue_id=$1 AND p.generation=$2 AND p.terminal IS NULL FOR UPDATE OF p`,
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
    // A human must close or merge the PR upstream. Keep retirement pending until
    // Gitea confirms the result, including a human merge that raced withdrawal.
    if (pr?.state === 'open') return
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
    if (pr?.state === 'open') return
    await q.query(
      `UPDATE gitea_pulls SET terminal='superseded',pr=$3,sha=$4,cleanup_pending=false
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
  const memberIds = new Set<string>(members.map(m => m.user_id))
  const authors = client.config.reviewAuthors
  function actor(user?: { id: number; login: string }): string | undefined {
    if (!user?.login) return
    if (authors !== undefined) {
      const person = authors.get(user.id)
      return person?.login === user.login && memberIds.has(person.member) ? person.member : undefined
    }
    return members.find(m => client.login(m.user_id).toLowerCase() === user.login.toLowerCase())?.user_id
  }
  // The review bot (the site's reviewer account) is never a person, so its comments and reviews are neither member
  // comments nor decisions. Its report on this head with findings goes back to the coding bot as rework input.
  const reviewBot = client.config.setupBots?.reviewer
  const fromReviewBot = (user?: { id: number; login: string }) =>
    !!reviewBot && user?.id === reviewBot.id && user.login?.toLowerCase() === reviewBot.login.toLowerCase()
  const marker = client.config.reviewBotMarker ?? defaultReviewBotMarker
  const botReports: BotReport[] = []
  const reviews = await client.pages(pullPath + pr.number + '/reviews')
  for (const comment of await client.pages(base + '/issues/' + pr.number + '/comments')) {
    if (fromReviewBot(comment.user)) {
      // The fallback when the bot may not post reviews: one PR comment, line findings folded into its body.
      const body = botReportBody(comment.body, marker, sha)
      if (body !== undefined) botReports.push({ key: 'comment:' + comment.id, id: comment.id, review: false, body, inline: [] })
      continue
    }
    const author = actor(comment.user)
    if (comment.body && author)
      await emit('comment', String(comment.id), { body: comment.body, actor: author })
  }
  for (const review of reviews) {
    if (fromReviewBot(review.user)) {
      const body = review.dismissed ? undefined : botReportBody(review.body, marker, sha)
      if (body === undefined) continue
      const inline = review.comments_count > 0
        ? (await client.pages(pullPath + pr.number + '/reviews/' + review.id + '/comments'))
            .filter((c) => !c.user || fromReviewBot(c.user))
            .map((c) => {
              const line = c.position || c.original_position
              return '- ' + c.path + (line ? ':' + line : '') + ' ' + String(c.body ?? '').replace(/\s*\n\s*/g, ' ').trim()
            })
        : []
      botReports.push({ key: 'review:' + review.id, id: review.id, review: true, body, inline })
      continue
    }
    const author = actor(review.user)
    if (!author) continue
    if (review.state === 'COMMENT' && review.body)
      await emit('comment', 'review:' + review.id, { body: review.body, actor: author })
    if (review.comments_count > 0) {
      for (const c of await client.pages(pullPath + pr.number + '/reviews/' + review.id + '/comments'))
        await emit('comment', 'line:' + c.id, { body: c.body, actor: author })
    }
  }
  // Closed PRs are authoritative even when Git has already removed the head branch.
  if (pr.state === 'closed') {
    const state = pr.merged ? 'merged' : 'closed'
    await emit(state, String(pr.number), { actor: actor(pr.merged_by) ?? 'project' })
    await q.query('UPDATE gitea_pulls SET terminal=$3,cleanup_pending=$4 WHERE issue_id=$1 AND generation=$2', [
      issue,
      generation,
      state,
      false
    ])
    return
  }
  const contexts = await ciContexts(client, row.repo, row.base ?? 'main')
  const statuses = await client.pages(base + '/commits/' + sha + '/statuses')
  const latest = new Map<string, any>()
  for (const s of statuses.sort((a, b) => b.id - a.id)) if (!latest.has(s.context)) latest.set(s.context, s)
  // A base branch with no required checks still shows what CI reported: every check counts,
  // so the board does not read 'pending' forever after CI has finished.
  const required = contexts.length
    ? contexts.map((pattern) =>
        [...latest.values()].filter((s) => matchesGlob(s.context, pattern) || s.context === pattern)
      )
    : [...latest.values()].map((s) => [s])
  const selected = required.flat()
  const ci = selected.some((s) => ['failure', 'error'].includes(s.status))
    ? 'failure'
    : required.length && required.every((group) => group.length && group.every((s) => s.status === 'success'))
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
    const reviewer = actor(review.user)
    if (
      review.commit_id !== sha ||
      review.dismissed ||
      review.stale ||
      !reviewer ||
      !Number.isSafeInteger(review.user?.id) ||
      (authors === undefined && legacyMachineUsers.has(review.user.id)) ||
      review.user.login.toLowerCase() === client.config.bot.toLowerCase()
    )
      continue
    if (['REQUEST_CHANGES', 'REQUESTED_CHANGES', 'APPROVED'].includes(review.state))
      current.set(reviewer, { ...review, actor: reviewer })
  }
  const objections = [...current.values()].filter((r) => r.state !== 'APPROVED')
  const decisions = objections.length
    ? objections
    : [...current.values()].filter((r) => r.official && r.state === 'APPROVED')
  for (const r of decisions) {
    await emit(r.state === 'APPROVED' ? 'approved' : 'rejected', String(r.id), {
      actor: r.actor,
      body: r.body
    })
  }
  // One report per head: a review with line comments over the PR comment the bot may also have updated in place.
  const report = botReports.filter(hasFindings).sort((a, b) => Number(b.review) - Number(a.review) || b.id - a.id)[0]
  if (report) await emit('bot_review', report.key, { body: findingsText(report) })
  else {
    // A report with nothing to fix goes on the timeline too: after a rework round the Issue sat at 待评审 with nothing
    // saying the bot had looked at the new head (2026-12-20, gxqt PR #16). It changes nothing else.
    const clean = botReports.sort((a, b) => Number(b.review) - Number(a.review) || b.id - a.id)[0]
    if (clean) await emit('bot_review_clear', clean.key, { body: findingsText(clean) })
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
    // Review bot findings sent back as rework hold this head as a person's request for changes does, until a new
    // head arrives or someone dismisses or deletes the bot's report. Findings left for a person (past the round
    // limit) do not: that head waits for review. A member's request for changes sent through the project API
    // (Alcove's chat card, 2026-12-21) has no Gitea review behind it, so it holds the head until a new one arrives.
    const botObjection = !!latestDelivery && !!(await q.query(
      `SELECT FROM issue_events WHERE issue_id=$1 AND generation=$2 AND detail->>'delivery_id'=$3
       AND (event='changes_requested' OR (event='bot_review' AND $4))`,
      [issue, generation, latestDelivery.id, !!report]
    )).rowCount
    if (
      !botObjection &&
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
}
// A repository bound with read access may have no webhook. Only list open
// pulls for repositories with a started, unclaimed assignment. The list is
// a hint: snapshot re-reads the individual pull before emitting any event.
async function recoverMemberPulls(client: GiteaClient, callback: GiteaCallback, errors: unknown[]) {
  const pending = (await client.db.query(`
    SELECT i.id,i.generation,i.ticket_id,i.project_id,i.repo,r.upstream_id
    FROM issues i JOIN project_repos r USING(project_id,repo)
    WHERE i.kind='code' AND i.ticket_id IS NOT NULL AND i.state IN ('running','waiting','blocked','review')
    AND NOT EXISTS (SELECT FROM gitea_pulls p WHERE p.issue_id=i.id AND p.generation=i.generation)`)).rows
  const repos = new Map<string, Map<string, typeof pending[number]>>()
  for (const i of pending) {
    const branches = repos.get(i.repo) ?? new Map()
    branches.set('issue-' + i.id + (i.generation === 1 ? '' : '-g' + i.generation), i)
    repos.set(i.repo, branches)
  }
  for (const [repo, branches] of repos) {
    try {
      const path = '/repos/' + repo
      const info = await client.request(path)
      if (info.full_name !== repo || !info.default_branch) continue
      for (const pr of await client.pages(path + '/pulls?state=open&sort=recentupdate')) {
        const i = branches.get(pr.head?.ref)
        if (!i || pr.state !== 'open' || !Number.isSafeInteger(pr.number) || pr.number < 1 ||
            String(i.upstream_id) !== String(info.id) || pr.base?.ref !== info.default_branch ||
            pr.base?.repo?.id !== info.id || pr.head?.repo?.id !== info.id) continue
        try {
          await tx(client.db, async q => {
            const current = await q.query(`
              SELECT i.id FROM issues i JOIN project_repos r USING(project_id,repo)
              WHERE i.id=$1 AND i.generation=$2 AND i.ticket_id=$3 AND i.project_id=$4 AND i.repo=$5
              AND r.upstream_id=$6 AND i.kind='code' AND i.state IN ('running','waiting','blocked','review')
              FOR UPDATE OF i`, [i.id,i.generation,i.ticket_id,i.project_id,repo,info.id])
            if (!current.rowCount) return
            const inserted = await q.query(`
              INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch,pr,opened_by_human,base)
              VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8) ON CONFLICT DO NOTHING`,
              [i.id,i.generation,i.ticket_id,i.project_id,repo,pr.head.ref,pr.number,info.default_branch])
            if (inserted.rowCount) await snapshot(q, client, callback, i.id, i.generation)
          })
        } catch (err) { errors.push(err) }
      }
    } catch (err) { errors.push(err) }
  }
}

export async function reconcile(client: GiteaClient, callback: GiteaCallback) {
  const active = (
    await client.db.query('SELECT p.issue_id,p.generation FROM gitea_pulls p WHERE p.terminal IS NULL')
  ).rows
  const errors: unknown[] = []
  for (const p of active)
    try {
      await tx(client.db, (q) => snapshot(q, client, callback, p.issue_id, p.generation))
    } catch (err) {
      errors.push(err)
    }
  await recoverMemberPulls(client, callback, errors)
  if (errors.length) throw new AggregateError(errors, 'Gitea reconciliation failed')
}
