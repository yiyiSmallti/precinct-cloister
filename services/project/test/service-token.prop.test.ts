// Property test for the project service's service-call check (app.ts buildApp / isService). Fix covered
// (docs/property-tests.md):
//   B131 buildApp crashed at start when no service token was configured (Buffer.from(undefined)); without one, no
//        request may count as a service's — in particular an empty bearer must not match an empty token.
// No database is needed: an internal route answers 401 before it touches the database when the caller is not a
// service, and anything else (the stand-in database fails every query) means the request was taken as a service's.
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import fc from 'fast-check'
import { buildApp } from '../src/app.ts'

const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
const db: any = { query: async () => { throw new Error('no database in this test') }, connect: async () => { throw new Error('no database in this test') } }
const token = fc.oneof(fc.constant(undefined), fc.constant(''), fc.stringMatching(/^[A-Za-z0-9._-]{1,24}$/))

test('a request is a service call exactly when it carries the configured, non-empty service token', async () => {
  await fc.assert(fc.asyncProperty(token, fc.array(fc.oneof(
    fc.constant(undefined), fc.constant(''), fc.constant('Bearer '), fc.constant('Bearer'), fc.stringMatching(/^[A-Za-z0-9._ -]{0,24}$/),
    fc.stringMatching(/^[A-Za-z0-9._-]{0,24}$/).map(s => 'Bearer ' + s)), { minLength: 1, maxLength: 4 }), async (serviceToken, auths) => {
    const app = buildApp(db, { tokenKeyPem: pem, orgId: 'org1', serviceToken } as any, {} as any)
    try {
      await app.ready()
      for (const a of [...auths, ...(serviceToken ? ['Bearer ' + serviceToken, 'bearer  ' + serviceToken] : [])]) {
        const r = await app.inject({ method: 'GET', url: '/internal/v1/project/views/board', headers: a === undefined ? {} : { authorization: a } })
        const bearer = (a ?? '').replace(/^Bearer\s+/i, '')
        const service = !!serviceToken && bearer === serviceToken
        assert.equal(r.statusCode !== 401, service, `token ${JSON.stringify(serviceToken)}, authorization ${JSON.stringify(a)}: ${r.statusCode}`)
      }
    } finally { await app.close() }
  }), { numRuns: 120 })
})
