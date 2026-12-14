import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { Problem } from './access.ts'
import type { GiteaClient } from './gitea-client.ts'

const pageSize = 20
const maxPage = 1000000

function nextPage(headers: Headers, page: number) {
  const hasMore = headers.get('x-hasmore')
  const hasNext = hasMore === 'true' || (hasMore !== 'false' && (
    headers.get('link')?.includes('rel="next"') || Number(headers.get('x-total-count')) > page * pageSize
  ))
  return hasNext && page < maxPage ? page + 1 : null
}

type Release = { draft: boolean; tag_name: string; name: string; published_at: string; prerelease: boolean }

export function registerReleaseReads(app: FastifyInstance, db: Db, client: GiteaClient,
  authenticate: (req: FastifyRequest) => Promise<string>) {
  app.get('/v1/project/release-sources/:id/versions', async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const actor = await authenticate(req)
    const { id } = req.params as { id: string }
    const page = Number((req.query as { page?: string }).page ?? '1')
    if (!/^\d{1,19}$/.test(id) || !Number.isSafeInteger(page) || page < 1 || page > maxPage)
      throw new Problem(400, 'invalid release source or page')
    const binding = async () => (await db.query(
      `SELECT r.repo FROM project_repos r JOIN project_members m ON m.project_id=r.project_id
       WHERE r.upstream_id::text=$1 AND m.user_id=$2`, [id, actor]
    )).rows[0]?.repo as string | undefined
    const repo = await binding()
    if (!repo) throw new Problem(404, 'release source not found')
    if (reply.raw.destroyed) return
    const api = await client.authorized()
    const path = '/repos/' + repo.split('/').map(encodeURIComponent).join('/')
    const checkIdentity = async () => {
      const upstream = await api.request(path)
      if (String(upstream?.id) !== id || typeof upstream.full_name !== 'string' || upstream.full_name.toLowerCase() !== repo.toLowerCase())
        throw new Problem(409, 'repository identity changed')
      return upstream
    }
    const upstream = await checkIdentity()
    if (reply.raw.destroyed) return
    const response = await api.response(path + '/releases?draft=false&limit=' + pageSize + '&page=' + page)
    if (!response.ok || reply.raw.destroyed) {
      await response.body?.cancel()
      if (reply.raw.destroyed) return
      throw new Problem(502, 'release listing unavailable')
    }
    const rows: unknown = await response.json().catch(() => null)
    if (reply.raw.destroyed) return
    if (!Array.isArray(rows) || rows.length > pageSize) throw new Problem(502, 'invalid release listing')
    // The upstream listing is addressed by name. A rename or a local rebind during the request must not disclose another repository.
    await checkIdentity()
    if (await binding() !== repo) throw new Problem(404, 'release source no longer available')
    const candidate = client.config.browserUrl ?? upstream.html_url
    const repoUrl = typeof candidate === 'string' ? URL.parse(candidate) : null
    if (!repoUrl || !['http:', 'https:'].includes(repoUrl.protocol) || repoUrl.username || repoUrl.password || /[?#]/.test(repoUrl.href))
      throw new Problem(502, 'invalid repository URL')
    const base = repoUrl.pathname.replace(/\/+$/, '')
    if (client.config.browserUrl) repoUrl.pathname = base + '/' + repo
    else if (!base.toLowerCase().endsWith('/' + repo.toLowerCase())) throw new Problem(502, 'invalid repository URL')
    const versions = rows.filter((r): r is Release => r?.draft === false && typeof r.tag_name === 'string' && r.tag_name.length > 0)
      .map(r => ({
        tag: r.tag_name, name: r.name, published_at: r.published_at, prerelease: r.prerelease === true,
        url: repoUrl.href.replace(/\/$/, '') + '/releases/tag/' + encodeURIComponent(r.tag_name)
      }))
    return reply.send({ versions, next_page: nextPage(response.headers, page) })
  })
}
