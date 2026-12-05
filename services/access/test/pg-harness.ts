// Test helper for the Postgres-backed property tests (`*.pg.prop.test.ts` in each service's test/ directory).
// Each test file gets a throwaway database, built from the services' own migrations in the order the e2e runs use,
// and dropped at the end. Without DATABASE_URL (a Postgres server where the user may CREATE DATABASE, e.g.
// postgres://postgres@127.0.0.1:5432/postgres) the tests are skipped, so a run without Postgres stays green.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { connect, migrate, type Db } from '../src/db.ts'
import { TokenSigner } from '../src/crypto.ts'

export const PG_URL = process.env.DATABASE_URL
/** Pass as the `skip` option of node:test: false with a database, else the reason the test is skipped. */
export const skipWithoutPg: false | string = PG_URL ? false : 'DATABASE_URL is not set (Postgres property tests need a server where the user may CREATE DATABASE)'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const ORDER = ['access', 'sync', 'orchestrator', 'bothost', 'project', 'watchdog']

export interface TestDb { db: Db; url: string; drop(): Promise<void> }

/** A new database with the migrations of `services` (access always first), in the e2e order. */
export async function freshDb(services: string[]): Promise<TestDb> {
  if (!PG_URL) throw new Error('DATABASE_URL is not set')
  const name = `prop_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: PG_URL })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  await admin.end()
  const u = new URL(PG_URL); u.pathname = `/${name}`
  const url = u.toString()
  const db = connect(url)
  for (const s of ORDER.filter(s => s === 'access' || services.includes(s))) await migrate(db, join(ROOT, 'services', s, 'migrations'))
  return {
    db, url,
    async drop() {
      await db.end()
      const a = new pg.Client({ connectionString: PG_URL }); await a.connect()
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await a.end()
    }
  }
}

/** An Ed25519 signer and its public key PEM, for org_tokens the services verify. */
export function orgSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const signer = new TokenSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
  return {
    signer,
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    token(orgId: string, user: string, deviceId: string) {
      const now = Math.floor(Date.now() / 1000)
      return signer.sign({ iss: 'cloister-access', sub: user, org_id: orgId, device_id: deviceId, policy_version: 1, iat: now, exp: now + 3600, jti: randomBytes(8).toString('hex') })
    }
  }
}

/** Waits until `n` sessions are waiting on a lock (advisory or row), so an interleaving can be set up exactly. */
export async function waitForLockWaiters(db: Db, n: number, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const r = await db.query('SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())')
    if (r.rows[0].n >= n) return
    if (Date.now() > until) throw new Error(`timed out waiting for ${n} lock waiter(s), have ${r.rows[0].n}`)
    await new Promise(res => setTimeout(res, 5))
  }
}
