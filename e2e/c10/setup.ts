import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer, connect, type Socket, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import assert from 'node:assert/strict'
const url = 'http://gitea:3000',
  repo = 'reviewer/product'
// Operator setup for the current model (#36): Cloister holds only a read-only PAT of a non-admin bot;
// the assignee ("worker") pushes the issue branch and opens the PR as themself; the owner reviews and merges.
export async function setupGitea(hookUrl: string, hookSecret: (id: number) => string) {
  const admin = readFileSync('/private/bootstrap', 'utf8').trim()
  const basic = (user: string, pw: string) => 'Basic ' + Buffer.from(user + ':' + pw).toString('base64')
  const adminAuth = basic('reviewer', admin)
  async function call(method: string, path: string, data?: unknown, auth = adminAuth, strict = true) {
    const r = await fetch(url + '/api/v1' + path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data)
    })
    if (strict && !r.ok) throw Error(method + ' ' + path + ' ' + r.status + ' ' + (await r.text()).slice(0, 200))
    return r
  }
  const tokens: Record<string, string> = {}
  const secrets = [admin]
  for (const [name, scopes] of [
    ['cloister-bot', ['read:repository', 'read:issue', 'read:user']],
    ['ci-runner', ['write:repository']],
    ['worker', ['write:repository', 'read:user']]
  ] as const) {
    const pw = randomBytes(24).toString('hex')
    await call('POST', '/admin/users', { username: name, email: name + '@c10.invalid', password: pw, must_change_password: false })
    const key = await (await call('POST', '/users/' + name + '/tokens', { name: 'c10', scopes }, basic(name, pw))).json()
    tokens[name] = key.sha1
    secrets.push(pw, key.sha1)
  }
  const configured = await fetch('http://runner:8090/configure', { method: 'POST', body: JSON.stringify({ token: tokens['ci-runner'] }) })
  assert(configured.ok)
  await call('POST', '/user/repos', { name: 'product', private: true, auto_init: true, default_branch: 'main' })
  const base = '/repos/' + repo
  const upstream = await (await call('GET', base)).json()
  for (const [name, permission] of [
    ['cloister-bot', 'read'],
    ['ci-runner', 'write'],
    ['worker', 'write']
  ])
    await call('PUT', base + '/collaborators/' + name, { permission })
  await call('POST', base + '/hooks', {
    type: 'gitea',
    active: true,
    events: ['push'],
    config: { url: 'http://runner:8090/push', content_type: 'json' }
  })
  // The webhook the operator registers when binding the repository; Cloister cannot create it.
  await call('POST', base + '/hooks', {
    type: 'gitea',
    active: true,
    events: [
      'pull_request',
      'pull_request_sync',
      'pull_request_review_approved',
      'pull_request_review_rejected',
      'pull_request_review_comment',
      'pull_request_comment',
      'issue_comment',
      'status'
    ],
    config: { url: hookUrl, content_type: 'json', secret: hookSecret(upstream.id) }
  })
  await call('POST', base + '/branch_protections', {
    rule_name: 'main',
    enable_push: false,
    required_approvals: 1,
    enable_status_check: true,
    status_check_contexts: ['manifest-json'],
    block_on_rejected_reviews: true,
    dismiss_stale_approvals: false,
    block_admin_merge_override: true
  })
  // Only the project service uses this TCP path, so the harness can partition it from Gitea.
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
    browserUrl: url,
    bot: 'cloister-bot',
    readonlyPat: tokens['cloister-bot'],
    logins: {} as Record<string, string>
  }
  const member = 'token ' + tokens.worker
  // The member's own clone, authenticated with the member's own Gitea token.
  const dir = mkdtempSync('/tmp/c10-member-')
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: 'Authorization: ' + basic('worker', tokens.worker)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }).toString().trim()
  let cloned = false
  return {
    config,
    upstreamId: upstream.id as number,
    secrets,
    disconnect: () => {
      disconnected = true
      for (const socket of sockets) socket.destroy()
    },
    reconnect: () => {
      disconnected = false
    },
    close: async () => {
      link.close()
      for (const socket of sockets) socket.destroy()
    },
    release: (version: string, draft = false, prerelease = false) =>
      call('POST', base + '/releases', { tag_name: version, name: version, target_commitish: 'main', draft, prerelease }),
    version: async () => await (await call('GET', '/version')).json(),
    branch: (name: string) => call('POST', base + '/branches', { new_branch_name: name, old_branch_name: 'main' }),
    protect: (name: string, contexts: string[]) =>
      call('POST', base + '/branch_protections', { rule_name: name, enable_status_check: true, status_check_contexts: contexts }),
    pull: async (pr: number) => (await call('GET', base + '/pulls/' + pr)).json(),
    reviews: async (pr: number) => (await call('GET', base + '/pulls/' + pr + '/reviews')).json(),
    review: (pr: number, event: string, body: string) => call('POST', base + '/pulls/' + pr + '/reviews', { event, body }),
    comment: (pr: number, body: string) => call('POST', base + '/issues/' + pr + '/comments', { body }),
    status: (sha: string, state: string) =>
      call('POST', base + '/statuses/' + sha, { state, context: 'manifest-json', description: 'C10 rerun' }),
    merge: async (pr: number) => (await call('POST', base + '/pulls/' + pr + '/merge', { Do: 'merge' }, adminAuth, false)).status,
    mainSha: async () => (await (await call('GET', base + '/branches/main')).json()).commit.id as string,
    // The assignee's actions in Gitea and their local git, all as the member.
    worker: {
      clone(cloneUrl: string) {
        if (!cloned) git('clone', cloneUrl, '.')
        git('config', 'user.name', 'worker')
        git('config', 'user.email', 'worker@c10.invalid')
        cloned = true
      },
      commit(branch: string, contents: string) {
        git('checkout', '-B', branch)
        writeFileSync(dir + '/product.json', contents)
        git('add', 'product.json')
        git('commit', '-m', 'C10 ' + contents)
        return git('rev-parse', 'HEAD')
      },
      push(branch: string) {
        git('push', '-f', 'origin', branch + ':refs/heads/' + branch)
      },
      denied(ref: string) {
        try {
          git('push', 'origin', 'HEAD:refs/heads/' + ref)
          return 'unexpected success'
        } catch (e) {
          return String((e as any).stderr)
        }
      },
      open: async (head: string, baseRef: string) =>
        (await call('POST', base + '/pulls', { title: 'C10 member PR', head, base: baseRef, body: 'Opened by the assignee' }, member)).json(),
      retarget: async (pr: number, baseRef: string) =>
        (await call('PATCH', base + '/pulls/' + pr, { base: baseRef }, member)).json(),
      cannotMerge: async (pr: number) => (await call('POST', base + '/pulls/' + pr + '/merge', { Do: 'merge' }, member, false)).status
    }
  }
}
