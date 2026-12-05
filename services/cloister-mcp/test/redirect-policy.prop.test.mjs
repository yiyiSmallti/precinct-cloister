// Property tests for which OAuth callbacks a desktop MCP client may register (auth.mjs loopbackRedirect,
// canonicalCallback, nativeCallback, loadRedirectPolicy, redirectMetadataError). Fixes covered
// (docs/property-tests.md):
//   B141 an HTTPS loopback callback, and an application callback the operator registered exactly
//        (oauth-native-redirects.json), were refused; remote and odd callbacks must still be refused
//   B142 a refused callback answered only invalid_client_metadata, so WorkBuddy did not retry on loopback: it must be
//        RFC 7591's invalid_redirect_uri, while a missing or empty redirect_uris stays invalid_client_metadata
// auth.mjs cannot be imported here: it needs express and the MCP SDK, which are installed from services/cloister-mcp/
// npm by its image and are not in the workspace lockfile. These helpers are plain functions, so the test reads them
// out of auth.mjs (the text from `function loopbackRedirect` up to `function clientRedirect`) and runs that text
// with the real node:fs / node:path and stand-ins for the SDK's error class and redirectUriMatches.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import fc from 'fast-check'

const src = readFileSync(new URL('../auth.mjs', import.meta.url), 'utf8')
const from = src.indexOf('function loopbackRedirect('), to = src.indexOf('function clientRedirect(')
assert.ok(from > 0 && to > from, 'the redirect helpers are where this test expects them in auth.mjs')
class InvalidClientMetadataError extends Error {
  static errorCode = 'invalid_client_metadata'
  get errorCode() { return this.constructor.errorCode }
}
// The SDK's loopback rule (RFC 8252 7.3): equal except for the port.
const redirectUriMatches = (requested, registered) => {
  const a = new URL(requested), b = new URL(registered)
  return a.protocol === b.protocol && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
}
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

test('loopback callbacks over HTTP or HTTPS and exactly registered app callbacks are accepted; nothing else is', () => {
  fc.assert(fc.property(fc.uniqueArray(native, { maxLength: 3 }), loopback, native, refused, (pinned, lb, other, bad) => {
    withPolicy(pinned.length ? pinned : undefined, policy => {
      assert.ok(policy.valid(lb), `loopback ${lb}`)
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
