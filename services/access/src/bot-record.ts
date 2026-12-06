import type { Queryable } from './db.ts'

export const projectChangeTables = ['decision', 'thread', 'ticket']

/** Read through the shared sync log at the caller's snapshot, including delete records. */
export async function latestBotRecord(
  db: Queryable, user: string, table: 'ticket' | 'thread', id: string, through?: string
) {
  // A host can switch between scalar and object keys. Read the newest record for each
  // encoding using bot_changes_record, then compare those two sequence numbers.
  const { rows } = await db.query(
    `SELECT hit.change FROM (VALUES (to_jsonb($3::text)), (jsonb_build_object($4::text,$3::text))) keys(pk)
     CROSS JOIN LATERAL (
       SELECT seq, change FROM bot_changes
       WHERE org_user_id=$1 AND change->>'table'=$2 AND change->'pk'=keys.pk
         AND seq<=coalesce($5::bigint,9223372036854775807)
       ORDER BY seq DESC LIMIT 1
     ) hit ORDER BY hit.seq DESC LIMIT 1`,
    [user, table, id, table === 'thread' ? 'key' : 'id', through ?? null]
  )
  return rows[0]?.change
}
