import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { Problem } from './access.ts'
import type { GiteaClient } from './gitea-client.ts'

export function registerReleaseReads(app: FastifyInstance, db: Db, client: GiteaClient,
  authenticate: (req: FastifyRequest) => Promise<string>) {
  app.get('/v1/project/release-sources/:id/versions', async (req, reply) => {
    const actor = await authenticate(req)
    const { id } = req.params as { id: string }
    const page = Number((req.query as { page?: string }).page ?? '1')
    if (!/^\d{1,19}$/.test(id) || !Number.isSafeInteger(page) || page < 1 || page > 1000000)
      throw new Problem(400, 'invalid release source or page')
    const binding = async () => (await db.query(
      `SELECT r.repo FROM project_repos r JOIN project_members m ON m.project_id=r.project_id
       WHERE r.upstream_id::text=$1 AND m.user_id=$2`, [id, actor]
    )).rows[0]?.repo as string | undefined
    const repo = await binding()
    if (!repo) throw new Problem(404, 'release source not found')
    const api = await client.authorized()
    const path = '/repos/' + repo.split('/').map(encodeURIComponent).join('/')
    const checkIdentity = async () => {
      const upstream = await api.request(path)
      if (String(upstream.id) !== id || upstream.full_name?.toLowerCase() !== repo.toLowerCase())
        throw new Problem(409, 'repository identity changed')
      return upstream
    }
    const upstream = await checkIdentity()
    const response = await api.response(path + '/releases?draft=false&limit=20&page=' + page)
    if (!response.ok) throw new Problem(502, 'release listing unavailable')
    const rows = await response.json() as { draft: boolean; tag_name: string; name: string; published_at: string; prerelease: boolean }[]
    // The upstream listing is addressed by name. A rename or a local rebind during the request must not disclose another repository.
    await checkIdentity()
    if (await binding() !== repo) throw new Problem(404, 'release source no longer available')
    const repoUrl = new URL(client.config.browserUrl ? client.config.browserUrl + '/' + repo : upstream.html_url)
    if (!['http:', 'https:'].includes(repoUrl.protocol) || repoUrl.username || repoUrl.password)
      throw new Problem(502, 'invalid repository URL')
    const versions = rows.filter(r => r.draft === false && r.tag_name).map(r => ({
      tag: r.tag_name, name: r.name, published_at: r.published_at, prerelease: r.prerelease === true,
      url: repoUrl.href.replace(/\/$/, '') + '/releases/tag/' + encodeURIComponent(r.tag_name)
    }))
    return reply.header('cache-control', 'private, no-store').send({
      versions, next_page: response.headers.get('link')?.includes('rel="next"') ? page + 1 : null
    })
  })
}
