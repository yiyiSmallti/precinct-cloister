import type { Db } from '@precinct/cloister-access/db'
import { Problem, requireProjectsEnabled } from './access.ts'
import { readPreviewHead, type PreviewHead } from './ci-builds.ts'
import type { CiSource } from './ci-operations.ts'
import type { PreviewConfig } from './config.ts'
import { digest, type GiteaClient } from './gitea-client.ts'
import { buildPreviewUrl } from './previews.ts'

// The app owns preview configuration. Only registerCi can supply the verified reader for this instance.
export type CiPreviews = {
  config?: PreviewConfig
  resolve?: (target: string, actor: string | null) => ReturnType<typeof resolveCiPreview>
}
type Source = { project: string; id: string; repo: string }

export async function ciSourceForMember(db: Db, id: string, actor: string) {
  const { rows } = await db.query(
    `SELECT r.repo, r.project_id AS project, m.role FROM project_repos r
     JOIN project_members m ON r.project_id=m.project_id
     JOIN users u ON m.user_id=u.org_user_id AND u.left_at IS NULL
     WHERE r.upstream_id::text=$1 AND m.user_id=$2`, [id, actor])
  if (!rows.length) throw new Problem(404, '未找到仓库')
  return { id, project: rows[0].project as string, repo: rows[0].repo as string, role: rows[0].role as string }
}

function targetFor({ project, id, repo }: Source, { pr, sha, ref, base }: PreviewHead) {
  // Keep a routable repository and PR number. Hash the entire identity, including all 40/64 SHA digits.
  const hash = digest(JSON.stringify([project, id, repo, pr, sha, ref, base]))
  return `pr-ci-${id}-${pr}-${hash}`.slice(0, 60)
}

async function previewTargets(db: Db, source: Source, heads: PreviewHead[]) {
  // Resolve claims and ready deliveries in one snapshot. A claim can precede the PR number.
  const { rows } = await db.query(
    `SELECT h.ordinality,
       EXISTS (SELECT FROM gitea_pulls p WHERE p.project_id=$1 AND p.repo=$2
         AND (p.pr=h.pr OR (p.pr IS NULL AND p.branch=h.ref)))
       OR EXISTS (SELECT FROM issues i WHERE i.project_id=$1 AND i.repo=$2 AND i.kind='code'
         AND i.ticket_id IS NOT NULL AND i.state NOT IN ('closed','completed')
         AND h.ref='issue-' || i.id || CASE WHEN i.generation=1 THEN '' ELSE '-g' || i.generation END)
       OR EXISTS (SELECT FROM deliveries d JOIN issues i ON i.id=d.issue_id
         WHERE i.project_id=$1 AND i.repo=$2 AND d.kind='code' AND d.reference->>'pr'=h.pr::text)
       AS linked,
       (SELECT p.target_id FROM delivery_previews p
          JOIN issues i ON i.id=p.issue_id AND i.project_id=p.project_id AND i.repo=p.repo
          JOIN deliveries d ON d.id=p.delivery_id AND d.issue_id=i.id AND d.generation=i.generation
         WHERE p.project_id=$1 AND p.repo=$2 AND p.pr=h.pr AND p.sha=h.sha AND p.state='ready'
           AND i.state NOT IN ('closed','completed') AND d.kind='code'
           AND d.state IN ('open','approved') AND d.ci='success'
           AND d.reference->>'repo'=p.repo AND d.reference->>'pr'=h.pr::text AND d.reference->>'sha'=h.sha
         ORDER BY p.updated_at DESC LIMIT 1) AS delivery_target
     FROM unnest($3::bigint[], $4::text[], $5::text[]) WITH ORDINALITY AS h(pr, ref, sha, ordinality)`,
    [source.project, source.repo, heads.map(h => h.pr), heads.map(h => h.ref), heads.map(h => h.sha)])
  const targets = new Map<PreviewHead, string>()
  for (const row of rows) {
    const head = heads[Number(row.ordinality) - 1]
    if (row.delivery_target) targets.set(head, row.delivery_target)
    else if (!row.linked) targets.set(head, targetFor(source, head))
  }
  return targets
}

export async function ciPreviewUrls(db: Db, config: PreviewConfig | undefined, source: Source, heads: PreviewHead[]) {
  const urls = new Map<number, { sha: string; url: string }>()
  if (!config || !heads.length) return urls
  for (const [head, target] of await previewTargets(db, source, heads)) {
    const url = buildPreviewUrl(config, target)
    if (url) urls.set(head.pr, { sha: head.sha, url })
  }
  return urls
}

// Null actor is reserved for the service-only lifecycle check. A member losing access
// must not make a shared preview disappear for other members.
export async function resolveCiPreview(db: Db, client: GiteaClient, sources: ReadonlyMap<string, CiSource>,
  target: string, actor: string | null) {
  const match = /^pr-ci-([1-9]\d{0,15})-([1-9]\d{0,15})-[a-f0-9]+$/.exec(target)
  if (!match || target.length !== 60 ||
      !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2]))) {
    if (actor === null) throw new Problem(400, 'invalid standalone target')
    return null
  }
  const id = match[1], pr = Number(match[2])
  const binding = async (): Promise<Source | undefined> => {
    if (actor !== null) return ciSourceForMember(db, id, actor)
    const { rows } = await db.query('SELECT project_id AS project, repo FROM project_repos WHERE upstream_id=$1', [id])
    return rows[0] && { id, project: rows[0].project, repo: rows[0].repo }
  }
  const source = await binding()
  if (!source) return null
  const configured = sources.get(id)
  if (!configured?.ci || configured.repo !== source.repo) {
    if (actor === null) throw new Problem(503, 'preview source unavailable')
    return null
  }
  const head = await readPreviewHead(client, source.repo, id, pr, h => targetFor(source, h) === target)
  if (head === 'unknown') {
    if (actor === null) throw new Problem(503, 'preview status unavailable')
    return null
  }
  if (!head) return null
  if (actor !== null) await requireProjectsEnabled(db)
  const current = await binding()
  if (!current || current.project !== source.project || current.repo !== source.repo ||
      (await previewTargets(db, current, [head])).get(head) !== target) return null
  return { project_id: source.project, repo: source.repo, pr: head.pr, sha: head.sha }
}
