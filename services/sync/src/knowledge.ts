// Organization knowledge (ADR 0008 决定 1): the org bot writes full new contents as pending revisions in the
// org:knowledge namespace; members holding the directory permission knowledge.review approve or reject them on
// the board's 知识 tab. Approval overwrites the target wholesale (Cloister SPEC 3.3) — there is no base chain — but the
// target's version at write time is recorded so the review card can say 「内容已在提交后变化」.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { tx, type Db } from '@precinct/cloister-access/db'
import { audit } from '@precinct/cloister-access/audit'
import { HttpError } from '@precinct/cloister-access/http-error'

const valid = (x: unknown, max = 128): x is string => typeof x === 'string' && x.length > 0 && x.length <= max
const error = (message: string) => new HttpError(400, 'invalid_request', message)

export function registerKnowledge(
  app: FastifyInstance,
  db: Db,
  serviceAuth: (req: FastifyRequest) => void,
  onBehalf: (req: FastifyRequest) => string
) {
  // The org bot submits (bothost forwards). Idempotent by id: a repeat after a lost answer returns the same revision.
  app.post('/v1/sync/knowledge/revisions', async (req, reply) => {
    serviceAuth(req)
    const author = onBehalf(req)
    if (author !== 'org:bot') throw new HttpError(403, 'forbidden', 'knowledge revisions come from the org bot')
    const b = (req.body ?? {}) as Record<string, unknown>
    for (const k of ['id', 'target', 'content', 'reason']) if (!valid(b[k], k === 'content' || k === 'reason' ? 65536 : 256)) throw error(`${k} is required`)
    const result = await tx(db, async (c) => {
      const existing = (await c.query('SELECT id, state FROM knowledge_revisions WHERE id=$1', [b.id])).rows[0]
      if (existing) return { revision: existing.id }
      const target = (await c.query('SELECT version FROM knowledge_targets WHERE target=$1', [b.target])).rows[0]
      await c.query(
        'INSERT INTO knowledge_revisions(id,target,content,reason,author,version_at_write) VALUES ($1,$2,$3,$4,$5,$6)',
        [b.id, b.target, b.content, b.reason, author, target?.version ?? 0]
      )
      await audit(c, { origin: 'sync', actor: author, action: 'knowledge.propose', resource: 'knowledge:' + String(b.target) })
      return { revision: b.id }
    })
    return reply.code(201).send(result)
  })

  // The review queue and one card's contents, read by services/project for the board's 知识 tab.
  app.get('/internal/v1/sync/knowledge/revisions', async (req) => {
    serviceAuth(req)
    const state = ((req.query as Record<string, string>).state ?? 'proposed') as string
    if (!['proposed', 'approved', 'rejected'].includes(state)) throw error('unknown state')
    const rows = (
      await db.query(
        `SELECT r.id,r.target,r.reason,r.author,r.state,r.version_at_write,r.created_at,t.version AS current_version
        FROM knowledge_revisions r LEFT JOIN knowledge_targets t ON t.target=r.target
        WHERE r.state=$1 ORDER BY r.created_at LIMIT 200`,
        [state]
      )
    ).rows
    return { revisions: rows.map(r => ({ ...r, changed_since_write: r.current_version !== null && r.current_version !== r.version_at_write })) }
  })
  app.get('/internal/v1/sync/knowledge/revisions/:id', async (req) => {
    serviceAuth(req)
    const id = (req.params as Record<string, string>).id
    const r = (await db.query('SELECT * FROM knowledge_revisions WHERE id=$1', [id])).rows[0]
    if (!r) throw new HttpError(404, 'not_found', 'knowledge revision not found')
    const target = (await db.query('SELECT * FROM knowledge_targets WHERE target=$1', [r.target])).rows[0]
    return {
      revision: r,
      current: target ?? null,
      changed_since_write: target ? target.version !== r.version_at_write : false
    }
  })

  for (const action of ['approve', 'reject'] as const)
    app.post(`/internal/v1/sync/knowledge/revisions/:id/${action}`, async (req) => {
      serviceAuth(req)
      const actor = onBehalf(req)
      const id = (req.params as Record<string, string>).id
      return tx(db, async (c) => {
        const r = (await c.query('SELECT * FROM knowledge_revisions WHERE id=$1 FOR UPDATE', [id])).rows[0]
        if (!r) throw new HttpError(404, 'not_found', 'knowledge revision not found')
        if (r.state !== 'proposed') return { id, state: r.state }
        if (action === 'approve') {
          // Ruling 5: overwrite wholesale even when the target moved since the write; the card warned about it.
          const up = await c.query(
            `INSERT INTO knowledge_targets(target,content,version) VALUES ($1,$2,1)
            ON CONFLICT (target) DO UPDATE SET content=excluded.content, version=knowledge_targets.version+1, updated_at=now()
            RETURNING version`,
            [r.target, r.content]
          )
          await c.query("UPDATE knowledge_revisions SET state='approved', reviewed_by=$2, reviewed_at=now() WHERE id=$1", [id, actor])
          await audit(c, { origin: 'sync', actor, action: 'knowledge.approve', resource: 'knowledge:' + r.target, reason: 'revision ' + id })
          return { id, state: 'approved', version: up.rows[0].version }
        }
        await c.query("UPDATE knowledge_revisions SET state='rejected', reviewed_by=$2, reviewed_at=now() WHERE id=$1", [id, actor])
        await audit(c, { origin: 'sync', actor, action: 'knowledge.reject', resource: 'knowledge:' + r.target, reason: 'revision ' + id })
        return { id, state: 'rejected' }
      })
    })
}
