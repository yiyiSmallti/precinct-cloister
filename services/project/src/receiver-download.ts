import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { requireProjectsEnabled, sessionToken, webMember } from './access.ts'

// The desktop receiver archive, for signed-in members only. The board's 接入 Agent page (web/agents.js) reads its
// digest from /v1/project/web/receiver and puts it in the prompt the member hands to their agent; the download URL
// carries the same digest, so a link copied before an update cannot fetch a different archive.
export function registerReceiverDownload(app: FastifyInstance, db: Db, archive: string) {
  const digest = async () => {
    const bytes = await readFile(archive)
    return { bytes, sha: createHash('sha256').update(bytes).digest('hex') }
  }
  const member = async (req: FastifyRequest) => {
    const token = sessionToken(req)
    if (!token || !(await webMember(db, token))) return false
    await requireProjectsEnabled(db)
    return true
  }
  const unpublished = (reply: FastifyReply) => reply.code(503).type('text/plain; charset=utf-8').send('收件端安装包暂未发布。')

  app.register(async (area) => {
    area.addHook('onRequest', async (_req, reply) => {
      reply.header('cache-control', 'private, no-store').header('referrer-policy', 'no-referrer')
        .header('x-frame-options', 'DENY').header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
    })
    area.get('/v1/project/web/receiver', async (req, reply) => {
      if (!(await member(req))) return reply.code(401).send({ error: 'unauthorized', message: 'sign in to download the receiver' })
      if (!existsSync(archive)) return reply.code(404).send({ error: 'not_found', message: 'receiver archive not published' })
      const { bytes, sha } = await digest()
      return reply.send({ sha256: sha, size: bytes.length, filename: 'cloister-agent-clients.tar.gz', url: '/board/agents/download/' + sha })
    })
    area.get('/board/agents/download/:sha', async (req, reply) => {
      if (!(await member(req))) return reply.redirect('/v1/project/web/login?return=' + encodeURIComponent('/board/#/agents'), 302)
      if (!existsSync(archive)) return unpublished(reply)
      const { sha: wanted } = req.params as { sha: string }
      if (!/^[0-9a-f]{64}$/.test(wanted)) return reply.code(404).send()
      const { bytes, sha } = await digest()
      if (sha !== wanted) return reply.code(410).type('text/plain; charset=utf-8').send('收件端已更新，请返回接入页重新下载。')
      return reply.header('content-disposition', 'attachment; filename="cloister-agent-clients.tar.gz"').type('application/gzip').send(bytes)
    })
  })
}
