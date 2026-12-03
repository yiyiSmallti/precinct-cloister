#!/usr/bin/env node
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'
import { DailyHost } from './daily.ts'
import { LeaveWorker } from './leave.ts'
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
const { app, bot, orch, wecom, syncAs, projectAs, hooks, project } = buildApp({ cfg, db, events })
await wecom?.start()
await app.listen({ port: cfg.port, host: cfg.host })
// Cloud daily runners connect here (through the orchestrator); also fires schedules.
const daily = new DailyHost({ cfg, db, bot, orch, syncAs, projectAs, project })
await daily.start()
// Before the bot leaves the cloud, its engine hands over what it changed (bot.ts activate).
hooks.beforeCloudLeaves = user => daily.handOver(user)
// Members who left: export and destroy their cloud data as policy says.
const leave = new LeaveWorker({ cfg, db, bot, daily, orch, syncAs })
await leave.start()
console.log(`cloister bothost listening on ${cfg.host}:${cfg.port}, daily host on ${cfg.dailyHostPort} (org ${cfg.orgId}, orchestrator ${cfg.orchestratorUrl}, WeCom channel ${wecom ? (wecom.mode === 'app' ? 'on (self-built app callback)' : 'on (smart bot long connection)') : 'off'})`)

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, async () => {
  await app.close(); await leave.stop(); await daily.stop(); await wecom?.stop(); await pusher.stop(); await db.end(); process.exit(0)
})
