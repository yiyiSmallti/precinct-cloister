#!/usr/bin/env node
// Fake WeCom (企业微信) for e2e: the subset of the self-built app API that Cloister uses.
//   GET /connect/oauth2/authorize, /wwlogin/sso/login  → 302 to redirect_uri?code=&state= (no login page)
//   GET /cgi-bin/gettoken                               → access_token (7200 s)
//   GET /cgi-bin/auth/getuserinfo                       → userid; codes are single use and expire after 5 min
//   GET /cgi-bin/user/get                               → member name and departments
// Who "scans the QR code" is set with POST /_fake/login {"userid": "..."} (default: first member).
// A userid not in the directory logs in as a non-member (openid only), like an outsider scanning.
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

export interface FakeMember { userid: string; name: string; department: number[] }
export interface FakeWecomOptions { port?: number; host?: string; corpId?: string; secret?: string; members?: FakeMember[] }

export async function startFakeWecom(opts: FakeWecomOptions = {}) {
  const corpId = opts.corpId ?? 'wwfakecorp'
  const secret = opts.secret ?? 'fake-secret'
  const members = new Map((opts.members ?? [
    { userid: 'zhangsan', name: '张三', department: [2] },
    { userid: 'lisi', name: '李四', department: [3] }
  ]).map(m => [m.userid, m]))
  let nextLogin = [...members.keys()][0]
  const codes = new Map<string, { userid: string; exp: number }>()
  const tokens = new Set<string>()
  const calls: string[] = []

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    const q = url.searchParams
    const json = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    calls.push(`${req.method} ${url.pathname}`)
    if (url.pathname === '/connect/oauth2/authorize' || url.pathname === '/wwlogin/sso/login') {
      if (q.get('appid') !== corpId) return json({ errcode: 40013, errmsg: 'invalid corpid' }, 400)
      const code = randomBytes(12).toString('hex')
      codes.set(code, { userid: nextLogin, exp: Date.now() + 300_000 })
      const to = new URL(q.get('redirect_uri')!)
      to.searchParams.set('code', code); to.searchParams.set('state', q.get('state') ?? '')
      res.writeHead(302, { location: to.toString() }); return res.end()
    }
    if (url.pathname === '/cgi-bin/gettoken') {
      if (q.get('corpid') !== corpId || q.get('corpsecret') !== secret) return json({ errcode: 40001, errmsg: 'invalid credential' })
      const t = randomBytes(16).toString('hex'); tokens.add(t)
      return json({ errcode: 0, errmsg: 'ok', access_token: t, expires_in: 7200 })
    }
    if (url.pathname.startsWith('/cgi-bin/') && !tokens.has(q.get('access_token') ?? '')) return json({ errcode: 40014, errmsg: 'invalid access_token' })
    if (url.pathname === '/cgi-bin/auth/getuserinfo') {
      const c = codes.get(q.get('code') ?? '')
      codes.delete(q.get('code') ?? '')
      if (!c || c.exp < Date.now()) return json({ errcode: 40029, errmsg: 'invalid code' })
      return members.has(c.userid) ? json({ errcode: 0, errmsg: 'ok', userid: c.userid }) : json({ errcode: 0, errmsg: 'ok', openid: `o_${c.userid}` })
    }
    if (url.pathname === '/cgi-bin/user/get') {
      const m = members.get(q.get('userid') ?? '')
      if (!m) return json({ errcode: 60111, errmsg: 'userid not found' })
      return json({ errcode: 0, errmsg: 'ok', userid: m.userid, name: m.name, department: m.department, main_department: m.department[0] })
    }
    if (url.pathname === '/_fake/login' && req.method === 'POST') {
      let raw = ''; for await (const ch of req) raw += ch
      nextLogin = JSON.parse(raw).userid
      return json({ ok: true, next_login: nextLogin })
    }
    json({ errcode: 404, errmsg: 'not found' }, 404)
  })
  await new Promise<void>(r => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    url, corpId, secret, calls,
    setLogin(userid: string) { nextLogin = userid },
    close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()) })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const f = await startFakeWecom({ port: Number(process.env.PORT ?? 8790), host: process.env.HOST ?? '127.0.0.1' })
  console.log(`fake WeCom on ${f.url} (corpid ${f.corpId}, secret ${f.secret})`)
}
