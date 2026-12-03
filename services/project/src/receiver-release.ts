import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { Problem, requireProjectsEnabled, sessionToken, webMember } from './access.ts'

const maxPackage = 2 * 1024 * 1024
const maxManifest = 4096
const path = '/v1/project/receivers'
const archiveName = 'cloister-agent-clients.tar.gz'
const repo = 'yiyiSmallti/precinct-cloister'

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

function parseManifest(bytes: Buffer) {
  try {
    const { payload, signature } = JSON.parse(bytes.toString('utf8'))
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(payload))
    const { schema, repo: repository, tag, commit, release_id, sha256, size } = JSON.parse(raw)
    if (decodeBase64(signature).length !== 64 || schema !== 1 || repository !== repo ||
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

export function registerReceiverRelease(app: FastifyInstance, db: Db, archive: string) {
  if (basename(archive) !== archiveName) return
  const manifest = join(dirname(archive), 'release.json')

  async function readRelease(requested?: string) {
    const before = await readBounded(manifest, maxManifest)
    const { envelope, sha256, size } = parseManifest(before)
    if (requested !== undefined && requested !== sha256)
      throw new Problem(410, 'receiver release changed')
    const data = await readBounded(archive, size)
    if (data.length !== size || createHash('sha256').update(data).digest('hex') !== sha256 ||
        !before.equals(await readBounded(manifest, maxManifest))) throw unavailable()
    return { envelope, data }
  }

  app.register(async area => {
    area.addHook('onRequest', async (req, reply) => {
      reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff')
      const token = sessionToken(req)
      if (!token || !await webMember(db, token)) throw new Problem(401, 'web session expired or revoked')
      await requireProjectsEnabled(db)
    })
    area.get(path + '/release', async () => (await readRelease()).envelope)
    area.get<{ Params: { sha256: string } }>(path + '/package/:sha256', async req => {
      const { sha256 } = req.params
      if (!isSha256(sha256)) throw new Problem(400, 'invalid receiver archive digest')
      return { data: (await readRelease(sha256)).data.toString('base64') }
    })
  })
}
