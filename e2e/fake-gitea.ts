// Fake Gitea for e2e (ADR 0011 C5): the read API the project service's Gitea integration calls (gitea-client.ts,
// gitea-sync.ts, gitea.ts), smart HTTP Git for the one repository it owns, and signed webhooks to the project service,
// so a driver can play the members on Gitea's side: push a branch, open a PR, review it, merge it.
//
// One repository, acme/app (id REPO_ID), whose git data is a real bare repository in a temporary folder (default
// branch main, an initial commit with a tiny Go module). Commit SHAs, branch heads and PR heads are read from it.
//   GET  /api/v1/user                                        the project reader (non-admin bot)
//   GET  /api/v1/repos/acme/app                              the repository
//   GET  /api/v1/repos/acme/app/branches/{name}              a branch (unprotected: no required status checks)
//   GET  /api/v1/repos/acme/app/pulls[?state=]               PRs, one page (no Link: rel="next")
//   GET  /api/v1/repos/acme/app/pulls/{n}                    a PR
//   GET  /api/v1/repos/acme/app/pulls/{n}/reviews            its reviews (stale once the head moved past them)
//   GET  /api/v1/repos/acme/app/pulls/{n}/reviews/{id}/comments  a review's line comments (path, position, body)
//   GET  /api/v1/repos/acme/app/issues/{n}/comments          the PR's comments
//   GET  /api/v1/repos/acme/app/commits/{sha}/statuses       the commit statuses posted for sha
// /api/v1 answers 401 without the reader's `authorization: token <pat>`, but for a member's own pull request calls:
//   GET  /api/v1/repos/acme/app, GET …/pulls/{n}.diff (text, from the merge base) and POST …/pulls/{n}/merge
//        {Do, head_commit_id?} (a real merge commit, as /_e2e/pulls/{n}/merge; 409 when head_commit_id is not the head,
//        405 once closed) with a member's own credential, as Alcove's 连廊 plugin reviews a pull request from the bot's
//        conversation; the member must be able to write acme/app, and a read-only identity's merge is 403.
//   GET  /api/v1/repos/acme/app/pulls[?state=]  and  POST /api/v1/repos/acme/app/pulls {head, base?, title, body?}
//        with a member's own credential (`token <device or OAuth token>`, bearer, or Basic), as the member's Alcove plugin
//        opens the pull request of a pushed Issue branch. The member must be able to write acme/app (404 otherwise, as a
//        private repository reads to someone who may not); opening one is a write, so a read-only identity of the site's
//        policy gets 403 "Site policy: read-only identity"; a second open PR of the same head and base is 409, as Gitea
//        answers. The PR is the member's (its user), and the `pull_request` opened webhook goes as for POST /_e2e/pulls.
//   GET  /acme/app.git/info/refs, POST /acme/app.git/git-upload-pack, /git-receive-pack: smart HTTP through
//        `git http-backend`. Fetching is anonymous; pushing (service=git-receive-pack) needs a member's own Basic
//        credentials (login and the password GET /_e2e/credentials gives, fresh each run) and answers 401 with
//        WWW-Authenticate otherwise, as Gitea does. The bare repository's folder (dir) is the same repository, for a
//        plain `git push <dir> HEAD:refs/heads/…`.
// Webhooks go to setHook(url), signed as Gitea signs them: x-gitea-signature is the hex HMAC-SHA256 of the raw body
// keyed by hookKey(repo id) = hex HMAC-SHA256(tokenKey, 'webhook/' + id) (gitea-client.ts), with x-gitea-delivery
// and x-gitea-event-type. They are sent one at a time, in order.
// Control, for the driver (JSON in and out):
//   POST /_e2e/pulls {head, base?, title, body?, user}         a member opens a PR from the compare page: the head's
//        sha from the bare repo, the `pull_request` opened webhook → {number, html_url, head_sha, webhook}
//   POST /_e2e/pulls/{n}/reviews {user, state, body?, commit_id?, comments?}  state REQUEST_CHANGES | APPROVED | COMMENT,
//        on the PR's current head unless commit_id names another; comments are line comments [{path, new_position,
//        body}] as Gitea's create-review takes them; user alice, bob or codex (REVIEW_BOT, the site's review bot);
//        the pull_request_review_{rejected,approved,comment} webhook → {id, commit_id, webhook}
//   POST /_e2e/pulls/{n}/comments {user, body}                 a PR comment; the issue_comment created webhook → {id, webhook}
//   POST /_e2e/pulls/{n}/hook {action?}                        the pull_request webhook again (default edited), so the
//        project service looks at the PR once more, as its reconciliation does → {webhook}
//   POST /_e2e/statuses {sha, context, state, description?}    CI reports a commit status; the status webhook → {id, webhook}
//   POST /_e2e/pulls/{n}/merge {user}                          a real merge commit on the base branch (409 on a
//        conflict); the pull_request closed webhook with merged → {merge_commit_sha, webhook}
//   POST /_e2e/pulls/{n}/close {user}                          closes it unmerged → {webhook}
//   POST /_e2e/sync                                            looks at the branch heads now (a watcher does every
//        500 ms): an open PR whose head branch moved gets pull_request_sync synchronized → {synced: [{number, head_sha}]}
//   GET  /_e2e/state  {repo, branches, pulls, reviews, webhooks, requests}: webhooks as sent with the receiver's
//        HTTP status; requests are every request other than /_e2e/ (method, path, status, auth: whether it bore the
//        reader's token, user: the member whose Basic credentials it bore, "" for none), i.e. what the project
//        service and git clients asked.
//   GET  /_e2e/credentials {alice, bob, …}: each account's git password for pushing.
// `routes` adds more control endpoints by 'METHOD /path' (serve.ts hands out a fresh creator token this way).
//
// Accounts (API 1.15.0/1.16.0 of access: forge.ts, forge-bind.ts), as Gitea keeps them:
//   POST   /api/v1/admin/users                     with `authorization: token <adminToken>`: a new account (422 when
//          the name or e-mail address is taken, case-insensitive); PATCH /api/v1/admin/users/{login} is recorded in
//          password_resets (Cloister must never call it) and changes the password as Gitea would
//   POST   /api/v1/users/{login}/tokens, DELETE …/tokens/{name}: personal access tokens, Basic with the account's own
//          password only (as Gitea requires)
//   GET    /api/v1/user                            the account an OAuth access token (Bearer) or a personal token is for
//   GET/PUT/DELETE /api/v1/repos/acme/app/collaborators/{login}  with the admin token: whether the account may write
//          (204/404), give it write permission ({permission: 'write'}), take it away; each PUT and DELETE is
//          recorded in collaborator_changes (access's CLOISTER_GITEA_GRANT_PROJECT_WRITE, forge-grants.ts)
//   GET    /login/oauth/authorize                  the OAuth app (opts.oauth): PKCE S256 only; the browser's signed-in
//          account (POST /_e2e/browser) authorizes at once (or denies), back to the redirect_uri with code and state
//   POST   /login/oauth/access_token               authorization_code (client secret, code, verifier, same redirect_uri)
//          and refresh_token (each refresh token works once; the answer carries the next); access tokens last
//          oauthTtlS (default 3600) by the fake's clock
// A push (git-receive-pack) takes Basic <login>:<password | personal token | OAuth access token> of an active account
// (401 otherwise) and needs write permission on acme/app (403 "User permission denied for writing." otherwise): alice
// and bob have it; anyone else only once a person grants it (POST /_e2e/collaborators), as the site's policy says
// people do (docs/instance-configuration.md).
// More control:
//   POST /_e2e/accounts {login, password?, email?, admin?, active?}   an account made in Gitea before (→ {id, login, password})
//   GET  /_e2e/accounts  {accounts: [{id, login, email, password, admin, active, write, tokens: [names], oauth: {access, refresh}}],
//                         password_resets, authorizations, collaborator_changes}
//   POST /_e2e/collaborators {login, write}         grants or takes away write permission on acme/app
//   POST /_e2e/browser {login | null, deny?}        who is signed in to Gitea in the member's browser; deny: they refuse
//   POST /_e2e/oauth/revoke {login}                 the account revokes the app in its Gitea settings (its tokens go)
//   POST /_e2e/password {login, password}           the account's owner changes its password in Gitea
//   POST /_e2e/clock {advance_s}                    moves the fake's clock on (OAuth tokens expire by it)
//   POST /_e2e/human-write {uids | null}            a customized Gitea's human-write list (XJR_HUMAN_WRITE_UIDS): any
//                                                   other account's write (its own tokens, a push) is 403
//                                                   "Site policy: read-only identity"; null turns it off
import { execFile, spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const REPO = 'acme/app', REPO_ID = 4242
/** The Gitea accounts: the project reader, and the two members (ids clear of legacyMachineUsers in gitea-client.ts). */
export const BOT = { id: 7, login: 'cloister-bot' }
export const GITEA_USERS: Record<string, { id: number; login: string }> = { alice: { id: 101, login: 'alice' }, bob: { id: 102, login: 'bob' } }
/** The site's review bot (gitea.reviewer, as on the live site: codex, uid 3): it reviews and comments, never pushes. */
export const REVIEW_BOT = { id: 3, login: 'codex' }
/** git without the user's own configuration (url rewrites, credential helpers, signing). */
export const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' }
export const git = async (args: string[], cwd?: string) => (await run('git', args, { cwd, env: gitEnv, maxBuffer: 16 << 20 })).stdout.trim()

type User = { id: number; login: string }
interface Pr { number: number; state: 'open' | 'closed'; merged: boolean; merged_by: User | null; merge_commit_sha: string | null
  title: string; body: string; user: User; head: { ref: string; sha: string }; base: { ref: string; sha: string }; created_at: string; updated_at: string }
interface Review { id: number; pr: number; user: User; state: string; body: string; commit_id: string; submitted_at: string
  comments: { id: number; path: string; position: number; body: string }[] }
interface Comment { id: number; pr: number; user: User; body: string; created_at: string }
interface Status { id: number; sha: string; context: string; status: string; description: string; created_at: string }

export interface FakeGiteaOptions {
  /** Base64 of the 32-byte GITEA_TOKEN_KEY the project service holds. */
  tokenKey: string
  /** The project reader's GITEA_READONLY_PAT. */
  pat: string
  routes?: Record<string, (body: any) => Promise<unknown>>
  /** Gitea's admin token for access (`authorization: token …`); unset, the admin API answers 401. */
  adminToken?: string
  /** The OAuth app members bind their account through; redirectUri may also be set later (setRedirect). */
  oauth?: { clientId: string; clientSecret: string; redirectUri?: string }
  /** How long an OAuth access token lasts, seconds (Gitea's ACCESS_TOKEN_EXPIRATION_TIME, default 3600). */
  oauthTtlS?: number
}

interface Account { id: number; login: string; email: string; password: string; admin: boolean; active: boolean
  /** Personal access tokens: name → token. */
  tokens: Map<string, string> }

export async function startFakeGitea(opts: FakeGiteaOptions) {
  const root = mkdtempSync(join(tmpdir(), 'fake-gitea-'))
  const dir = join(root, 'repos', REPO + '.git')
  mkdirSync(dir, { recursive: true })
  await git(['init', '--bare', '-q', '-b', 'main', dir])
  await git(['config', 'http.receivepack', 'true'], dir)
  // The initial commit, made in a scratch clone and pushed.
  const seed = join(root, 'seed')
  await git(['init', '-q', '-b', 'main', seed])
  writeFileSync(join(seed, 'go.mod'), 'module example.com/acme/app\n\ngo 1.22\n')
  writeFileSync(join(seed, 'greet.go'), 'package app\n\n// Greet says hello.\nfunc Greet() string { return "hello" }\n')
  await git(['add', '.'], seed)
  await git(['commit', '-q', '-m', 'initial commit'], seed)
  await git(['push', '-q', dir, 'main'], seed)
  rmSync(seed, { recursive: true, force: true })

  const hookKey = createHmac('sha256', Buffer.from(opts.tokenKey, 'base64')).update('webhook/' + REPO_ID).digest('hex')
  let target: string | undefined
  let base = ''
  const pulls = new Map<number, Pr>()
  const reviews: Review[] = []
  const comments: Comment[] = []
  const statuses: Status[] = []
  const webhooks: { delivery: string; event: string; action?: string; pr?: number; status: number; error?: string; at: string }[] = []
  const requests: { method: string; path: string; status: number; auth: boolean; user: string }[] = []
  // The accounts, by lower-case login; alice's and bob's git passwords are fresh each run: a push is the member's own
  // (ADR 0011 C5). They may push to acme/app; an account made later may once a person grants it.
  const accounts = new Map<string, Account>()
  for (const u of Object.values(GITEA_USERS))
    accounts.set(u.login, { id: u.id, login: u.login, email: `${u.login}@example.invalid`, password: randomUUID(), admin: false, active: true, tokens: new Map() })
  const writers = new Set(Object.keys(GITEA_USERS))
  const collaboratorChanges: { login: string; op: 'add' | 'remove'; at: string }[] = []
  let nextUid = 200
  const passwordResets: { login: string; at: string }[] = []
  const authorizations: { login: string; denied: boolean; redirect_uri: string; at: string }[] = []
  let skew = 0
  const clock = () => Date.now() + skew
  let humanWrite: Set<number> | undefined
  const readOnly = (a: Account) => !!humanWrite && !humanWrite.has(a.id)
  const SITE_POLICY = { message: 'Site policy: read-only identity' }
  let browser: { login: string; deny: boolean } | undefined
  let redirectUri = opts.oauth?.redirectUri
  const oauthTtl = opts.oauthTtlS ?? 3600
  const codes = new Map<string, { login: string; challenge: string; redirect: string; expires: number }>()
  const oauthAccess = new Map<string, { login: string; expires: number }>()
  const oauthRefresh = new Map<string, string>()
  const accountJson = (a: Account) => ({ id: a.id, login: a.login, username: a.login, full_name: a.login, email: a.email,
    is_admin: a.admin, active: a.active, prohibit_login: false })
  /** Who a request is, and how it proved it: Basic with a password or a token, or a token on its own. */
  const who = (header: string | undefined): { account: Account; by: 'password' | 'token' | 'oauth' } | undefined => {
    const live = (a: Account | undefined) => a && a.active ? a : undefined
    const byToken = (t: string, login?: string) => {
      for (const a of accounts.values()) if ((!login || a.login === login) && [...a.tokens.values()].includes(t)) return { account: a, by: 'token' as const }
      const o = oauthAccess.get(t)
      if (o && o.expires > clock() && (!login || o.login === login)) return { account: accounts.get(o.login)!, by: 'oauth' as const }
    }
    const m = /^Basic (.+)$/i.exec(header ?? '')
    if (m) {
      const plain = Buffer.from(m[1], 'base64').toString(), i = plain.indexOf(':')
      const a = live(accounts.get(plain.slice(0, i).toLowerCase())), secret = plain.slice(i + 1)
      if (i <= 0 || !a) return undefined
      if (secret === a.password) return { account: a, by: 'password' }
      const t = byToken(secret, a.login)
      return t && live(t.account) ? t : undefined
    }
    const t = /^(?:token|bearer) (.+)$/i.exec(header ?? '')
    const found = t ? byToken(t[1]) : undefined
    return found && live(found.account) ? found : undefined
  }
  const pkce = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
  const issue = (login: string) => {
    const access = 'gto_' + randomBytes(20).toString('hex'), refresh = 'gtr_' + randomBytes(20).toString('hex')
    oauthAccess.set(access, { login, expires: clock() + oauthTtl * 1000 })
    oauthRefresh.set(refresh, login)
    return { access_token: access, token_type: 'bearer', expires_in: oauthTtl, refresh_token: refresh }
  }

  /** Gitea's own side for accounts: the admin API, personal tokens, who a token is, and the OAuth app. */
  const accountRoutes = (method: string, url: URL, headers: IncomingMessage['headers'], body: Buffer): [number, unknown, Record<string, string>?] | undefined => {
    const path = url.pathname
    const json = () => { try { return body.length ? JSON.parse(body.toString()) : {} } catch { return {} } }
    let m
    if (path === '/api/v1/admin/users' && method === 'POST') {
      if (!opts.adminToken || headers.authorization !== 'token ' + opts.adminToken) return [401, { message: 'admin token required' }]
      const b = json(), login = String(b.username ?? ''), email = String(b.email ?? '')
      if (!login || !email || !b.password) return [422, { message: 'username, email and password are required' }]
      if (accounts.has(login.toLowerCase())) return [422, { message: `user already exists [name: ${login}]` }]
      if ([...accounts.values()].some(a => a.email.toLowerCase() === email.toLowerCase())) return [422, { message: `e-mail already in use [email: ${email}]` }]
      const a: Account = { id: nextUid++, login, email, password: String(b.password), admin: false, active: true, tokens: new Map() }
      accounts.set(login.toLowerCase(), a)
      return [201, accountJson(a)]
    }
    if ((m = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)$/.exec(path)) && ['GET', 'PUT', 'DELETE'].includes(method)) {
      if (!opts.adminToken || headers.authorization !== 'token ' + opts.adminToken) return [401, { message: 'admin token required' }]
      if (`${m[1]}/${m[2]}`.toLowerCase() !== REPO) return [404, { message: 'repository not found' }]
      const a = accounts.get(decodeURIComponent(m[3]).toLowerCase())
      if (!a) return [404, { message: 'user not found' }]
      const login = a.login.toLowerCase()
      if (method === 'GET') return [writers.has(login) ? 204 : 404, undefined]
      if (method === 'PUT') {
        if (json().permission !== 'write') return [422, { message: 'only write permission in this fake' }]
        writers.add(login)
      } else writers.delete(login)
      collaboratorChanges.push({ login: a.login, op: method === 'PUT' ? 'add' : 'remove', at: now() })
      return [204, undefined]
    }
    if ((m = /^\/api\/v1\/admin\/users\/([^/]+)$/.exec(path)) && method === 'PATCH') {
      if (!opts.adminToken || headers.authorization !== 'token ' + opts.adminToken) return [401, { message: 'admin token required' }]
      const a = accounts.get(decodeURIComponent(m[1]).toLowerCase())
      if (!a) return [404, { message: 'user not found' }]
      const b = json()
      passwordResets.push({ login: a.login, at: now() })
      if (b.password) a.password = String(b.password)
      return [200, accountJson(a)]
    }
    if ((m = /^\/api\/v1\/users\/([^/]+)\/tokens(?:\/([^/]+))?$/.exec(path))) {
      const w = who(headers.authorization)
      const a = accounts.get(decodeURIComponent(m[1]).toLowerCase())
      // Gitea makes and deletes tokens only for Basic with the account's own password.
      if (!a || w?.account !== a || w.by !== 'password' || !/^Basic /i.test(headers.authorization ?? '')) return [401, { message: 'unauthorized' }]
      if (readOnly(a)) return [403, SITE_POLICY]
      if (method === 'POST' && !m[2]) {
        const b = json()
        if (a.tokens.has(b.name)) return [422, { message: 'access token name has been used already' }]
        const sha1 = randomBytes(20).toString('hex')
        a.tokens.set(String(b.name), sha1)
        return [201, { id: a.tokens.size, name: b.name, sha1, scopes: b.scopes }]
      }
      if (method === 'DELETE' && m[2]) return a.tokens.delete(decodeURIComponent(m[2])) ? [204, undefined] : [404, { message: 'token not found' }]
      return [405, { message: 'method not allowed' }]
    }
    if (path === '/api/v1/user' && method === 'GET' && headers.authorization !== 'token ' + opts.pat) {
      const w = who(headers.authorization)
      return w && w.by !== 'password' ? [200, accountJson(w.account)] : [401, { message: 'token is required' }]
    }
    if (path === '/login/oauth/authorize' && method === 'GET') {
      const q = url.searchParams, back = q.get('redirect_uri') ?? ''
      if (!opts.oauth || q.get('client_id') !== opts.oauth.clientId) return [400, { message: 'unknown client_id' }]
      if (!back || (redirectUri && back !== redirectUri)) return [400, { message: `redirect_uri ${back} is not registered (${redirectUri})` }]
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) return [400, { message: 'code with PKCE S256 only' }]
      if (!browser) return [401, { message: 'nobody is signed in to Gitea in this browser (POST /_e2e/browser)' }]
      const to = new URL(back)
      authorizations.push({ login: browser.login, denied: browser.deny, redirect_uri: back, at: now() })
      if (browser.deny) to.searchParams.set('error', 'access_denied')
      else {
        const code = randomBytes(16).toString('hex')
        codes.set(code, { login: browser.login, challenge: q.get('code_challenge')!, redirect: back, expires: clock() + 600e3 })
        to.searchParams.set('code', code)
      }
      if (q.get('state')) to.searchParams.set('state', q.get('state')!)
      return [302, undefined, { location: to.toString() }]
    }
    if (path === '/login/oauth/access_token' && method === 'POST') {
      const ct = String(headers['content-type'] ?? '')
      const f: Record<string, string> = ct.includes('json') ? json() : Object.fromEntries(new URLSearchParams(body.toString()))
      if (!opts.oauth || f.client_id !== opts.oauth.clientId || f.client_secret !== opts.oauth.clientSecret) return [401, { error: 'unauthorized_client' }]
      let login: string | undefined
      if (f.grant_type === 'authorization_code') {
        const c = codes.get(f.code ?? '')
        codes.delete(f.code ?? '')
        if (!c || c.expires < clock() || c.redirect !== f.redirect_uri || pkce(f.code_verifier ?? '') !== c.challenge) return [400, { error: 'invalid_grant' }]
        login = c.login
      } else if (f.grant_type === 'refresh_token') {
        login = oauthRefresh.get(f.refresh_token ?? '')
        oauthRefresh.delete(f.refresh_token ?? '')
        if (!login) return [400, { error: 'invalid_grant' }]
      } else return [400, { error: 'unsupported_grant_type' }]
      if (!accounts.get(login)?.active) return [400, { error: 'invalid_grant' }]
      return [200, issue(login)]
    }
    return undefined
  }
  let nextNumber = 1, nextReview = 1, nextComment = 1, nextStatus = 1
  const now = () => new Date().toISOString()
  const userOf = (login: unknown) => typeof login === 'string' ? GITEA_USERS[login] : undefined
  const reviewerOf = (login: unknown) => login === REVIEW_BOT.login ? REVIEW_BOT : userOf(login)
  /** Opens a PR of head into baseRef as user: the PR and its opened webhook, or Gitea's refusal. */
  const openPull = async (user: User, head: unknown, baseRef: string, title: unknown, body: unknown): Promise<[number, { message: string }] | { p: Pr; webhook: unknown }> => {
    if (typeof head !== 'string' || !head || typeof title !== 'string' || !title) return [422, { message: 'head and title are required' }]
    const h = await heads()
    if (!h[head] || !h[baseRef]) return [404, { message: 'no such branch' }]
    const open = [...pulls.values()].find(p => p.state === 'open' && p.head.ref === head && p.base.ref === baseRef)
    if (open) return [409, { message: `pull request already exists for these targets [id: ${1000 + open.number}, issue_id: ${open.number}, head_repo_id: ${REPO_ID}, base_repo_id: ${REPO_ID}, head_branch: ${head}, base_branch: ${baseRef}]` }]
    // Gitea moves the PR's view of the branch as it opens: a push that came just before is its head, not a sync.
    await scan()
    const p: Pr = { number: nextNumber++, state: 'open', merged: false, merged_by: null, merge_commit_sha: null, title, body: typeof body === 'string' ? body : '',
      user: { id: user.id, login: user.login }, head: { ref: head, sha: h[head] }, base: { ref: baseRef, sha: h[baseRef] }, created_at: now(), updated_at: now() }
    pulls.set(p.number, p)
    return { p, webhook: await hook('pull_request', { action: 'opened', number: p.number, pull_request: prJson(p) }, p.user) }
  }

  const heads = async () => {
    const out = await git(['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'], dir)
    return Object.fromEntries(out.split('\n').filter(Boolean).map(l => l.split(' ')))
  }
  const repoJson = () => ({ id: REPO_ID, name: 'app', full_name: REPO, owner: { id: 100, login: 'acme' }, private: true, default_branch: 'main',
    html_url: `${base}/${REPO}`, clone_url: `${base}/${REPO}.git`, ssh_url: `git@fake-gitea:${REPO}.git`, permissions: { admin: false, push: false, pull: true } })
  const prJson = (p: Pr) => ({
    id: 1000 + p.number, number: p.number, state: p.state, title: p.title, body: p.body, user: p.user,
    merged: p.merged, merged_by: p.merged_by, merge_commit_sha: p.merge_commit_sha, mergeable: p.state === 'open',
    html_url: `${base}/${REPO}/pulls/${p.number}`, url: `${base}/api/v1/repos/${REPO}/pulls/${p.number}`,
    head: { label: p.head.ref, ref: p.head.ref, sha: p.head.sha, repo_id: REPO_ID, repo: repoJson() },
    base: { label: p.base.ref, ref: p.base.ref, sha: p.base.sha, repo_id: REPO_ID, repo: repoJson() },
    created_at: p.created_at, updated_at: p.updated_at, closed_at: p.state === 'closed' ? p.updated_at : null, merged_at: p.merged ? p.updated_at : null
  })
  const commentJson = (cm: Comment) => ({ id: cm.id, user: cm.user, body: cm.body, created_at: cm.created_at, updated_at: cm.created_at,
    html_url: `${base}/${REPO}/pulls/${cm.pr}#issuecomment-${cm.id}`, pull_request_url: `${base}/${REPO}/pulls/${cm.pr}` })
  const reviewJson = (r: Review) => {
    const head = pulls.get(r.pr)?.head.sha
    return { id: r.id, user: r.user, state: r.state, body: r.body, commit_id: r.commit_id, submitted_at: r.submitted_at,
      official: r.state !== 'COMMENT', stale: r.commit_id !== head, dismissed: false, comments_count: r.comments.length,
      html_url: `${base}/${REPO}/pulls/${r.pr}#issuecomment-${r.id}`, pull_request_url: `${base}/${REPO}/pulls/${r.pr}` }
  }

  // Webhooks, one at a time and in order, as Gitea's hook queue sends them.
  let queue: Promise<unknown> = Promise.resolve()
  const hook = (event: string, payload: Record<string, any>, sender: User) => {
    const sent = queue.then(async () => {
      const raw = Buffer.from(JSON.stringify({ ...payload, repository: repoJson(), sender }))
      const delivery = randomUUID()
      const rec: (typeof webhooks)[number] = { delivery, event, action: payload.action, pr: payload.number, status: 0, at: now() }
      webhooks.push(rec)
      if (!target) { rec.error = 'no webhook target'; return rec }
      try {
        const r = await fetch(target, { method: 'POST', body: raw, signal: AbortSignal.timeout(30000), headers: {
          'content-type': 'application/json', 'x-gitea-signature': createHmac('sha256', hookKey).update(raw).digest('hex'),
          'x-gitea-delivery': delivery, 'x-gitea-event-type': event, 'x-gitea-event': event.replace(/^pull_request_review_/, 'pull_request_') } })
        rec.status = r.status
        if (!r.ok) rec.error = (await r.text()).slice(0, 500)
      } catch (e) { rec.error = (e as Error).message }
      return rec
    })
    queue = sent.catch(() => {})
    return sent
  }

  // Pushes: an open PR whose head branch moved is synchronized.
  let scanning: Promise<{ number: number; head_sha: string }[]> | undefined
  const scan = () => scanning ??= (async () => {
    try {
      const now_ = await heads(), moved: { number: number; head_sha: string }[] = []
      for (const p of pulls.values()) {
        const sha = now_[p.head.ref]
        if (p.state !== 'open' || !sha || sha === p.head.sha) continue
        p.head.sha = sha; p.updated_at = now()
        moved.push({ number: p.number, head_sha: sha })
        await hook('pull_request_sync', { action: 'synchronized', number: p.number, pull_request: prJson(p) }, p.user)
      }
      return moved
    } finally { scanning = undefined }
  })()
  const watch = setInterval(() => { scan().catch(() => {}) }, 500)

  // Smart HTTP through git http-backend (CGI); bodies are small, so both ways are buffered.
  const backend = (req: IncomingMessage, res: ServerResponse, url: URL, body: Buffer) => new Promise<number>((resolve) => {
    const p = spawn('git', ['http-backend'], { env: { ...gitEnv, GIT_PROJECT_ROOT: join(root, 'repos'), GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: req.method ?? 'GET', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REMOTE_ADDR: '127.0.0.1',
      CONTENT_TYPE: req.headers['content-type'] ?? '', CONTENT_LENGTH: String(body.length),
      ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
      ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}) } })
    const out: Buffer[] = []
    let done = false
    const fail = (why: string) => {
      if (done) return
      done = true
      if (!res.headersSent) { res.statusCode = 500; res.end(why) } else res.destroy()
      resolve(500)
    }
    // A spawn that fails, or a request the stand-in cannot serve, answers 500: it must not take the stand-in cloud down.
    p.on('error', e => fail(`git http-backend: ${e.message}`))
    // git http-backend may exit before reading the whole body (it refused the request): its answer is still on stdout.
    p.stdin.on('error', () => {})
    p.stdout.on('data', d => out.push(d))
    p.stderr.on('data', () => {})
    p.stdin.end(body)
    p.on('close', () => {
      if (done) return
      done = true
      const all = Buffer.concat(out)
      let cut = all.indexOf('\r\n\r\n'), skip = 4
      if (cut < 0) { cut = all.indexOf('\n\n'); skip = 2 }
      if (cut < 0) { res.statusCode = 500; res.end('git http-backend gave no headers'); return resolve(500) }
      let status = 200
      for (const line of all.subarray(0, cut).toString().split(/\r?\n/)) {
        const i = line.indexOf(':')
        if (i < 0) continue
        const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim()
        if (k.toLowerCase() === 'status') status = Number(v.split(' ')[0])
        else res.setHeader(k, v)
      }
      res.statusCode = status
      res.end(all.subarray(cut + skip))
      resolve(status)
    })
  })

  const control = async (method: string, path: string, b: any): Promise<[number, unknown]> => {
    let m
    if (method === 'GET' && path === '/_e2e/state')
      return [200, { repo: { ...repoJson(), dir }, branches: await heads(), pulls: [...pulls.values()].map(prJson),
        reviews: reviews.map(reviewJson), webhooks, requests }]
    if (method === 'GET' && path === '/_e2e/credentials') return [200, Object.fromEntries([...accounts.values()].map(a => [a.login, a.password]))]
    if (method === 'POST' && path === '/_e2e/accounts') {
      const login = String(b.login ?? '')
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(login)) return [422, { message: 'login is required' }]
      if (accounts.has(login.toLowerCase())) return [422, { message: 'user already exists' }]
      const a: Account = { id: nextUid++, login, email: b.email ?? `${login}@example.invalid`, password: b.password ?? randomUUID(),
        admin: b.admin === true, active: b.active !== false, tokens: new Map() }
      accounts.set(login.toLowerCase(), a)
      return [201, { id: a.id, login: a.login, password: a.password }]
    }
    if (method === 'GET' && path === '/_e2e/accounts') {
      const held = (login: string) => ({ access: [...oauthAccess.values()].filter(o => o.login === login && o.expires > clock()).length,
        refresh: [...oauthRefresh.values()].filter(l => l === login).length })
      return [200, { accounts: [...accounts.values()].map(a => ({ id: a.id, login: a.login, email: a.email, password: a.password, admin: a.admin, active: a.active,
        write: writers.has(a.login.toLowerCase()), tokens: [...a.tokens.keys()], oauth: held(a.login.toLowerCase()) })), password_resets: passwordResets, authorizations, collaborator_changes: collaboratorChanges }]
    }
    if (method === 'POST' && path === '/_e2e/collaborators') {
      const a = accounts.get(String(b.login ?? '').toLowerCase())
      if (!a) return [404, { message: 'no such account' }]
      if (b.write) writers.add(a.login.toLowerCase()); else writers.delete(a.login.toLowerCase())
      return [200, { login: a.login, write: writers.has(a.login.toLowerCase()) }]
    }
    if (method === 'POST' && path === '/_e2e/browser') {
      if (b.login == null) { browser = undefined; return [200, {}] }
      const a = accounts.get(String(b.login).toLowerCase())
      if (!a) return [404, { message: 'no such account' }]
      browser = { login: a.login.toLowerCase(), deny: b.deny === true }
      return [200, { login: a.login }]
    }
    if (method === 'POST' && path === '/_e2e/oauth/revoke') {
      const login = String(b.login ?? '').toLowerCase()
      for (const [t, o] of oauthAccess) if (o.login === login) oauthAccess.delete(t)
      for (const [t, l] of oauthRefresh) if (l === login) oauthRefresh.delete(t)
      return [200, {}]
    }
    if (method === 'POST' && path === '/_e2e/password') {
      const a = accounts.get(String(b.login ?? '').toLowerCase())
      if (!a || !b.password) return [404, { message: 'no such account, or no password' }]
      a.password = String(b.password)
      return [200, {}]
    }
    if (method === 'POST' && path === '/_e2e/human-write') {
      humanWrite = Array.isArray(b.uids) ? new Set(b.uids.map(Number)) : undefined
      return [200, { uids: humanWrite ? [...humanWrite] : null }]
    }
    if (method === 'POST' && path === '/_e2e/clock') { skew += Number(b.advance_s ?? 0) * 1000; return [200, { now: new Date(clock()).toISOString() }] }
    if (method === 'POST' && path === '/_e2e/sync') return [200, { synced: await scan() }]
    if (method === 'POST' && path === '/_e2e/pulls') {
      const user = userOf(b.user)
      if (!user) return [422, { message: 'user (alice|bob), head and title are required' }]
      const opened = await openPull(user, b.head, b.base ?? 'main', b.title, b.body)
      if (Array.isArray(opened)) return opened
      const { p, webhook } = opened
      return [201, { number: p.number, html_url: `${base}/${REPO}/pulls/${p.number}`, head_sha: p.head.sha, webhook }]
    }
    if (method === 'POST' && path === '/_e2e/statuses') {
      if (typeof b.sha !== 'string' || !/^[0-9a-f]{40}$/.test(b.sha) || !b.context || !['pending', 'success', 'error', 'failure', 'warning'].includes(b.state))
        return [422, { message: 'sha, context and state (pending|success|error|failure|warning) are required' }]
      const st: Status = { id: nextStatus++, sha: b.sha, context: String(b.context), status: b.state, description: String(b.description ?? ''), created_at: now() }
      statuses.push(st)
      return [201, { id: st.id, webhook: await hook('status', { sha: st.sha, context: st.context, state: st.status, description: st.description }, BOT) }]
    }
    if ((m = /^\/_e2e\/pulls\/(\d+)\/(reviews|merge|close|comments|hook)$/.exec(path)) && method === 'POST') {
      const p = pulls.get(Number(m[1])), user = ['reviews', 'comments'].includes(m[2]) ? reviewerOf(b.user) : userOf(b.user)
      if (!p) return [404, { message: 'no such PR' }]
      if (m[2] === 'hook')
        return [200, { webhook: await hook('pull_request', { action: typeof b.action === 'string' ? b.action : 'edited', number: p.number, pull_request: prJson(p) }, p.user) }]
      if (!user) return [422, { message: 'user must be alice or bob (or codex for reviews and comments)' }]
      if (m[2] === 'comments') {
        if (typeof b.body !== 'string' || !b.body) return [422, { message: 'body is required' }]
        const cm: Comment = { id: nextComment++, pr: p.number, user, body: b.body, created_at: now() }
        comments.push(cm)
        p.updated_at = now()
        const webhook = await hook('issue_comment', { action: 'created', issue: { number: p.number, pull_request: { merged: p.merged } },
          comment: commentJson(cm), is_pull: true }, user)
        return [201, { id: cm.id, webhook }]
      }
      if (m[2] === 'reviews') {
        const kinds: Record<string, string> = { REQUEST_CHANGES: 'rejected', APPROVED: 'approved', COMMENT: 'comment' }
        if (!kinds[b.state]) return [422, { message: 'state must be REQUEST_CHANGES, APPROVED or COMMENT' }]
        if (p.state !== 'open') return [409, { message: 'the PR is closed' }]
        if (b.commit_id !== undefined && (typeof b.commit_id !== 'string' || !/^[0-9a-f]{40}$/.test(b.commit_id))) return [422, { message: 'commit_id must be a sha' }]
        const lines = Array.isArray(b.comments) ? b.comments : []
        if (lines.some((c: any) => typeof c?.path !== 'string' || !Number.isSafeInteger(c.new_position) || typeof c.body !== 'string'))
          return [422, { message: 'comments are [{path, new_position, body}]' }]
        const r: Review = { id: nextReview++, pr: p.number, user, state: b.state, body: b.body ?? '', commit_id: b.commit_id ?? p.head.sha, submitted_at: now(),
          comments: lines.map((c: any) => ({ id: nextComment++, path: c.path, position: c.new_position, body: c.body })) }
        reviews.push(r)
        p.updated_at = now()
        const webhook = await hook('pull_request_review_' + kinds[b.state], { action: 'reviewed', number: p.number, pull_request: prJson(p),
          review: { type: 'pull_request_review_' + kinds[b.state], content: r.body } }, user)
        return [201, { id: r.id, commit_id: r.commit_id, webhook }]
      }
      if (p.state !== 'open') return [409, { message: 'the PR is closed' }]
      if (m[2] === 'merge') return mergePull(p, user)
      Object.assign(p, { state: 'closed', updated_at: now() })
      return [200, { webhook: await hook('pull_request', { action: 'closed', number: p.number, pull_request: prJson(p) }, user) }]
    }
    const extra = opts.routes?.[method + ' ' + path]
    if (extra) return [200, await extra(b)]
    return [404, { message: `fake Gitea has no ${method} ${path}` }]
  }

  /** Merges p as user with a real merge commit on its base: its merge commit and the closed webhook, or 409 on a conflict. */
  const mergePull = async (p: Pr, user: User): Promise<[number, unknown]> => {
    const h = await heads(), from = h[p.base.ref], head = h[p.head.ref] ?? p.head.sha
    let tree
    try { tree = (await git(['merge-tree', '--write-tree', from, head], dir)).split('\n')[0] }
    catch { return [409, { message: 'merge conflict' }] }
    const commit = await git(['commit-tree', tree, '-p', from, '-p', head, '-m', `Merge pull request '${p.title}' (#${p.number})`], dir)
    await git(['update-ref', 'refs/heads/' + p.base.ref, commit, from], dir)
    Object.assign(p, { state: 'closed', merged: true, merged_by: user, merge_commit_sha: commit, updated_at: now() })
    const webhook = await hook('pull_request', { action: 'closed', number: p.number, pull_request: prJson(p) }, user)
    return [200, { merge_commit_sha: commit, webhook }]
  }

  /** A member's own calls on one pull request and the repository (their credential, as Alcove's 连廊 plugin reviews it
   * from the bot's conversation): the repository, the PR's diff (text, from the merge base, as Gitea's .diff) and
   * merging it. */
  const memberPull = async (method: string, a: Account, path: string, body: Buffer): Promise<[number, unknown, string?]> => {
    if (!writers.has(a.login.toLowerCase())) return [404, { message: 'The target couldn\'t be found.' }]
    const r = `/api/v1/repos/${REPO}`
    let m
    if (method === 'GET' && path === r) return [200, { ...repoJson(), default_merge_style: 'merge', permissions: { admin: false, push: true, pull: true } }]
    if (method === 'GET' && (m = new RegExp(`^${r}/pulls/(\\d+)\\.diff$`).exec(path))) {
      const p = pulls.get(Number(m[1]))
      if (!p) return [404, { message: 'pull request not found' }]
      const h = await heads(), head = p.state === 'open' ? h[p.head.ref] ?? p.head.sha : p.head.sha
      const from = await git(['merge-base', h[p.base.ref], head], dir)
      return [200, undefined, await git(['diff', '--full-index', from, head], dir) + '\n']
    }
    if (method === 'POST' && (m = new RegExp(`^${r}/pulls/(\\d+)/merge$`).exec(path))) {
      const p = pulls.get(Number(m[1]))
      if (!p) return [404, { message: 'pull request not found' }]
      if (readOnly(a)) return [403, SITE_POLICY]
      let b: any
      try { b = body.length ? JSON.parse(body.toString()) : {} } catch { return [422, { message: 'invalid JSON' }] }
      if (!['merge', 'rebase', 'rebase-merge', 'squash', 'fast-forward-only', 'manually-merged'].includes(b.Do)) return [422, { message: 'Do is required' }]
      if (p.state !== 'open') return [405, { message: 'The PR is already closed' }]
      const head = (await heads())[p.head.ref] ?? p.head.sha
      if (b.head_commit_id && b.head_commit_id !== head) return [409, { message: 'head out of date' }]
      const [code, v] = await mergePull(p, { id: a.id, login: a.login })
      return code === 200 ? [200, undefined, ''] : [code, v]
    }
    return [404, { message: `fake Gitea has no ${method} ${path} for a member` }]
  }

  /** A member's own pull request calls (their credential, not the reader's PAT). */
  const memberPulls = async (method: string, a: Account, q: URLSearchParams, body: Buffer): Promise<[number, unknown]> => {
    if (!writers.has(a.login.toLowerCase())) return [404, { message: 'The target couldn\'t be found.' }]
    if (method === 'GET') {
      const state = q.get('state') ?? 'open'
      return [200, Number(q.get('page') ?? 1) > 1 ? [] : [...pulls.values()].filter(x => state === 'all' || x.state === state)
        .sort((x, y) => y.updated_at.localeCompare(x.updated_at)).map(prJson)]
    }
    if (method !== 'POST') return [405, { message: 'method not allowed' }]
    if (readOnly(a)) return [403, SITE_POLICY]
    let b: any
    try { b = body.length ? JSON.parse(body.toString()) : {} } catch { return [422, { message: 'invalid JSON' }] }
    const opened = await openPull({ id: a.id, login: a.login }, b.head, typeof b.base === 'string' && b.base ? b.base : 'main', b.title, b.body)
    return Array.isArray(opened) ? opened : [201, prJson(opened.p)]
  }

  const api = async (method: string, p: string, q: URLSearchParams): Promise<[number, unknown]> => {
    if (method !== 'GET') return [405, { message: 'the fake Gitea API is read-only' }]
    const r = '/repos/' + REPO
    // Listings are one page: no Link rel="next", and a later page is empty.
    const list = (rows: unknown[]): [number, unknown] => [200, Number(q.get('page') ?? 1) > 1 ? [] : rows]
    let m
    if (p === '/user') return [200, { ...BOT, is_admin: false }]
    if (p === r) return [200, repoJson()]
    if ((m = new RegExp(`^${r}/branches/(.+)$`).exec(p))) {
      const name = decodeURIComponent(m[1]), sha = (await heads())[name]
      return sha ? [200, { name, commit: { id: sha }, protected: false, enable_status_check: false, status_check_contexts: [] }] : [404, { message: 'branch not found' }]
    }
    if (p === r + '/pulls') {
      const state = q.get('state') ?? 'open'
      return list([...pulls.values()].filter(x => state === 'all' || x.state === state).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map(prJson))
    }
    if ((m = new RegExp(`^${r}/pulls/(\\d+)$`).exec(p))) {
      const pr = pulls.get(Number(m[1]))
      return pr ? [200, prJson(pr)] : [404, { message: 'pull request not found' }]
    }
    if ((m = new RegExp(`^${r}/pulls/(\\d+)/reviews$`).exec(p)))
      return list(reviews.filter(x => x.pr === Number(m![1])).map(reviewJson))
    if ((m = new RegExp(`^${r}/pulls/(\\d+)/reviews/(\\d+)/comments$`).exec(p))) {
      const rv = reviews.find(x => x.pr === Number(m![1]) && x.id === Number(m![2]))
      if (!rv) return [404, { message: 'review not found' }]
      return list(rv.comments.map(c => ({ id: c.id, body: c.body, path: c.path, position: c.position, original_position: 0,
        commit_id: rv.commit_id, original_commit_id: rv.commit_id, user: rv.user, pull_request_review_id: rv.id, created_at: rv.submitted_at,
        html_url: `${base}/${REPO}/pulls/${rv.pr}/files#issuecomment-${c.id}` })))
    }
    if ((m = new RegExp(`^${r}/issues/(\\d+)/comments$`).exec(p)))
      return list(comments.filter(x => x.pr === Number(m![1])).map(commentJson))
    if ((m = new RegExp(`^${r}/commits/([0-9a-f]{40})/statuses$`).exec(p)))
      return list(statuses.filter(x => x.sha === m![1]).map(st => ({ id: st.id, context: st.context, status: st.status, description: st.description,
        target_url: '', created_at: st.created_at, updated_at: st.created_at })))
    return [404, { message: 'not found' }]
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    const send = (code: number, v: unknown) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); return code }
    try {
      if (url.pathname.startsWith('/_e2e/')) {
        let b: any = {}
        try { b = body.length ? JSON.parse(body.toString()) : {} } catch { return send(400, { message: 'invalid JSON' }) }
        const [code, v] = await control(req.method ?? 'GET', url.pathname, b)
        return send(code, v)
      }
      const auth = req.headers.authorization === 'token ' + opts.pat
      const w = auth ? undefined : who(req.headers.authorization)
      const rec = { method: req.method ?? 'GET', path: url.pathname + url.search, status: 0, auth, user: w?.account.login ?? '', by: w?.by ?? '' }
      requests.push(rec)
      if (url.pathname.startsWith(`/${REPO}.git/`)) {
        const pushing = url.searchParams.get('service') === 'git-receive-pack' || url.pathname.endsWith('/git-receive-pack')
        if (pushing && !w) {
          res.setHeader('www-authenticate', 'Basic realm="Gitea"')
          return rec.status = send(401, { message: 'pushing needs a member\'s credentials' })
        }
        if (pushing && readOnly(w!.account)) return rec.status = send(403, SITE_POLICY)
        if (pushing && !writers.has(w!.account.login.toLowerCase())) return rec.status = send(403, { message: 'User permission denied for writing.' })
        rec.status = await backend(req, res, url, body)
        return
      }
      const own = accountRoutes(req.method ?? 'GET', url, req.headers, body)
      if (own) {
        const [code, v, extra] = own
        for (const [k, val] of Object.entries(extra ?? {})) res.setHeader(k, val)
        if (code === 204 || code === 302) { res.statusCode = code; res.end(); return rec.status = code }
        return rec.status = send(code, v)
      }
      if (w && (url.pathname === `/api/v1/repos/${REPO}` || new RegExp(`^/api/v1/repos/${REPO}/pulls/\\d+(\\.diff|/merge)$`).test(url.pathname))) {
        const [code, v, text] = await memberPull(req.method ?? 'GET', w.account, url.pathname, body)
        if (text === undefined) return rec.status = send(code, v)
        res.statusCode = code
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end(text)
        return rec.status = code
      }
      if (w && url.pathname === `/api/v1/repos/${REPO}/pulls`) {
        const [code, v] = await memberPulls(req.method ?? 'GET', w.account, url.searchParams, body)
        return rec.status = send(code, v)
      }
      if (url.pathname.startsWith('/api/v1/')) {
        if (!auth) return rec.status = send(401, { message: 'token is required' })
        const [code, v] = await api(req.method ?? 'GET', url.pathname.slice('/api/v1'.length), url.searchParams)
        return rec.status = send(code, v)
      }
      rec.status = send(404, { message: 'not found' })
    } catch (e) {
      if (!res.headersSent) send(500, { message: (e as Error).message })
    }
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return {
    url: base, dir, repo: REPO, repoId: REPO_ID,
    /** Where webhooks go: the project service's /v1/project/gitea/webhook. */
    setHook(url: string) { target = url },
    /** The OAuth app's registered redirect URI (the board's Gitea callback), once its address is known. */
    setRedirect(url: string) { redirectUri = url },
    async close() {
      clearInterval(watch)
      await scanning?.catch(() => {})
      await queue
      await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections() })
      rmSync(root, { recursive: true, force: true })
    }
  }
}
