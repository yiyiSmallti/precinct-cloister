import { matchesGlob } from 'node:path'
import { Problem } from './access.ts'
import { slug, type GiteaClient } from './gitea-client.ts'

const pageSize = 10
const statusLimit = 50
const statusConcurrency = 4
const maxPage = 999999
const commitSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

type RepositoryIdentity = { id: number; full_name: string }
type Repository = RepositoryIdentity & {
  default_branch: string
  html_url: string
  empty: boolean
  has_pull_requests: boolean
}
type Branch = {
  name: string
  protected: boolean
  required_approvals?: number
  enable_status_check: boolean
  status_check_contexts?: string[]
}
type Commit = {
  sha: string
  created?: string
  commit?: { message?: string; committer?: { date?: string } }
}
type Pull = {
  number: number
  title: string
  updated_at: string
  state: string
  merged: boolean
  head?: { sha: string; ref: string; repo?: RepositoryIdentity }
  base?: { ref: string; repo?: RepositoryIdentity }
}
type Build = {
  sha: string
  ref: string
  pr: number | null
  title: string
  updated_at: string
  url: string
}
type CommitStatus = { id: number; status: string; context: string; description: string; updated_at: string }
type CombinedStatus = {
  sha: string
  repository?: RepositoryIdentity
  state: string
  statuses: CommitStatus[] | null
}

function verifyRepository(upstream: RepositoryIdentity | null, id: string, repo: string): asserts upstream is RepositoryIdentity {
  if (!upstream || !Number.isSafeInteger(upstream.id) || String(upstream.id) !== id ||
      typeof upstream.full_name !== 'string' || upstream.full_name.toLowerCase() !== repo.toLowerCase())
    throw new Problem(409, 'repository identity changed')
}

function repositoryUrl(browserUrl: string | undefined, upstreamUrl: string, repo: string) {
  const candidate = browserUrl ?? upstreamUrl
  const url = typeof candidate === 'string' ? URL.parse(candidate) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href))
    throw new Problem(502, 'invalid repository URL')
  const pathname = url.pathname.replace(/\/+$/, '')
  if (!browserUrl && !pathname.toLowerCase().endsWith('/' + repo.toLowerCase()))
    throw new Problem(502, 'invalid repository URL')
  url.pathname = browserUrl ? pathname + '/' + repo : pathname
  return url.href
}

async function readPage<T>(api: GiteaClient, path: string, page: number) {
  const response = await api.response(path)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Problem(502, 'CI source listing unavailable')
  }
  const rows: unknown = await response.json().catch(() => null)
  if (!Array.isArray(rows) || rows.length > pageSize) throw new Problem(502, 'invalid CI source listing')
  const hasMore = response.headers.get('x-hasmore')
  const hasNext = hasMore !== null ? hasMore === 'true' :
    response.headers.get('link')?.includes('rel="next"') === true ||
    Number(response.headers.get('x-total-count')) > page * pageSize
  return { rows: rows as T[], hasNext }
}

async function readStatus(api: GiteaClient, path: string, sha: string, id: string, repo: string) {
  const unavailable = [{ state: 'unknown', context: '', description: '', updated_at: '' }]
  let result: CombinedStatus | null
  let total: number
  try {
    const response = await api.response(path + '/commits/' + sha + '/status?limit=' + statusLimit + '&page=1')
    if (!response.ok) {
      await response.body?.cancel()
      return unavailable
    }
    result = await response.json() as CombinedStatus | null
    if (response.headers.get('x-hasmore') === 'true' || response.headers.get('link')?.includes('rel="next"'))
      return unavailable
    total = Number(response.headers.get('x-total-count'))
    if (!Number.isSafeInteger(total) || total < 0) return unavailable
  } catch {
    return unavailable
  }

  if (result?.repository) verifyRepository(result.repository, id, repo)
  if (result?.sha !== sha) return unavailable
  if (result.statuses === null || (Array.isArray(result.statuses) && result.statuses.length === 0))
    return total > 0 ? unavailable : [{ ...unavailable[0], state: 'none' }]
  if (!Array.isArray(result.statuses) || result.statuses.length > statusLimit) return unavailable

  // Combined status contains the latest report per context. A partial page cannot prove success.
  if (total > result.statuses.length) return unavailable
  const states = ['pending', 'success', 'error', 'failure', 'warning', 'skipped']
  if (!states.includes(result.state) || !result.statuses.some(row => row?.status === result.state))
    return unavailable
  const checks = new Map<string, CommitStatus>()
  for (const row of result.statuses) {
    if (!row || !states.includes(row.status) || typeof row.context !== 'string' ||
        !row.context.trim() || !Number.isSafeInteger(row.id)) return unavailable
    const previous = checks.get(row.context)
    if (!previous || row.id > previous.id) checks.set(row.context, row)
  }
  return [...checks.values()].map(row => ({
    state: row.status, context: row.context,
    description: typeof row.description === 'string' ? row.description : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : ''
  }))
}

