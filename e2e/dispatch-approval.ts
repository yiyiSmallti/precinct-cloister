// Run: node e2e/dispatch-approval.ts [--receiver-runtime-only]. The fixture uses only loopback listeners and synthetic identities.
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from '../services/access/src/crypto.ts'
import { registerDispatchTools } from '../services/cloister-mcp/dispatch.mjs'
import { AcceptanceError, boardHeaders, check, delay, expect, http, origin, until, withFixture } from './dispatch-approval-fixture.ts'

const users = { owner: 'dispatch-owner', assignee: 'dispatch-member', bystander: 'dispatch-bystander' }
const title = '隔离派单验收'
const body = 'isolated-body-' + randomUUID() + '<task-details>'
const denied = [400, 401, 403, 404, 409, 410, 422]
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const pass = (name: string) => console.log('PASS ' + name)
const runtimeOnly = process.argv.includes('--receiver-runtime-only')
type Client = Awaited<ReturnType<Parameters<Parameters<typeof withFixture>[0]>[0]['mcpClient']>>

type Item = {
  id: string; project_id: string; project_name: string; issue_id: string
  generation: number; title: string; phase: 'offer' | 'start'; decision_url?: string
}

let stage = 'start isolated PostgreSQL, Access, Project and MCP'

async function ok(client: Client, tool: string, args: Record<string, unknown> = {}) {
  const result = await client.call(tool, args)
  check(!result.error, tool + ' was accepted')
  return result.value
}

async function rejects(client: Client, tool: string, args: Record<string, unknown>) {
  const result = await client.call(tool, args)
  check(result.error, tool + ' was refused')
}

function pickupPath(item: Item, receiver: string) {
  check(typeof item.decision_url === 'string', 'offer has a browser URL')
  const url = new URL(item.decision_url)
  const expected = '/board/dispatch/' + item.id + '/' + receiver
  check(url.origin === origin && url.pathname === expected && !url.search && !url.hash && !url.username,
    'browser URL binds the exact offer and receiver on the public board origin')
  return expected
}

