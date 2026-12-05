// Property tests for the trigger/channel source mapping between Cloister and the daily-tools engine (daily.ts
// toEngine / fromEngine). Fixes covered (docs/property-tests.md):
//   B46 the engine refuses sources other than chat/wecom/org/schedule: client, delivery (any other) triggers must reach
//       it as org, with the original source kept and the reply channel given back its source on channel.send
//   B47 a trigger whose own source is kept (schedule, wecom) must still have an unknown channel/thread source mapped
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'

// fast-check may build objects without a prototype; compare plain JSON.
const plain = (v: unknown) => v === undefined ? undefined : JSON.parse(JSON.stringify(v))

const { toEngine, fromEngine } = await import('../src/daily.ts')

const ENGINE_KNOWS = new Set(['chat', 'wecom', 'org', 'schedule'])
const source = fc.constantFrom('client', 'delivery', 'wecom', 'schedule', 'org', 'project', 'wecom-group', 'watchdog', 'task')
const word = fc.string({ minLength: 1, maxLength: 8 })
const address = fc.dictionary(fc.constantFrom('device', 'touser', 'chat_id', 'thread', 'x'), word, { maxKeys: 3 })
const channel = fc.record({ source, thread: word, address }, { requiredKeys: ['source', 'thread'] })
const trigger = fc.record({
  id: word,
  source,
  threads: fc.array(fc.record({ source, id: word }), { maxLength: 3 }),
  channel: fc.option(channel, { nil: undefined }),
  text: fc.string(),
  human: fc.boolean(),
  meta: fc.option(fc.dictionary(fc.constantFrom('client_msg_id', 'action', 'k'), word, { maxKeys: 2 }), { nil: undefined })
}, { requiredKeys: ['id', 'source', 'threads', 'text', 'human'] })

test('every source the engine sees is one it knows; the reply channel maps back to the original', () => {
  fc.assert(fc.property(trigger, t => {
    const before = plain(t)
    const e = toEngine(t)
    assert.deepEqual(plain(t), before, 'toEngine does not change its argument')
    assert.ok(ENGINE_KNOWS.has(e.source), `trigger source ${e.source}`)
    for (const th of e.threads) assert.ok(ENGINE_KNOWS.has(th.source), `thread source ${th.source}`)
    assert.equal(e.threads.length, t.threads.length)
    e.threads.forEach((th: any, i: number) => assert.equal(th.id, t.threads[i].id))
    assert.ok(ENGINE_KNOWS.has(e.channel.source), `channel source ${e.channel.source}`)
    // The engine answers on the channel it was given: channel.send gives the channel its Cloister form back.
    const original = t.channel ?? { source: t.source, thread: t.threads[0]?.id ?? 'main', address: {} }
    const back = fromEngine(plain(e.channel))
    assert.equal(back.source, original.source)
    assert.equal(back.thread, original.thread)
    assert.deepEqual(plain(back.address ?? {}), plain(original.address ?? {}))
    // What the trigger says is unchanged; a source the engine does not know is kept in meta.
    assert.equal(e.id, t.id); assert.equal(e.text, t.text); assert.equal(e.human, t.human)
    if (e.source !== t.source) assert.equal(e.meta?.cloisterSource, t.source)
    for (const [k, v] of Object.entries(t.meta ?? {})) assert.deepEqual(plain(e.meta?.[k]), plain(v))
  }), { numRuns: 400 })
})

test('fromEngine leaves channels that were not mapped alone', () => {
  fc.assert(fc.property(channel, ch => {
    fc.pre(!(ch.source === 'org' && typeof (ch.address as any)?.cloisterSource === 'string'))
    assert.deepEqual(plain(fromEngine(ch)), plain(ch))
  }))
})
