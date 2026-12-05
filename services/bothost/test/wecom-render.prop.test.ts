// Property test for how an Outbox message is shown on WeCom (wecom.ts optionsOf / renderText / renderCard).
// Fix covered (docs/property-tests.md):
//   B71 a button card dropped the message's deeplinks (the plain text rendering kept them as link lines)
// Also checked, as the invariants the numbered-answer and 42014 fixes rely on: the numbered choices are exactly the
// actions the host settles, numbered 1..n, and a card's task_id is fixed per member and message.
import './ws-fallback.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'

const { optionsOf, renderCard, renderText, SWITCH_ACTION } = await import('../src/wecom.ts')

const label = fc.string({ minLength: 1, maxLength: 14 }).filter(s => !s.includes('\n'))
const action = fc.oneof(
  fc.record({ id: fc.string({ minLength: 1, maxLength: 6 }), kind: fc.constantFrom('confirm', 'reject', 'later', 'custom'), label }),
  fc.record({ id: fc.string({ minLength: 1, maxLength: 6 }), kind: fc.constant('deeplink'), label, url: fc.webUrl() }),
  fc.record({ id: fc.constant(SWITCH_ACTION), kind: fc.constantFrom('deeplink', 'confirm'), label, url: fc.constant('alcove://plugin/x') }))
const message = fc.record({
  id: fc.string({ minLength: 1, maxLength: 12 }),
  text: fc.array(fc.string({ maxLength: 40 }).filter(s => !s.includes('\n')), { minLength: 1, maxLength: 4 }).map(l => l.join('\n')),
  actions: fc.array(action, { maxLength: 6 })
})
const links = (m: any) => m.actions.filter((a: any) => a.kind === 'deeplink' && a.id !== SWITCH_ACTION).map((a: any) => `${a.label}：${a.url}`)

test('cards and numbered text show every deeplink and exactly the settleable choices', () => {
  fc.assert(fc.property(message, fc.string({ minLength: 1, maxLength: 8 }), (m, user) => {
    const opts = optionsOf(m)
    assert.deepEqual(opts.map((o: any) => o.n), opts.map((_: unknown, i: number) => i + 1))
    for (const o of opts) assert.ok(['confirm', 'reject', 'later'].includes(o.kind) || o.action_id === SWITCH_ACTION)

    const text = renderText(m, opts, true).split('\n')
    const card = renderCard(user, m, opts)
    const sub = card.sub_title_text.split('\n')
    for (const l of links(m)) {
      assert.ok(text.includes(l), `text keeps the link ${l}`)
      assert.ok(sub.includes(l), `card keeps the link ${l}`)
    }
    for (const o of opts) assert.ok(text.includes(`${o.n}. ${o.label}`))
    assert.deepEqual(card.button_list.map((b: any) => b.key), opts.map((o: any) => `a:${o.action_id}`))
    // One card per member and message: a resend of the same card has the same task_id, another member's does not.
    assert.equal(renderCard(user, m, opts).task_id, card.task_id)
    assert.notEqual(renderCard(user + 'x', m, opts).task_id, card.task_id)
  }), { numRuns: 300 })
})
