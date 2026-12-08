// Content-addressed blob store on the local filesystem: <dir>/<aa>/<bb>/<sha256>.
// Writes go to a temp file while hashing and are renamed into place only when the digest matches,
// so a stored file always has the bytes its name promises. Same bytes are stored once.
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Queryable } from '@precinct/cloister-access/db'

/**
 * Bytes of one digest are written and reclaimed under this lock (pg_advisory_xact_lock(DIGEST_LOCK, hashtext(sha))):
 * a writer takes it in the transaction that places the bytes and commits the row that refers to them, the reclaimer
 * (sessions.ts releaseBytes) holds it from its reference check until the file is gone. Without it a writer could reuse
 * the stored file of identical bytes and commit its reference between the reclaimer's check and its delete.
 */
export const DIGEST_LOCK = 727014
export async function lockDigest(q: Queryable, sha: string) {
  await q.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [DIGEST_LOCK, sha])
}

export class DigestMismatch extends Error {}
export class TooLarge extends Error {}

export class BlobStore {
  readonly dir: string
  constructor(dir: string) { this.dir = dir }

  path(sha: string) { return join(this.dir, sha.slice(0, 2), sha.slice(2, 4), sha) }
  async init() { await mkdir(join(this.dir, 'tmp'), { recursive: true }) }

  /**
   * Streams bytes into the store; resolves to the size once sha256 of the bytes equals `sha`. `around` runs the step
   * that moves the checked bytes into place, so a caller can do it inside its transaction under lockDigest.
   */
  async put(sha: string, body: Readable, maxBytes: number, around: (place: () => Promise<void>, size: number) => Promise<void> = p => p()): Promise<number> {
    const tmp = join(this.dir, 'tmp', `${sha}.${randomBytes(6).toString('hex')}`)
    const hash = createHash('sha256')
    let size = 0
    try {
      await pipeline(body, async function* (src) {
        for await (const chunk of src as AsyncIterable<Buffer>) {
          size += chunk.length
          if (size > maxBytes) throw new TooLarge(`blob exceeds ${maxBytes} bytes`)
          hash.update(chunk)
          yield chunk
        }
      }, createWriteStream(tmp))
      if (hash.digest('hex') !== sha) throw new DigestMismatch('sha256 of the body does not match the URL')
      await around(() => this.place(tmp, sha), size)
      return size
    } finally { await rm(tmp, { force: true }) }
  }

  /** Stores bytes already in memory (stream and session segments); callers hold lockDigest. Returns their sha256. */
  async putBuffer(data: Buffer): Promise<string> {
    const sha = createHash('sha256').update(data).digest('hex')
    if (await this.has(sha)) return sha
    const tmp = join(this.dir, 'tmp', `${sha}.${randomBytes(6).toString('hex')}`)
    try { await writeFile(tmp, data); await this.place(tmp, sha) } finally { await rm(tmp, { force: true }) }
    return sha
  }

  private async place(tmp: string, sha: string) {
    const to = this.path(sha)
    await mkdir(join(to, '..'), { recursive: true })
    await rename(tmp, to)
  }
  /** Deletes the bytes (the caller has made sure nothing refers to them). */
  async remove(sha: string) { await rm(this.path(sha), { force: true }) }
  async has(sha: string) { try { await stat(this.path(sha)); return true } catch { return false } }
  read(sha: string, start = 0) { return createReadStream(this.path(sha), { start }) }
}
