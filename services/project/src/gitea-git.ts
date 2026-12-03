import { verify } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Readable } from 'node:stream'
import { tx, type Queryable } from '@precinct/cloister-access/db'
import { Problem } from './access.ts'
import { GiteaClient, humanGiteaAction, slug } from './gitea-client.ts'

export async function worker(
  client: GiteaClient,
  req: FastifyRequest,
  op: 'push' | 'pr',
  q: Queryable = client.db
) {
  const p = req.params as any,
    project = slug(p.project),
    repo = slug(p.owner) + '/' + slug(p.name)
  const token = /^Bearer ([\w.-]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
  const [header, body, signature, ...rest] = token.split('.')
  if (
    rest.length ||
    !signature ||
    !verify(null, Buffer.from(header + '.' + body), client.config.businessKey, Buffer.from(signature, 'base64url'))
  )
    throw new Problem(401, 'invalid business token')
  const h = JSON.parse(Buffer.from(header, 'base64url').toString()),
    c = JSON.parse(Buffer.from(body, 'base64url').toString()),
    now = Math.floor(Date.now() / 1000)
  if (
    h.alg !== 'EdDSA' ||
    c.iss !== 'cloister-orchestrator' ||
    c.org_id !== client.config.orgId ||
    !Number.isSafeInteger(c.iat) ||
    !Number.isSafeInteger(c.exp) ||
    c.exp <= now ||
    c.iat > now ||
    c.exp - c.iat > 3600
  )
    throw new Problem(401, 'expired or invalid business token')
  if (
    c.scope !== 'repo.' + op + ':' + project + '/' + repo ||
    c.project_id !== project ||
    !Number.isInteger(c.generation) ||
    !Number.isInteger(c.run) ||
    !c.assignment_id
  )
    throw new Problem(403, 'wrong worker scope or context')
  const row = (
    await q.query(
      `SELECT i.*,r.upstream_id,r.reviewer,
        (SELECT p.branch FROM gitea_pulls p WHERE p.issue_id=i.id AND p.generation=i.generation) AS branch
      FROM tasks t JOIN issues i ON i.id=$2 AND i.ticket_id=t.spec->>'ticket_id' AND i.assignee=t.org_user_id
    JOIN project_members m ON m.project_id=i.project_id AND m.user_id=i.assignee
    JOIN users u ON u.org_user_id=m.user_id AND u.left_at IS NULL
    JOIN project_repos r ON r.project_id=i.project_id AND r.repo=i.repo
    WHERE t.task_id=$1 AND i.project_id=$3 AND i.repo=$4 AND i.generation=$5 AND i.kind='code' AND i.review
      AND i.state IN ('running','review','assigned','waiting','blocked') AND t.org_user_id=$6 AND t.state='running' AND t.run=$7
      AND t.spec->>'org_id'=$8 AND t.spec#>>'{executor,kind}'='cloud'
      AND t.spec->'project' @> $9::jsonb
      AND NOT EXISTS(SELECT 1 FROM policy_layers WHERE level='edition' AND rules#>>'{projects,enabled}'='false') FOR SHARE OF t,i,m,u,r`,
      [
        c.task_id,
        c.issue_id,
        project,
        repo,
        c.generation,
        c.sub,
        c.run,
        c.org_id,
        JSON.stringify({
          project_id: project,
          issue_id: c.issue_id,
          generation: c.generation,
          assignment_id: c.assignment_id,
          kind: 'code',
          repo
        })
      ]
    )
  ).rows[0]
  if (!row) throw new Problem(403, 'inactive task, assignment, or repository binding')
  // Two consecutive assignments can share a Ticket while an old task is winding down.
  const changed = (
    await q.query(
      `SELECT change FROM bot_changes WHERE org_user_id=$1 AND change->>'table'='ticket'
       AND (change->'pk'=to_jsonb($2::text) OR change->'pk'=jsonb_build_object('id',$2::text))
       ORDER BY seq DESC LIMIT 1`,
      [row.assignee, row.ticket_id]
    )
  ).rows[0]?.change
  const value = changed?.op !== 'delete' && changed?.row?.value
  const ticket = typeof value === 'string' ? JSON.parse(value) : value
  if (ticket?.origin?.triggerId !== row.trigger_id || ticket?.assignments?.at(-1)?.id !== c.assignment_id)
    throw new Problem(403, 'superseded worker assignment')
  row.branch ??= row.generation === 1 ? 'issue-' + row.id : 'issue-' + row.id + '-g' + row.generation
  return row
}
export function gitRoutes(app: FastifyInstance, client: GiteaClient) {
  const base = '/cloister/git/:project/:owner/:name.git'
  const type = 'application/x-git-upload-pack-request'
  app.addContentTypeParser([type, 'application/x-git-receive-pack-request'], {
    parseAs: 'buffer', bodyLimit: 64 * 1024 * 1024
  }, (_req, body, done) => done(null, body))
  app.post(base + '/git-receive-pack', async () => { throw humanGiteaAction() })
  for (const path of ['info/refs', 'git-upload-pack']) {
    const discovery = path === 'info/refs'
    app.route({
      method: discovery ? 'GET' : 'POST',
      url: base + '/' + path,
      bodyLimit: 64 * 1024 * 1024,
      handler: async (req, reply) => {
        const query = req.query as Record<string, string>
        if (discovery && query.service === 'git-receive-pack') throw humanGiteaAction()
        if (Object.keys(query).length !== (discovery ? 1 : 0) ||
            (discovery && query.service !== 'git-upload-pack')) throw new Problem(400, 'invalid git service')
        const encoding = req.headers['content-encoding']
        if (!discovery && (req.headers['content-type'] !== type || (encoding && encoding !== 'gzip')))
          throw new Problem(415, 'unsupported git encoding')
        const result = await tx(client.db, async (q) => {
          const issue = await worker(client, req, 'push', q)
          const identity = await client.request('/repos/' + issue.repo)
          if (String(identity.id) !== issue.upstream_id) throw new Problem(409, 'repository identity changed')
          const res = await client.uploadPack(issue.repo, discovery, req.body as Buffer<ArrayBuffer>, encoding)
          if (!res.ok || !res.body) throw new Problem(502, 'Gitea git upload-pack returned ' + res.status)
          return Readable.fromWeb(res.body as any)
        })
        return reply
          .type('application/x-git-upload-pack-' + (discovery ? 'advertisement' : 'result'))
          .header('cache-control', 'no-store')
          .send(result)
      }
    })
  }
}
