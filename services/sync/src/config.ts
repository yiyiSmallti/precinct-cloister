// Sync service configuration, from environment variables.
import { readFileSync } from 'node:fs'

export interface Config {
  port: number
  host: string
  databaseUrl: string
  orgId: string
  /** PEM of the Ed25519 key that verifies org_token: the public key, or the access service's private key. */
  tokenKeyPem: string
  /** Directory of the content-addressed blob store. */
  blobDir: string
  /** Largest blob accepted by PUT /v1/sync/blobs/{sha256}. */
  blobMaxBytes: number
  /** Default lease TTL when acquire has no ttl_s (SPEC 3.2: 30 min). */
  leaseTtlS: number
  /** Shared bearer for Cloister services (orchestrator) acting on behalf of a user; unset disables it. */
  serviceToken?: string
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`missing required environment variable ${name}`)
  return v
}

export function loadConfig(env = process.env): Config {
  const file = env.CLOISTER_SIGNING_PUBLIC_KEY_FILE ?? env.CLOISTER_SIGNING_KEY_FILE
  const tokenKeyPem = file ? readFileSync(file, 'utf8') : (env.CLOISTER_SIGNING_PUBLIC_KEY ?? need(env, 'CLOISTER_SIGNING_KEY'))
  return {
    port: Number(env.PORT ?? 8081),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: need(env, 'DATABASE_URL'),
    orgId: env.CLOISTER_ORG_ID ?? 'org_default',
    tokenKeyPem,
    blobDir: need(env, 'CLOISTER_BLOB_DIR'),
    blobMaxBytes: Number(env.CLOISTER_BLOB_MAX_BYTES ?? 256 * 1024 * 1024),
    leaseTtlS: Number(env.CLOISTER_LEASE_TTL_S ?? 1800),
    serviceToken: env.CLOISTER_SERVICE_TOKEN || undefined
  }
}
