// Property test for refreshing an MCP OAuth grant through the real token endpoint: auth.mjs installAuth on an express
// app, the MCP SDK's token handler, auth.mjs exchangeRefreshToken and the OAuth store (gitea-mcp/oauth-store.mjs),
// over HTTP. The Cloister Project board that a refresh checks the member against is an in-test HTTP stub whose answer
// each refresh chooses: the member (ok), unavailable (503), or denied (401). express and the SDK come from
// services/cloister-mcp/npm (its image's lockfile), installed where auth.mjs resolves them as in the image.
// Fix covered (docs/property-tests.md):
//   B123 during a release the upstream check of a refresh was briefly unavailable and the member's valid refresh
//        token was already consumed (and its grant revoked): a refresh must stay usable until a rotation commits,
//        while expiry, revocation and replay keep their effect.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import fc from 'fast-check'

const { default: express } = await import('express')
const { installAuth } = await import('../auth.mjs')
const { openOAuthStore } = await import('../../gitea-mcp/oauth-store.mjs')
const { InvalidGrantError } = await import('@modelcontextprotocol/sdk/server/auth/errors.js')

const RESOURCE = 'https://xjrckj.com:18081/cloister-mcp'
const SESSION = 'wbs_' + 'A'.repeat(43)
/** What the board answers to the next check. */
let board = 'ok'
const stub = createServer((req, res) => {
  const send = (code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)) }
  if (board === 'unavailable') return send(503, { error: 'down' })
  if (board === 'denied') return send(401, { error: 'signed out' })
  if (req.url === '/v1/project/web/me') return send(200, { user_id: 'alice', display_name: 'Alice', session_expires_at: new Date(Date.now() + 86400_000).toISOString() })
  if (req.url === '/v1/projects') return send(200, { projects: [] })
  send(404, {})
})
await new Promise(r => stub.listen(0, '127.0.0.1', r))
const projectUrl = `http://127.0.0.1:${stub.address().port}/`
test.after(() => stub.close())

/** A fresh server with one registered client and one grant for the member; `fn` gets the token endpoint and the grant. */
async function server(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-secret-'))
  const key = randomBytes(32)
  writeFileSync(join(dir, 'oauth-key'), key)
  const database = new DatabaseSync(':memory:')
  const app = express()
  installAuth(app, { database, secretDir: dir, projectUrl })
  const listener = await new Promise(r => { const l = app.listen(0, '127.0.0.1', () => r(l)) })
  const base = `http://127.0.0.1:${listener.address().port}/cloister-mcp/oauth`
  try {
    // The client registers through the endpoint; its grant (what the consent flow ends in) is made by the store itself.
    const reg = await fetch(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Desktop client', redirect_uris: ['http://127.0.0.1/cb'] }) })
    assert.equal(reg.status, 201, await reg.clone().text())
    const client = (await reg.json()).client_id
    const store = openOAuthStore(database, key, RESOURCE, { boardSessions: true, invalidGrant: () => new InvalidGrantError('Invalid or expired grant') })
    const grant = store.createGrant(client, 'alice', { session: SESSION, until: Math.floor(Date.now() / 1000) + 86400 })
    return await fn(base + '/token', client, grant.refresh_token)
  } finally { await new Promise(r => listener.close(r)); rmSync(dir, { recursive: true, force: true }) }
}
async function refresh(url, client, token, outcome) {
  board = outcome
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: client }) })
  return { status: r.status, body: await r.json() }
}

const op = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('refresh'), outcome: fc.constantFrom('ok', 'ok', 'unavailable', 'unavailable', 'denied') }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'replay' }) })

test('over the token endpoint, a refresh token stays usable until a rotation commits; denial and replay end the grant (B123)', async () => {
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 8 }), async ops => {
    await server(async (url, client, first) => {
      let current = first, alive = true
      const spent = []
      for (const o of ops) {
        if (o.kind === 'refresh') {
          const r = await refresh(url, client, current, o.outcome)
          const what = `${JSON.stringify(ops)}: ${o.outcome} -> ${r.status} ${JSON.stringify(r.body)}`
          if (!alive) { assert.equal(r.body.error, 'invalid_grant', `a dead grant stays dead: ${what}`); continue }
          if (o.outcome === 'ok') { assert.equal(r.status, 200, what); assert.ok(r.body.refresh_token, what); spent.push(current); current = r.body.refresh_token }
          else if (o.outcome === 'unavailable') assert.equal(r.body.error, 'temporarily_unavailable', `kept for the retry: ${what}`)
          else { assert.equal(r.body.error, 'invalid_grant', what); alive = false }
        } else {
          if (!spent.length) continue
          const r = await refresh(url, client, spent.at(-1), 'ok')
          assert.equal(r.body.error, 'invalid_grant', `a spent token is refused: ${r.status}`)
          alive = false // reuse of a spent token ends the whole family
        }
      }
      const last = await refresh(url, client, current, 'ok')
      assert.equal(last.status === 200, alive, `the current token works exactly when the grant is alive: ${JSON.stringify(ops)} -> ${last.status} ${JSON.stringify(last.body)}`)
    })
  }), { numRuns: 60 })
})
