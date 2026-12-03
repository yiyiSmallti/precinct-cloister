import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { tx } from '@precinct/cloister-access/db'
import { member, Problem } from './access.ts'
import { digest, GiteaClient, humanGiteaAction, slug } from './gitea-client.ts'
import type { GiteaConfig } from './gitea-client.ts'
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
  await client.verifyIdentity()
  registerReleaseReads(app, db, client, authenticate)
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
  app.post('/v1/projects/:project/repos', async (req) => {
    await member(db, slug((req.params as any).project), await authenticate(req), true)
    throw humanGiteaAction()
  })
  gitRoutes(app, client)
  app.get('/v1/projects/:project/repos/:owner/:name/branch', async (req) => {
    const issue = await worker(client, req, 'push')
    return { branch: issue.branch }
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
