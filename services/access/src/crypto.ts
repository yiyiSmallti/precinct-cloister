// org_token (EdDSA JWT), opaque secrets, and workspace-key encryption at rest.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto'

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

export interface OrgClaims {
  iss: string
  sub: string          // org_user_id
  org_id: string
  device_id: string
  policy_version: number
  iat: number
  exp: number
  jti: string
}

export class TokenSigner {
  private key: KeyObject
  readonly publicKey: KeyObject
  constructor(privatePem: string) {
    this.key = createPrivateKey(privatePem)
    if (this.key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519')
    this.publicKey = createPublicKey(this.key)
  }
  sign(claims: OrgClaims): string {
    const head = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }))
    const body = b64url(JSON.stringify(claims))
    const sig = sign(null, Buffer.from(`${head}.${body}`), this.key)
    return `${head}.${body}.${b64url(sig)}`
  }
  /** Returns claims when the signature is valid and the token is not expired; null otherwise. */
  verify(token: string, now = Date.now()): OrgClaims | null { return verifyOrgToken(this.publicKey, token, now) }
}

/** Loads an org_token verification key from an Ed25519 public key PEM, or derives it from the private key PEM. */
export function orgTokenPublicKey(pem: string): KeyObject {
  const k = pem.includes('PRIVATE KEY') ? createPublicKey(createPrivateKey(pem)) : createPublicKey(pem)
  if (k.asymmetricKeyType !== 'ed25519') throw new Error('org_token key must be Ed25519')
  return k
}

/**
 * Tokens whose signature was already checked, per key: a device sends the same org_token on every call until it
 * refreshes it, and an Ed25519 verification costs about as much as a database round trip. Only tokens that verified are
 * kept (the whole token string is the key, so a changed byte is a miss); expiry is still checked on every use.
 */
const verifiedTokens = new WeakMap<KeyObject, Map<string, OrgClaims>>()
const VERIFIED_MAX = 10_000

/** Verifies an org_token (EdDSA JWT) with the public key. Returns claims, or null if invalid or expired. */
export function verifyOrgToken(publicKey: KeyObject, token: string, now = Date.now()): OrgClaims | null {
  let seen = verifiedTokens.get(publicKey)
  const hit = seen?.get(token)
  if (hit) {
    if (hit.exp * 1000 > now) return { ...hit }
    seen!.delete(token)
    return null
  }
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString())
    if (head.alg !== 'EdDSA') return null
    if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'))) return null
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as OrgClaims
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now) return null
    if (!seen) verifiedTokens.set(publicKey, seen = new Map())
    if (seen.size >= VERIFIED_MAX) seen.delete(seen.keys().next().value!)
    seen.set(token, { ...claims })
    return claims
  } catch { return null }
}

const MAX_RUNNER_TOKEN_TTL_MS = 3600_000 + 60_000

/** Claims of a gateway_token the orchestrator signs for a cloud runner or cloud sandbox task (EdDSA JWT), or null if invalid, expired, or TTL > 1h. */
export function verifyRunnerToken(publicKey: KeyObject, token: string, now = Date.now()): { sub: string; org_id: string; scope: string; task_id: string; exp: number; iat?: number } | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString())
    if (head.alg !== 'EdDSA') return null
    if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'))) return null
    const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    if (c.iss !== 'cloister-orchestrator' || typeof c.exp !== 'number' || c.exp * 1000 <= now) return null
    if (c.exp * 1000 - now > MAX_RUNNER_TOKEN_TTL_MS) return null
    if (typeof c.iat === 'number' && c.exp - c.iat > 3600) return null
    return c
  } catch { return null }
}

export const secret = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`
export const id = (prefix: string) => `${prefix}_${randomBytes(10).toString('hex')}`
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

export function seal(kek: Buffer, plain: Buffer): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', kek, iv)
  const enc = Buffer.concat([c.update(plain), c.final()])
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.')
}

export function unseal(kek: Buffer, sealed: string): Buffer {
  const [iv, tag, enc] = sealed.split('.').map(s => Buffer.from(s, 'base64'))
  const d = createDecipheriv('aes-256-gcm', kek, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(enc), d.final()])
}
