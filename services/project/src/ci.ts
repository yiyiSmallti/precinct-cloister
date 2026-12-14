import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { audit } from '@precinct/cloister-access/audit'
import { Problem, obj } from './access.ts'
import type { GiteaClient } from './gitea-client.ts'
import { authorizeCiPreview, ciPreviewUrls, ciSourceForMember, type CiPreviews } from './ci-previews.ts'
import { readBuilds } from './ci-builds.ts'
import { agentRequest, ciSources, operations } from './ci-operations.ts'

const route = '/v1/project/release-sources/:id/ci'

export function registerCi(app: FastifyInstance, db: Db, client: GiteaClient,
  authenticate: (req: FastifyRequest) => Promise<string>) {
  const sources = ciSources()
  const previews = app.hasDecorator('ciPreviews') ? app.getDecorator<CiPreviews>('ciPreviews') : undefined
  if (previews?.config)
    previews.authorize = (target, actor) => authorizeCiPreview(db, client, sources, target, actor)
  // Concurrent board polls can share the same upstream reads. Each caller is still reauthorized.
  const pending = new Map<string, ReturnType<typeof readBuilds>>()
  function historyFor(repo: string, id: string, page: number) {
    const key = JSON.stringify([id, repo, page])
    const active = pending.get(key)
    if (active) return active
    const enabled = !!previews?.config && !!sources.get(id)?.ci
    const task = readBuilds(client, repo, id, page, enabled).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }

  async function access(req: FastifyRequest, owner = false) {
    const actor = await authenticate(req)
    const { id, sha } = req.params as { id: string; sha?: string }
    if (!/^[1-9]\d{0,18}$/.test(id) || (sha !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))
      throw new Problem(400, '仓库或提交标识无效')
    const { repo, project, role } = await ciSourceForMember(db, id, actor)
    if (owner && role !== 'owner') throw new Problem(403, '仅项目负责人可以重跑构建')
    const source = sources.get(id)
    if (source && source.repo !== repo) throw new Problem(409, '构建服务绑定已变更')
    return { id, repo, project, role, source, actor, sha }
  }

  async function recheck(req: FastifyRequest, snapshot: Awaited<ReturnType<typeof access>>) {
    const current = await access(req)
    if (current.project !== snapshot.project || current.repo !== snapshot.repo ||
        current.actor !== snapshot.actor || current.role !== snapshot.role)
      throw new Problem(409, '访问权限或仓库绑定已变更，请刷新')
  }

  app.get(route, async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const page = String((req.query as {page?: string}).page ?? '1')
    if (!/^[1-9]\d{0,5}$/.test(page)) throw new Problem(400, '页码无效')
    const ctx = await access(req)
    const [{ previewHeads, ...history }, status] = await Promise.all([
      historyFor(ctx.repo, ctx.id, Number(page)),
      ctx.source ? operations(ctx.source, ctx.role === 'owner') : null
    ])
    const urls = await ciPreviewUrls(db, ctx.source?.ci ? previews?.config : undefined, ctx, previewHeads)
    const builds = history.builds.map(build => {
      const preview = build.pr === null ? undefined : urls.get(build.pr)
      return { ...build, preview_url: preview?.sha === build.sha ? preview.url : null }
    })
    await recheck(req, ctx)
    return { ...history, builds, operations: status }
  })

  async function build(req: FastifyRequest, retry: boolean) {
    const ctx = await access(req, retry)
    const { kind } = req.params as { kind: string }
    if (kind !== 'pr' && kind !== 'main') throw new Problem(400, '构建类型无效')
    if (!ctx.source?.ci || !ctx.sha || (retry && !ctx.source.ci.retry))
      throw new Problem(404, '仓库未启用此操作')
    const api = await client.authorized()
    const live = await api.request('/repos/' + ctx.repo.split('/').map(encodeURIComponent).join('/'))
    if (String(live.id) !== ctx.id || live.full_name !== ctx.repo)
      throw new Problem(409, '仓库身份已变更')
    await recheck(req, ctx)
    return { ...ctx, agent: ctx.source.ci, source: ctx.source, kind, path: '/builds/' + kind + '/' + ctx.sha }
  }

  app.get(route + '/:kind/:sha/log', async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const ctx = await build(req, false)
    const data = await agentRequest(ctx.source, ctx.agent, ctx.path + '/log')
    if (typeof data.text !== 'string') throw new Problem(502, '日志格式错误')
    await recheck(req, ctx)
    return { text: data.text, truncated: data.truncated === true }
  })

  app.post(route + '/:kind/:sha/retry', async (req, reply) => {
    reply.header('cache-control', 'private, no-store')
    const ctx = await build(req, true)
    const { request_id } = obj(req.body)
    if (typeof request_id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request_id))
      throw new Problem(400, '请求标识无效')
    await audit(db, { origin: 'project', actor: ctx.actor, action: 'project.ci.retry.requested',
      resource: 'project:' + ctx.project, reason: [ctx.id, ctx.kind, ctx.sha, request_id].join(' ') })
    const data = await agentRequest(ctx.source, ctx.agent, ctx.path + '/retry', { actor: ctx.actor, request_id })
    if (typeof data.status !== 'string' || !data.status.trim()) throw new Problem(502, '重跑结果未知，请核对构建记录')
    return { status: data.status.slice(0, 60), request_id }
  })
}
