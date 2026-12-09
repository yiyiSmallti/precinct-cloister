// Run: node e2e/instance-dispatch.ts. This uses only disposable local services and synthetic OAuth credentials.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AcceptanceError, check, connectMcp, expect, http, origin as oldOrigin, setInstanceFile,
  withProjectFixture } from './dispatch-approval-fixture.ts'
import { close, giteaWeb, hidden, humans, issuer, legacyAccount, listen, location, login,
  proxyHostStatus, publicFetch, publicOrigin, resource, startForge } from './instance-dispatch-fixture.ts'

const legacyResource = oldOrigin + '/cloister-mcp'
const protectedResource = '/.well-known/oauth-protected-resource/cloister-mcp'
const authorizationServer = '/.well-known/oauth-authorization-server/cloister-mcp/oauth'
const approved = Object.values(humans)
const logPass = (message: string) => console.log('PASS ' + message)
type Client = Awaited<ReturnType<typeof connectMcp>>
let stage = 'start fake Gitea and disposable PostgreSQL, Access and Project'

async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const response = await client.call(name, args)
  check(!response.error, name + ' succeeds')
  return response.value
}

try {
  const forge = await startForge()
  try {
    await withProjectFixture(async fixture => {
      stage = 'start the production Cloister MCP service with the second instance profile'
      const profile = join(fixture.folder, 'instance.json')
      writeFileSync(profile, JSON.stringify({
        version: 1,
        publicOrigin, projectUrl: fixture.project, accessUrl: fixture.access,
        gitea: {
          webUrl: giteaWeb, apiUrl: forge.apiUrl, humans: approved,
          readerIds: [7120], reviewer: { login: 'second-reviewer-bot', id: 7121 },
          ci: { login: 'second-ci-bot', id: 7122 },
          botRepositories: [{ fullName: 'second-team/dispatch-repo', id: 7210, ownerId: 7211, review: true,
            ciContext: 'second-ci/acceptance' }]
        }
      }), { mode: 0o600 })
      setInstanceFile(fixture, profile)
      writeFileSync(join(fixture.folder, 'oauth-key'), randomBytes(32), { mode: 0o600 })
      const db = new DatabaseSync(':memory:')
      fixture.onClose(() => db.close())
      const { createApp } = await import('../services/cloister-mcp/server.mjs')
      const server = createServer(createApp({ database: db, secretDir: fixture.folder }))
      const mcp = await listen(server)
      fixture.onClose(() => close(server))
      const fetch = publicFetch(fixture.project, mcp, forge.local, fixture.access)
      const nativeFetch = globalThis.fetch
      globalThis.fetch = fetch
      fixture.onClose(() => { globalThis.fetch = nativeFetch })
      const call = (method: string, path: string, options?: Parameters<typeof http>[3]) =>
        http(publicOrigin, method, path, { ...options, fetch })

      stage = 'discover the HTTPS resource and issuer and reject foreign Origin and Host'
      const unauthorized = await expect(call('POST', resource), 401, 'anonymous MCP receives a Bearer challenge')
      check(unauthorized.headers.get('www-authenticate') ===
        'Bearer resource_metadata="' + publicOrigin + protectedResource + '"', 'challenge uses the configured origin')
      const foreignOrigin = { Origin: oldOrigin }
      const metadata = await expect(call('GET', protectedResource, { headers: {
        'X-Forwarded-Host': new URL(oldOrigin).host, 'X-Forwarded-Proto': 'http'
      } }), 200, 'published resource metadata')
      check(metadata.json.resource === resource && metadata.json.authorization_servers?.length === 1 &&
        metadata.json.authorization_servers[0] === issuer, 'forwarded headers cannot choose the instance')
      const auth = await expect(call('GET', authorizationServer), 200, 'published authorization-server metadata')
      check(auth.json.issuer === issuer && auth.json.authorization_endpoint === issuer + '/authorize' &&
        auth.json.token_endpoint === issuer + '/token' && auth.json.registration_endpoint === issuer + '/register',
      'discovery publishes the configured issuer and endpoints')
      await expect(call('POST', resource, { headers: foreignOrigin }), 403, 'MCP refuses the xjr Origin')
      check(await proxyHostStatus(mcp, protectedResource, publicOrigin) === 200, 'MCP accepts the configured proxy Host')
      check(await proxyHostStatus(mcp, protectedResource, oldOrigin) === 403, 'MCP refuses the xjr proxy Host')
      logPass('challenge, metadata, issuer and host checks select only the second HTTPS origin')

      stage = 'complete real OAuth for mapped accounts and reject an unmapped UID with the same login'
      const signIn = (accountId: number, allowed: boolean) => login(fetch, accountId, legacyResource, oldOrigin, allowed)
      await signIn(legacyAccount.id, false)
      const owner = await signIn(humans.owner.id, true)
      const assignee = await signIn(humans.assignee.id, true)
      const bystander = await signIn(humans.bystander.id, true)
      check(owner && assignee && bystander, 'all approved accounts receive their own OAuth grants')
      for (const [grant, account] of [[owner, humans.owner], [assignee, humans.assignee], [bystander, humans.bystander]] as const) {
        const me = await expect(call('GET', '/v1/project/web/me', { headers: { Cookie: grant.boardCookie } }),
          200, 'board accepts the Gitea-backed session')
        check(me.json.user_id === account.member && me.json.provider === 'gitea' && me.json.mcp_url === resource,
          'board identity and advertised endpoint match the second profile')
      }
      await expect(call('POST', resource, {
        headers: { ...foreignOrigin, Authorization: 'Bearer ' + assignee.token }
      }), 403, 'a valid second-instance bearer cannot bypass the Origin check')
      logPass('real Project and Cloister OAuth use the configured Gitea subpath, immutable UIDs, PKCE and single-use codes')

      stage = 'publish and receive a second-instance assignment with the normal receiver polling core'
      const connect = async (token: string, proof?: string) => {
        const client = await connectMcp(resource, token, { proof, fetch })
        fixture.onClose(client.close)
        return client
      }
      const ownerClient = await connect(owner.token)
      const otherClient = await connect(bystander.token)
      check((await tool(ownerClient, 'whoami')).member === humans.owner.member, 'publisher token resolves to the mapped member')
      const project = await tool(ownerClient, 'cloister_project_create', { name: 'Second-instance dispatch' })
      for (const account of [humans.assignee, humans.bystander]) {
        await tool(ownerClient, 'cloister_member_add', { project_id: project.id, user_id: account.member })
      }
      const taskBody = 'isolated-body-' + randomUUID()
      const task = await tool(ownerClient, 'cloister_publish_task', {
        project_id: project.id, title: 'Second-instance dispatch acceptance',
        kind: 'answer', assignee: humans.assignee.member, body: taskBody
      })
      const { openState } = await import('../services/agent-inbox/state.mjs')
      const { pollingCore } = await import('../services/agent-inbox/inbox.mjs')
      const receiver = openState(fixture.tempReceiverDirectory())
      fixture.onClose(() => receiver.db.close())
      receiver.set('credentialStore', 'file')
      receiver.set('member', humans.assignee.member)
      receiver.set('binding', { conversation: randomUUID() })
      check(receiver.get('publicOrigin') === publicOrigin, 'receiver binds its profile to the second instance')
      // Reconnect with the real OAuth result in the receiver's own disposable, private credential store.
      writeFileSync(join(receiver.dir, 'oauth.json'), JSON.stringify({ publicOrigin, tokens: assignee.tokens }), { mode: 0o600 })
      const remote = await pollingCore.connectRemote(receiver)
      fixture.onClose(remote.close)
      const delivery = await remote.call('cloister_inbox', { receiver: receiver.receiver })
      const offer = delivery.items.find((item: any) => item.issue_id === task.id)
      check(offer?.phase === 'offer' && !JSON.stringify(delivery).includes(taskBody), 'the assignee receives only an offer')
      const decisionPath = '/board/dispatch/' + offer.id + '/' + receiver.receiver
      check(offer.decision_url === publicOrigin + decisionPath, 'dispatch link binds the exact receiver on the second origin')
      const otherInbox = await tool(otherClient, 'cloister_inbox', { receiver: randomUUID() })
      check((await otherClient.call('cloister_inbox', { receiver: receiver.receiver })).error,
        'the bystander cannot reuse the selected member’s receiver')
      check(!otherInbox.items.some((item: any) => item.id === offer.id), 'a different member cannot read the offer')
      const claimArgs = { id: offer.id, receiver: receiver.receiver }
      const assignedClient = await connect(assignee.token, receiver.proof)
      check((await assignedClient.call('cloister_task_claim', claimArgs)).error, 'a valid receiver cannot claim before consent')
      check((await otherClient.call('cloister_task_claim', claimArgs)).error, 'a different member cannot claim the offer')

      const host = join(receiver.dir, 'presentation.ts')
      const receiptsPath = join(receiver.dir, 'stdio-receipts.json')
      writeFileSync(host, readFileSync(new URL('./dispatch-approval-stdio.ts', import.meta.url)), { mode: 0o700 })
      const receipts = () => Object.values(JSON.parse(readFileSync(receiptsPath, 'utf8'))) as any[]
      const receipt = (item: { key: string }, state: object) => {
        const all = JSON.parse(readFileSync(receiptsPath, 'utf8'))
        all[item.key].receipt = state
        writeFileSync(receiptsPath, JSON.stringify(all), { mode: 0o600 })
      }
      writeFileSync(receiptsPath, '{}', { mode: 0o600 })
      const adapter = pollingCore.createAdapter({ type: 'stdio', executable: host })
      const tick = () => pollingCore.cycle(receiver, remote.call, adapter)
      await tick()
      const notice = receipts()[0]
      check(receipts().length === 1 && notice.phase === 'offer' && notice.safeNotice && !notice.bodyDigest &&
        notice.decision_url === offer.decision_url, 'production receiver presents the second-origin link without the execution body')
      receipt(notice, { status: 'displayed' })
      await tick()
      logPass('browser decision link and receiver use the configured origin; offer hides the body and cannot be claimed early')

      stage = 'enforce browser origin and assignee, then claim and report through the production receiver'
      const anonymous = await expect(call('GET', decisionPath), 302, 'anonymous decision URL starts a board login')
      const loginRedirect = location(anonymous)
      check(loginRedirect.origin === publicOrigin && loginRedirect.searchParams.get('return') === decisionPath,
        'sign-in stays on the second instance and preserves the decision path')
      await expect(call('GET', decisionPath, { headers: { Cookie: bystander.boardCookie } }), 404,
        'another member cannot see the decision form')
      const page = await expect(call('GET', decisionPath, { headers: { Cookie: assignee.boardCookie } }), 200,
        'the assignee sees the protected decision form')
      check(page.text.includes(taskBody), 'the signed-in assignee can read the full task')
      const form = new URLSearchParams({ decision: 'start', expires: hidden(page, 'expires'), csrf: hidden(page, 'csrf') })
      await expect(call('POST', decisionPath, { headers: { Cookie: assignee.boardCookie, ...foreignOrigin }, form }),
        403, 'the same valid form cannot be posted from the xjr origin')
      check((await assignedClient.call('cloister_task_claim', claimArgs)).error, 'cross-origin rejection leaves the issue unclaimed')
      await expect(call('POST', decisionPath, { headers: { Cookie: assignee.boardCookie, Origin: publicOrigin }, form }),
        200, 'same-origin assignee confirms start')
      const noProof = await connect(assignee.token)
      check((await noProof.call('cloister_task_claim', claimArgs)).error, 'approval is still fenced by the selected receiver proof')
      await tick()
      const started = receipts().find(item => item.phase === 'start')
      check(receipts().length === 2 && started?.issue_id === task.id && started.generation === offer.generation &&
        started.bodyDigest === createHash('sha256').update(taskBody).digest('hex'), 'normal receiver claims and delivers the approved generation')
      receipt(started, { status: 'finished', state: 'completed', summary: 'isolated second-instance result' })
      await tick()
      await tick()
      const board = await expect(call('GET', '/v1/projects/' + project.id + '/board', {
        headers: { Cookie: assignee.boardCookie, 'X-Cloister-Web': '1' }
      }), 200, 'the issued task remains visible on the board')
      check(board.json.issues.find((issue: any) => issue.id === task.id)?.dispatch_status === 'completed' &&
        receipts().length === 2, 'the board shows completion and stdio received one start')
      await expect(call('POST', '/v1/project/web/logout', {
        headers: { Cookie: assignee.boardCookie, 'X-Cloister-Web': '1' }
      }), 204, 'the assignee signs out of the board')
      await expect(call('POST', resource, { headers: { Authorization: 'Bearer ' + assignee.token } }),
        401, 'revoked board session invalidates the live OAuth bearer')
      logPass('same-origin consent enables the selected receiver to claim and report; logout revokes its bearer')
    }, {
      publicOrigin, approvedDevices: approved.map(account => account.member),
      projectEnv: {
        CLOISTER_WEB_LOGIN_PROVIDER: 'gitea', CLOISTER_WEB_GITEA_URL: giteaWeb, CLOISTER_WEB_GITEA_API_URL: forge.apiUrl,
        CLOISTER_WEB_GITEA_CLIENT_ID: forge.clientId, CLOISTER_WEB_GITEA_CLIENT_SECRET: forge.clientSecret,
        CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(Object.fromEntries(approved.map(account => [account.id, account.member]))),
        CLOISTER_MCP_PUBLIC_URL: resource
      }
    })
  } finally {
    await forge.close()
  }
} catch (error) {
  console.error('FAIL ' + stage + (error instanceof AcceptanceError ? ' — ' + error.message : ''))
  process.exitCode = 1
}
