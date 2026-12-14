import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listen } from './instance-forge/runtime.mjs'

export const updatedAt = '2026-12-10T09:30:00Z'
export const logText = 'install dependencies\nCI fixture: compile failed\n'
export const publicForge = 'https://forge.example.invalid/gitea'

const build = (digit: string, pr: number, title: string, state: string, context: string) => ({
  sha: digit.repeat(40), ref: 'feature/' + digit, pr, title, state, context,
  description: 'CI result for ' + title
})
export const repositories = [
  {
    id: '2', repo: 'owner/alpha', branch: 'main', approvals: 2, checks: ['ci/verify'],
    pages: [build('a', 41, 'Compile Alpha', 'failure', 'ci/verify'), build('b', 42, 'Package Alpha', 'success', 'ci/verify')]
  },
  {
    id: '93', repo: 'owner/beta', branch: 'stable', approvals: null, checks: [],
    pages: [build('c', 51, 'Build Beta', 'pending', 'ci/beta')]
  }
]

// These records exist only in the loopback fixture and reference its synthetic commits.
const artifactBytes = Buffer.alloc(1536, 0x61)
export const operationRows = {
  runners: [{ name: 'qa-alpha-runner-01', status: 'online', updated_at: updatedAt }],
  queue: [{ ref: repositories[0].pages[1].ref, sha: repositories[0].pages[1].sha, status: 'queued' }],
  artifacts: [{ name: 'alpha-qa-bundle.tar.gz', sha: repositories[0].pages[0].sha,
    sha256: createHash('sha256').update(artifactBytes).digest('hex'), size: artifactBytes.length }],
  deployments: [{ environment: 'qa-alpha', version: 'alpha-2026.12.10-qa1', status: 'deployed', updated_at: updatedAt }]
}

type UpstreamRequest = { method: string; path: string; authorized: boolean; body?: unknown }
type Handler = (req: IncomingMessage, res: ServerResponse, url: URL, request: UpstreamRequest) => void | Promise<void>

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

async function serve(token: string, scheme: string, records: UpstreamRequest[], cleanups: (() => Promise<void>)[], handler: Handler) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const authorized = req.headers.authorization === scheme + ' ' + token
    const request = { method: req.method ?? 'GET', path: url.pathname + url.search, authorized }
    records.push(request)
    if (!authorized) return json(res, 401, { message: 'fixture authorization required' })
    try {
      await handler(req, res, url, request)
    } catch {
      json(res, 400, { message: 'invalid fixture request' })
    }
  })
  return 'http://127.0.0.1:' + await listen(server, cleanups)
}

