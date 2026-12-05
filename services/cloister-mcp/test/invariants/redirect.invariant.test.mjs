// INV-D1/D2 连廊 MCP OAuth 动态注册（commit 0276b6b）的回调策略。auth.mjs 的这几个函数不导出、且模块顶层依赖
// express/SDK（本目录 npm 依赖未必装了），这里从 auth.mjs 源码里原样取出这几个纯函数的文本来测（不改源码）。
// 运行：node --test services/cloister-mcp/test/invariants/redirect.invariant.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import fc from 'fast-check'

const src = readFileSync(new URL('../../auth.mjs', import.meta.url), 'utf8')
const fn = name => {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, name)
  let i = src.indexOf('{', start), depth = 0
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break }
  return src.slice(start, i + 1)
}
const { loopbackRedirect, canonicalCallback, nativeCallback } = new Function(
  `${fn('loopbackRedirect')}\n${fn('canonicalCallback')}\n${fn('nativeCallback')}\nreturn { loopbackRedirect, canonicalCallback, nativeCallback }`)()

const LOOP = new Set(['localhost', '127.0.0.1', '[::1]'])
const piece = fc.constantFrom('http', 'https', 'HTTP', ':', '//', '/', 'localhost', '127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '127.1', '0x7f.1',
  'evil.com', '@', '.', '..', '%2e', '%2F', '\\', '?', '#', '&', '=', 'code', 'a', 'Z', '0', '9', '99999', '8080', '-', '_', '~', ' ', '\t', 'é', '‮', 'localhost.evil.com', 'xn--')
const candidate = fc.oneof(
  fc.array(piece, { maxLength: 12 }).map(a => a.join('')),
  fc.tuple(fc.constantFrom('http://', 'https://'), fc.constantFrom('localhost', '127.0.0.1', '[::1]', 'localhost.', 'LOCALHOST', '127.0.0.1.nip.io'),
    fc.option(fc.integer({ min: 0, max: 200000 }).map(p => ':' + p), { nil: '' }), fc.array(piece, { maxLength: 6 }).map(a => '/' + a.join(''))).map(a => a.join(''))
)

test('INV-D1 loopbackRedirect 接受的回调一定是本机回环、路径不被规范化改写、不带凭据', () => {
  let accepted = 0
  fc.assert(fc.property(candidate, v => {
    if (!loopbackRedirect(v)) return
    accepted++
    const u = new URL(v)
    assert.ok(u.protocol === 'http:' || u.protocol === 'https:', v)
    assert.ok(LOOP.has(u.hostname), `${v} → host ${u.hostname}`)
    assert.equal(u.username + u.password, '', v)
    assert.equal(u.search + u.hash, '', v)
    // 路径原样保留（没有 . / .. / %2e 之类被 URL 规范化）
    assert.equal(v.slice(v.indexOf('/', v.indexOf('//') + 2)), u.pathname, v)
    assert.ok(!u.port || (Number(u.port) >= 1 && Number(u.port) <= 65535), v)
  }), { numRuns: 200000 })
  assert.ok(accepted > 100, `覆盖不足：只接受了 ${accepted} 个`)
})

test('INV-D2 运维固定的回调：canonicalCallback 接受的串与 URL 解析结果逐字相同，不带凭据/片段/授权参数；nativeCallback 只接受非 web 来源的自定义协议', () => {
  const extra = fc.constantFrom('https://app.example/cb', 'workbuddy:/oauth', 'workbuddy://oauth', 'javascript:/x', 'file:/etc', 'data:/x', 'myapp:/a/../b', 'myapp:/cb?code=1', 'myapp:/cb#f', 'https://u:p@h/cb', 'https://h/cb?state=1', 'ms-app:/cb')
  fc.assert(fc.property(fc.oneof(candidate, extra, fc.string()), v => {
    const c = canonicalCallback(v)
    if (c) {
      assert.equal(c.href, v)
      assert.equal(c.username + c.password + c.hash, '')
      for (const k of ['code', 'state', 'iss', 'error']) assert.ok(!c.searchParams.has(k))
    }
    if (nativeCallback(v)) {
      const u = new URL(v)
      assert.equal(u.origin, 'null', v)
      assert.ok(!['http:', 'https:', 'ws:', 'wss:', 'ftp:', 'file:', 'javascript:', 'data:', 'blob:', 'about:', 'vbscript:'].includes(u.protocol), v)
      assert.ok(!v.split(/[/?]/).some(p => p === '.' || p === '..'), v)
    }
  }), { numRuns: 100000 })
})
