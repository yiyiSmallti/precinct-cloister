#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate } from '@precinct/cloister-access/db'
import { loadConfig } from './config.ts'
import { Watchdog } from './watchdog.ts'

const cfg = loadConfig()
const db = connect(cfg.databaseUrl)
// The watchdog writes audit records (access's schema) and its own tables; tasks and task_events are the orchestrator's.
await migrate(db)
await migrate(db, join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations'))
const wd = new Watchdog(cfg, db)
wd.start()
console.log(`cloister watchdog up (tick ${cfg.tickMs} ms, repeat ${cfg.repeatN}, stall ${cfg.stallS} s, probing ${Object.keys(cfg.targets).join(', ')})`)

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => { wd.stop(); await db.end(); process.exit(0) })
