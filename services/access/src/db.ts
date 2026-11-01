import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

export type Db = pg.Pool
/** A pool or a transaction's client: anything that can run a query. */
export type Queryable = pg.Pool | pg.PoolClient

export function connect(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 })
  // An idle client that loses its connection emits 'error' on the pool; unhandled, that would kill the process.
  // The pool drops the broken client and opens a new one on the next query.
  pool.on('error', err => console.error('postgres idle client error:', err.message))
  return pool
}

/**
 * Applies <dir>/*.sql in name order, each once, under an advisory lock so replicas don't race.
 * Services share one schema_migrations table, so file names must be unique across services.
 */
export async function migrate(db: Db, dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')): Promise<void> {
  const client = await db.connect()
  try {
    await client.query('SELECT pg_advisory_lock(727001)')
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file])
      if (done.rowCount) continue
      await client.query('BEGIN')
      await client.query(readFileSync(join(dir, file), 'utf8'))
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file])
      await client.query('COMMIT')
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {})
    client.release()
  }
}

/** Runs fn in a transaction. */
export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect()
  try {
    await c.query('BEGIN')
    const out = await fn(c)
    await c.query('COMMIT')
    return out
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    c.release()
  }
}