function hiddenFields(text: string) {
  const fields: [string, string][] = []
  for (const field of text.match(/<input\b[^>]*>/gi) ?? []) {
    if (!/\btype=["']hidden["']/i.test(field)) continue
    const name = /\bname=["']([^"']+)["']/i.exec(field)?.[1]
    const value = /\bvalue=["']([^"']*)["']/i.exec(field)?.[1]
    if (name && value) fields.push([name, value])
  }
  check(fields.some(([name]) => name === 'csrf'), 'browser GET rendered a CSRF field')
  return fields
}

function actionFields(text: string) {
  const actions = new Map<string, string>()
  for (const tag of text.match(/<(?:button|input)\b[^>]*>/gi) ?? []) {
    const name = /\bname=["']([^"']+)["']/i.exec(tag)?.[1]
    const value = /\bvalue=["']([^"']*)["']/i.exec(tag)?.[1]
    if (name && value) actions.set(value.toLowerCase(), name)
  }
  const find = (values: string[]) => {
    for (const value of values) {
      const name = actions.get(value)
      if (name) return [name, value] as const
    }
    throw Error('browser form lacks the agreed decision button')
  }
  return {
    accept: find(['accept', 'approve', 'start', 'allow', 'yes']),
    decline: find(['decline', 'defer', 'later', 'deny', 'reject', 'not_now', 'no'])
  }
}

try {
  await withFixture(async fixture => {
    stage = 'enroll fixture members and verify signed-in MCP and native Project'
    for (const user of Object.values(users)) await fixture.enroll(user)
    const ownerSession = await fixture.boardSession(users.owner)
    const owner = await fixture.mcpClient(users.owner, ownerSession)
    const who = await ok(owner, 'whoami')
    check(who.member === users.owner, 'MCP owner identity')
    const created = await ok(owner, 'cloister_project_create', { name: 'isolated dispatch project' })
    check(typeof created.id === 'string' && uuid.test(created.id), 'Project id')
    const projectId = created.id
    for (const member of [users.assignee, users.bystander]) {
      await ok(owner, 'cloister_member_add', { project_id: projectId, user_id: member })
    }
    pass('PostgreSQL, Access enrollment, native Project sessions and the MCP HTTP client are real')

    function getPage(path: string, session: string) {
      return expect(http(fixture.project, 'GET', path, { headers: { cookie: 'cloister_board=' + session } }),
        200, 'browser shows the offer')
    }
    function form(page: string, decision: 'accept' | 'decline') {
      return new URLSearchParams([...hiddenFields(page), actionFields(page)[decision]])
    }
    function submit(path: string, session: string, data: URLSearchParams, source = origin) {
      return http(fixture.project, 'POST', path, {
        headers: { Origin: source, cookie: 'cloister_board=' + session }, form: data
      })
    }

    async function receiverRuntime() {
      stage = 'receiver runtime polls real MCP and acknowledges presentation before start'
      const { openState, cycle } = await import('../services/agent-inbox/state.mjs')
      const { StdioAdapter } = await import('../services/agent-inbox/stdio.mjs')
      const runtimeMember = 'dispatch-runtime-member'
      await fixture.enroll(runtimeMember)
      await ok(owner, 'cloister_member_add', { project_id: projectId, user_id: runtimeMember })
      const runtimeSession = await fixture.boardSession(runtimeMember)
      const privateDirectory = fixture.tempReceiverDirectory()
      let state = openState(privateDirectory)
      try {
        state.set('member', runtimeMember)
        state.set('binding', { conversation: randomUUID() })
        const runtimeMcp = await fixture.mcpClient(runtimeMember, runtimeSession, state.proof)
        const identity = { receiver: state.receiver, proof: state.proof }
        const proofFile = join(privateDirectory, 'receiver.proof')
        check((statSync(proofFile).mode & 0o777) === 0o600 && readFileSync(proofFile, 'utf8') === state.proof,
          'receiver stores its own proof in a private file')
        const hostPath = join(privateDirectory, 'presentation.ts')
        writeFileSync(hostPath, readFileSync(new URL('./dispatch-approval-stdio.ts', import.meta.url)),
          { mode: 0o700 })
        const receiptFile = join(privateDirectory, 'stdio-receipts.json')
        const readReceipts = () => JSON.parse(readFileSync(receiptFile, 'utf8')) as Record<string, any>
        const writeReceipts = (records: Record<string, any>) => writeFileSync(receiptFile, JSON.stringify(records), { mode: 0o600 })
        const changeReceipt = (key: string, receipt: Record<string, unknown>) => {
          const records = readReceipts()
          records[key].receipt = receipt
          writeReceipts(records)
        }
        writeReceipts({})
        const adapter = new StdioAdapter(hostPath)
        const remoteCalls: string[] = []
        const remote = async (tool: string, params: Record<string, unknown>) => {
          remoteCalls.push(tool)
          return ok(runtimeMcp, tool, params)
        }
        async function tick() {
          // Do not print a service response, subprocess input, or credential on error.
          try { await cycle(state, remote, adapter) }
          catch (error) {
            if (error instanceof AcceptanceError) throw error
            check(false, 'the receiver or stdio host did not accept the exchange')
          }
        }
        const task = await ok(owner, 'cloister_publish_task', {
          project_id: projectId, kind: 'answer', assignee: runtimeMember, title, body
        })
        stage = 'stdio offer presentation remains pending without ACK or claim'
        await tick()
        const offers = Object.values(readReceipts())
        check(offers.length === 1 && offers[0].phase === 'offer' && offers[0].safeNotice &&
          offers[0].bodyDigest === undefined, 'stdio offer has only the confirmation link, no execution body or proof')
        const offered = offers[0]
        await tick()
        check(!remoteCalls.includes('cloister_task_claim') && !remoteCalls.includes('cloister_delivery_ack'),
          'pending presentation receipt cannot ACK or claim')
        changeReceipt(offered.key, { status: 'displayed' })
        await tick()
        check(remoteCalls.filter(tool => tool === 'cloister_delivery_ack').length === 1 &&
          !remoteCalls.includes('cloister_task_claim'), 'displayed offer ACK and claim are separate')

        stage = 'receiver restart preserves the proof and the displayed receipt'
        state.db.close()
        state = openState(privateDirectory)
        check(state.receiver === identity.receiver && state.proof === identity.proof, 'receiver identity and proof survive restart')
        await tick()
        check(Object.keys(readReceipts()).length === 1, 'restart must not post a duplicate offer')
        const path = pickupPath(offered, state.receiver)
        await expect(submit(path, runtimeSession, form((await getPage(path, runtimeSession)).text, 'accept')),
          200, 'member confirms the receiver in the browser')
        stage = 'confirmed receiver sends one stdio start with the matching task'
        await tick()
        const started = Object.values(readReceipts()).find(x => x.phase === 'start')
        check(started?.bodyDigest === sha256(body) && started.issue_id === task.id &&
          remoteCalls.filter(tool => tool === 'cloister_task_claim').length === 1,
        'the selected receiver claims the execution body after the browser decision')
        changeReceipt(started.key, { status: 'finished', state: 'completed', summary: 'isolated presentation result' })
        await tick()
        await tick()
        const final = (await expect(http(fixture.project, 'GET', '/v1/projects/' + projectId + '/board', {
          headers: boardHeaders(runtimeSession)
        }), 200, 'receiver’s finished report is visible')).json.issues.find((row: any) => row.id === task.id)
        check(Object.keys(readReceipts()).length === 2 && final?.dispatch_status === 'completed' &&
          remoteCalls.filter(tool => tool === 'cloister_task_report').length === 1, 'worker report is recorded exactly once')
        pass('production receiver cycle and StdioAdapter present, ACK, resume and report over real MCP')

        stage = 'migration 514 defaults to infinity; explicitly expired offers are rejected'
        const expiredTask = await ok(owner, 'cloister_publish_task', {
          project_id: projectId, kind: 'answer', assignee: runtimeMember, title, body
        })
        const pending = (await ok(runtimeMcp, 'cloister_inbox', { receiver: state.receiver })).items as Item[]
        const expiring = pending.find(item => item.issue_id === expiredTask.id && item.phase === 'offer')
        check(expiring, 'fresh offer is delivered')
        const offerExpiry = await fixture.db.query(`SELECT expires_at='infinity'::timestamptz AS durable
          FROM project_assignment_offers WHERE id=$1`, [expiring.id])
        check(offerExpiry.rows[0]?.durable === true, 'a new offer has the infinity default')
        const expiredPath = pickupPath(expiring, state.receiver)
        const oldForm = form((await getPage(expiredPath, runtimeSession)).text, 'accept')
        await fixture.db.query(`UPDATE project_assignment_offers SET expires_at=clock_timestamp()-interval '1 second'
          WHERE id=$1`, [expiring.id])
        const afterExpiry = (await ok(runtimeMcp, 'cloister_inbox', { receiver: state.receiver })).items as Item[]
        check(!afterExpiry.some(item => item.id === expiring.id), 'expired offer is absent from inbox')
        await expect(submit(expiredPath, runtimeSession, oldForm), denied, 'expired offer cannot be confirmed with an earlier form')
        await rejects(runtimeMcp, 'cloister_task_claim', { id: expiring.id, receiver: state.receiver })
        pass('new offers default to infinity, explicitly expired offer cannot be offered, confirmed or claimed')
      } finally {
        state.db.close()
      }
    }

    if (runtimeOnly) {
      await receiverRuntime()
      return
    }

    const memberSession = await fixture.boardSession(users.assignee)
    const otherSession = await fixture.boardSession(users.assignee)
    const bystanderSession = await fixture.boardSession(users.bystander)
    const proofA = randomBytes(32).toString('base64url'), proofB = randomBytes(32).toString('base64url')
    const member = await fixture.mcpClient(users.assignee, memberSession, proofA)
    const other = await fixture.mcpClient(users.assignee, otherSession, proofB)
    const bystander = await fixture.mcpClient(users.bystander, bystanderSession)
    const receivers = { a: randomUUID(), b: randomUUID(), outsider: randomUUID() }
    const descriptors = await member.tools()
    const tools = descriptors.map(tool => tool.name)
    check(!descriptors.some(tool => /receiver[_-]?proof/i.test(JSON.stringify(tool.inputSchema))),
      'receiver proof is absent from agent tool input schemas')
    check((await ok(member, 'whoami')).member === users.assignee && fixture.leakedProofHeaders() === 0,
      'proof stays out of ordinary Project requests')
    const inboxTool = 'cloister_inbox'

    async function mailbox(client: Client, receiver: string): Promise<Item[]> {
      const result = await ok(client, inboxTool, { receiver })
      check(Array.isArray(result.items), 'inbox envelope')
      const payload = JSON.stringify(result)
      check(!payload.includes(body), 'inbox must not contain execution body')
      check(!payload.includes(proofA) && !payload.includes(proofB), 'inbox must not contain receiver proof')
      return result.items
    }
    async function delivery(client: Client, receiver: string, issueId: string, phase: Item['phase'], generation?: number) {
      return until(async () => (await mailbox(client, receiver)).find(item => item.issue_id === issueId &&
        item.phase === phase && (generation === undefined || item.generation === generation)),
        item => !!item, 'expected ' + phase + ' notification from MCP')
    }
    async function publish() {
      const issue = await ok(owner, 'cloister_publish_task', {
        project_id: projectId, kind: 'answer', assignee: users.assignee, title, body
      })
      check(uuid.test(issue.id), 'MCP created the assignment')
      return issue.id as string
    }
    async function boardOffer(issueId: string, phase: string, client = member) {
      const view = await ok(client, 'cloister_board', { project_id: projectId })
      const row = view.issues.find((issue: {id: string}) => issue.id === issueId)
      check(row?.dispatch_status === phase && uuid.test(row.offer_id), 'board exposes the current dispatch state: ' + phase)
      return row
    }
    async function noLegacyStart(issue: string) {
      const result = await fixture.db.query(`SELECT count(*)::int AS n FROM project_outbox
        WHERE issue_id=$1 AND payload->>'kind'='issue.assigned'`, [issue])
      check(result.rows[0].n === 0, 'Project enqueued issue.assigned before browser confirmation')
    }
    async function noInboxStart(issueId: string) {
      for (const [client, receiver] of [[member, receivers.a], [other, receivers.b]] as const) {
        check(!(await mailbox(client, receiver)).some(item => item.issue_id === issueId && item.phase === 'start'),
          'unconfirmed issue appeared as start')
      }
    }

    stage = 'assignment does not enqueue legacy execution'
    const issueId = await publish()
    const issuePath = '/v1/projects/' + projectId + '/issues/' + issueId
    const assigned = await expect(http(fixture.project, 'GET', issuePath, {
      headers: boardHeaders(memberSession)
    }), 200, 'assigned Project issue is visible')
    check(assigned.json.issue.assignee === users.assignee, 'Project assigned the intended member')
    await noLegacyStart(issueId)
    pass('no legacy execution command was enqueued on assignment')

    stage = 'offer notification and MCP permission boundary'
    check(tools.includes(inboxTool), 'MCP inbox entry point is registered')
    check(['cloister_delivery_ack', 'cloister_task_claim', 'cloister_task_report'].every(name => tools.includes(name)),
      'MCP dispatch handlers are registered')
    check(!tools.some(name => /(?:offer|dispatch|delivery|task).*(?:approve|consent|decide|accept|confirm)/i.test(name)),
      'no ordinary MCP tool can approve dispatch')
    const offerA = (await delivery(member, receivers.a, issueId, 'offer'))!
    const offerB = (await delivery(other, receivers.b, issueId, 'offer'))!
    const bindings = await fixture.db.query('SELECT id,binding FROM project_dispatch_receivers WHERE id IN ($1,$2)',
      [receivers.a, receivers.b])
    const expectedBindings = new Map([[receivers.a, proofA], [receivers.b, proofB]])
    check(bindings.rows.length === 2 && bindings.rows.every(row =>
      row.binding === 'proof:' + sha256(expectedBindings.get(row.id)!)), 'server stores only proof hashes for MCP receivers')
    check(uuid.test(offerA.id) && offerA.id === offerB.id && offerA.project_id === projectId &&
      offerA.project_name === 'isolated dispatch project' && offerA.title === title &&
      Number.isInteger(offerA.generation), 'both receiver notices describe the same assignment generation')
    await boardOffer(issueId, 'pending')
    const pathA = pickupPath(offerA, receivers.a)
    const pathB = pickupPath(offerB, receivers.b)
    check(pathA !== pathB, 'per-receiver decision links are different')
    check(!(await mailbox(bystander, receivers.outsider)).some(item => item.issue_id === issueId), 'bystander has no offer')
    await rejects(bystander, 'cloister_task_claim', { id: offerA.id, receiver: receivers.a })
    await rejects(bystander, 'cloister_delivery_ack', { id: offerA.id, receiver: receivers.a, phase: 'offer' })
    await rejects(member, 'cloister_task_claim', { id: offerA.id, receiver: receivers.a })
    const report = { id: offerA.id, receiver: receivers.a, state: 'completed', summary: 'isolated report' }
    await rejects(member, 'cloister_task_report', report)
    await ok(member, 'cloister_delivery_ack', { id: offerA.id, receiver: receivers.a, phase: 'offer' })
    await noLegacyStart(issueId)
    await noInboxStart(issueId)
    pass('owner and bystander separation, receiver-specific notice, ACK is not consent, claim and report blocked')

    stage = 'browser GET, CSRF, Origin and session binding'
    const guest = await expect(http(fixture.project, 'GET', pathA), [302, 303, 401, 403, 404], 'unauthenticated browser has no decision view')
    check(!guest.text.includes(body), 'unauthenticated response body fence')
    await expect(http(fixture.project, 'GET', pathA, { headers: { cookie: 'cloister_board=' + bystanderSession } }),
      denied, 'unrelated member cannot inspect the approval form')
    await expect(http(fixture.project, 'GET', pathA, { headers: {
      authorization: 'Bearer ' + randomUUID(), cookie: 'cloister_board=' + memberSession
    } }), 403, 'decision cannot be requested with an API-style bearer')
    const pageA = await getPage(pathA, memberSession)
    const pageB = await getPage(pathB, otherSession)
    const escapedBody = body.replace('<task-details>', '&lt;task-details&gt;')
    check(pageA.text.includes(escapedBody) && pageB.text.includes(escapedBody) &&
      !pageA.text.includes(body) && !pageB.text.includes(body), 'only the signed-in recipient previews escaped task details in the browser')
    check(pageA.headers.get('cache-control')?.includes('no-store'), 'confirmation form is not cacheable')
    const approval = form(pageA.text, 'accept')
    await expect(submit(pathA, memberSession, approval, 'https://another-origin.invalid'), denied, 'cross-origin POST denied')
    const missingCsrf = form(pageA.text, 'accept')
    missingCsrf.delete('csrf')
    await expect(submit(pathA, memberSession, missingCsrf), denied, 'missing CSRF denied')
    await expect(submit(pathA, bystanderSession, approval), denied, 'other member cannot submit the form')
    await expect(submit(pathA, otherSession, approval), denied, 'CSRF is bound to the board session')
    await expect(submit(pathB, memberSession, approval), denied, 'CSRF is bound to the receiver')
    await noInboxStart(issueId)
    await noLegacyStart(issueId)
    pass('browser GET is read-only; Origin, owner, session CSRF and receiver binding enforced')

    stage = 'assigning a new generation retires a previously rendered form'
    await ok(owner, 'cloister_issue_assign', { project_id: projectId, issue_id: issueId, assignee: users.assignee })
    const newer = (await until(async () => (await mailbox(member, receivers.a)).find(item =>
      item.issue_id === issueId && item.phase === 'offer' && item.generation > offerA.generation),
    item => !!item, 'reassigned generation has a new offer'))!
    check(newer.id !== offerA.id, 'reassignment created a new offer identity')
    await expect(submit(pathA, memberSession, approval), denied, 'prior generation form is inert')
    await rejects(member, 'cloister_task_claim', { id: offerA.id, receiver: receivers.a })
    await noLegacyStart(issueId)
    pass('reassignment retires the previous decision and claim')

    stage = '本人暂不 does not allocate execution'
    const newerPath = pickupPath(newer, receivers.a)
    const decline = form((await getPage(newerPath, memberSession)).text, 'decline')
    const notNow = await expect(submit(newerPath, memberSession, decline), [200, 204, 303], 'assignee can decline')
    check(!notNow.text.includes(body), 'decline response never exposes execution body')
    await rejects(member, 'cloister_task_claim', { id: newer.id, receiver: receivers.a })
    await noInboxStart(issueId)
    await boardOffer(issueId, 'later')
    check((await getPage(newerPath, memberSession)).text.includes('name="decision"'), 'original browser link remains actionable after later')
    pass('本人暂不 leaves both receivers without a start and preserves the decision link')

    stage = 'owner withdrawal and native session revocation'
    const withdrawn = await publish()
    const withdrawalOffer = (await delivery(member, receivers.a, withdrawn, 'offer'))!
    const withdrawnPath = pickupPath(withdrawalOffer, receivers.a)
    const withdrawnForm = form((await getPage(withdrawnPath, memberSession)).text, 'accept')
    await ok(owner, 'cloister_issue_close', { project_id: projectId, issue_id: withdrawn, reason: 'isolated fixture' })
    await expect(submit(withdrawnPath, memberSession, withdrawnForm), denied, 'withdrawn task cannot start')
    await rejects(member, 'cloister_task_claim', { id: withdrawalOffer.id, receiver: receivers.a })
    const revokedSession = await fixture.boardSession(users.assignee)
    const revokeReceiver = randomUUID()
    const revoked = await fixture.mcpClient(users.assignee, revokedSession)
    const revokedIssue = await publish()
    const revokedOffer = (await delivery(revoked, revokeReceiver, revokedIssue, 'offer'))!
    const revokedPath = pickupPath(revokedOffer, revokeReceiver)
    const revokedForm = form((await getPage(revokedPath, revokedSession)).text, 'accept')
    await expect(http(fixture.project, 'POST', '/v1/project/web/logout', { headers: boardHeaders(revokedSession) }),
      204, 'native logout')
    await expect(submit(revokedPath, revokedSession, revokedForm), [401, 403, 404, 409, 410], 'logged-out session cannot decide')
    await noInboxStart(revokedIssue)
    pass('withdrawal and logout revoke pending approval')

    stage = 'simultaneous browser confirmations choose one receiver'
    const race = await publish()
    const raceA = (await delivery(member, receivers.a, race, 'offer'))!
    const raceB = (await delivery(other, receivers.b, race, 'offer'))!
    const racePathA = pickupPath(raceA, receivers.a)
    const racePathB = pickupPath(raceB, receivers.b)
    const raceFormA = form((await getPage(racePathA, memberSession)).text, 'accept')
    const raceFormB = form((await getPage(racePathB, otherSession)).text, 'accept')
    const outcomes = await Promise.all([
      submit(racePathA, memberSession, raceFormA),
      submit(racePathB, otherSession, raceFormB)
    ])
    check(outcomes.some(r => [200, 204, 303].includes(r.status)) && outcomes.every(r => !r.text.includes(body)),
      'confirmation succeeds without returning execution content')
    const conflict = outcomes.find(r => r.status === 409)
    check(conflict?.text.includes('任务已在其他 Agent 确认开始，正在等待领取。'),
      'a simultaneous confirmation reports the other receiver selection while waiting for claim')
    await boardOffer(race, 'accepted')
    const start = await until(async () => {
      const entries = await Promise.all([mailbox(member, receivers.a), mailbox(other, receivers.b)])
      return entries.map(list => list.filter(item => item.issue_id === race && item.phase === 'start'))
    }, entries => entries.flat().length >= 1, 'selected receiver received start')
    check(start.flat().length === 1, 'single receiver received start')
    const winnerIsA = start[0].length === 1
    const winner = winnerIsA ? member : other
    const loser = winnerIsA ? other : member
    const selected = winnerIsA ? receivers.a : receivers.b
    const unselected = winnerIsA ? receivers.b : receivers.a
    const losingPath = winnerIsA ? racePathB : racePathA
    const losingSession = winnerIsA ? otherSession : memberSession
    const losingForm = winnerIsA ? raceFormB : raceFormA
    const id = raceA.id
    await rejects(loser, 'cloister_task_claim', { id, receiver: unselected })
    await rejects(loser, 'cloister_task_claim', { id, receiver: selected })
    await rejects(bystander, 'cloister_task_claim', { id, receiver: selected })
    await rejects(loser, 'cloister_task_report', { ...report, id, receiver: unselected })
    await rejects(loser, 'cloister_task_report', { ...report, id, receiver: selected })
    const startAck = { id, receiver: selected, phase: 'start' }
    const receiptCount = async () => (await fixture.db.query(
      "SELECT count(*)::int AS n FROM project_dispatch_receipts WHERE offer_id=$1 AND receiver=$2 AND phase='start'",
      [id, selected])).rows[0].n
    await rejects(winner, 'cloister_delivery_ack', startAck)
    await expect(http(fixture.project, 'POST', '/v1/project/dispatch/' + id + '/ack', {
      headers: { ...boardHeaders(winnerIsA ? memberSession : otherSession), 'X-Cloister-Receiver-Proof': winnerIsA ? proofA : proofB },
      body: { receiver: selected, phase: 'start' }
    }), 409, 'selected receiver cannot ACK start while accepted but unclaimed')
    check(await receiptCount() === 0, 'premature start ACK writes no receipt')
    await delivery(winner, selected, race, 'start')
    // A previous server version could have accepted a receipt before the first claim.
    await fixture.db.query("INSERT INTO project_dispatch_receipts VALUES($1,$2,'start')", [id, selected])
    await delivery(winner, selected, race, 'start')
    const authorized = await ok(winner, 'cloister_task_claim', { id, receiver: selected })
    check(authorized.id === id && authorized.issue_id === race && authorized.generation === raceA.generation &&
      authorized.title === title && authorized.body === body && authorized.kind === 'answer' &&
      Object.hasOwn(authorized, 'repo') && authorized.project_id === projectId, 'authorized claim matches the selected issue')
    await boardOffer(race, 'running')
    const runningNotice = '任务已被其他 Agent 领取，正在进行中。'
    const runningPage = await getPage(losingPath, losingSession)
    check(runningPage.text.includes(runningNotice) && !runningPage.text.includes('name="decision"'),
      'opening the other receiver link shows the running state without another start button')
    const runningConflict = await expect(submit(losingPath, losingSession, losingForm), 409,
      'a previously opened form cannot start a claimed task')
    check(runningConflict.text.includes(runningNotice) && !runningConflict.text.includes(escapedBody),
      'a late confirmation reports the running state without returning execution content')
    pass('two simultaneous confirmations yield one receiver and selected claim succeeds')

    stage = 'receiver proof isolates MCP grants and survives native re-login'
    const winnerSession = winnerIsA ? memberSession : otherSession
    const winnerProof = winnerIsA ? proofA : proofB
    const anotherGrant = await fixture.mcpClient(users.assignee, winnerSession)
    const wrongProof = await fixture.mcpClient(users.assignee, winnerSession, randomBytes(32).toString('base64url'))
    const badProof = await fixture.mcpClient(users.assignee, winnerSession, 'A'.repeat(42) + 'B')
    const crossUser = await fixture.mcpClient(users.bystander, bystanderSession, winnerProof)
    for (const client of [anotherGrant, wrongProof, badProof, crossUser]) {
      await rejects(client, 'cloister_task_claim', { id, receiver: selected })
      await rejects(client, 'cloister_task_report', { ...report, id, receiver: selected })
    }
    await expect(http(fixture.project, 'POST', '/v1/project/web/logout', { headers: boardHeaders(winnerSession) }),
      204, 'close the selected receiver’s original board session')
    await expect(http(fixture.project, 'POST', '/v1/project/dispatch/' + id + '/claim', {
      headers: { ...boardHeaders(winnerSession), 'X-Cloister-Receiver-Proof': winnerProof },
      body: { receiver: selected }
    }), 401, 'proof cannot replace a current session')
    const resumedSession = await fixture.boardSession(users.assignee)
    const resumed = await fixture.mcpClient(users.assignee, resumedSession, winnerProof)
    await delivery(resumed, selected, race, 'start')
    const recovered = await ok(resumed, 'cloister_task_claim', { id, receiver: selected })
    check(recovered.id === id && recovered.generation === authorized.generation && recovered.body === authorized.body,
      'same receiver proof resumes the same generation on a fresh OAuth grant')
    await rejects(loser, 'cloister_delivery_ack', { ...startAck, receiver: unselected })
    await ok(resumed, 'cloister_delivery_ack', startAck)
    await ok(resumed, 'cloister_delivery_ack', startAck)
    check(await receiptCount() === 1 && !(await mailbox(resumed, selected)).some(item => item.id === id),
      'post-claim start ACK is idempotent and stops redelivery')
    pass('pre-claim ACK refused; start survives legacy receipt and reconnect after claim until selected receiver ACKs')
    const selectedReport = { ...report, id, receiver: selected }
    await ok(resumed, 'cloister_task_report', selectedReport)
    await boardOffer(race, 'completed', resumed)
    const outcome = async () => {
      const result = await fixture.db.query(`SELECT i.state,
        (SELECT count(*)::int FROM issue_events e WHERE e.issue_id=i.id) AS events FROM issues i WHERE i.id=$1`, [race])
      return JSON.stringify(result.rows[0])
    }
    const recorded = await outcome()
    await ok(resumed, 'cloister_delivery_ack', startAck)
    check(await receiptCount() === 1, 'settled start ACK is idempotent')
    await resumed.call('cloister_task_report', selectedReport)
    await rejects(resumed, 'cloister_task_report', { ...selectedReport, state: 'failed' })
    await rejects(resumed, 'cloister_task_claim', { id, receiver: selected })
    check(await outcome() === recorded, 'repeated or conflicting report does not modify the recorded outcome')
    await rejects(loser, 'cloister_task_claim', { id, receiver: unselected })
    await delay(200)
    check(!(await mailbox(loser, unselected)).some(item => item.issue_id === race && item.phase === 'start'),
      'unselected receiver never receives start')
    pass('proof rejects missing, wrong and cross-user credentials; renewal resumes and reports exactly once')

    stage = 'legacy session-only and device-only receivers keep working'
    const compatibilityIssue = await publish()
    const sessionOnly = await fixture.mcpClient(users.assignee, resumedSession)
    const sessionReceiver = randomUUID()
    const sessionItem = (await delivery(sessionOnly, sessionReceiver, compatibilityIssue, 'offer'))!
    const devices = await fixture.enroll(users.assignee, 'another isolated device')
    const deviceReceiver = randomUUID()
    const deviceInbox = await expect(http(fixture.project, 'GET', '/v1/project/dispatch/inbox?receiver=' + deviceReceiver, {
      headers: { authorization: 'Bearer ' + devices.token }
    }), 200, 'native approved device compatibility')
    check(deviceInbox.json.items.some((item: Item) => item.id === sessionItem.id && item.phase === 'offer'),
      'device-only receiver receives the same offer')
    const sessionDecision = pickupPath(sessionItem, sessionReceiver)
    await expect(submit(sessionDecision, resumedSession, form((await getPage(sessionDecision, resumedSession)).text, 'accept')),
      200, 'legacy board confirmation remains usable')
    await ok(sessionOnly, 'cloister_task_claim', { id: sessionItem.id, receiver: sessionReceiver })
    await ok(sessionOnly, 'cloister_task_report', { id: sessionItem.id, receiver: sessionReceiver, state: 'failed', summary: 'isolated failure result' })
    await boardOffer(compatibilityIssue, 'failed', resumed)
    pass('legacy session and device receivers remain compatible; failed report is visible')

    await receiverRuntime()
  }, { register: registerDispatchTools })
} catch (error) {
  // Only assertion labels are trusted diagnostics. Preserve the redaction boundary for all service exceptions.
  console.error('FAIL ' + stage + (error instanceof AcceptanceError ? ' — ' + error.message : ''))
  process.exitCode = 1
}
