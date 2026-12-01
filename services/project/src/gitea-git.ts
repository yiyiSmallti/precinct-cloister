import { verify } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { Readable } from 'node:stream'
import { tx, type Queryable } from '@precinct/cloister-access/db'
import type { GiteaCallback } from './gitea-events.ts'
import { retirePrevious } from './gitea-sync.ts'
import { Problem } from './access.ts'
import { GiteaClient, slug } from './gitea-client.ts'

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
// Accept one create/update command followed by flush and pack. No signed push, options,
// alternate refs, deletes, or additional commands can reach receive-pack.
function validatePush(body: Buffer, branch: string) {
  const hex = body.subarray(0, 4).toString('ascii')
  if (!/^[0-9a-f]{4}$/.test(hex)) throw new Problem(400, 'invalid Git command')
  const end = parseInt(hex, 16)
  if (end < 5 || end > body.length - 4 || body.subarray(end, end + 4).toString() !== '0000')
    throw new Problem(403, 'only one Issue branch per push')
  const line = body.subarray(4, end).toString('latin1').replace(/\n$/, '')
  const [command, caps = '', ...extra] = line.split('\0')
  const match = /^([a-f0-9]{40}) ([a-f0-9]{40}) (refs\/heads\/[^ ]+)$/.exec(command)
  if (extra.length || !match || /^0+$/.test(match[2]) || match[3] !== 'refs/heads/' + branch)
    throw new Problem(403, 'push requires the assigned Issue branch')
  if (
    caps
      .trim()
      .split(/\s+/)
      .some(
        (c) =>
          !/^($|report-status(-v2)?|side-band-64k|quiet|atomic|ofs-delta|object-format=sha1|agent=[\w./-]+)$/.test(
            c
          )
      )
  )
    throw new Problem(403, 'unsupported push capability')
  if (body.length > end + 4 && body.subarray(end + 4, end + 8).toString() !== 'PACK')
    throw new Problem(400, 'invalid pack')
}
export function gitRoutes(app: FastifyInstance, client: GiteaClient, onEvent: GiteaCallback) {
  const base = '/cloister/git/:project/:owner/:name.git'
  const types = ['application/x-git-receive-pack-request', 'application/x-git-upload-pack-request']
  app.addContentTypeParser(types, { parseAs: 'buffer', bodyLimit: 64 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body)
  )
  for (const path of ['info/refs', 'git-upload-pack', 'git-receive-pack']) {
    const discovery = path === 'info/refs'
    app.route({
      method: discovery ? 'GET' : 'POST',
      url: base + '/' + path,
      bodyLimit: 64 * 1024 * 1024,
      handler: async (req, reply) => {
        const query = req.query as Record<string, string>
        const service = discovery ? query.service : path
        if (
          !['git-receive-pack', 'git-upload-pack'].includes(service) ||
          Object.keys(query).length !== (discovery ? 1 : 0)
        )
          throw new Problem(400, 'invalid git service')
        const encoding = req.headers['content-encoding']
        if (
          !discovery &&
          (req.headers['content-type'] !== 'application/x-' + service + '-request' ||
            (encoding && !(service === 'git-upload-pack' && encoding === 'gzip')))
        )
          throw new Problem(415, 'unsupported git encoding')
        const assignment = await worker(client, req, 'push')
        const api = await client.authorized()
        const result = await tx(client.db, async (q) => {
          // On upgrade, two existing generations may share the legacy branch.
          // Close the older PR before allowing its replacement to mutate that ref.
          const legacyPush =
            path === 'git-receive-pack' &&
            assignment.generation > 1 &&
            assignment.branch === 'issue-' + assignment.id
          if (legacyPush) await q.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [assignment.id])
          const issue = await worker(api, req, 'push', q)
          if (path === 'git-receive-pack') validatePush(req.body as Buffer, issue.branch)
          if (legacyPush) await retirePrevious(q, api, onEvent, issue)
          const identity = await api.request('/repos/' + issue.repo)
          if (String(identity.id) !== issue.upstream_id) throw new Problem(409, 'repository identity changed')
          const auth = Buffer.from(client.config.bot + ':' + (await api.token())).toString('base64')
          const res = await fetch(
            client.config.url + '/' + issue.repo + '.git/' + path + (discovery ? '?service=' + service : ''),
            {
              method: req.method,
              headers: {
                authorization: 'Basic ' + auth,
                ...(encoding ? { 'content-encoding': encoding } : {}),
                ...(discovery ? {} : { 'content-type': 'application/x-' + service + '-request' })
              },
              body: discovery ? undefined : (req.body as Buffer<ArrayBuffer>),
              redirect: 'error',
              signal: AbortSignal.timeout(120000)
            }
          )
          if (!res.ok || !res.body) throw new Problem(502, 'Gitea git transport returned ' + res.status)
          // Keep the assignment locked through receive-pack's final ref update.
          return path === 'git-receive-pack'
            ? Buffer.from(await res.arrayBuffer())
            : Readable.fromWeb(res.body as any)
        })
        return reply
          .type('application/x-' + service + (discovery ? '-advertisement' : '-result'))
          .header('cache-control', 'no-store')
          .send(result)
      }
    })
  }
}
