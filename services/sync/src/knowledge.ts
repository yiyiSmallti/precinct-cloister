// Organization knowledge (ADR 0008 决定 1): the org bot writes full new contents as pending revisions in the
// org:knowledge namespace; members holding the directory permission knowledge.review approve or reject them on
// the board's 知识 tab. Approval overwrites the target wholesale (Cloister SPEC 3.3) — there is no base chain — but the
// target's version at write time is recorded so the review card can say 「内容已在提交后变化」.
//
// Sessions as sources (ADR 0013 第 8 节, S4): a revision may name the session ranges it was drawn from. The excerpt each
// source carries is copied here from the session's stored, masked text — the summary or report the org bot may read, or
// the range a member chose with 「提为知识」 — never taken from the bot's own words. A reviewer who may open the session
// gets its address; one who may not sees the excerpt only. A session never becomes knowledge by itself: only an approved
// revision changes knowledge_targets.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { tx, type Db } from '@precinct/cloister-access/db'
import { audit } from '@precinct/cloister-access/audit'
import { HttpError } from '@precinct/cloister-access/http-error'
import { sessionsPolicy, type SessionReaders } from './sessions.ts'

const valid = (x: unknown, max = 128): x is string => typeof x === 'string' && x.length > 0 && x.length <= max
const error = (message: string) => new HttpError(400, 'invalid_request', message)
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const MAX_SOURCES = 20
const MAX_RANGE = 2000
const seqOf = (v: unknown) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= Number.MAX_SAFE_INTEGER ? (v as number) : undefined)

type Source = { session: string; from_seq: number; to_seq: number; suggestion?: string }
/** The sources of a revision as given: at most MAX_SOURCES session ranges, each within one session, in order. */
function parseSources(v: unknown): Source[] {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > MAX_SOURCES) throw error(`sources is a list of at most ${MAX_SOURCES} session ranges`)
  return v.map((x: any, i) => {
    const from = seqOf(x?.from_seq), to = seqOf(x?.to_seq)
    if (!x || typeof x.session !== 'string' || !ID_RE.test(x.session)) throw error(`sources[${i}].session is not a session id`)
    if (from === undefined || to === undefined || to < from) throw error(`sources[${i}] needs from_seq <= to_seq, both from 1`)
    if (to - from >= MAX_RANGE) throw error(`sources[${i}] spans more than ${MAX_RANGE} events`)
    if (x.suggestion !== undefined && (typeof x.suggestion !== 'string' || !ID_RE.test(x.suggestion))) throw error(`sources[${i}].suggestion is not an id`)
    return { session: x.session, from_seq: from, to_seq: to, ...(x.suggestion ? { suggestion: x.suggestion } : {}) }
  })
}