export async function startCiFixture() {
  const cleanups: (() => Promise<void>)[] = []
  const dir = mkdtempSync(join(tmpdir(), 'cloister-ci-config-'))
  chmodSync(dir, 0o700)
  const close = async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const forgeRequests: UpstreamRequest[] = [], operationRequests: UpstreamRequest[] = []
  const pat = randomBytes(32).toString('hex'), operationToken = randomBytes(32).toString('hex')
  try {
    const forge = await serve(pat, 'token', forgeRequests, cleanups, (req, res, url) => {
      if (req.method !== 'GET') return json(res, 405, { message: 'read-only forge' })
      if (url.pathname === '/api/v1/user') return json(res, 200, { id: 7, login: 'ci-fixture-reader', is_admin: false })
      const match = /^\/api\/v1\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname)
      const source = repositories.find(({ repo }) => repo === match?.[1])
      if (!source) return json(res, 404, { message: 'unknown repository' })
      const tail = match?.[2] ?? ''
      const base = publicForge + '/' + source.repo
      const metadata = { id: Number(source.id), name: source.repo.split('/')[1], full_name: source.repo,
        default_branch: source.branch, html_url: base, empty: false, has_pull_requests: true, private: true, owner: { id: 100, login: 'owner' } }
      if (!tail) return json(res, 200, metadata)
      const protection = { branch_name: source.branch, protected: source.approvals !== null,
        required_approvals: source.approvals, enable_status_check: source.checks.length > 0,
        status_check_contexts: source.checks }
      const page = Number(url.searchParams.get('page') ?? 1)
      const first = source.pages[0]
      const item = source.pages[page - 1]
      const commit = (entry: typeof first) => ({
        id: entry.sha, sha: entry.sha, html_url: base + '/commit/' + entry.sha,
        message: entry.title, timestamp: updatedAt,
        commit: { message: entry.title, author: { date: updatedAt }, committer: { date: updatedAt } },
        created: updatedAt
      })
      const pull = (entry: typeof first) => ({
        number: entry.pr, title: entry.title, state: 'open', html_url: base + '/pulls/' + entry.pr,
        updated_at: updatedAt, created_at: updatedAt, merged: false,
        base: { ref: source.branch, sha: first.sha, repo: metadata },
        head: { ref: entry.ref, sha: entry.sha, repo: metadata }
      })
      const paged = (row: unknown) => {
        if (page < source.pages.length) {
          const next = new URL(url)
          next.searchParams.set('page', String(page + 1))
          res.setHeader('link', '<' + next.pathname + next.search + '>; rel="next"')
        }
        json(res, 200, row ? [row] : [])
      }
      if (tail === '/branches/' + source.branch) {
        return json(res, 200, { name: source.branch, commit: commit(first), ...protection })
      }
      if (tail === '/pulls') return paged(item && pull(item))
      if (tail === '/commits') return paged(item && commit(item))
      if (tail === '/releases') return json(res, 200, [])
      const entry = source.pages.find(entry => tail.split('/').includes(entry.sha))
      if (entry) {
        const commitPath = '/commits/' + entry.sha
        const status = { id: entry.pr, context: entry.context, status: entry.state, state: entry.state,
          description: entry.description, updated_at: updatedAt, created_at: updatedAt,
          target_url: base + '/actions/runs/' + entry.pr }
        if (tail === commitPath + '/status') return json(res, 200, { sha: entry.sha, repository: metadata, state: entry.state, statuses: [status] })
      }
      json(res, 404, { message: 'unsupported forge path' })
    })
    const source = repositories[0]
    const identity = { id: source.id, repo: source.repo }
    const base = '/v1/repos/' + source.id
    const upstream = await serve(operationToken, 'Bearer', operationRequests, cleanups, async (req, res, url, request) => {
      if (req.method === 'GET' && url.pathname === base + '/status') {
        return json(res, 200, { ...identity, can_retry: true, logs: true, ...operationRows })
      }
      const entry = source.pages.find(({ sha }) => ['main', 'pr'].some(kind => url.pathname.startsWith(base + '/builds/' + kind + '/' + sha + '/')))
      if (entry && req.method === 'GET' && url.pathname.endsWith('/log')) {
        return json(res, 200, { ...identity, text: logText, truncated: false })
      }
      if (entry && req.method === 'POST' && url.pathname.endsWith('/retry')) {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk)
        request.body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        return json(res, 200, { ...identity, status: 'queued' })
      }
      json(res, 404, { message: 'operation build or repo not found' })
    })
    const tokenFile = join(dir, 'operations-token')
    const sourcesFile = join(dir, 'sources.json')
    writeFileSync(tokenFile, operationToken, { mode: 0o600 })
    writeFileSync(sourcesFile, JSON.stringify([{ ...identity, ci: { url: upstream, token_file: tokenFile, retry: true }, cd: [] }]),
      { mode: 0o600 })
    return {
      projectEnv: {
        GITEA_URL: forge, GITEA_PUBLIC_URL: publicForge, GITEA_BOT: 'ci-fixture-reader', GITEA_BOT_UID: '7',
        GITEA_READONLY_PAT: pat, GITEA_TOKEN_KEY: randomBytes(32).toString('base64'), CLOISTER_CI_SOURCES_FILE: sourcesFile
      },
      forgeRequests, operationRequests, close
    }
  } catch (error) {
    await close()
    throw error
  }
}
