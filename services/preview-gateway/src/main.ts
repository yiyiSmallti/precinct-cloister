import { loadConfig } from './config.ts'
import { createPreviewGateway } from './server.ts'

const cfg = loadConfig()
const gw = createPreviewGateway(cfg)

gw.server.listen(cfg.port, cfg.host, () => {
  console.log(`preview-gateway listening on http://${cfg.host}:${cfg.port} (mode=${cfg.mode})`)
})

const shutdown = async () => {
  await gw.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
