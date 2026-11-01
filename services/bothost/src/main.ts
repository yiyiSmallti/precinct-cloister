#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'
import { TaskEventPusher } from './push.ts'

const cfg = loadConfig()
const db = connect(cfg.databaseUrl)
// Bot host reads access's devices table and writes its device_events and audit, so it brings that schema up too.
await migrate(db)
await migrate(db, join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations'))
// Publishing only (task.event); the access service owns the SSE streams.
const events = new EventHub(db, cfg.databaseUrl)
const pusher = new TaskEventPusher(db, cfg.databaseUrl, events)
await pusher.start()
const app = buildApp({ cfg, db, events })
await app.listen({ port: cfg.port, host: cfg.host })
console.log(`cloister bothost listening on ${cfg.host}:${cfg.port} (org ${cfg.orgId}, orchestrator ${cfg.orchestratorUrl})`)

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => {
  await app.close(); await pusher.stop(); await db.end(); process.exit(0)
})
