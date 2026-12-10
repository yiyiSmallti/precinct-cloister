#!/usr/bin/env node
// End-to-end verification of listing and revoking bound Agents on Cloister:
// - GET /v1/project/web/agents returns the signed-in member's dispatch receivers and devices (and no one else's)
// - Receiver metadata (x-cloister-receiver-label / x-cloister-receiver-kind) and online status are recorded on inbox poll
// - DELETE /v1/project/web/agents/receivers/:id enforces X-Cloister-Web, isolates owners, soft-revokes and blocks further polls
// Writes report/bound-agents.md.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import pg from 'pg'
import { call, reportDir, resetClock, startCloud, step, writeReport } from './cloud-env.ts'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

const members = [
  { userid: 'alice', name: '爱丽丝', department: [2] },
  { userid: 'bob', name: '鲍勃', department: [3] }
]

const env = await startCloud('bound-agents', {
  bothost: true,
  project: true,
  sandbox: false,
  fakeOrch: true,
  members
})

const db = new pg.Client({ connectionString: env.databaseUrl })
await db.connect()
const board = env.project!

async function makeWebSession(orgUserId: string) {
  const token = 'wbs_' + randomBytes(24).toString('hex')
  await db.query(
    `INSERT INTO web_sessions(session_hash, org_user_id, expires_at, member_approval_id, web_auth_method)
     VALUES ($1, $2, now() + interval '1 hour', NULL, 'wecom')`,
    [sha256(token), orgUserId]
  )
  return `cloister_board=${token}`
}

try {
  resetClock()
  const alice = await env.enroll('alice', 'Alice MacBook')
  const bob = await env.enroll('bob', 'Bob Linux')
  const aliceCookie = await makeWebSession('alice')
  const bobCookie = await makeWebSession('bob')

  // 1. Anonymous caller is refused
  const anon = await call('GET', `${board}/v1/project/web/agents`)
  step('未登录请求 /v1/project/web/agents 返回 401', anon.status === 401, anon.status)

  // 2. Register dispatch receivers for alice and bob with label/kind headers
  const aliceRecv = randomUUID()
  const aliceProof = randomBytes(32).toString('base64url')
  const bobRecv = randomUUID()
  const bobProof = randomBytes(32).toString('base64url')

  const pollAlice = await fetch(`${board}/v1/project/dispatch/inbox?receiver=${aliceRecv}&label=${encodeURIComponent('Codex 主力收件端')}&kind=codex`, {
    headers: {
      authorization: `Bearer ${alice.token}`,
      'x-cloister-receiver-proof': aliceProof
    }
  })
  assert.equal(pollAlice.status, 200)

  const pollBob = await fetch(`${board}/v1/project/dispatch/inbox?receiver=${bobRecv}`, {
    headers: {
      authorization: `Bearer ${bob.token}`,
      'x-cloister-receiver-proof': bobProof,
      'x-cloister-receiver-label': encodeURIComponent('Claude Code 收件端'),
      'x-cloister-receiver-kind': 'claude'
    }
  })
  assert.equal(pollBob.status, 200)

  // 3. Alice sees only her own receiver and device
  const aliceAgents = await fetch(`${board}/v1/project/web/agents`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  step('成员查询 /v1/project/web/agents 返回自己的收件端（含名称、类型、在线状态）和已接入设备，不含他人数据',
    aliceAgents.receivers?.length === 1 &&
    aliceAgents.receivers[0].id === aliceRecv &&
    aliceAgents.receivers[0].label === 'Codex 主力收件端' &&
    aliceAgents.receivers[0].kind === 'codex' &&
    aliceAgents.receivers[0].binding_type === 'proof' &&
    aliceAgents.receivers[0].online === true &&
    aliceAgents.devices?.length === 1 &&
    aliceAgents.devices[0].name === 'Alice MacBook' &&
    aliceAgents.devices[0].state === 'approved',
    aliceAgents)

  // 4. Revoke receiver: CSRF check, cross-member isolation, and post-revoke enforcement
  const csrfReject = await fetch(`${board}/v1/project/web/agents/receivers/${aliceRecv}`, {
    method: 'DELETE',
    headers: { cookie: aliceCookie }
  })
  const crossMember = await fetch(`${board}/v1/project/web/agents/receivers/${bobRecv}`, {
    method: 'DELETE',
    headers: { cookie: aliceCookie, 'x-cloister-web': '1' }
  })
  const revokeOk = await fetch(`${board}/v1/project/web/agents/receivers/${aliceRecv}`, {
    method: 'DELETE',
    headers: { cookie: aliceCookie, 'x-cloister-web': '1' }
  })
  const afterRevoke = await fetch(`${board}/v1/project/web/agents`, { headers: { cookie: aliceCookie } }).then(r => r.json() as any)
  const pollRevoked = await fetch(`${board}/v1/project/dispatch/inbox?receiver=${aliceRecv}`, {
    headers: {
      authorization: `Bearer ${alice.token}`,
      'x-cloister-receiver-proof': aliceProof
    }
  })
  step('移除收件端校验 CSRF、隔离他人收件端、从列表移除并立即拒绝该收件端后续轮询',
    csrfReject.status === 403 &&
    crossMember.status === 404 &&
    revokeOk.status === 204 &&
    afterRevoke.receivers?.length === 0 &&
    pollRevoked.status === 404,
    { csrf: csrfReject.status, cross: crossMember.status, revoke: revokeOk.status, remaining: afterRevoke.receivers, pollAfter: pollRevoked.status })

  mkdirSync(reportDir, { recursive: true })
  writeReport('bound-agents', 'Bound Agents Listing & Revocation E2E Report')
} finally {
  await db.end().catch(() => {})
  await env.stop()
}
