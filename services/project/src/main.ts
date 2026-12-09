import { join } from 'node:path'
import { connect, migrate } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { orgTokenPublicKey } from '@precinct/cloister-access/crypto'
import { loadConfig } from './config.ts'
import { buildApp } from './app.ts'
import { device } from './access.ts'
import { applyGiteaEvent } from './code-deliveries.ts'
import { Flow } from './flow.ts'
import { startJobs } from './jobs.ts'
import { registerGitea, giteaConfigFromEnv } from './gitea.ts'

const cfg = loadConfig()
const db = connect(cfg.databaseUrl)
await migrate(db)
await migrate(db, join(import.meta.dirname, '../../sync/migrations'))
await migrate(db, join(import.meta.dirname, '../migrations'))
const flow = new Flow(new EventHub(db, cfg.databaseUrl))
const app = buildApp(db, cfg, flow)
const integration = giteaConfigFromEnv()
if (integration) {
  const key = orgTokenPublicKey(cfg.tokenKeyPem)
  await registerGitea(app, {
    db,
    config: integration,
    authenticate: (req) => device(db, req, key, cfg.orgId, !!cfg.webBoardUrl),
    onEvent: (c, e) => applyGiteaEvent(c, flow, e, integration.browserUrl || integration.url, cfg.preview)
  })
}
await app.listen({ port: cfg.port, host: cfg.host })
const stopJobs = startJobs(db, cfg, flow)
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, async () => {
    await app.close()
    await stopJobs()
    await db.end()
  })
