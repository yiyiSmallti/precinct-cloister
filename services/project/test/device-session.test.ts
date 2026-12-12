import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { TokenSigner, sha256 } from '@precinct/cloister-access/crypto'
import { buildApp } from '../src/app.ts'

test('only an approved native device can create a board cookie', async () => {
  const keys = generateKeyPairSync('ed25519')
  const signer = new TokenSigner(keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
  const now = Math.floor(Date.now() / 1000)
  const token = signer.sign({ iss: 'cloister', org_id: 'org', sub: 'member', device_id: 'pc',
    iat: now, exp: now + 60, jti: 'test', policy_version: 1 })
  let state = 'approved', issued: string[] = []
  const db = { connect: async () => ({
    release() {},
    async query(sql: string, params: string[]) {
      if (sql.includes('SELECT d.state')) return { rows: [{ state }] }
      if (sql.includes('INSERT INTO web_sessions')) issued = params
      return { rows: [], rowCount: 1 }
    }
  }) }
  const app = buildApp(db as any, { orgId: 'org', webBoardUrl: 'https://board.test',
    tokenKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() } as any, {} as any)
  try {
    const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/project/web/device-session', headers })
    const auth = { authorization: 'Bearer ' + token }
    const response = await post(auth)
    assert.equal(response.statusCode, 204, response.body)
    const cookie = response.cookies.find(c => c.name === 'cloister_board')!
    assert.ok(cookie.httpOnly && cookie.secure)
    assert.equal(issued[0], sha256(cookie.value))
    assert.equal(issued[1], 'member')
    assert.equal(issued[3], 'pc')
    assert.equal((await post({ cookie: 'cloister_board=' + cookie.value })).statusCode, 401)
    state = 'pending'
    assert.equal((await post(auth)).statusCode, 403)
    state = 'revoked'
    assert.equal((await post(auth)).statusCode, 401)
  } finally { await app.close() }
})
