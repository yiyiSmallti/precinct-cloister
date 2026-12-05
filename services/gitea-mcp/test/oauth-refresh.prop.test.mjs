// Property test for refresh-token rotation in the MCP OAuth store (oauth-store.mjs readRefresh / rotateRefresh).
// Fix covered (docs/property-tests.md):
//   B123 during a release the upstream check of a refresh was briefly unavailable and the member's valid refresh
//        token was already consumed (and its grant revoked): a refresh must stay usable until a rotation commits,
//        while expiry, revocation and replay keep their effect.
// The exchange below drives the store the way cloister-mcp/auth.mjs exchangeRefreshToken does (read, check
// upstream, rotate; on an unavailable upstream read again and answer temporarily_unavailable), with random
// upstream outcomes, replays of spent tokens and two refreshes racing on the same token. A small model says which
// tokens must work.
import './sdk-errors-fallback.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import fc from 'fast-check'

const { openOAuthStore } = await import('../oauth-store.mjs')
const resource = 'https://example.test/cloister-mcp'
const UPSTREAM = { access: 'gitea-token', until: Math.floor(Date.now() / 1000) + 86400 }

/** auth.mjs exchangeRefreshToken, with the upstream check's outcome given. */
function exchange(store, raw, client, outcome) {
  const { row } = store.readRefresh(raw, client)
  if (outcome === 'denied') { store.revoke(row.id); throw Object.assign(new Error('invalid'), { code: 'invalid_grant' }) }
  if (outcome === 'unavailable') { store.readRefresh(raw, client); throw Object.assign(new Error('unavailable'), { code: 'temporarily_unavailable' }) }
  return store.rotateRefresh(row, UPSTREAM)
}
const code = e => e.code ?? e.errorCode

const op = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('refresh'), outcome: fc.constantFrom('ok', 'ok', 'unavailable', 'unavailable', 'denied') }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'replay' }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('race'), first: fc.boolean() }) })

test('a refresh token stays usable until a rotation commits; spent tokens and races end the grant', () => {
  fc.assert(fc.property(fc.array(op, { minLength: 1, maxLength: 10 }), ops => {
    const store = openOAuthStore(new DatabaseSync(':memory:'), randomBytes(32), resource)
    store.addClient({ client_id: 'c1', redirect_uris: ['http://127.0.0.1/cb'] })
    let current = store.createGrant('c1', 7, UPSTREAM).refresh_token
    const spent = []
    let alive = true // the model: is the grant (and so `current`) still usable?
    for (const o of ops) {
      if (o.kind === 'refresh') {
        let got, err
        try { got = exchange(store, current, 'c1', o.outcome) } catch (e) { err = e }
        if (!alive) { assert.equal(code(err), 'invalid_grant', 'a dead grant stays dead'); continue }
        if (o.outcome === 'ok') { assert.ok(got?.refresh_token, `rotation: ${err?.message}`); spent.push(current); current = got.refresh_token }
        else if (o.outcome === 'unavailable') assert.equal(code(err), 'temporarily_unavailable', `kept for the retry: ${err?.message}`)
        else { assert.equal(code(err), 'invalid_grant'); alive = false }
      } else if (o.kind === 'replay') {
        if (!spent.length) continue
        assert.throws(() => exchange(store, spent.at(-1), 'c1', 'ok'))
        alive = false // reuse of a spent token ends the whole family
      } else {
        // Two exchanges read the same token before either rotates: one wins, the loser's rotation is a reuse.
        let a, b
        try { a = store.readRefresh(current, 'c1') } catch {}
        try { b = store.readRefresh(current, 'c1') } catch {}
        if (!alive) { assert.equal(a, undefined); assert.equal(b, undefined); continue }
        const [w, l] = o.first ? [a, b] : [b, a]
        const won = store.rotateRefresh(w.row, UPSTREAM)
        assert.throws(() => store.rotateRefresh(l.row, UPSTREAM))
        spent.push(current); current = won.refresh_token
        alive = false
      }
    }
    // The current token works exactly when the grant is alive.
    let ok = true
    try { exchange(store, current, 'c1', 'ok') } catch { ok = false }
    assert.equal(ok, alive)
  }), { numRuns: 300 })
})
