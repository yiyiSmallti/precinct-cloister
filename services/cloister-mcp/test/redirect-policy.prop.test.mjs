// Property tests for which OAuth callbacks a desktop MCP client may register (auth.mjs loopbackRedirect,
// canonicalCallback, nativeCallback, loadRedirectPolicy, redirectMetadataError). Fixes covered
// (docs/property-tests.md):
//   B141 an HTTPS loopback callback, and an application callback the operator registered exactly
//        (oauth-native-redirects.json), were refused; remote and odd callbacks must still be refused
//   B142 a refused callback answered only invalid_client_metadata, so WorkBuddy did not retry on loopback: it must be
//        RFC 7591's invalid_redirect_uri, while a missing or empty redirect_uris stays invalid_client_metadata
// The first two properties run auth.mjs's own helpers, which it does not export: the test reads them out of auth.mjs
// (the text from `function loopbackRedirect` up to `function clientRedirect`) and runs that text with what auth.mjs
// imports for them, the real node:fs / node:path and the MCP SDK's InvalidClientMetadataError and redirectUriMatches.
// The third registers clients through the real endpoint: auth.mjs installAuth on an express app, the SDK's
// registration handler behind it, over HTTP. express and the SDK come from services/cloister-mcp/npm (its image's
// lockfile), installed where auth.mjs resolves them as in the image (services/cloister-mcp/node_modules).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import fc from 'fast-check'

const src = readFileSync(new URL('../auth.mjs', import.meta.url), 'utf8')
const from = src.indexOf('function loopbackRedirect('), to = src.indexOf('function clientRedirect(')
assert.ok(from > 0 && to > from, 'the redirect helpers are where this test expects them in auth.mjs')
const { InvalidClientMetadataError } = await import('@modelcontextprotocol/sdk/server/auth/errors.js')
const { redirectUriMatches } = await import('@modelcontextprotocol/sdk/server/auth/handlers/authorize.js')
const helpers = new Function('readFileSync', 'join', 'InvalidClientMetadataError', 'redirectUriMatches',
  src.slice(from, to) + '\nreturn { loopbackRedirect, loadRedirectPolicy, redirectMetadataError }')(readFileSync, join, InvalidClientMetadataError, redirectUriMatches)

const host = fc.constantFrom('localhost', '127.0.0.1', '[::1]')
const port = fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined })
const seg = fc.stringMatching(/^[A-Za-z0-9._~-]{1,10}$/).filter(s => s !== '.' && s !== '..')
const pathOf = fc.array(seg, { maxLength: 3 }).map(p => '/' + p.join('/'))
const loopback = fc.record({ scheme: fc.constantFrom('http', 'https'), host, port, path: pathOf }).map(u => `${u.scheme}://${u.host}${u.port ? ':' + u.port : ''}${u.path}`)
const scheme = fc.stringMatching(/^[a-z][a-z0-9+.-]{1,12}$/).filter(s => !['about', 'blob', 'data', 'file', 'filesystem', 'intent', 'javascript', 'vbscript', 'view-source', 'http', 'https', 'ws', 'wss', 'ftp'].includes(s))
const native = fc.record({ scheme, path: fc.array(seg, { minLength: 1, maxLength: 3 }) }).map(u => `${u.scheme}:/${u.path.join('/')}`)
const refused = fc.oneof(
  fc.record({ scheme: fc.constantFrom('http', 'https'), host: fc.constantFrom('example.com', 'localhost.evil.com', '127.0.0.2', '10.0.0.1'), path: pathOf }).map(u => `${u.scheme}://${u.host}${u.path}`),
  fc.record({ l: loopback, bad: fc.constantFrom('/../x', '/./x', '//x', '#f', '?code=1', ' x', '\\x') }).map(u => u.l + u.bad),
  fc.constantFrom('javascript:/alert', 'file:/etc/passwd', 'data:/x', 'myapp://host/cb', 'myapp:/a/../b', 'ftp://127.0.0.1/', 'http://user@127.0.0.1/cb'))

