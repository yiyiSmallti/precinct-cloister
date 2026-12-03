import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync, createHash, randomBytes, verify } from 'node:crypto'
import { mkdir, writeFile, readFile, rename, stat, unlink, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { connect, migrate } from '../../../../services/access/src/db.ts'
import { secret, sha256 } from '../../../../services/access/src/crypto.ts'
import { buildApp } from '../../../../services/project/src/app.ts'

const run = promisify(execFile)
const [, , root, python] = process.argv
const { createApp } = await import(join(root, 'app/services/cloister-mcp/server.mjs'))
const { openOAuthStore, now } = await import(join(root, 'app/services/gitea-mcp/oauth-store.mjs'))
const db = connect('postgres://receiver_acceptance@localhost/postgres?host=' + encodeURIComponent(process.env.PGHOST))
const members = ['approved', 'pending']
const session = members.map(() => secret('wbs'))
const archive = join(root, 'receivers/cloister-agent-clients.tar.gz')
const manifest = join(root, 'receivers/release.json')
const activation = join(root, 'update/activation.json')
const current = join(root, 'update/state/current.json')
const keyPath = join(root, 'update/secret/receiver-release-ed25519.pem')
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const orgKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' })
const digest = data => createHash('sha256').update(data).digest('hex')
const publish = async (status = 'healthy') => JSON.parse((await run(python,
  ['-B', join(import.meta.dirname, 'receiver-release.py'), root, status])).stdout)
const pending = { directory: join(root, 'unused') }
const images = { project: { ref: 'fixture/project', id: 'sha256:fixture' } }
const limit = 2 * 1024 * 1024
const old = Buffer.alloc(limit, 0xa1), next = Buffer.alloc(limit, 0xb2)
const oldSha = digest(old), nextSha = digest(next)
const identity = (n, phase = 'healthy') => ({ tag: 'v0.1.' + n, commit: String(n).repeat(40), release_id: n, phase })

async function replace(path, data) {
  const temp = path + '.pending'
  await writeFile(temp, data)
  await rename(temp, path)
}
const save = (path, value) => replace(path, JSON.stringify(value))
const accepted = (n, sha) => ({ current: { ...identity(n), images, files: { 'receivers/cloister-agent-clients.tar.gz': sha } } })
const projectBase = 'http://127.0.0.1:18085'
const receiverPath = '/v1/project/receivers/'
const boardCookie = ['cloister', 'board'].join('_')
function read(path, as = session[0]) {
  return fetch(projectBase + receiverPath + path, { headers: as ? { cookie: boardCookie + '=' + as } : {} })
}
async function expect(status, request) {
  const result = await request
  assert.equal(result.status, status)
  assert.equal(result.headers.get('cache-control'), 'private, no-store')
  await result.body?.cancel()
}
function checkSignature(envelope, n, sha) {
  assert.deepEqual(Object.keys(envelope).sort(), ['payload', 'signature'])
  const raw = Buffer.from(envelope.payload, 'base64')
  assert.ok(verify(null, raw, publicKey, Buffer.from(envelope.signature, 'base64')))
  const { phase: _phase, ...id } = identity(n)
  assert.deepEqual(JSON.parse(raw), { schema: 1, repo: 'yiyiSmallti/precinct-cloister', ...id, sha256: sha, size: limit })
}
function checkPackage(value, sha) {
  assert.deepEqual(Object.keys(value), ['data'])
  const data = Buffer.from(value.data, 'base64')
  assert.equal(data.length, limit)
  assert.equal(digest(data), sha)
}

const oauthDb = new DatabaseSync(':memory:')
const secretDir = join(root, 'oauth')
const oauthKey = randomBytes(32)
const app = buildApp(db, { tokenKeyPem: orgKey, orgId: 'fixture', webBoardUrl: projectBase, receiverArchive: archive })
let mcp
try {
  await migrate(db)
  await migrate(db, join(import.meta.dirname, '../../../../services/sync/migrations'))
  await migrate(db, join(import.meta.dirname, '../../../../services/project/migrations'))
  for (const [i, member] of members.entries()) {
    await db.query('INSERT INTO users(org_user_id, display_name) VALUES($1,$1)', [member])
    await db.query('INSERT INTO devices(device_id,org_user_id,name,platform,state) VALUES($1,$1,$1,$2,$3)',
      [member, 'macos', member])
    await db.query("INSERT INTO web_sessions(session_hash,org_user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [sha256(session[i]), member])
  }
  for (const directory of ['receivers', 'update/state', 'update/secret', 'oauth'])
    await mkdir(join(root, directory), { recursive: true, mode: 0o700 })
  await writeFile(join(secretDir, 'oauth-key'), oauthKey, { mode: 0o600 })
  await app.listen({ port: 18085, host: '127.0.0.1' })
  const mcpApp = createApp({ database: oauthDb, secretDir, projectUrl: projectBase })
  mcp = mcpApp.listen(0, '127.0.0.1')
  await new Promise((resolve, reject) => mcp.once('listening', resolve).once('error', reject))
  const mcpUrl = 'http://127.0.0.1:' + mcp.address().port + '/cloister-mcp'
  const grants = openOAuthStore(oauthDb, oauthKey, 'https://xjrckj.com:18081/cloister-mcp', { boardSessions: true })
  const newGrant = () => grants.createGrant('fixture', members[0], { session: session[0], until: now() + 600 }).access_token
  let token = newGrant()
  const rpc = (method, params, as = token) => fetch(mcpUrl, {
    method: 'POST', headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(as ? { authorization: 'Bearer ' + as } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  async function tool(name, args, fails = false) {
    const response = await rpc('tools/call', { name, arguments: args })
    assert.equal(response.status, 200)
    const message = await response.json()
    if (fails) {
      assert.ok(message.error || message.result?.isError)
      return
    }
    assert.equal(message.error, undefined)
    assert.equal(message.result.isError, undefined, JSON.stringify(message.result))
    return JSON.parse(message.result.content[0].text)
  }

  await replace(archive, old)
  await save(activation, accepted(1, oldSha))
  await save(current, identity(1))
  assert.equal(await publish(), false)
  await expect(503, read('release'))
  await expect(503, read('package/' + oldSha))
  await writeFile(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  await save(current, identity(1, 'deploy'))
  assert.equal(await publish(), false)
  await save(current, identity(2))
  assert.equal(await publish(), false)
  await save(current, { ...identity(1), commit: identity(2).commit })
  assert.equal(await publish(), false)
  await save(current, identity(1))
  await save(activation, { ...accepted(1, oldSha), pending })
  assert.equal(await publish(), false)
  await save(activation, accepted(1, nextSha))
  await assert.rejects(publish(), /receiver archive differs from verified activation/)
  await save(activation, accepted(1, oldSha))
  await assert.rejects(publish('unhealthy'), /running images differ/)
  const otherKey = generateKeyPairSync('x25519').privateKey.export({ format: 'pem', type: 'pkcs8' })
  await writeFile(keyPath, otherKey)
  await assert.rejects(publish(), /receiver release key must be Ed25519/)
  await writeFile(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }))
  assert.equal(await publish(), true)
  const first = await readFile(manifest)
  const firstInode = (await stat(manifest)).ino
  assert.equal((await stat(manifest)).mode & 0o777, 0o644)
  assert.equal(await publish(), false)
  assert.equal((await stat(manifest)).ino, firstInode)
  await unlink(manifest)
  assert.equal(await publish(), true)
  assert.deepEqual(await readFile(manifest), first)
  checkSignature(JSON.parse(first), 1, oldSha)
  console.log('PASS host receipts, missing key, archive mismatch, Ed25519 pin and idempotent backfill')

  const listed = await (await rpc('tools/list')).json()
  assert.ok(listed.result.tools.some(t => t.name === 'cloister_receiver_release'))
  assert.ok(listed.result.tools.some(t => t.name === 'cloister_receiver_package'))
  assert.equal((await rpc('tools/list', {}, null)).status, 401)
  await expect(401, read('release', null))
  await expect(401, read('package/' + oldSha, session[1]))
  await expect(400, read('package/' + oldSha.slice(1) + '%0A'))
  await expect(410, read('package/' + nextSha))
  checkSignature(await tool('cloister_receiver_release', {}), 1, oldSha)
  checkPackage(await tool('cloister_receiver_package', { sha256: oldSha }), oldSha)
  await tool('cloister_receiver_release', { url: projectBase }, true)
  await tool('cloister_receiver_package', { sha256: oldSha, path: archive }, true)
  await tool('cloister_receiver_package', { sha256: oldSha.slice(1) + '\n' }, true)
  console.log('PASS authenticated MCP tools, private no-store, fixed arguments and maximum package round trip')

  await save(activation, { ...accepted(1, oldSha), pending })
  await replace(archive, next)
  await expect(503, read('release'))
  await expect(503, read('package/' + oldSha))
  assert.equal(await publish(), false)
  assert.deepEqual(await readFile(manifest), first)
  await save(activation, accepted(2, nextSha))
  assert.equal(await publish(), false)
  await save(current, identity(2))
  async function checkDuringPublish() {
    const expectNew = async (path, check, unavailable) => {
      const response = await read(path)
      if (response.status === 200) check(await response.json())
      else {
        assert.ok(unavailable.includes(response.status))
        await response.body.cancel()
      }
    }
    for (let i = 0; i < 6; i++) await Promise.all([
      expectNew('release', m => checkSignature(m, 2, nextSha), [503]),
      expectNew('package/' + oldSha, () => assert.fail('served stale digest'), [410, 503]),
      expectNew('package/' + nextSha, p => checkPackage(p, nextSha), [410, 503])
    ])
  }
  const [, ...publishers] = await Promise.all([checkDuringPublish(), publish(), publish()])
  assert.deepEqual(publishers.sort(), [false, true])
  checkSignature(await tool('cloister_receiver_release', {}), 2, nextSha)
  checkPackage(await tool('cloister_receiver_package', { sha256: nextSha }), nextSha)
  await expect(410, read('package/' + oldSha))
  const last = await readFile(manifest)
  await replace(archive, Buffer.alloc(limit + 1))
  await expect(503, read('release'))
  await expect(503, read('package/' + nextSha))
  await assert.rejects(publish(), /invalid receiver archive size or file type/)
  assert.deepEqual(await readFile(manifest), last)
  await rename(archive, archive + '.other')
  await symlink(archive + '.other', archive)
  await expect(503, read('package/' + nextSha))
  await replace(archive, next)
  await replace(manifest, 'malformed')
  await expect(503, read('release'))
  assert.equal(await publish(), true)
  assert.deepEqual(await readFile(manifest), last)
  console.log('PASS archive switches, concurrent readers, stale digest, oversize and symlink refusal')

  await db.query("INSERT INTO policy_layers(level,target,version,rules,updated_by) VALUES ('edition','',1,$1,'fixture')",
    [{ projects: { enabled: false } }])
  await expect(403, read('release'))
  assert.equal((await rpc('tools/call', { name: 'cloister_receiver_package', arguments: { sha256: nextSha } })).status, 401)
  await db.query("DELETE FROM policy_layers WHERE level='edition'")
  token = newGrant()
  checkSignature(await tool('cloister_receiver_release', {}), 2, nextSha)
  await db.query("UPDATE web_sessions SET revoked_at=now() WHERE org_user_id='approved'")
  await expect(401, read('package/' + nextSha))
  assert.equal((await rpc('tools/list')).status, 401)
  assert.equal((await fetch(projectBase + '/board/agents', { redirect: 'manual' })).status, 302)
  console.log('PASS organization policy, immediate revocation and existing board sign-in')
} finally {
  if (mcp) await new Promise(resolve => mcp.close(resolve))
  oauthDb.close()
  await app.close()
  await db.end()
}
