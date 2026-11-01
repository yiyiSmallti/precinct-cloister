#!/usr/bin/env node
import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'
import { connect, migrate } from './db.ts'
import { EventHub } from './events.ts'
import { ensureEdition } from './policy.ts'

const cfg = loadConfig()
const db = connect(cfg.databaseUrl)
await migrate(db)
await ensureEdition(db, cfg.editionPolicyFile)
const events = new EventHub(db, cfg.databaseUrl)
await events.start()
const app = buildApp({ cfg, db, events })
await app.listen({ port: cfg.port, host: cfg.host })
console.log(`cloister access listening on ${cfg.host}:${cfg.port} (org ${cfg.orgId})`)

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => {
  // Open SSE responses would hold app.close() forever; end them first.
  await events.stop(); await app.close(); await db.end(); process.exit(0)
})