export function registerKnowledge(
  app: FastifyInstance,
  db: Db,
  serviceAuth: (req: FastifyRequest) => void,
  onBehalf: (req: FastifyRequest) => string,
  sessions: SessionReaders
) {
  // The org bot submits (bothost forwards). Idempotent by id: a repeat after a lost answer returns the same revision.
  app.post('/v1/sync/knowledge/revisions', async (req, reply) => {
    serviceAuth(req)
    const author = onBehalf(req)
    if (author !== 'org:bot') throw new HttpError(403, 'forbidden', 'knowledge revisions come from the org bot')
    const b = (req.body ?? {}) as Record<string, unknown>
    for (const k of ['id', 'target', 'content', 'reason']) if (!valid(b[k], k === 'content' || k === 'reason' ? 65536 : 256)) throw error(`${k} is required`)
    const sources = parseSources(b.sources)
    const policy = await sessionsPolicy(db)
    const result = await tx(db, async (c) => {
      const existing = (await c.query('SELECT id, state FROM knowledge_revisions WHERE id=$1', [b.id])).rows[0]
      if (existing) return { revision: existing.id }
      // Each source's excerpt, from what the session stores; a range that is not there, or not the bot's to cite, is refused.
      const rows: { session: string; from_seq: number; to_seq: number; excerpt: string; suggestion: string | null }[] = []
      for (const [i, src] of sources.entries()) {
        const s = await sessions.load(c, src.session)
        if (!s) throw error(`sources[${i}]: no such session`)
        if (s.purged_at) throw error(`sources[${i}]: the session's events were removed (${s.purge_reason})`)
        if (src.to_seq > Number(s.length)) throw error(`sources[${i}]: the session is ${s.length} events long`)
        let text: string
        if (src.suggestion) {
          // A member's 「提为知识」: they could read the range; its excerpt was taken when they suggested it.
          const sg = (await c.query('SELECT * FROM knowledge_suggestions WHERE id=$1 FOR UPDATE', [src.suggestion])).rows[0]
          if (!sg || sg.session_id !== src.session || Number(sg.from_seq) !== src.from_seq || Number(sg.to_seq) !== src.to_seq)
            throw error(`sources[${i}]: suggestion ${src.suggestion} is not this session range`)
          if (sg.revision && sg.revision !== b.id) throw error(`sources[${i}]: suggestion ${src.suggestion} already became revision ${sg.revision}`)
          await c.query('UPDATE knowledge_suggestions SET revision=$2 WHERE id=$1', [src.suggestion, b.id])
          text = sg.excerpt
        } else {
          // The org bot cites what it may read: summaries and reports, not events.
          if ((await sessions.access(sessions.botReader, s, policy)) === 'none') throw new HttpError(403, 'forbidden', `sources[${i}]: the org bot may not read this session`)
          text = await sessions.excerpt(c, src.session, src.from_seq, src.to_seq, true)
          if (!text) throw error(`sources[${i}]: seq ${src.from_seq}-${src.to_seq} holds no summary or report; the org bot cites what it read (the session's summary_seq)`)
        }
        rows.push({ session: src.session, from_seq: src.from_seq, to_seq: src.to_seq, excerpt: text, suggestion: src.suggestion ?? null })
      }
      const target = (await c.query('SELECT version FROM knowledge_targets WHERE target=$1', [b.target])).rows[0]
      await c.query(
        'INSERT INTO knowledge_revisions(id,target,content,reason,author,version_at_write) VALUES ($1,$2,$3,$4,$5,$6)',
        [b.id, b.target, b.content, b.reason, author, target?.version ?? 0]
      )
      for (const [ord, r] of rows.entries())
        await c.query(`INSERT INTO knowledge_revision_sources(revision_id,ord,session_id,from_seq,to_seq,excerpt,suggestion_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [b.id, ord, r.session, r.from_seq, r.to_seq, r.excerpt, r.suggestion])
      await audit(c, { origin: 'sync', actor: author, action: 'knowledge.propose', resource: 'knowledge:' + String(b.target),
        ...(rows.length ? { reason: 'sources: ' + rows.map(r => `session ${r.session} ${r.from_seq}-${r.to_seq}`).join(', ') } : {}) })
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
        `SELECT r.id,r.target,r.reason,r.author,r.state,r.version_at_write,r.created_at,t.version AS current_version,
          (SELECT count(*)::int FROM knowledge_revision_sources s WHERE s.revision_id=r.id) AS source_count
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
    // Sources: the excerpt for everyone who reviews; the session's address only for whoever may open it.
    const reader = onBehalf(req)
    const policy = await sessionsPolicy(db)
    const rows = (await db.query('SELECT * FROM knowledge_revision_sources WHERE revision_id=$1 ORDER BY ord', [id])).rows
    const sources = []
    for (const src of rows) {
      const s = await sessions.load(db, src.session_id)
      const open = !!s && !s.purged_at && ID_RE.test(reader) && (await sessions.access(sessions.memberReader(reader), s, policy)) === 'full'
      sources.push({
        ord: src.ord, from_seq: Number(src.from_seq), to_seq: Number(src.to_seq), excerpt: src.excerpt,
        from: src.suggestion_id ? 'suggestion' : 'summary', can_open: open,
        ...(open ? { session_id: src.session_id, session_title: s.title ?? undefined } : {})
      })
    }
    return {
      revision: r,
      current: target ?? null,
      changed_since_write: target ? target.version !== r.version_at_write : false,
      sources
    }
  })

  // A member's 「提为知识」 (board → services/project → bothost → here, in the member's name): records the range and its
  // excerpt if the member may read the whole session. Idempotent by id. The org bot drafts the revision from it.
  app.post('/internal/v1/sync/knowledge/suggestions', async (req, reply) => {
    serviceAuth(req)
    const member = onBehalf(req)
    if (!ID_RE.test(member) || member === 'org:bot') throw new HttpError(403, 'forbidden', 'a member suggests knowledge')
    const b = (req.body ?? {}) as Record<string, unknown>
    if (!valid(b.id) || !ID_RE.test(b.id as string)) throw error('id is required')
    if (!valid(b.target, 256)) throw error('target is required')
    if (b.note !== undefined && b.note !== null && !valid(b.note, 4000)) throw error('note is at most 4000 characters')
    const [src] = parseSources([{ session: b.session_id, from_seq: b.from_seq, to_seq: b.to_seq }])
    const existing = (await db.query('SELECT * FROM knowledge_suggestions WHERE id=$1', [b.id])).rows[0]
    if (existing) {
      if (existing.member !== member || existing.session_id !== src.session || Number(existing.from_seq) !== src.from_seq || Number(existing.to_seq) !== src.to_seq)
        throw new HttpError(409, 'conflict', 'this suggestion id was used for another range')
      return reply.code(200).send(suggestionView(existing))
    }
    const s = await sessions.load(db, src.session)
    if (!s) throw new HttpError(404, 'not_found', 'no such session')
    const policy = await sessionsPolicy(db)
    const may = await sessions.access(sessions.memberReader(member), s, policy)
    await sessions.auditRead(sessions.memberReader(member), s, may === 'full', may === 'full'
      ? `knowledge suggestion: seq ${src.from_seq}-${src.to_seq}` : 'knowledge suggestion: not permitted', policy.version)
    if (may !== 'full') throw new HttpError(403, 'forbidden', 'you may not read this session')
    if (s.purged_at) throw new HttpError(409, 'invalid_state', `the session's events were removed (${s.purge_reason})`)
    if (src.to_seq > Number(s.length)) throw error(`the session is ${s.length} events long`)
    const text = await sessions.excerpt(db, src.session, src.from_seq, src.to_seq, false)
    if (!text) throw error(`seq ${src.from_seq}-${src.to_seq} has no messages, tool calls, summaries or reports to cite`)
    const row = (await db.query(`INSERT INTO knowledge_suggestions(id,session_id,from_seq,to_seq,target,note,excerpt,member)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING RETURNING *`,
      [b.id, src.session, src.from_seq, src.to_seq, b.target, b.note ?? null, text, member])).rows[0]
      ?? (await db.query('SELECT * FROM knowledge_suggestions WHERE id=$1', [b.id])).rows[0]
    await audit(db, { origin: 'sync', actor: member, action: 'knowledge.suggest', resource: 'knowledge:' + String(b.target),
      reason: `session ${src.session} ${src.from_seq}-${src.to_seq}` })
    return reply.code(201).send(suggestionView(row))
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

const suggestionView = (r: any) => ({
  id: r.id, session_id: r.session_id, from_seq: Number(r.from_seq), to_seq: Number(r.to_seq), target: r.target,
  note: r.note ?? undefined, excerpt: r.excerpt, member: r.member, revision: r.revision ?? undefined, created_at: new Date(r.created_at).toISOString()
})
