// gitea-admin.ts against a fake Gitea (no database needed): accounts keep their password for token minting, tokens
// are minted with basic auth as the member and replace the device's earlier one, and a refused password is told apart.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { deleteGiteaToken, FORGE_TOKEN_SCOPES, GiteaAuthError, GiteaNameTaken, mintGiteaToken, provisionGiteaAccount } from '../src/gitea-admin.ts'
import { fakeGitea, type FakeGitea } from './fake-gitea.ts'

let g: FakeGitea
before(async () => { g = await fakeGitea() })
after(async () => { await g.close() })
const cfg = () => ({ apiUrl: g.url, adminToken: g.adminToken, emailDomain: 'example.test' })

test('provisioning returns the password the account was created with, and a colliding name gets the suffixed one', async () => {
  const a = await provisionGiteaAccount(cfg(), { wecomUserId: 'lisi', name: '李四' })
  assert.equal(a.login, 'lisi')
  assert.equal(g.users.get('lisi')!.password, a.password)
  const b = await provisionGiteaAccount(cfg(), { wecomUserId: 'lisi', name: '李四' })
  assert.match(b.login, /^lisi_[0-9a-f]{6}$/)
  assert.notEqual(a.uid, b.uid)
  await assert.rejects(provisionGiteaAccount(cfg(), { wecomUserId: 'lisi', name: '李四', suffix: false }), GiteaNameTaken)
})

test('a device token is minted as the member with repository scopes, and minting again replaces it', async () => {
  const a = await provisionGiteaAccount(cfg(), { wecomUserId: 'wangwu', name: '王五' })
  const t1 = await mintGiteaToken(g.url, a.login, a.password, 'alcove-dev_1')
  const t2 = await mintGiteaToken(g.url, a.login, a.password, 'alcove-dev_1')
  const tokens = g.users.get(a.login)!.tokens
  assert.notEqual(t1, t2)
  assert.equal(tokens.size, 1)
  assert.equal(tokens.get('alcove-dev_1')!.sha1, t2)
  assert.deepEqual(tokens.get('alcove-dev_1')!.scopes, FORGE_TOKEN_SCOPES)
  await deleteGiteaToken(g.url, a.login, a.password, 'alcove-dev_1')
  await deleteGiteaToken(g.url, a.login, a.password, 'alcove-dev_1') // already gone is fine
  assert.equal(tokens.size, 0)
})

test('a wrong password is a GiteaAuthError', async () => {
  const a = await provisionGiteaAccount(cfg(), { wecomUserId: 'zhaoliu', name: '赵六' })
  await assert.rejects(mintGiteaToken(g.url, a.login, 'wrong', 'alcove-x'), GiteaAuthError)
  assert.ok(await mintGiteaToken(g.url, a.login, a.password, 'alcove-x'))
})

test('provisioning failures are errors, not accounts', async () => {
  g.failCreate = 500
  try { await assert.rejects(provisionGiteaAccount(cfg(), { wecomUserId: 'qianqi', name: '钱七' }), /creation failed \(500\)/) } finally { g.failCreate = undefined }
})
