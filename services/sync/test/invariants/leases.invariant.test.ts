// sync 单写者租约与增量同步的并发属性测试（真实 access + sync 的 buildApp，真实 Postgres）。运行：
//   node --test services/sync/test/invariants/leases.invariant.test.ts
// 状态模型（TLA+）见 invariants/proofs/cloister/SyncLease.tla。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import fc from 'fast-check'
import { loadContracts } from '../../../../contracts/index.ts'
import { SERVICE_TOKEN, accessApp, call, ed25519, enroll, freshDatabase, migrateAll, pgAvailable, sleep, syncApp, type TestDb } from '../../../../invariants/harness/cloister.ts'

const contracts = loadContracts()
const conforms = (ref: string, v: unknown) => { const r = contracts.validate(ref, v); assert.ok(r.ok, `${ref}: ${r.errors.join('; ')}\n${JSON.stringify(v)}`) }
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

describe('sync 租约（Postgres）', { skip: !(await pgAvailable()) && '没有 Postgres' }, () => {
  let t: TestDb, access: any, sync: any
  const keys = ed25519()
  const devs: { device: string; token: string }[] = []
  let user = ''
  let blob = ''
  before(async () => {
    t = await freshDatabase('sync')
    await migrateAll(t.db)
    access = (await accessApp(t, { signingKeyPem: keys.privatePem })).app
    sync = (await syncApp(t, { tokenKeyPem: keys.publicPem })).app
    for (const n of ['a', 'b', 'c']) { const m = await enroll(access, 'lu', n); user = m.user; devs.push({ device: m.device, token: m.token }) }
    const bytes = randomBytes(64); blob = sha(bytes)
    const put = await sync.inject({ method: 'PUT', url: `/v1/sync/blobs/${blob}`, payload: bytes, headers: { authorization: `Bearer ${devs[0].token}`, 'content-type': 'application/octet-stream' } })
    assert.equal(put.statusCode, 200, put.body)
  })
  after(async () => { await sync?.close(); await access?.close(); await t?.drop() })

  const L = (ws: string) => `/v1/leases/${encodeURIComponent(`workspace:${ws}`)}`

  test('INV-S3 栅栏：随机并发的 acquire/renew/release/transfer/reclaim/commit 下，修订链连续，lease_generation 沿修订号单调不减，旧代令牌写入一律被拒', async () => {
    let wsN = 0
    type Op = { kind: 'acquire' | 'renew' | 'release' | 'transfer' | 'reclaim' | 'commit' | 'wait'; d: number; to: number; ttl: number }
    const op = fc.record({ kind: fc.constantFrom('acquire', 'renew', 'release', 'transfer', 'reclaim', 'commit', 'commit', 'commit', 'wait'), d: fc.nat(2), to: fc.nat(2), ttl: fc.constantFrom(1, 1, 30) }) as fc.Arbitrary<Op>
    await fc.assert(fc.asyncProperty(fc.array(fc.array(op, { minLength: 1, maxLength: 4 }), { minLength: 3, maxLength: 10 }), async batches => {
      const ws = `w${wsN++}`
      // 每台设备自以为持有的令牌（及其代数）：来自它自己拿到的 acquire / transfer / reclaim 应答
      const mine: ({ token: string; gen: number } | undefined)[] = [undefined, undefined, undefined]
      const issued: number[] = [] // 每次签发的代数，按应答到达顺序
      const okCommits: { rev: number; gen: number; tokenGen: number }[] = []
      let parentGuess = 0
      for (const batch of batches) {
        await Promise.all(batch.map(async o => {
          const d = devs[o.d], h = { kind: 'device', id: devs[o.to].device }
          const tok = mine[o.d]
          switch (o.kind) {
            case 'wait': await sleep(1100); return
            case 'acquire': {
              const r = await call(sync, 'POST', `${L(ws)}/acquire`, { token: d.token, body: { holder: { kind: 'device', id: d.device }, ttl_s: o.ttl } })
              if (r.status === 200) { conforms('lease', r.json); mine[o.d] = { token: r.json.lease_token, gen: r.json.generation }; issued.push(r.json.generation) }
              else assert.equal(r.status, 409)
              return
            }
            case 'renew': case 'release': {
              if (!tok) return
              const r = await call(sync, 'POST', `${L(ws)}/${o.kind}`, { token: d.token, body: { lease_token: tok.token } })
              if (r.status === 200) { conforms('lease', r.json); assert.equal(r.json.generation, tok.gen) } else assert.equal(r.status, 409)
              if (o.kind === 'release' && r.status === 200) mine[o.d] = undefined
              return
            }
            case 'transfer': {
              if (!tok) return
              const r = await call(sync, 'POST', `${L(ws)}/transfer`, { token: d.token, body: { lease_token: tok.token, to: h } })
              if (r.status === 200) { conforms('lease', r.json); mine[o.d] = undefined; mine[o.to] = { token: r.json.lease_token, gen: r.json.generation }; issued.push(r.json.generation); assert.equal(r.json.generation, tok.gen + 1) }
              else assert.equal(r.status, 409)
              return
            }
            case 'reclaim': {
              const r = await call(sync, 'POST', `${L(ws)}/reclaim`, { token: d.token, body: { to: h, reason: 'test' } })
              assert.equal(r.status, 200, r.body); conforms('lease', r.json)
              mine[o.to] = { token: r.json.lease_token, gen: r.json.generation }; issued.push(r.json.generation)
              return
            }
            case 'commit': {
              if (!tok) return
              const r = await call(sync, 'POST', `/v1/sync/workspaces/${ws}/revisions`, { token: d.token, body: { lease_token: tok.token, parent: parentGuess, entries: [{ path: `f${o.d}.txt`, sha256: blob, size: 64 }] } })
              if (r.status === 201) {
                conforms('sync-object#/$defs/revision', r.json)
                okCommits.push({ rev: r.json.revision, gen: r.json.lease_generation, tokenGen: tok.gen })
                parentGuess = Math.max(parentGuess, r.json.revision)
              } else {
                assert.equal(r.status, 409, r.body)
                if (r.json.error === 'revision_conflict') parentGuess = Math.max(parentGuess, r.json.current?.revision ?? 0)
              }
            }
          }
        }))
      }
      // 1) 修订链连续：1..n，parent = revision - 1
      const revs = (await t.db.query('SELECT revision, parent, lease_generation FROM revisions WHERE org_user_id = $1 AND workspace_id = $2 ORDER BY revision', [user, ws])).rows
      revs.forEach((r, i) => { assert.equal(r.revision, i + 1); assert.equal(r.parent, i) })
      // 2) 每次成功写入记下的代数就是写入者令牌的代数
      for (const c of okCommits) assert.equal(c.gen, c.tokenGen)
      // 3) 栅栏：沿修订号，lease_generation 单调不减（新修订不可能出自更旧的一代）
      for (let i = 1; i < revs.length; i++) assert.ok(revs[i].lease_generation >= revs[i - 1].lease_generation, JSON.stringify(revs))
      // 4) 代数严格递增地签发（同一资源上没有两次签发同一代）
      assert.equal(new Set(issued).size, issued.length, `重复签发代数 ${issued}`)
      // 5) 静止后至多一个令牌还能续约（单写者）
      const live = await Promise.all(mine.map((m, i) => m ? call(sync, 'POST', `${L(ws)}/renew`, { token: devs[i].token, body: { lease_token: m.token } }) : undefined))
      assert.ok(live.filter(r => r?.status === 200).length <= 1)
    }), { numRuns: 25 })
  })

  test('INV-S2b 过期边界：TTL 到点后原持有者写入被拒、他人可接走；接走后旧令牌永久失效', async () => {
    const ws = 'expiry'
    const a = await call(sync, 'POST', `${L(ws)}/acquire`, { token: devs[0].token, body: { holder: { kind: 'device', id: devs[0].device }, ttl_s: 1 } })
    assert.equal(a.status, 200)
    const early = await call(sync, 'POST', `${L(ws)}/acquire`, { token: devs[1].token, body: { holder: { kind: 'device', id: devs[1].device } } })
    assert.equal(early.status, 409)
    await sleep(1200)
    const view = await call(sync, 'GET', L(ws), { token: devs[0].token })
    assert.equal(view.json.state, 'expired'); conforms('lease', view.json)
    const late = await call(sync, 'POST', `/v1/sync/workspaces/${ws}/revisions`, { token: devs[0].token, body: { lease_token: a.json.lease_token, parent: 0, entries: [] } })
    assert.equal(late.status, 409); assert.equal(late.json.error, 'lease_conflict')
    const b = await call(sync, 'POST', `${L(ws)}/acquire`, { token: devs[1].token, body: { holder: { kind: 'device', id: devs[1].device } } })
    assert.equal(b.status, 200); assert.equal(b.json.generation, 2)
    const renewOld = await call(sync, 'POST', `${L(ws)}/renew`, { token: devs[0].token, body: { lease_token: a.json.lease_token } })
    assert.equal(renewOld.status, 409)
  })

  test('INV-S4 bot 变更流：并发推送（持有者 + 非持有者并集插入）与并发分页读取，读到的 seq 恰为 1..N、无重无漏、每页前缀连续', async () => {
    const R = `/v1/leases/${encodeURIComponent(`bot:${user}`)}`
    const own = await call(sync, 'POST', `${R}/acquire`, { token: devs[0].token, body: { holder: { kind: 'device', id: devs[0].device } } })
    assert.equal(own.status, 200)
    const change = (i: number, table: string) => ({ table, pk: { id: `r${i}` }, op: 'insert', row: { id: `r${i}` }, origin_instance: 'bi_x', at: new Date().toISOString() })
    let stop = false
    const seen: number[][] = []
    const reader = (async () => {
      let after = 0
      for (;;) { // 写入结束后继续读到空页为止，不能读到一页就停
        const r = await call(sync, 'GET', `/v1/sync/bot/changes?after=${after}&limit=7`, { token: devs[2].token })
        assert.equal(r.status, 200); conforms('api#/$defs/bot_changes_page', r.json)
        const s = r.json.changes.map((c: any) => c.seq)
        s.forEach((v: number, i: number) => assert.equal(v, after + 1 + i, `页内不连续 after=${after} ${s}`))
        if (s.length) { seen.push(s); after = s.at(-1) } else if (stop) break
        await sleep(2)
      }
    })()
    let accepted = 0
    await Promise.all(Array.from({ length: 12 }, async (_, k) => {
      const holder = k % 3 === 0
      const r = await call(sync, 'POST', '/v1/sync/bot/changes', { token: devs[holder ? 0 : 1].token,
        body: { lease_token: holder ? own.json.lease_token : 'lt_not_mine', changes: [change(k * 10, 'memory'), change(k * 10 + 1, holder ? 'effect' : 'memory')] } })
      assert.equal(r.status, 200, r.body); conforms('api#/$defs/bot_changes_page', r.json)
      accepted += r.json.changes.length
      if (!holder) assert.equal(r.json.conflicts, undefined)
    }))
    // 非持有者对非并集表的写入进入 conflicts：再推一次 effect
    const nh = await call(sync, 'POST', '/v1/sync/bot/changes', { token: devs[1].token, body: { lease_token: 'lt_x', changes: [change(999, 'effect')] } })
    assert.equal(nh.json.changes.length, 0); assert.equal(nh.json.conflicts.length, 1)
    stop = true
    await reader
    const all = seen.flat()
    assert.deepEqual(all, Array.from({ length: accepted }, (_, i) => i + 1))
  })

  test('INV-S5 会话流追加：并发按 offset 追加，成功的段首尾相接，总长 = 成功字节数', async () => {
    const ws = 'streamy'
    const a = await call(sync, 'POST', `${L(ws)}/acquire`, { token: devs[0].token, body: { holder: { kind: 'device', id: devs[0].device } } })
    let ok = 0, bytes = 0
    for (let round = 0; round < 8; round++) {
      const info = await call(sync, 'GET', `/v1/sync/workspaces/${ws}/streams/s.jsonl`, { token: devs[0].token })
      const res = await Promise.all(Array.from({ length: 4 }, (_, i) => sync.inject({ method: 'POST', url: `/v1/sync/workspaces/${ws}/streams/s.jsonl?offset=${info.json.length}&lease_token=${encodeURIComponent(a.json.lease_token)}`,
        payload: Buffer.from(`{"r":${round},"i":${i}}\n`), headers: { authorization: `Bearer ${devs[0].token}`, 'content-type': 'application/octet-stream' } })))
      const good = res.filter((r: any) => r.statusCode === 200)
      assert.equal(good.length, 1)
      ok++; bytes += JSON.parse(good[0].body).length
      for (const r of res) if (r.statusCode !== 200) assert.equal(r.statusCode, 409)
    }
    const info = await call(sync, 'GET', `/v1/sync/workspaces/${ws}/streams/s.jsonl`, { token: devs[0].token })
    conforms('api#/$defs/stream_info', info.json)
    assert.equal(info.json.segments.length, ok); assert.equal(info.json.length, bytes)
    info.json.segments.forEach((s: any, i: number) => { conforms('sync-object#/$defs/segment', s); assert.equal(s.index, i); assert.equal(s.offset, i === 0 ? 0 : info.json.segments[i - 1].offset + info.json.segments[i - 1].length) })
  })

  test('INV-S6 服务令牌只能代用户写，不能 acquire（无设备）', async () => {
    const r = await call(sync, 'POST', `${L('svc')}/acquire`, { token: SERVICE_TOKEN, headers: { 'x-cloister-on-behalf-of': user }, body: { holder: { kind: 'device', id: devs[0].device } } })
    assert.equal(r.status, 403)
  })
})
