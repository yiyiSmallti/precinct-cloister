import type pg from 'pg'
import { id } from './crypto.ts'

type Queryable = Pick<pg.Pool, 'query'> | pg.PoolClient

/** Writes one audit record (contracts audit-record). A caller that may repeat a step passes its own id: a record id is written once. */
export async function audit(db: Queryable, rec: { origin: string; actor: string; action: string; resource: string; result?: 'ok' | 'denied' | 'error'; reason?: string; on_behalf_of?: string; policy_version?: number; workspace_id?: string; task_id?: string; instance_id?: string; id?: string }) {
  const full = { id: id('aud'), ts: new Date().toISOString(), result: 'ok', ...rec }
  await db.query('INSERT INTO audit(id, ts, actor, action, record) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING', [full.id, full.ts, full.actor, full.action, full])
  return full
}
