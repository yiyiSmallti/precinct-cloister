#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { buildApp } from './app.ts'
import { BlobStore } from './blobs.ts'
import { loadConfig } from './config.ts'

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

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => {
  await app.close(); await db.end(); process.exit(0)
})
