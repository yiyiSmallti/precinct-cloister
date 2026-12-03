import { readFileSync, mkdtempSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { createServer, connect, type Socket, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import assert from 'node:assert/strict'
const url = 'http://gitea:3000',
  repo = 'reviewer/product'
export async function setupGitea() {
  const admin = readFileSync('/private/bootstrap', 'utf8').trim(),
    botpw = randomBytes(24).toString('hex')
  const basic = (user: string, pw: string) => 'Basic ' + Buffer.from(user + ':' + pw).toString('base64')
  const adminAuth = basic('reviewer', admin),
    botAuth = basic('cloister-bot', botpw)
  async function call(method: string, path: string, data?: unknown, auth = adminAuth, strict = true) {
    const r = await fetch(url + '/api/v1' + path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data)
    })
    if (strict && !r.ok) throw Error(method + ' ' + path + ' ' + r.status + ' ' + (await r.text()).slice(0, 200))
    return r
  }
  for (const [name, pw] of [
    ['cloister-bot', botpw],
    ['ci-runner', randomBytes(24).toString('hex')]
  ]) {
    await call('POST', '/admin/users', {
      username: name,
      email: name + '@c10.invalid',
      password: pw,
      must_change_password: false
    })
    if (name === 'ci-runner') {
      const key = await (
        await call(
          'POST',
          '/users/ci-runner/tokens',
          { name: 'c10', scopes: ['write:repository'] },
          basic(name, pw)
        )
      ).json()
      const r = await fetch('http://runner:8090/configure', {
        method: 'POST',
        body: JSON.stringify({ token: key.sha1 })
      })
      assert(r.ok)
    }
  }
  await call('POST', '/user/repos', { name: 'product', private: true, auto_init: true, default_branch: 'main' })
  const base = '/repos/' + repo
  for (const [name, permission] of [
    ['cloister-bot', 'admin'],
    ['ci-runner', 'write']
  ])
    await call('PUT', base + '/collaborators/' + name, { permission })
  await call('POST', base + '/hooks', {
    type: 'gitea',
    active: true,
    events: ['push'],
    config: { url: 'http://runner:8090/push', content_type: 'json' }
  })
  const callback = 'http://driver:8080/v1/project/gitea/oauth/callback'
  const oauth = await (
    await call('POST', '/user/applications/oauth2', {
      name: 'C10',
      redirect_uris: [callback],
      confidential_client: true
    })
  ).json()
  let bridge: ReturnType<typeof spawn> | undefined
  // Only the project service uses this TCP path. The independent Gitea observer
  // can still inspect the real PR and its queue during a project-side partition.
  let disconnected = false
  const sockets = new Set<Socket>()
  const link = createServer((socket) => {
    if (disconnected) {
      socket.destroy()
      return
    }
    const peer = connect({ host: 'gitea', port: 3000 })
    sockets.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
      peer.destroy()
    })
    peer.on('close', () => socket.destroy())
    socket.on('error', () => peer.destroy())
    peer.on('error', () => socket.destroy())
    socket.pipe(peer).pipe(socket)
  })
  link.listen(0, '127.0.0.1')
  await once(link, 'listening')
  const config = {
    url: 'http://127.0.0.1:' + (link.address() as AddressInfo).port,
    clientId: oauth.client_id,
    clientSecret: oauth.client_secret,
    bot: 'cloister-bot',
    admin: 'reviewer',
    logins: {},
    key: randomBytes(32)
  }
  async function authorize(app: any, authorization: string) {
    const start = await app.inject({
      method: 'POST',
      url: '/v1/project/gitea/oauth/start',
      headers: { authorization }
    })
    assert.equal(start.statusCode, 200, start.body)
    const jar = new Map()
    async function browser(path: string, body?: URLSearchParams) {
      const r = await fetch(new URL(path, url), {
        method: body ? 'POST' : 'GET',
        redirect: 'manual',
        headers: { cookie: [...jar].map(([k, v]) => k + '=' + v).join('; ') },
        body
      })
      for (const s of r.headers.getSetCookie()) {
        const kv = s.split(';')[0],
          i = kv.indexOf('=')
        jar.set(kv.slice(0, i), kv.slice(i + 1))
      }
      return r
    }
    const inputs = (html: string) =>
      new URLSearchParams(
        [...html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)].map((m) => [
          m[1],
          m[2].replaceAll('&amp;', '&')
        ])
      )
    const form = inputs(await (await browser('/user/login')).text())
    form.set('user_name', 'cloister-bot')
    form.set('password', botpw)
    const login = await browser('/user/login', form)
    assert.equal(login.status, 303, 'Gitea bot login')
    const grant = await browser(start.json().url)
    const fields = inputs(await grant.text())
    fields.set('granted', 'true')
    const redir = await browser('/login/oauth/grant', fields)
    const loc = redir.headers.get('location')
    assert(loc, 'Gitea OAuth grant failed (' + redir.status + ')')
    const u = new URL(loc, url)
    assert.equal(u.pathname, new URL(callback).pathname)
    const result = await app.inject({ method: 'GET', url: u.pathname + u.search })
    assert.equal(result.statusCode, 200, result.body)
    assert.equal((await app.inject({ method: 'GET', url: u.pathname + u.search })).statusCode, 403)
  }
  return {
    config,
    authorize,
    secrets: [admin, botpw, oauth.client_secret],
    gateway: async (task: string) => {
      if (bridge) {
        const stopped = once(bridge, 'exit')
        bridge.kill()
        await stopped
      }
      bridge = spawn('/tmp/c10-gateway', ['serve', task], { stdio: ['ignore', 'pipe', 'inherit'] })
      await once(bridge.stdout!, 'data')
    },
    disconnect: () => {
      disconnected = true
      for (const socket of sockets) socket.destroy()
    },
    reconnect: () => {
      disconnected = false
    },
    close: async () => {
      bridge?.kill()
      link.close()
      for (const socket of sockets) socket.destroy()
    },
    release: (version: string, draft = false, prerelease = false) =>
      call('POST', base + '/releases', { tag_name: version, name: version, target_commitish: 'main', draft, prerelease }),
    version: async () => await (await call('GET', '/version')).json(),
    protect: () =>
      call('POST', base + '/branch_protections', {
        rule_name: 'main',
        enable_push: false,
        required_approvals: 1,
        enable_status_check: true,
        status_check_contexts: ['manifest-json'],
        block_on_rejected_reviews: true,
        dismiss_stale_approvals: false,
        block_admin_merge_override: true
      }),
    pull: async (pr: number) => (await call('GET', base + '/pulls/' + pr)).json(),
    merge: async (pr: number) =>
      (await call('POST', base + '/pulls/' + pr + '/merge', { Do: 'merge' }, botAuth, false)).status,
    reviews: async (pr: number) => (await call('GET', base + '/pulls/' + pr + '/reviews')).json(),
    review: (pr: number, event: string, body: string) =>
      call('POST', base + '/pulls/' + pr + '/reviews', { event, body }),
    comment: (pr: number, body: string) => call('POST', base + '/issues/' + pr + '/comments', { body }),
    branchGone: async (branch: string) =>
      (await call('GET', base + '/branches/' + branch, undefined, adminAuth, false)).status === 404,
    directPush: async (branch: string) => {
      const dir = mkdtempSync('/tmp/c10-direct-')
      const env = {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: ' + botAuth
      }
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
      git('clone', url + '/' + repo + '.git', '.')
      try {
        git('push', 'origin', 'refs/remotes/origin/' + branch + ':refs/heads/main')
        return 'unexpected success'
      } catch (e) {
        return (e as any).stderr.toString()
      }
    }
  }
}
