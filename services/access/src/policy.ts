// Policy layers and the snapshot delivered to devices.
// C1 serves the edition layer only; the three-level merge (edition → department → user, lower levels
// may only tighten) arrives with services/org (PRD 3.5, milestone M5) and will plug in at snapshot().
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { V1_DIR } from '@precinct/cloister-contracts'
import type pg from 'pg'
import { type Db, type Queryable } from './db.ts'

export interface Layer { level: string; target: string; version: number; rules: any; updated_at: string; updated_by: string }

export async function ensureEdition(db: Db, file?: string) {
  const has = await db.query("SELECT 1 FROM policy_layers WHERE level = 'edition'")
  if (has.rowCount) return
  const rules = file
    ? JSON.parse(readFileSync(file, 'utf8'))
    : JSON.parse(readFileSync(join(V1_DIR, 'examples/valid/policy.snapshot.json'), 'utf8')).rules
  const v = (await db.query("SELECT nextval('policy_version_seq') AS v")).rows[0].v
  await db.query("INSERT INTO policy_layers(level, target, version, rules, updated_by) VALUES ('edition', 'default', $1, $2, 'bootstrap') ON CONFLICT DO NOTHING", [v, rules])
}

export async function layers(db: Queryable): Promise<Layer[]> {
  const r = await db.query('SELECT level, target, version, rules, updated_at, updated_by FROM policy_layers ORDER BY level, target')
  return r.rows.map(x => ({ ...x, version: Number(x.version), updated_at: new Date(x.updated_at).toISOString() }))
}

export async function snapshot(db: Queryable, orgId: string, user: { org_user_id: string; department: string }) {
  // Rules and version come from the same row, so a concurrent update can't pair old rules with a new version.
  // While only the edition layer is served, its version is the org policy version.
  // Only that row is read (the first edition layer, as layers() orders them), not every department and user layer.
  const r = await db.query("SELECT level, target, version, rules FROM policy_layers WHERE level = 'edition' ORDER BY target LIMIT 1")
  const edition = { ...r.rows[0], version: Number(r.rows[0].version) } as Layer
  return {
    policy_version: edition.version, org_id: orgId, org_user_id: user.org_user_id, ...(user.department ? { department: user.department } : {}),
    issued_at: new Date().toISOString(),
    layers: [{ level: 'edition', target: edition.target, version: edition.version }],
    rules: edition.rules
  }
}

/** Replaces one layer's rules and bumps the org policy version, inside the caller's transaction. Returns the new version. */
export async function putLayer(c: pg.PoolClient, level: string, target: string, rules: any, by: string): Promise<number> {
  // One writer at a time (until commit), so committed versions only ever increase.
  await c.query('SELECT pg_advisory_xact_lock(727002)')
  const v = Number((await c.query("SELECT nextval('policy_version_seq') AS v")).rows[0].v)
  await c.query(`INSERT INTO policy_layers(level, target, version, rules, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, now())
    ON CONFLICT (level, target) DO UPDATE SET version = EXCLUDED.version, rules = EXCLUDED.rules, updated_by = EXCLUDED.updated_by, updated_at = now()`, [level, target, v, rules, by])
  return v
}