export type PreviewHead = { pr: number; sha: string; ref: string; base: string }

function previewHead(pull: Pull | null, id: string): PreviewHead | undefined {
  const head = pull?.head, base = pull?.base
  if (!pull || pull.state !== 'open' || pull.merged !== false ||
      !Number.isSafeInteger(pull.number) || pull.number <= 0 ||
      !head || typeof head.sha !== 'string' || !commitSha.test(head.sha) ||
      typeof head.ref !== 'string' || !head.ref || !base || typeof base.ref !== 'string' ||
      !base.ref || base.ref === '.' || base.ref === '..' ||
      head.repo?.id !== Number(id) || base.repo?.id !== Number(id)) return
  return { pr: pull.number, sha: head.sha.toLowerCase(), ref: head.ref, base: base.ref }
}

function requiredChecks(branch: Branch | null) {
  if (branch?.protected !== true || branch.enable_status_check !== true ||
      !Array.isArray(branch.status_check_contexts) ||
      !branch.status_check_contexts.every(s => typeof s === 'string' && s.trim())) return []
  return [...new Set(branch.status_check_contexts)]
}

// As in gitea-sync, every required pattern needs at least one match and all its matches must pass.
function passed(branch: Branch | null, statuses: Awaited<ReturnType<typeof readStatus>>) {
  const checks = requiredChecks(branch)
  return checks.length > 0 && checks.every(pattern => {
    const matches = statuses.filter(s => s.context && (s.context === pattern || matchesGlob(s.context, pattern)))
    return matches.length > 0 && matches.every(s => s.state === 'success')
  })
}

async function readBranch(api: GiteaClient, path: string, name: string): Promise<Branch | null> {
  const response = await api.response(path + '/branches/' + encodeURIComponent(name))
  if (!response.ok) {
    await response.body?.cancel()
    // A non-default PR base may have disappeared since the listing. Keep the other builds visible.
    if (response.status === 404) return null
    throw new Problem(502, 'CI branch settings unavailable')
  }
  const branch = await response.json() as Branch | null
  return branch?.name === name ? branch : null
}

// Only a confirmed negative is destructive. Missing or malformed upstream evidence denies
// browser access too, but must never be reported as a revoked target to the gateway.
export async function readPreviewHead(client: GiteaClient, repo: string, id: string, pr: number,
  matchesTarget: (head: PreviewHead) => boolean): Promise<PreviewHead | null | 'unknown'> {
  const api = await client.authorized()
  const path = '/repos/' + repo.split('/').map(slug).join('/')
  const readHead = async () => {
    const [repository, pull] = await Promise.all([api.request(path), api.request(path + '/pulls/' + pr)])
    verifyRepository(repository, id, repo)
    if (pull?.number !== pr) return 'unknown' as const
    if (pull.state === 'closed' || pull.merged === true) return null
    const head = previewHead(pull, id)
    if (!head) return 'unknown' as const
    return matchesTarget(head) ? head : null
  }
  const head = await readHead()
  if (!head || head === 'unknown') return head
  const [branch, statuses] = await Promise.all([
    readBranch(api, path, head.base), readStatus(api, path, head.sha, id, repo)
  ])
  if (!branch || typeof branch.protected !== 'boolean' || typeof branch.enable_status_check !== 'boolean' ||
      (branch.enable_status_check && (!Array.isArray(branch.status_check_contexts) ||
        !branch.status_check_contexts.every(s => typeof s === 'string' && s.trim()))) ||
      statuses.some(s => s.state === 'unknown' || s.state === 'none')) return 'unknown'
  // Re-read even on CI failure: the response may concern an obsolete head.
  const current = await readHead()
  if (!current || current === 'unknown') return current
  return passed(branch, statuses) ? current : null
}

