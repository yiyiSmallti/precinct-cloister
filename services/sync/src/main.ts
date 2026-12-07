#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { buildApp } from './app.ts'
import { BlobStore } from './blobs.ts'
import { loadConfig } from './config.ts'
import { sweepSessions } from './sessions.ts'

const cfg = loadConfig()
const db = connect(cfg.databaseUrl)
// Sync reads access's devices table and writes its device_events, so it brings that schema up too.
// Both run under the same migration lock; whichever service starts first applies them.
await migrate(db)
await migrate(db, join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations'))
const blobs = new BlobStore(cfg.blobDir)
await blobs.init()
// Publishing only (lease.changed); the access service owns the SSE streams, so no LISTEN here.
const events = new EventHub(db, cfg.databaseUrl)
const app = buildApp({ cfg, db, events, blobs })
await app.listen({ port: cfg.port, host: cfg.host })
console.log(`cloister sync listening on ${cfg.host}:${cfg.port} (org ${cfg.orgId}, blobs in ${cfg.blobDir})`)

// Session repository (ADR 0013). Without a deployment secret to derive the organization's redaction key from, it stays
// off and its routes answer 404: clients keep sessions on the device until it is configured.
let sweep: NodeJS.Timeout | undefined
if (!cfg.sessions) {
  console.warn('session repository OFF: no CLOISTER_SESSIONS_KEY(_FILE), CLOISTER_SERVICE_TOKEN or signing private key to derive the redaction key from; /v1/sessions answers 404')
} else {
  console.log(`session repository on (redaction key ${cfg.sessions.keyId} from ${cfg.sessions.keySource}; NER ${cfg.sessions.nerAddr ? 'via ' + cfg.sessions.nerAddr : 'not configured'})`)
  // Retention once a day; the first run a few minutes after start, so a restart loop does not sweep in a loop.
  const run = () => sweepSessions(db, blobs, new Date())
    .then(r => { if (r.purged.length) console.log(`session retention: ${r.purged.length} session(s) reduced to stubs`) })
    .catch(err => console.error('session retention failed:', err.message))
  sweep = setTimeout(function tick() { void run(); sweep = setTimeout(tick, 24 * 3600e3) }, 5 * 60e3)
  sweep.unref()
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => {
  clearTimeout(sweep); await app.close(); await db.end(); process.exit(0)
})
