// Property tests for the in-memory fake Cloister API (fake/server.ts), over HTTP, with random users, devices and
// operation sequences. Fixes covered (docs/property-tests.md):
//   B01 seq / kind / bot_user_id of a pushed bot change are the server's, whatever the client sends
//   B02 a stream append is fenced by the lease as it is when the body has arrived, not when the request started
//   B04 idempotency of client messages is per user: another user's message with the same client_msg_id still counts
//   B05 trigger ids are bounded and derived from a hash, whatever client_msg_id is given
//   B06 a task launched with a business token gives the workspace lease back to the device that held it
//   B07 a bot instance can only be registered for an approved device of the caller
//   B26 (fake side) a pusher without the bot lease may only insert into the immutable history tables
//   B51 a gateway token stops resolving once its device is revoked
//   B55 every gateway-token grant carries FAKE_GATEWAY_URL when it is set
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { startFake } from '../server.ts'

let fake: Awaited<ReturnType<typeof startFake>>
before(async () => { fake = await startFake({ port: 0, log: () => {} }) })
after(async () => { await fake.close?.() })

async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: Buffer } = {}) {
  const headers: Record<string, string> = {}
  if (opts.token) headers.authorization = `Bearer ${opts.token}`
  if (opts.body !== undefined) headers['content-type'] = 'application/json'
  const r = await fetch(fake.url + path, { method, headers, body: opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined), redirect: 'manual' })
  const text = await r.text()
  let json: any; try { json = text ? JSON.parse(text) : undefined } catch { json = text }
  return { status: r.status, json, headers: r.headers }
}
let n = 0
/** A new member with `devices` approved devices (and optionally one pending). */
async function member(devices = 1) {
  const user = `u${++n}`
  const out: { user: string; devices: { id: string; org: string }[] } = { user, devices: [] }
  for (let i = 0; i < devices; i++) {
    const auth = await call('GET', `/v1/access/wecom/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:1/cb')}&state=s&fake_user=${user}`)
    const code = new URL(auth.headers.get('location')!).searchParams.get('code')!
    const join = await call('POST', '/v1/access/join', { body: { code, device: { name: `d${i}`, platform: 'linux' } } })
    assert.equal(join.status, 200, JSON.stringify(join.json))
    out.devices.push({ id: join.json.device_id, org: join.json.org_token })
  }
  return out
}
const res = (r: string) => encodeURIComponent(r)

test('bot changes: the server numbers and attributes every accepted change; non-holders only insert history rows', async () => {
  const change = fc.record({
    table: fc.constantFrom('memory', 'trigger', 'decision', 'ticket', 'settings'), pk: fc.stringMatching(/^[a-z0-9]{1,8}$/),
    op: fc.constantFrom('insert', 'update', 'delete'),
    forged: fc.record({ seq: fc.integer({ min: -5, max: 99 }), kind: fc.constantFrom('blob', 'sqlite_change', 'x'), bot_user_id: fc.constantFrom('u1', 'someone', 'org:bot') }, { requiredKeys: [] })
  }).map(c => ({ table: c.table, pk: c.pk, op: c.op, ...(c.op === 'delete' ? {} : { row: { id: c.pk } }), origin_instance: 'bi_1', at: new Date().toISOString(), ...c.forged }))
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ holder: fc.boolean(), changes: fc.array(change, { minLength: 1, maxLength: 4 }) }), { minLength: 1, maxLength: 4 }), async pushes => {
    const m = await member()
    const d = m.devices[0]
    const lease = await call('POST', `/v1/leases/${res('bot:' + m.user)}/acquire`, { token: d.org, body: { holder: { kind: 'device', id: d.id } } })
    assert.equal(lease.status, 200, JSON.stringify(lease.json))
    let seq = 0
    for (const p of pushes) {
      const r = await call('POST', '/v1/sync/bot/changes', { token: d.org, body: { lease_token: p.holder ? lease.json.lease_token : 'not-the-lease', changes: p.changes } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const takes = p.changes.filter(c => p.holder || (['trigger', 'decision', 'effect', 'outbox', 'memory'].includes(c.table) && c.op === 'insert'))
      assert.equal(r.json.changes.length, takes.length, 'accepted')
      assert.equal((r.json.conflicts ?? []).length, p.changes.length - takes.length, 'conflicts')
      for (const [i, ch] of r.json.changes.entries()) {
        assert.equal(ch.seq, ++seq); assert.equal(ch.kind, 'sqlite_change'); assert.equal(ch.bot_user_id, m.user)
        assert.equal(ch.pk, takes[i].pk); assert.equal(ch.op, takes[i].op)
      }
      assert.equal(r.json.last_seq, seq)
    }
  }), { numRuns: 25 })
})

