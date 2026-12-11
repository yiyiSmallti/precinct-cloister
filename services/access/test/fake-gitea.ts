// A small stand-in for Gitea's admin and token API, enough for gitea-admin.ts: admin user creation and password
// reset (admin token), and per-user tokens (basic auth as the user only, as Gitea requires).
import { createServer, type Server } from 'node:http'

export interface FakeGitea {
  url: string
  adminToken: string
  users: Map<string, { id: number; password: string; tokens: Map<string, { sha1: string; scopes: string[] }> }>
  calls: string[]
  /** Answer every admin user creation with this status (e.g. 500) until cleared. */
  failCreate?: number
  close(): Promise<void>
}

export async function fakeGitea(adminToken = 'gitea-admin-token-xxxxxxxxxxxx'): Promise<FakeGitea> {
  let nextId = 100
  const g: FakeGitea = { url: '', adminToken, users: new Map(), calls: [], async close() { await new Promise(r => server.close(r)) } }
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    const send = (status: number, json?: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(json === undefined ? '' : JSON.stringify(json)) }
    const path = decodeURIComponent((req.url ?? '').split('?')[0])
    g.calls.push(`${req.method} ${path}`)
    const auth = req.headers.authorization ?? ''
    const isAdmin = auth === `token ${adminToken}`
    const basicUser = () => {
      const m = /^Basic (.+)$/.exec(auth); if (!m) return undefined
      const [login, ...pw] = Buffer.from(m[1], 'base64').toString().split(':')
      const u = g.users.get(login)
      return u && u.password === pw.join(':') ? login : undefined
    }
    let m: RegExpExecArray | null
    if (req.method === 'POST' && path === '/api/v1/admin/users') {
      if (!isAdmin) return send(401)
      if (g.failCreate) return send(g.failCreate, { message: 'boom' })
      if (g.users.has(body.username)) return send(422, { message: 'user already exists' })
      const id = nextId++
      g.users.set(body.username, { id, password: body.password, tokens: new Map() })
      return send(201, { id, login: body.username })
    }
    if (req.method === 'PATCH' && (m = /^\/api\/v1\/admin\/users\/([^/]+)$/.exec(path))) {
      if (!isAdmin) return send(401)
      const u = g.users.get(m[1]); if (!u) return send(404)
      if (body.password) u.password = body.password
      return send(200, { id: u.id, login: m[1] })
    }
    if ((m = /^\/api\/v1\/users\/([^/]+)\/tokens(?:\/([^/]+))?$/.exec(path))) {
      const who = basicUser()
      if (who !== m[1]) return send(401, { message: 'unauthorized' })
      const u = g.users.get(who)!
      if (req.method === 'POST' && !m[2]) {
        if (u.tokens.has(body.name)) return send(422, { message: 'access token name has been used already' })
        const sha1 = Math.random().toString(16).slice(2).padEnd(40, '0')
        u.tokens.set(body.name, { sha1, scopes: body.scopes })
        return send(201, { id: u.tokens.size, name: body.name, sha1 })
      }
      if (req.method === 'DELETE' && m[2]) return u.tokens.delete(m[2]) ? send(204) : send(404)
    }
    send(404, { message: 'not found' })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address() as { port: number }
  g.url = `http://127.0.0.1:${addr.port}`
  return g
}
