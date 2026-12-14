import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { tx } from '@precinct/cloister-access/db'
import { audit } from '@precinct/cloister-access/audit'
import { member, obj, Problem } from './access.ts'
import { digest, GiteaClient, humanGiteaAction, slug } from './gitea-client.ts'
import type { GiteaConfig } from './gitea-client.ts'
import { registerCi } from './ci.ts'
import { registerReleaseReads } from './releases.ts'
import { gitRoutes, worker } from './gitea-git.ts'
import { reconcile, snapshot } from './gitea-sync.ts'
import type { GiteaCallback } from './gitea-events.ts'
export { giteaConfigFromEnv } from './gitea-client.ts'
export type { GiteaEvent } from './gitea-events.ts'

interface Options {
  db: Db
  config: GiteaConfig
  authenticate: (req: FastifyRequest) => Promise<string>
  onEvent: GiteaCallback
}
export async function registerGitea(app: FastifyInstance, { db, config, authenticate, onEvent }: Options) {
  const client = new GiteaClient(db, config)
  const readerId = await client.verifyIdentity()
  async function ownerAccount(actor: string) {
    const mapped = [...(config.reviewAuthors ?? [])].filter(([, u]) => u.member === actor)
    if (mapped.length > 1) throw new Problem(403, '请为当前成员关联唯一的 Gitea 账号')
    if (mapped.length === 1) return { id: mapped[0][0], login: mapped[0][1].login }
    // Invited members can be provisioned after the service started.
    const { rows } = await db.query('SELECT forge_uid, gitea_login FROM forge_member_mappings WHERE org_user_id=$1', [actor])
    const id = Number(rows[0]?.forge_uid), login = rows[0]?.gitea_login
    const reserved = [readerId, config.setupBots?.ci?.id, config.setupBots?.reviewer?.id]
    if (!Number.isSafeInteger(id) || id <= 1 || !login || config.reviewAuthors?.has(id) || reserved.includes(id))
      throw new Problem(403, '请先为当前成员关联 Gitea 账号')
    return { id, login: slug(login) }
  }
  registerReleaseReads(app, db, client, authenticate)
  registerCi(app, db, client, authenticate)
  app.decorate('retireWithdrawnPulls', async (issue: string) => {
    const { rows } = await db.query(
      'SELECT generation FROM gitea_pulls WHERE issue_id=$1 AND terminal IS NULL ORDER BY generation',
      [issue]
    )
    if (!rows.length) return
    const api = await client.authorized()
    for (const row of rows) await tx(db, (q) => snapshot(q, api, onEvent, issue, row.generation))
  })
  app.post('/v1/project/gitea/oauth/start', async (req) => {
    await authenticate(req)
    throw humanGiteaAction()
  })
  app.get('/v1/project/gitea/oauth/callback', async () => { throw humanGiteaAction() })
  // Return public identities only. Repository writes use the member's own
  // Gitea authorization on the device, never the project's reader.
  app.get('/v1/projects/:project/repo-setup', async req => {
    const actor = await authenticate(req)
    await member(db, slug((req.params as any).project), actor, true)
    const owner = await ownerAccount(actor)
    if (!config.browserUrl) throw new Problem(503, '请配置 Gitea 网页地址')
    const account = (u?: {id: number; login: string}) => u && ({id:u.id, login:u.login})
    return {
      base_url: config.browserUrl, owner, reader: {id:readerId, login:config.bot},
      ci: account(config.setupBots?.ci), reviewer: account(config.setupBots?.reviewer),
    }
  })
  app.post('/v1/projects/:project/repos', async (req) => {
    const project = slug((req.params as any).project)
    const actor = await authenticate(req)
    await member(db, project, actor, true)
    const b = obj(req.body)
    const owner = slug(b.owner), repo = owner + '/' + slug(b.repo)
    const reviewer = b.reviewer ? slug(b.reviewer) : null
    // Link an existing private repository locally. Never create hooks, grant access
    // or push with the service account. A login alone is not proof of ownership.
    const identity = await ownerAccount(actor)
    if (identity.login !== owner) throw new Problem(403, '只能绑定本人已关联的 Gitea 账号名下的仓库')
    const res = await client.response('/repos/' + repo)
    if (!res.ok) {
      await res.body?.cancel()
      if ([403, 404].includes(res.status))
        throw new Problem(403, '请核对仓库名称，并在 Gitea 给 ' + config.bot + ' 添加只读权限')
      throw new Problem(502, 'Gitea 仓库查询失败')
    }
    const upstream = await res.json()
    if (upstream?.owner?.id !== identity.id || upstream.owner.login !== owner ||
        upstream.full_name !== repo || !Number.isSafeInteger(upstream.id) || upstream.id <= 0 ||
        upstream.private !== true || upstream.archived !== false || upstream.mirror !== false ||
        upstream.permissions?.pull !== true)
      throw new Problem(403, '仅支持绑定本人名下可读、未归档的私有非镜像仓库')
    return tx(db, async c => {
      await c.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [project])
      await member(c, project, actor, true)
      const linked = await c.query(
        `INSERT INTO project_repos(project_id,repo,upstream_id,reviewer)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING repo,reviewer`,
        [project, repo, upstream.id, reviewer])
      if (!linked.rowCount) throw new Problem(409, '该仓库已绑定，请刷新项目')
      await audit(c, { origin: 'project', actor, action: 'project.repo.bind', resource: 'project:' + project, reason: repo })
      return linked.rows[0]
    })
  })
  gitRoutes(app, client)
  app.get('/v1/projects/:project/repos/:owner/:name/branch', async (req) => {
    const issue = await worker(client, req, 'push')
    return { branch: issue.branch }
  })
  // ADR 0008 (members push themselves): the assignee's device asks where its local alcove/issue-<id>
  // branch goes. The server computes the branch (generation-fenced) and hands over the repo coordinates;
  // pushing uses the member's own local git credentials — Cloister holds no Gitea write credential.
  app.get('/v1/projects/:project/issues/:id/branch', async (req) => {
    const actor = await authenticate(req)
    const p = req.params as Record<string, string>
    const i = (
      await db.query('SELECT * FROM issues WHERE id=$1 AND project_id=$2', [p.id, slug(p.project)])
    ).rows[0]
    if (!i) throw new Problem(404, 'issue not found')
    if (i.assignee !== actor) throw new Problem(403, 'only the assignee may push for this issue')
    if (i.kind !== 'code' || !i.repo) throw new Problem(409, 'issue is not a code delivery')
    // The start gate: in_progress means the dispatch left 待确认 — assigned/running/waiting/blocked/review.
    if (!['running', 'waiting', 'blocked', 'review'].includes(i.state)) throw new Problem(409, 'issue not started')
    const branch = i.generation === 1 ? 'issue-' + i.id : 'issue-' + i.id + '-g' + i.generation
    const origin = (config.browserUrl ?? config.url).replace(/\/$/, '')
    const info = await client.request('/repos/' + i.repo).catch(() => null)
    const base = typeof info?.default_branch === 'string' && info.default_branch ? info.default_branch : 'main'
    return {
      branch,
      base,
      repo: {
        owner: i.repo.split('/')[0],
        name: i.repo.split('/')[1],
        clone_url: origin + '/' + i.repo + '.git',
        web_url: origin + '/' + i.repo
      }
    }
  })
  app.post('/v1/projects/:project/repos/:owner/:name/pulls', async () => { throw humanGiteaAction() })
  app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json')
    hooks.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 },
      (_req, body, done) => done(null, body)
    )
    hooks.post('/v1/project/gitea/webhook', async (req, reply) => {
      const raw = req.body as Buffer,
        sig = req.headers['x-gitea-signature'],
        delivery = req.headers['x-gitea-delivery'],
        event = req.headers['x-gitea-event-type']
      if (
        typeof sig !== 'string' ||
        !/^([0-9a-f]{64})$/.test(sig) ||
        typeof delivery !== 'string' ||
        !delivery ||
        delivery.length > 128 ||
        typeof event !== 'string'
      )
        throw new Problem(401, 'signed Gitea delivery required')
      let payload
      try {
        payload = JSON.parse(raw.toString())
      } catch {
        throw new Problem(400, 'invalid webhook JSON')
      }
      const id = payload?.repository?.id
      if (
        !Number.isSafeInteger(id) ||
        !timingSafeEqual(Buffer.from(sig, 'hex'), createHmac('sha256', client.hookKey(id)).update(raw).digest())
      )
        throw new Problem(401, 'invalid webhook signature')
      const bound = (await db.query('SELECT * FROM project_repos WHERE upstream_id=$1', [id])).rows[0]
      if (!bound || bound.repo !== payload.repository.full_name) throw new Problem(404, 'unbound repository')
      const hash = digest(raw),
        api = await client.authorized()
      await tx(db, async (q) => {
        const inserted = await q.query(
          'INSERT INTO gitea_deliveries(upstream_id,delivery,digest,event) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [id, delivery, hash, event]
        )
        if (!inserted.rowCount) {
          const seen = (
            await q.query('SELECT digest FROM gitea_deliveries WHERE upstream_id=$1 AND delivery=$2', [
              id,
              delivery
            ])
          ).rows[0]
          if (seen.digest !== hash) throw new Problem(409, 'delivery ID reused with different payload')
          return
        }
        const pr = payload.pull_request,
          number =
            pr?.number ?? (payload.issue?.pull_request ? payload.issue.number : null) ?? payload.number ?? null
        const sha = payload.sha ?? payload.workflow_run?.head_sha ?? null
        if (!/^(pull_request($|_)|issue_comment$|status$|workflow_run$)/.test(event)) return
        const rows = (
          await q.query(
            `SELECT issue_id,generation FROM gitea_pulls WHERE project_id=$1 AND repo=$2 AND terminal IS NULL
          AND ((pr=$3 OR (pr IS NULL AND branch=$4)) OR ($3 IS NULL AND sha=$5)) ORDER BY issue_id`,
            [bound.project_id, bound.repo, number, pr?.head?.ref ?? null, sha]
          )
        ).rows
        // ADR 0008: a member opens the PR themselves after pushing. There is no pre-claimed row (the
        // machine never pushes), so discover it from the branch name — the server-computed, generation-
        // fenced issue-<id>[-g<N>] only the assignee was told — and bind it before the first snapshot.
        if (!rows.length && pr?.number && ['opened', 'reopened'].includes(payload.action) && typeof pr.head?.ref === 'string') {
          const m = /^issue-([0-9a-f-]{36})(?:-g(\d+))?$/.exec(pr.head.ref)
          if (m) {
            const issue = (
              await q.query(
                `SELECT i.*, r.upstream_id FROM issues i JOIN project_repos r ON r.project_id=i.project_id AND r.repo=i.repo
                WHERE i.id=$1 AND i.project_id=$2 AND i.kind='code' AND i.repo=$3 AND i.state NOT IN ('closed','completed') FOR UPDATE`,
                [m[1], bound.project_id, bound.repo]
              )
            ).rows[0]
            const gen = m[2] ? Number(m[2]) : 1
            // The base is the repo's default branch — the same answer the branch endpoint gives (payload
            // first, then the same live lookup it uses), so discovery and the push instructions agree.
            const base =
              (typeof pr.base.repo?.default_branch === 'string' && pr.base.repo.default_branch) ||
              (await api.request('/repos/' + bound.repo).then((r: any) => r?.default_branch).catch(() => null)) ||
              'main'
            if (issue && issue.generation === gen && issue.ticket_id &&
                String(issue.upstream_id) === String(id) &&
                String(pr.head.repo?.id) === String(id) && String(pr.base.repo?.id) === String(id) &&
                pr.base?.ref === base) {
              // sha stays NULL: the first snapshot sees the head arrive and emits 'opened', like a claimed row.
              await q.query(
                `INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch,pr,opened_by_human,base)
                VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8) ON CONFLICT (issue_id,generation) DO NOTHING`,
                [issue.id, gen, issue.ticket_id, bound.project_id, bound.repo, pr.head.ref, pr.number, base]
              )
              rows.push({ issue_id: issue.id, generation: gen })
            }
          }
        }
        for (const row of rows) await snapshot(q, api, onEvent, row.issue_id, row.generation)
      })
      return reply.code(204).send()
    })
  })
  let busy = false
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      await reconcile(client, onEvent)
    } catch {
      app.log.error('Gitea reconciliation failed')
    } finally {
      busy = false
    }
  }, 300000)
  timer.unref()
  app.addHook('onClose', async () => clearInterval(timer))
  return { reconcile: () => reconcile(client, onEvent) }
}