export async function readBuilds(client: GiteaClient, repo: string, id: string, page: number, previews = false) {
  const parts = repo.split('/')
  if (parts.length !== 2 || !/^[1-9][0-9]{0,18}$/.test(id) ||
      !Number.isSafeInteger(page) || page < 1 || page > maxPage)
    throw new Problem(400, 'invalid release source or page')
  const path = '/repos/' + parts.map(slug).join('/')
  const api = await client.authorized()
  const checkIdentity = async () => {
    const upstream: Repository | null = await api.request(path)
    verifyRepository(upstream, id, repo)
    return upstream
  }

  const upstream = await checkIdentity()
  const repoUrl = repositoryUrl(client.config.browserUrl, upstream.html_url, repo)
  const defaultBranch = upstream.default_branch
  if (typeof defaultBranch !== 'string' || (!defaultBranch && !upstream.empty) ||
      defaultBranch === '.' || defaultBranch === '..')
    throw new Problem(502, 'invalid default branch')

  if (upstream.empty === true) {
    return {
      repo, default_branch: defaultBranch, repo_url: repoUrl,
      required_approvals: null, required_checks: [], builds: [], next_page: null, previewHeads: [] as PreviewHead[]
    }
  }

  // Each source advances one upstream page per request so neither loses rows to a shared page limit.
  const paging = 'limit=' + pageSize + '&page=' + page
  const commitQuery = new URLSearchParams({
    sha: 'refs/heads/' + defaultBranch, stat: 'false', files: 'false', verification: 'false'
  })
  const [branch, commits, pulls] = await Promise.all([
    readBranch(api, path, defaultBranch),
    readPage<Commit>(api, path + '/commits?' + commitQuery + '&' + paging, page),
    upstream.has_pull_requests === false ? { rows: [] as Pull[], hasNext: false } :
      readPage<Pull>(api, path + '/pulls?state=all&sort=recentupdate&' + paging, page)
  ])
  if (branch?.name !== defaultBranch) throw new Problem(502, 'invalid default branch response')

  const builds: Build[] = []
  const candidates: PreviewHead[] = []
  for (const commit of commits.rows) {
    if (typeof commit?.sha !== 'string' || !commitSha.test(commit.sha)) continue
    const sha = commit.sha.toLowerCase()
    builds.push({
      sha, ref: defaultBranch, pr: null,
      title: commit.commit?.message?.split('\n', 1)[0]?.trim() || sha.slice(0, 12),
      updated_at: commit.commit?.committer?.date ?? commit.created ?? '',
      url: repoUrl + '/commit/' + sha
    })
  }
  for (const pull of pulls.rows) {
    if (pull?.base?.repo) verifyRepository(pull.base.repo, id, repo)
    if (!pull?.head || typeof pull.head.sha !== 'string' || !commitSha.test(pull.head.sha) ||
        typeof pull.head.ref !== 'string' || !pull.head.ref || !Number.isSafeInteger(pull.number) || pull.number <= 0)
      continue
    const head = previews && previewHead(pull, id)
    if (head) candidates.push(head)
    builds.push({
      sha: pull.head.sha.toLowerCase(), ref: pull.head.ref, pr: pull.number,
      title: pull.title, updated_at: pull.updated_at,
      url: repoUrl + '/pulls/' + pull.number
    })
  }

  const shas = [...new Set(builds.map(build => build.sha))]
  const statuses = new Map<string, Awaited<ReturnType<typeof readStatus>>>()
  for (let i = 0; i < shas.length; i += statusConcurrency) {
    await Promise.all(shas.slice(i, i + statusConcurrency).map(async sha => {
      statuses.set(sha, await readStatus(api, path, sha, id, repo))
    }))
  }
  const branches = new Map<string, Branch | null>([[defaultBranch, branch]])
  const bases = [...new Set(candidates.map(h => h.base))].filter(base => base !== defaultBranch)
  for (let i = 0; i < bases.length; i += statusConcurrency) {
    await Promise.all(bases.slice(i, i + statusConcurrency).map(async base => {
      branches.set(base, await readBranch(api, path, base))
    }))
  }
  // Gitea resolves these endpoints by name. Recheck before returning any fetched rows.
  await checkIdentity()

  const approvals = branch.required_approvals
  return {
    repo,
    default_branch: defaultBranch,
    repo_url: repoUrl,
    required_approvals: typeof approvals === 'number' && Number.isSafeInteger(approvals) && approvals >= 0 ? approvals : null,
    required_checks: requiredChecks(branch),
    previewHeads: candidates.filter(h => passed(branches.get(h.base)!, statuses.get(h.sha)!)),
    builds: builds.flatMap(build => statuses.get(build.sha)!.map(status => ({
      ...build, ...status,
      updated_at: Date.parse(status.updated_at) > (Date.parse(build.updated_at) || 0)
        ? status.updated_at : build.updated_at
    }))).sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0)),
    next_page: page < maxPage && (commits.hasNext || pulls.hasNext) ? page + 1 : null
  }
}
