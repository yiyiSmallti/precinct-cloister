import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { tx } from '@precinct/cloister-access/db'
import { member, obj, Problem } from './access.ts'
import { digest, GiteaClient, json, protection, slug } from './gitea-client.ts'
import type { GiteaConfig } from './gitea-client.ts'
import { gitRoutes, worker } from './gitea-git.ts'
import { cleanup, marker, ours, reconcile, retirePrevious, snapshot } from './gitea-sync.ts'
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
  app.decorate('retireWithdrawnPulls', async (issue: string) => {
    const { rows } = await db.query(
      'SELECT generation FROM gitea_pulls WHERE issue_id=$1 AND terminal IS NULL ORDER BY generation',
      [issue]
    )
    if (!rows.length) return
    const api = await client.authorized()
    for (const row of rows) await tx(db, (q) => snapshot(q, api, onEvent, issue, row.generation))
  })
  const callback = config.publicUrl + '/v1/project/gitea/oauth/callback'
  app.post('/v1/project/gitea/oauth/start', async (req) => {
    if ((await authenticate(req)) !== config.admin) throw new Problem(403, 'organization administrator required')
    const state = randomBytes(32).toString('base64url'),
      verifier = randomBytes(40).toString('base64url')
    await db.query('DELETE FROM gitea_authorizations WHERE expires<=now()')
    await db.query('INSERT INTO gitea_authorizations(state,verifier) VALUES ($1,$2)', [
      digest(state),
      client.seal({ verifier })
    ])
    const query = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: callback,
      state,
      response_type: 'code',
      scope: 'write:repository read:user write:issue',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url')
    })
    return { url: config.url + '/login/oauth/authorize?' + query }
  })
  app.get('/v1/project/gitea/oauth/callback', async (req, reply) => {
    const { state, code } = req.query as any
    if (typeof state !== 'string' || typeof code !== 'string')
      throw new Problem(400, 'authorization code and state required')
    const row = (
      await db.query('DELETE FROM gitea_authorizations WHERE state=$1 AND expires>now() RETURNING verifier', [
        digest(state)
      ])
    ).rows[0]
    if (!row) throw new Problem(403, 'invalid or expired OAuth state')
    await client.installGrant(
      await client.exchange({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callback,
        code_verifier: client.unseal(row.verifier).verifier
      })
    )
    return reply.header('cache-control', 'no-store').send({ authorized: true })
  })
  app.post('/v1/projects/:project/repos', async (req, reply) => {
    const project = slug((req.params as any).project),
      actor = await authenticate(req)
    await member(db, project, actor, true)
    const input = obj(req.body),
      repo = slug(input.owner) + '/' + slug(input.repo),
      reviewer = input.reviewer ? slug(input.reviewer) : null
    const api = await client.authorized(),
      base = '/repos/' + repo
    const upstream = await api.request(base)
    if (upstream.full_name !== repo) throw new Problem(409, 'use canonical Gitea owner/name')
    const grant = await api.response(base + '/collaborators/' + api.login(actor) + '/permission')
    if (
      grant.status === 404 ||
      (grant.ok && !['owner', 'admin'].includes(((await grant.json()) as any).permission))
    )
      throw new Problem(403, 'binding requires Gitea repository administration')
    if (!grant.ok) throw new Problem(502, 'cannot verify upstream repository rights')
    await protection(api, repo)
    await tx(db, async (q) => {
      await member(q, project, actor, true)
      if (reviewer) await member(q, project, reviewer)
      await q.query('SELECT pg_advisory_xact_lock($1::bigint)', [upstream.id])
      const existing = (
        await q.query('SELECT * FROM project_repos WHERE upstream_id=$1 OR (project_id=$2 AND repo=$3)', [
          upstream.id,
          project,
          repo
        ])
      ).rows[0]
      if (
        existing &&
        (existing.project_id !== project || existing.repo !== repo || existing.upstream_id !== String(upstream.id))
      )
        throw new Problem(409, 'repository already bound or replaced')
      const hook = {
        type: 'gitea',
        active: true,
        events: [
          'pull_request',
          'pull_request_sync',
          'pull_request_review_approved',
          'pull_request_review_rejected',
          'pull_request_review_comment',
          'pull_request_review',
          'pull_request_comment',
          'issue_comment',
          'status',
          'workflow_run'
        ],
        config: { url: config.hookUrl, content_type: 'json', secret: api.hookKey(upstream.id) }
      }
      const previous = (await api.pages(base + '/hooks')).find(
        (h) => h.type === 'gitea' && h.config?.url === config.hookUrl
      )
      await api.request(
        base + '/hooks' + (previous ? '/' + previous.id : ''),
        json(previous ? 'PATCH' : 'POST', hook)
      )
      await q.query(
        'INSERT INTO project_repos(project_id,repo,upstream_id,reviewer) VALUES ($1,$2,$3,$4) ON CONFLICT(project_id,repo) DO UPDATE SET reviewer=excluded.reviewer',
        [project, repo, upstream.id, reviewer]
      )
    })
    return reply.code(201).send({ project_id: project, repo, reviewer })
  })
  gitRoutes(app, client, onEvent)
  app.get('/v1/projects/:project/repos/:owner/:name/branch', async (req) => {
    const issue = await worker(client, req, 'push')
    return { branch: issue.branch }
  })
  app.post('/v1/projects/:project/repos/:owner/:name/pulls', async (req) => {
    const issue = await worker(client, req, 'pr'),
      branch = issue.branch,
      path = '/repos/' + issue.repo
    const api = await client.authorized()
    if (String((await api.request(path)).id) !== issue.upstream_id)
      throw new Problem(409, 'repository identity changed')
    await protection(api, issue.repo)
    const claim = await tx(db, async (q) => {
      const current = (await q.query('SELECT * FROM issues WHERE id=$1 FOR UPDATE', [issue.id])).rows[0]
      if (current.generation !== issue.generation || current.ticket_id !== issue.ticket_id)
        throw new Problem(403, 'assignment changed')
      await q.query(
        'INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(issue_id,generation) DO NOTHING',
        [issue.id, issue.generation, issue.ticket_id, issue.project_id, issue.repo, branch]
      )
      return (
        await q.query('SELECT * FROM gitea_pulls WHERE issue_id=$1 AND generation=$2', [
          issue.id,
          issue.generation
        ])
      ).rows[0]
    })
    return tx(db, async (q) => {
      await q.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id])
      await worker(api, req, 'pr', q)
      await retirePrevious(q, api, onEvent, issue)
      const find = async () =>
        (await api.pages(path + '/pulls?state=open')).find((p) =>
          ours(p, { ...claim, upstream_id: issue.upstream_id }, api)
        )
      let pr = claim.pr ? await api.request(path + '/pulls/' + claim.pr) : await find()
      if (!pr) {
        const body =
          issue.body +
          '\n\n' +
          config.publicUrl +
          '/v1/projects/' +
          issue.project_id +
          '/issues/' +
          issue.id +
          '\n' +
          marker(claim)
        const res = await api.response(
          path + '/pulls',
          json('POST', { head: branch, base: 'main', title: issue.title, body })
        )
        pr = res.ok ? await res.json() : res.status === 409 || res.status === 422 ? await find() : null
        if (!pr) throw new Problem(409, 'cannot open PR for the current branch and generation')
      }
      if (!ours(pr, { ...claim, upstream_id: issue.upstream_id }, api))
        throw new Problem(409, 'pull request does not belong to the current assignment')
      const reviewer = api.login(issue.reviewer ?? issue.creator)
      if (!pr.requested_reviewers?.some((u: any) => u.login === reviewer)) {
        const reviews = await api.pages(path + '/pulls/' + pr.number + '/reviews')
        if (!reviews.some((r) => r.user?.login === reviewer))
          await api.request(
            path + '/pulls/' + pr.number + '/requested_reviewers',
            json('POST', { reviewers: [reviewer] })
          )
      }
      await snapshot(q, api, onEvent, issue.id, issue.generation)
      return { kind: 'code', repo: issue.repo, branch, pr: pr.number }
    })
  })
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
        for (const row of rows) await snapshot(q, api, onEvent, row.issue_id, row.generation)
      })
      await cleanup(api)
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
  return { installGrant: client.installGrant.bind(client), reconcile: () => reconcile(client, onEvent) }
}
