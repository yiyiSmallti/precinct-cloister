// Property test for how bot host reads the engine's JSON-RPC stream (daily.ts EngineConn.feed and DailyHost.frame).
// Fixes covered (docs/property-tests.md):
//   B34 a multibyte UTF-8 character split across two socket chunks was decoded as two replacement characters
//   B39 the engine's requests were handled concurrently, so a later request could be answered (and act) before an
//       earlier one that was still waiting on the database: they must run one at a time, in wire order
// The engine side is a stand-in socket: random frames (ids with CJK and emoji, which the host echoes), their bytes
// cut at random offsets. One of them may be a host.hello whose database check takes a few milliseconds; the frames
// after it ask for something before hello and are refused at once, so without wire order their answers overtake.
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import fc from 'fast-check'

const { DailyHost } = await import('../src/daily.ts')
const KEY = 'service-token-for-tests'
const hostToken = (u: string) => {
  const p = Buffer.from(JSON.stringify({ u, r: 'run_1', o: 'org1' })).toString('base64url')
  return `${p}.${createHmac('sha256', KEY).update(`daily-host/1|${p}`).digest('base64url')}`
}

class FakeSocket extends EventEmitter {
  out: any[] = []
  private buf = ''
  setNoDelay() { return this }
  write(s: string) { this.buf += s; let i; while ((i = this.buf.indexOf('\n')) >= 0) { this.out.push(JSON.parse(this.buf.slice(0, i))); this.buf = this.buf.slice(i + 1) } return true }
  destroy() { return this }
}

const idText = fc.array(fc.constantFrom('a', '7', '请', '求', 'é', '🙂', '𝄞', '-'), { minLength: 1, maxLength: 6 }).map(a => a.join(''))
const frame = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('early' as const), id: idText }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('hello' as const), id: idText, delayMs: fc.integer({ min: 1, max: 8 }) }) })

// One host for all runs (it compiles the contracts when built); each run sets how slow the database is.
let delayMs = 1
const db: any = { query: () => new Promise(r => setTimeout(() => r({ rowCount: 1, rows: [{}] }), delayMs)) }
const host = new DailyHost({ cfg: { serviceToken: KEY, orgId: 'org1' } as any, db, bot: {} as any, orch: async () => ({}), syncAs: async () => ({}), log: () => {} })

test('every frame arrives whole and is answered in wire order, however the bytes are cut', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(frame, { minLength: 1, maxLength: 8 }).map(fs => { let seen = false; return fs.filter(f => f.kind !== 'hello' || !seen && (seen = true)) }),
    fc.array(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 40 }),
    async (frames, cuts) => {
      const hello = frames.find(f => f.kind === 'hello') as { delayMs: number } | undefined
      // The hello's first database read (has the member left?) answers "yes" after a short wait.
      delayMs = hello?.delayMs ?? 1
      const sock = new FakeSocket()
      ;(host as any).accept(sock)
      const wire = Buffer.from(frames.map((f, i) => JSON.stringify(f.kind === 'hello'
        ? { jsonrpc: '2.0', id: `${i}:${f.id}`, method: 'host.hello', params: { protocol: 'daily-tools-host/1', token: hostToken('zhangsan') } }
        : { jsonrpc: '2.0', id: `${i}:${f.id}`, method: 'schedule.list', params: { note: f.id } }) + '\n').join(''))
      for (let at = 0, k = 0; at < wire.length; k++) {
        const n = cuts[k % cuts.length]
        sock.emit('data', wire.subarray(at, at + n)); at += n
      }
      const deadline = Date.now() + 2000
      while (sock.out.length < frames.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 2))
      assert.deepEqual(sock.out.map(o => o.id), frames.map((f, i) => `${i}:${f.id}`), 'answers carry the ids as sent, in the order sent')
      for (const [i, o] of sock.out.entries()) assert.ok(o.error, `frame ${i} is refused (no hello yet / member left)`)
    }), { numRuns: 120 })
})
