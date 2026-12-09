import { createHash, createHmac, createPublicKey, verify, type KeyObject } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { seal, sha256 as hashSession, unseal } from '@precinct/cloister-access/crypto'
import { Problem, requireProjectsEnabled, sessionToken, webMember, webMemberBySessionHash } from './access.ts'

const maxPackage = 2 * 1024 * 1024
const maxManifest = 4096
const path = '/v1/project/receivers'
const archiveName = 'cloister-agent-clients.tar.gz'
const downloadLifetimeMs = 5 * 60 * 1000

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/.test(value)
}

const unavailable = () => new Problem(503, 'receiver release unavailable')

async function readBounded(path: string, max: number) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = await file.stat()
      if (!st.isFile() || st.size < 1 || st.size > max) throw unavailable()
      const buffer = Buffer.alloc(st.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== st.size) throw unavailable()
      return buffer.subarray(0, offset)
    } finally {
      await file.close()
    }
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw unavailable()
    throw error
  }
}

function decodeBase64(value: unknown) {
  if (typeof value !== 'string' || !value) throw unavailable()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw unavailable()
  return bytes
}

function parseManifest(bytes: Buffer, repo: string, key: KeyObject) {
  try {
    const { payload, signature } = JSON.parse(bytes.toString('utf8'))
    const signed = decodeBase64(payload)
    if (!verify(null, signed, key, decodeBase64(signature))) throw unavailable()
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(signed)
    const { schema, repo: repository, tag, commit, release_id, sha256, size } = JSON.parse(raw)
    if (schema !== 1 || repository !== repo ||
        typeof tag !== 'string' || tag !== tag.trim() ||
        !/^v(0|[1-9][0-9]{0,9})(\.(0|[1-9][0-9]{0,9})){2}$/.test(tag) ||
        typeof commit !== 'string' || commit.length !== 40 || /[^a-f0-9]/.test(commit) ||
        !Number.isSafeInteger(release_id) || release_id < 1 ||
        !isSha256(sha256) || !Number.isSafeInteger(size) || size < 1 || size > maxPackage) throw unavailable()
    return { envelope: { payload, signature }, sha256, size }
  } catch {
    throw unavailable()
  }
}

export function registerReceiverRelease(app: FastifyInstance, db: Db, archive: string, origin: string, serviceToken: Buffer, trust: {repo: string; publicKey: string}) {
  if (basename(archive) !== archiveName) return false
  const manifest = join(dirname(archive), 'release.json')
  const {repo, publicKey} = trust
  const key = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('invalid receiver verification key')
  const downloadUrl = new URL(path + '/download', origin)
  const localHttp = downloadUrl.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(downloadUrl.hostname)
  // A dedicated key keeps these download tickets separate from the Project service's other credentials.
  const linkKey = serviceToken.length && (downloadUrl.protocol === 'https:' || localHttp)
    ? createHmac('sha256', serviceToken).update('cloister/receiver-download/v1').digest()
    : undefined

  async function readRelease(requested?: string) {
    const before = await readBounded(manifest, maxManifest)
    const { envelope, sha256, size } = parseManifest(before, repo, key)
    if (requested !== undefined && requested !== sha256)
      throw new Problem(410, 'receiver release changed')
    const data = await readBounded(archive, size)
    if (data.length !== size || createHash('sha256').update(data).digest('hex') !== sha256 ||
        !before.equals(await readBounded(manifest, maxManifest))) throw unavailable()
    return { envelope, data, sha256 }
  }

  app.register(async area => {
    area.addHook('onRequest', async (_req, reply) => {
      reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
    })
    area.register(async memberArea => {
      memberArea.addHook('onRequest', async req => {
        const token = sessionToken(req)
        if (!token || !await webMember(db, token)) throw new Problem(401, 'web session expired or revoked')
        await requireProjectsEnabled(db)
      })
      memberArea.get(path + '/release', async () => (await readRelease()).envelope)
      memberArea.get(path + '/installation', async () => {
        if (!linkKey) return null
        try {
          const { sha256, data } = await readRelease()
          return { sha256, size: data.length, filename: archiveName }
        } catch (error) {
          if (error instanceof Problem && error.statusCode === 503) return null
          throw error
        }
      })
      memberArea.get<{ Params: { sha256: string } }>(path + '/package/:sha256', async req => {
        const { sha256 } = req.params
        if (!isSha256(sha256)) throw new Problem(400, 'invalid receiver archive digest')
        return { data: (await readRelease(sha256)).data.toString('base64') }
      })
      memberArea.get<{ Params: { sha256: string } }>(path + '/download-link/:sha256', async req => {
        const { sha256 } = req.params
        if (!isSha256(sha256)) throw new Problem(400, 'invalid receiver archive digest')
        if (!linkKey) throw unavailable()
        const { data } = await readRelease(sha256)
        const expiresAt = Date.now() + downloadLifetimeMs
        const ticket = seal(linkKey, Buffer.from(JSON.stringify({
          sessionHash: hashSession(sessionToken(req)!), sha256, expiresAt
        })))
        // The ticket travels in Authorization so a proxy logging the request URL cannot capture it.
        const download_token = Buffer.from(ticket, 'ascii').toString('base64url')
        return { url: downloadUrl.href, download_token, filename: archiveName, sha256, size: data.length,
          expires_at: new Date(expiresAt).toISOString() }
      })
    })
    area.get(path + '/download', async (req, reply) => {
      const invalid = () => new Problem(404, 'receiver download link is invalid or expired')
      const ticket = /^Bearer ([A-Za-z0-9_-]{1,512})$/i.exec(req.headers.authorization ?? '')?.[1]
      if (!linkKey || !ticket || req.url.includes('?')) throw invalid()
      let claims
      try {
        const bytes = Buffer.from(ticket, 'base64url')
        if (bytes.toString('base64url') !== ticket) throw invalid()
        claims = JSON.parse(unseal(linkKey, bytes.toString('ascii')).toString('utf8'))
      } catch {
        throw invalid()
      }
      if (!isSha256(claims.sessionHash) || !isSha256(claims.sha256) ||
          !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= Date.now() ||
          !await webMemberBySessionHash(db, claims.sessionHash)) throw invalid()
      await requireProjectsEnabled(db)
      const { data } = await readRelease(claims.sha256)
      return reply.header('content-disposition', `attachment; filename="${archiveName}"`)
        .type('application/gzip').send(data)
    })
  })
  return Boolean(linkKey)
}