test('client messages: one Trigger per user and client_msg_id, with a bounded id', async () => {
  const msgId = fc.oneof(fc.constantFrom('m1', 'm2'), fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:@-]{100,127}$/))
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ who: fc.nat(1), msg: msgId }), { minLength: 1, maxLength: 6 }), async sends => {
    const users = [await member(), await member()]
    // Only the active device may receive turns; make each user's device the active bot instance first.
    const seen = new Set<string>()
    for (const s of sends) {
      const u = users[s.who]
      const r = await call('POST', '/v1/bot/messages', { token: u.devices[0].org, body: { client_msg_id: s.msg, text: 'hi' } })
      assert.equal(r.status, 202, JSON.stringify(r.json))
      assert.match(r.json.id, /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/)
      seen.add(`${u.user}|${s.msg}`)
    }
    const all = (await call('GET', '/_fake/triggers')).json.filter((t: any) => t.source === 'client' && users.some(u => u.user === t.user))
    const got = all.map((t: any) => `${t.user}|${t.meta.client_msg_id}`)
    assert.deepEqual(new Set(got), seen, 'every user\'s message routed')
    assert.equal(got.length, seen.size, 'each once')
  }), { numRuns: 25 })
})

test('bot instances: only an approved device of the caller can be registered', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('own', 'own-revoked', 'other', 'unknown'), { minLength: 1, maxLength: 4 }), async picks => {
    const me = await member(2), other = await member()
    await call('POST', `/_fake/devices/${me.devices[1].id}/revoke`)
    for (const p of picks) {
      const device_id = p === 'own' ? me.devices[0].id : p === 'own-revoked' ? me.devices[1].id : p === 'other' ? other.devices[0].id : 'dev_nobody'
      const r = await call('POST', '/v1/bot/instances', { token: me.devices[0].org, body: { device_id } })
      assert.equal(r.status === 200 || r.status === 201, p === 'own', `${p}: ${r.status} ${JSON.stringify(r.json)}`)
    }
  }), { numRuns: 25 })
})

test('gateway tokens: a grant names FAKE_GATEWAY_URL when set, and stops resolving when its device is revoked', async () => {
  await fc.assert(fc.asyncProperty(fc.option(fc.constantFrom('https://gw.example', 'http://127.0.0.1:9'), { nil: undefined }), fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
    async (url, revokeAfter) => {
      if (url === undefined) delete process.env.FAKE_GATEWAY_URL; else process.env.FAKE_GATEWAY_URL = url
      try {
        const m = await member(revokeAfter.length)
        const toks: string[] = []
        for (const d of m.devices) {
          const g = await call('POST', '/v1/access/bot-gateway-token', { token: d.org })
          assert.equal(g.status, 200, JSON.stringify(g.json))
          assert.equal(g.json.gateway_url, url)
          toks.push(g.json.gateway_token)
        }
        for (const [i, d] of m.devices.entries()) if (revokeAfter[i]) await call('POST', `/_fake/devices/${d.id}/revoke`)
        for (const [i, t] of toks.entries()) {
          const r = await call('POST', '/v1/gateway/resolve', { token: 'fake-gw-secret', body: { token: t } })
          assert.equal(r.status, revokeAfter[i] ? 401 : 200, `device ${i} revoked=${revokeAfter[i]}: ${JSON.stringify(r.json)}`)
        }
      } finally { delete process.env.FAKE_GATEWAY_URL }
    }), { numRuns: 25 })
})

