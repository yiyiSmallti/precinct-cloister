// Preloaded in the isolated Index child before pi-ai captures global fetch.
import { join } from 'node:path'
import { installGatewayFetch } from './gateway.mjs'
installGatewayFetch(process.env.CLOISTER_GATEWAY_SOCKET, join(process.env.CLOISTER_SECRETS_DIR, 'gateway.token'), process.env.CLOISTER_SESSION_EFFORT)
