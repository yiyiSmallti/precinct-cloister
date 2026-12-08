// Sync service configuration, from environment variables.
import { createHmac, createPrivateKey } from 'node:crypto'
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
  /** Administrator bearer (same value as the access service's CLOISTER_ADMIN_TOKEN): deletes sessions, reads any. Unset: no admin calls here. */
  adminToken?: string
  /**
   * The session repository (ADR 0013). Unset when the deployment has no secret to derive the organization's session
   * redaction key from: the session routes then answer 404, which clients take as 「not supported yet」.
   */
  sessions?: SessionsConfig
}

export interface SessionsConfig {
  /** Organization-wide HMAC key for redaction placeholders, handed to devices by GET /v1/sessions/config. 32 bytes. */
  redactionKey: Buffer
  /** Names the key without revealing it (changes when the key does). */
  keyId: string
  /** Which secret the key was derived from (for the startup log; never the secret itself). */
  keySource: string
  /** host:port of a gatehouse.plugin.v1.Detector gRPC server for server-side NER; unset disables NER. */
  nerAddr?: string
  nerTimeoutMs: number
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]
  if (!v) throw new Error(`missing required environment variable ${name}`)
  return v
}

/**
 * The organization's session redaction key: HMAC-SHA256 over a fixed label and the org id, keyed with a deployment
 * secret, so it stays the same across restarts and replicas and changes only with that secret. In order of preference:
 * CLOISTER_SESSIONS_KEY(_FILE) (base64, at least 32 bytes), the inter-service token every sync deployment has, or the
 * org_token signing private key where sync is given it. None of them: no session repository.
 */
export function sessionsKey(env: NodeJS.ProcessEnv, tokenKeyPem: string): { root: Buffer; source: string } | undefined {
  const own = env.CLOISTER_SESSIONS_KEY_FILE ? readFileSync(env.CLOISTER_SESSIONS_KEY_FILE, 'utf8').trim() : env.CLOISTER_SESSIONS_KEY
  if (own) {
    const root = Buffer.from(own, 'base64')
    if (root.length < 32) throw new Error('CLOISTER_SESSIONS_KEY must be at least 32 bytes, base64')
    return { root, source: env.CLOISTER_SESSIONS_KEY_FILE ? 'CLOISTER_SESSIONS_KEY_FILE' : 'CLOISTER_SESSIONS_KEY' }
  }
  if (env.CLOISTER_SERVICE_TOKEN) return { root: Buffer.from(env.CLOISTER_SERVICE_TOKEN), source: 'CLOISTER_SERVICE_TOKEN' }
  if (tokenKeyPem.includes('PRIVATE KEY')) return { root: createPrivateKey(tokenKeyPem).export({ type: 'pkcs8', format: 'der' }), source: 'org_token signing key' }
  return undefined
}

export function loadConfig(env = process.env): Config {
  const file = env.CLOISTER_SIGNING_PUBLIC_KEY_FILE ?? env.CLOISTER_SIGNING_KEY_FILE
  const tokenKeyPem = file ? readFileSync(file, 'utf8') : (env.CLOISTER_SIGNING_PUBLIC_KEY ?? need(env, 'CLOISTER_SIGNING_KEY'))
  const orgId = env.CLOISTER_ORG_ID ?? 'org_default'
  const sk = sessionsKey(env, tokenKeyPem)
  const redactionKey = sk && createHmac('sha256', sk.root).update(`precinct.cloister.sessions.redaction.v1\0${orgId}`).digest()
  return {
    port: Number(env.PORT ?? 8081),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: need(env, 'DATABASE_URL'),
    orgId,
    tokenKeyPem,
    blobDir: need(env, 'CLOISTER_BLOB_DIR'),
    blobMaxBytes: Number(env.CLOISTER_BLOB_MAX_BYTES ?? 256 * 1024 * 1024),
    leaseTtlS: Number(env.CLOISTER_LEASE_TTL_S ?? 1800),
    serviceToken: env.CLOISTER_SERVICE_TOKEN || undefined,
    adminToken: env.CLOISTER_ADMIN_TOKEN || undefined,
    sessions: sk && redactionKey ? {
      redactionKey,
      keyId: 'srk_' + createHmac('sha256', redactionKey).update('key id').digest('hex').slice(0, 16),
      keySource: sk.source,
      nerAddr: env.CLOISTER_SESSIONS_NER_ADDR || undefined,
      nerTimeoutMs: Number(env.CLOISTER_SESSIONS_NER_TIMEOUT_MS ?? 5000)
    } : undefined
  }
}
