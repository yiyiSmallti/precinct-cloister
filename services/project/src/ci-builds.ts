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
  head?: { sha: string; ref: string }
  base?: { repo?: RepositoryIdentity }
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
    total = Number(response.headers.get('x-total-count'))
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

export async function readBuilds(client: GiteaClient, repo: string, id: string, page: number) {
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
      required_approvals: null, required_checks: [], builds: [], next_page: null
    }
  }

  // Each source advances one upstream page per request so neither loses rows to a shared page limit.
  const paging = 'limit=' + pageSize + '&page=' + page
  const commitQuery = new URLSearchParams({
    sha: 'refs/heads/' + defaultBranch, stat: 'false', files: 'false', verification: 'false'
  })
  const [branch, commits, pulls] = await Promise.all([
    api.request(path + '/branches/' + encodeURIComponent(defaultBranch)) as Promise<Branch | null>,
    readPage<Commit>(api, path + '/commits?' + commitQuery + '&' + paging, page),
    upstream.has_pull_requests === false ? { rows: [] as Pull[], hasNext: false } :
      readPage<Pull>(api, path + '/pulls?state=all&sort=recentupdate&' + paging, page)
  ])
  if (branch?.name !== defaultBranch) throw new Problem(502, 'invalid default branch response')

  const builds: Build[] = []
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
  // Gitea resolves these endpoints by name. Recheck before returning any fetched rows.
  await checkIdentity()

  const requiredChecks = branch.protected === true && branch.enable_status_check === true &&
    Array.isArray(branch.status_check_contexts)
    ? [...new Set(branch.status_check_contexts.filter(s => typeof s === 'string' && s.trim()))]
    : []
  const approvals = branch.required_approvals
  return {
    repo,
    default_branch: defaultBranch,
    repo_url: repoUrl,
    required_approvals: typeof approvals === 'number' && Number.isSafeInteger(approvals) && approvals >= 0 ? approvals : null,
    required_checks: requiredChecks,
    builds: builds.flatMap(build => statuses.get(build.sha)!.map(status => ({
      ...build, ...status,
      updated_at: Date.parse(status.updated_at) > (Date.parse(build.updated_at) || 0)
        ? status.updated_at : build.updated_at
    }))).sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0)),
    next_page: page < maxPage && (commits.hasNext || pulls.hasNext) ? page + 1 : null
  }
}