test('a stream append is checked against the lease as it is once the body has arrived', async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 3 }), async (handOver, parts) => {
    const m = await member(2)
    const [a, b] = m.devices
    const ws = `ws_${n}`
    const lease = await call('POST', `/v1/leases/${res('workspace:' + ws)}/acquire`, { token: a.org, body: { holder: { kind: 'device', id: a.id } } })
    const path = `/v1/sync/workspaces/${ws}/streams/${res('sessions/s.jsonl')}?offset=0&lease_token=${lease.json.lease_token}`
    // Send the headers and part of the body, hand the lease over while the upload is in flight, then finish it.
    const body = Buffer.from('{"type":"user"}\n'.repeat(parts))
    const u = new URL(fake.url + path)
    const done = new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request(u, { method: 'POST', headers: { authorization: `Bearer ${a.org}`, 'content-length': body.length } }, r => {
        let t = ''; r.on('data', d => t += d); r.on('end', () => resolve({ status: r.statusCode!, json: t ? JSON.parse(t) : undefined }))
      })
      req.on('error', reject)
      req.write(body.subarray(0, 1))
      setTimeout(async () => {
        if (handOver) {
          const t = await call('POST', `/v1/leases/${res('workspace:' + ws)}/transfer`, { token: a.org, body: { lease_token: lease.json.lease_token, to: { kind: 'device', id: b.id } } })
          assert.equal(t.status, 200, JSON.stringify(t.json))
        }
        req.end(body.subarray(1))
      }, 20)
    })
    const r = await done
    assert.equal(r.status, handOver ? 409 : 200, JSON.stringify(r.json))
    if (handOver) assert.equal(r.json.error, 'lease_conflict')
  }), { numRuns: 10 })
})

test('a task launched with a business token gives the lease back to the device that held it', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom('org', 'biz'), fc.constantFrom('finished', 'failed', 'dropped'), async (launcher, end) => {
    const m = await member()
    const d = m.devices[0]
    const ws = `ws_t${n}`
    const lease = await call('POST', `/v1/leases/${res('workspace:' + ws)}/acquire`, { token: d.org, body: { holder: { kind: 'device', id: d.id } } })
    const content = Buffer.from('x'); const sha = createHash('sha256').update(content).digest('hex')
    await call('PUT', `/v1/sync/blobs/${sha}`, { token: d.org, raw: content })
    const rev = await call('POST', `/v1/sync/workspaces/${ws}/revisions`, { token: d.org, body: { lease_token: lease.json.lease_token, parent: 0, entries: [{ path: 'a', sha256: sha, size: 1, mode: 420 }] } })
    assert.equal(rev.status, 201, JSON.stringify(rev.json))
    const token = launcher === 'org' ? d.org : (await call('POST', '/_fake/business-tokens', { body: { org_user_id: m.user, scope: 'task.launch' } })).json.token
    const pol = (await call('GET', '/v1/access/policy', { token: d.org })).json
    const task = await call('POST', '/v1/tasks', { token, body: { workspace_id: ws, revision: 1, lease_token: lease.json.lease_token, prompt: 'p', tier: 'standard',
      mandate_ref: { mandate_id: 'mdt_1', policy_version: pol.policy_version, strength: 'explicit' }, business_scopes: [], data_class: 'internal' } })
    assert.equal(task.status, 201, JSON.stringify(task.json))
    const ev = await call('POST', `/_fake/tasks/${task.json.task_id}/emit`, { body: { type: end, summary: end, ...(end === 'failed' ? { error: { code: 'x', message: 'x' } } : {}) } })
    assert.equal(ev.status, 200, JSON.stringify(ev.json))
    const view = await call('GET', `/v1/leases/${res('workspace:' + ws)}`, { token: d.org })
    assert.deepEqual(view.json.holder, { kind: 'device', id: d.id }, `${launcher} launch, ${end}: ${JSON.stringify(view.json)}`)
  }), { numRuns: 15 })
})