function withPolicy(nativeList, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'redirects-'))
  try {
    if (nativeList) writeFileSync(join(dir, 'oauth-native-redirects.json'), JSON.stringify(nativeList))
    return fn(helpers.loadRedirectPolicy(dir))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const defaultHttpsCallbacks = [
  'https://antigravity.google/oauth-callback',
  'https://antigravity.google.com/oauth/callback'
]

test('loopback callbacks over HTTP or HTTPS, built-in HTTPS callbacks, and exactly registered app callbacks are accepted; nothing else is', () => {
  fc.assert(fc.property(fc.uniqueArray(native, { maxLength: 3 }), loopback, native, refused, (pinned, lb, other, bad) => {
    withPolicy(pinned.length ? pinned : undefined, policy => {
      assert.ok(policy.valid(lb), `loopback ${lb}`)
      for (const cb of defaultHttpsCallbacks) {
        assert.ok(policy.valid(cb), `built-in ${cb}`)
        assert.ok(policy.matches(cb, cb))
        assert.ok(!policy.matches(cb, lb))
        assert.ok(!policy.valid(cb + '?extra=1'))
      }
      for (const p of pinned) assert.ok(policy.valid(p), `registered ${p}`)
      assert.equal(policy.valid(other), pinned.includes(other), `app callback ${other}`)
      assert.ok(!policy.valid(bad), `refused ${bad}`)
      // A registered app callback only ever matches itself.
      for (const p of pinned) { assert.ok(policy.matches(p, p)); assert.ok(!policy.matches(p, lb)); assert.ok(!policy.matches(lb, p)) }
    })
  }), { numRuns: 400 })
})

test('a refused callback is invalid_redirect_uri; missing, empty or too many callbacks are invalid_client_metadata', () => {
  const uris = fc.oneof(
    fc.constant(undefined), fc.constant('http://127.0.0.1/cb'), fc.constant([]),
    fc.array(fc.oneof(loopback, refused), { minLength: 1, maxLength: 10 }))
  fc.assert(fc.property(uris, list => {
    withPolicy(undefined, policy => {
      const err = helpers.redirectMetadataError(list, policy)
      const shape = !Array.isArray(list) || !list.length || list.length > 8
      if (shape) assert.equal(err?.errorCode, 'invalid_client_metadata', JSON.stringify(list))
      else if (!list.every(policy.valid)) {
        assert.equal(err?.errorCode, 'invalid_redirect_uri', JSON.stringify(list))
        assert.ok(err instanceof InvalidClientMetadataError, 'still a registration error the SDK serialises')
      } else assert.equal(err, null)
    })
  }), { numRuns: 400 })
})

/** A Cloister MCP server's OAuth endpoints (installAuth on a fresh express app), listening on a loopback port. */
async function server(nativeList, fn) {
  const { default: express } = await import('express')
  const { installAuth } = await import('../auth.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'mcp-secret-'))
  writeFileSync(join(dir, 'oauth-key'), randomBytes(32))
  if (nativeList) writeFileSync(join(dir, 'oauth-native-redirects.json'), JSON.stringify(nativeList))
  const app = express()
  installAuth(app, { database: new DatabaseSync(':memory:'), secretDir: dir, projectUrl: 'http://127.0.0.1:9/' })
  const listener = await new Promise(r => { const l = app.listen(0, '127.0.0.1', () => r(l)) })
  try { return await fn(`http://127.0.0.1:${listener.address().port}/cloister-mcp/oauth`) } finally {
    await new Promise(r => listener.close(r)); rmSync(dir, { recursive: true, force: true })
  }
}

test('registration over HTTP: accepted callbacks register, a refused one answers invalid_redirect_uri, a bad list invalid_client_metadata (B141, B142)', async () => {
  // Each callback carries whether it may register: loopback ones (HTTP or HTTPS) and the operator's registered app
  // callbacks may; those `refused` makes may not.
  const item = fc.oneof(loopback.map(u => ({ u, ok: true })), refused.map(u => ({ u, ok: false })))
  const uris = fc.oneof(fc.constant(undefined), fc.constant('http://127.0.0.1/cb'), fc.constant([]), fc.array(item, { minLength: 1, maxLength: 10 }))
  await fc.assert(fc.asyncProperty(fc.uniqueArray(native, { maxLength: 2 }), uris, fc.boolean(), async (pinned, list, withPinned) => {
    const items = Array.isArray(list) && withPinned ? [...pinned.map(u => ({ u, ok: true })), ...list].slice(0, 10) : list
    const sent = Array.isArray(items) ? items.map(i => i.u) : items
    await server(pinned.length ? pinned : undefined, async base => {
      const r = await fetch(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Desktop client', ...(sent === undefined ? {} : { redirect_uris: sent }) }) })
      const body = await r.json()
      const what = `registered ${JSON.stringify(pinned)}, sent ${JSON.stringify(sent)}: ${r.status} ${JSON.stringify(body)}`
      if (!Array.isArray(items) || !items.length || items.length > 8) { assert.equal(r.status, 400, what); assert.equal(body.error, 'invalid_client_metadata', what) }
      else if (!items.every(i => i.ok)) { assert.equal(r.status, 400, what); assert.equal(body.error, 'invalid_redirect_uri', what) }
      else { assert.equal(r.status, 201, what); assert.deepEqual(body.redirect_uris, sent, what); assert.ok(body.client_id, what) }
    })
  }), { numRuns: 60 })
})
