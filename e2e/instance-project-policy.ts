// Run from the repository root with Node 24 and the workspace/PostgreSQL dependencies installed.
// Add --chrome for rendered board assertions and screenshots from the local Chrome fixture.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { loadConfig } from '../services/project/src/config.ts'
import { boardHeaders, expect, http, withProjectFixture } from './dispatch-approval-fixture.ts'

const projectRoot = resolve(import.meta.dirname, '..')
const alternate = { member: 'alternate-member', login: 'alternate-forge', id: 7401 }
const additional = { '7402': 'board-only' }
const correct = { [alternate.id]: alternate.member, ...additional }
const common = 'http://127.0.0.1:1'
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ format: 'pem', type: 'spki' }).toString()
const secret = () => randomBytes(32).toString('base64url')
const folder = mkdtempSync(join(realpathSync('/tmp'), 'instance-project-policy-'))
const browserCleanups: (() => unknown)[] = []
const name = 'cloister-agent-clients.tar.gz'
const archive = join(folder, name)
const writeJson = (filename: string, value: unknown) =>
  writeFileSync(join(folder, filename), JSON.stringify(value), { mode: 0o600 })

const site = {
  version: 1, projectUrl: common, accessUrl: common,
  boardMembers: correct,
  gitea: {
    webUrl: 'https://forge.fixture.test/git', apiUrl: common + '/git', humans: [alternate],
    reviewer: { login: 'fixture-reviewer', id: 7411 }, ci: { login: 'fixture-ci', id: 7412 },
    readerIds: [7402], botRepositories: []
  }
}
const profile = join(folder, 'instance.json')
const signedProfile = join(folder, 'signed-instance.json')
const trust = { repo: 'fixture/receiver-release', publicKey }
const env = {
  DATABASE_URL: 'unused', CLOISTER_SIGNING_PUBLIC_KEY: publicKey, CLOISTER_SERVICE_TOKEN: secret(),
  CLOISTER_SYNC_URL: common, CLOISTER_BOTHOST_URL: common, CLOISTER_ORCHESTRATOR_URL: common,
  CLOISTER_INSTANCE_FILE: profile, CLOISTER_WEB_LOGIN_PROVIDER: 'gitea',
  CLOISTER_WEB_GITEA_CLIENT_ID: secret(), CLOISTER_WEB_GITEA_CLIENT_SECRET: secret()
}
const mappingFile = join(folder, 'members.json')
const alias = { '7499': alternate.member, ...additional }

try {
  const board = process.argv.includes('--chrome')
    ? await (await import('./instance-receiver-browser.mjs')).receiverBoardBrowser(folder, browserCleanups)
    : undefined
  const origin = board?.origin ?? 'https://project-policy.fixture.test'
  writeJson('instance.json', { ...site, publicOrigin: origin })
  writeJson('signed-instance.json', { ...site, publicOrigin: origin, receiver: trust })

  const members = (override: NodeJS.ProcessEnv = {}) => loadConfig({ ...env, ...override }).forgeLogin?.members
  assert.deepEqual(members(), correct)
  assert.deepEqual(members({ CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(additional) }), additional)
  assert.throws(() => members({ CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(alias) }), /configured Gitea humans/)
  assert.throws(() => members({ CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify({ [alternate.id]: 'different-member' }) }),
    /configured Gitea humans/)
  assert.throws(() => members({ CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify({ ...correct, '7499': 'BOARD-ONLY' }) }),
    /ambiguous CLOISTER_WEB_GITEA_MEMBERS/)
  assert.throws(() => members({ CLOISTER_WEB_GITEA_MEMBERS: '{"9007199254740993":"board-only"}' }),
    /invalid CLOISTER_WEB_GITEA_MEMBERS/)
  assert.throws(() => members({ CLOISTER_WEB_GITEA_MEMBERS: '' }), /invalid CLOISTER_WEB_GITEA_MEMBERS/)
  writeJson('members.json', correct)
  assert.deepEqual(members({
    CLOISTER_WEB_GITEA_MEMBERS_FILE: mappingFile, CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(alias)
  }), correct)
  writeJson('members.json', alias)
  const invalidFile = {
    CLOISTER_WEB_GITEA_MEMBERS_FILE: mappingFile, CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(correct)
  }
  assert.throws(() => members(invalidFile), /configured Gitea humans/)
  const activation = spawnSync(process.execPath, ['services/project/src/activate-member-admission.ts'], {
    cwd: projectRoot, env: { ...env, ...invalidFile, CLOISTER_MEMBER_ADMISSION_ACTIVATION: 'verified-release' },
    encoding: 'utf8', timeout: 6000
  })
  assert.equal(activation.status, 1)
  assert.match(activation.stderr, /CLOISTER_WEB_GITEA_MEMBERS disagrees with configured Gitea humans/)
  const xjr = members({
    CLOISTER_INSTANCE_FILE: join(projectRoot, 'deploy/xjr-cloister/instance.json'),
    CLOISTER_WEB_GITEA_MEMBERS: '{"1":"rc001","13":"historical-board-only"}'
  })
  assert.deepEqual(xjr, { '1': 'rc001', '13': 'historical-board-only' })
  console.log('PASS Project startup and verified activation enforce final UID mapping after file/env precedence; extra xjr board members remain valid')

  mkdirSync(join(folder, 'client'))
  writeFileSync(join(folder, 'client', 'README.txt'), 'Disposable receiver archive for route acceptance\n')
  execFileSync('tar', ['-czf', archive, '-C', folder, 'client'], { stdio: 'ignore' })
  const bytes = readFileSync(archive)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const projectEnv = { CLOISTER_INSTANCE_FILE: profile, CLOISTER_RECEIVER_ARCHIVE: archive }

  await withProjectFixture(async fixture => {
    await fixture.enroll(alternate.member)
    const session = await fixture.boardSession(alternate.member)
    const headers = boardHeaders(session)
    const asMember = (path: string) => http(fixture.project, 'GET', path, { headers })
    await expect(http(fixture.project, 'GET', '/v1/health'), 200, 'ordinary-only receiver does not break startup')
    const me = await expect(asMember('/v1/project/web/me'), 200, 'member sees the board')
    assert.equal(me.json.receiver_download, true)
    assert.equal(me.json.receiver_agent_install, false)
    await expect(http(fixture.project, 'GET', '/v1/project/web/receiver'), 401, 'ordinary download requires a member session')
    const download = await expect(asMember('/v1/project/web/receiver'), 200, 'ordinary package metadata')
    assert.equal(download.json.sha256, digest)
    const picked = await fetch(fixture.project + download.json.url, { headers, redirect: 'manual' })
    assert.equal(picked.status, 200)
    assert.ok(Buffer.from(await picked.arrayBuffer()).equals(bytes))
    for (const path of ['installation', 'release', 'package/' + digest, 'download-link/' + digest, 'download'])
      await expect(asMember('/v1/project/receivers/' + path), 404, 'signed route unavailable without pinned receiver trust')
    await board?.verify(fixture, session, 'ordinary-only')
  }, { publicOrigin: origin, projectEnv })
  console.log('PASS ordinary-only Project starts and serves a member-bound digest-pinned archive with all signed release routes absent')

  await withProjectFixture(async fixture => {
    await fixture.enroll(alternate.member)
    const session = await fixture.boardSession(alternate.member)
    const headers = boardHeaders(session)
    const asMember = (path: string) => http(fixture.project, 'GET', path, { headers })
    const me = await expect(asMember('/v1/project/web/me'), 200, 'trust-only deployment has a working board')
    assert.equal(me.json.receiver_download, false)
    assert.equal(me.json.receiver_agent_install, false)
    await expect(asMember('/v1/project/web/receiver'), 404, 'ordinary route requires an archive')
    await expect(asMember('/v1/project/receivers/release'), 404, 'signed route also requires an archive')
  }, { publicOrigin: origin, projectEnv: { CLOISTER_INSTANCE_FILE: signedProfile } })
  console.log('PASS trust-only Project starts with download and release disabled until an archive is configured')

  await withProjectFixture(async fixture => {
    await fixture.enroll(alternate.member)
    const session = await fixture.boardSession(alternate.member)
    const headers = boardHeaders(session)
    const asMember = (path: string) => http(fixture.project, 'GET', '/v1/project/receivers/' + path, { headers })
    const me = await expect(http(fixture.project, 'GET', '/v1/project/web/me', { headers }), 200,
      'signed configuration advertises the Agent install channel')
    assert.equal(me.json.receiver_agent_install, true)
    assert.equal((await expect(asMember('installation'), 200, 'missing signed manifest hides the signed prompt')).json, null)
    await board?.verify(fixture, session, 'signed-unpublished')
    await expect(asMember('release'), 503, 'signed release is unavailable until a valid manifest exists')
    const payload = Buffer.from(JSON.stringify({
      schema: 1, repo: trust.repo, tag: 'v1.2.3', commit: 'a'.repeat(40), release_id: 17,
      sha256: digest, size: bytes.length
    }))
    const signature = sign(null, payload, keys.privateKey).toString('base64')
    const envelope = { payload: payload.toString('base64'), signature }
    writeJson('release.json', { ...envelope, signature: Buffer.alloc(64).toString('base64') })
    assert.equal((await expect(asMember('installation'), 200, 'invalid signature hides signed prompt')).json, null)
    writeJson('release.json', envelope)
    const installed = await expect(asMember('installation'), 200, 'valid signed installation metadata')
    assert.deepEqual(installed.json, { sha256: digest, size: bytes.length, filename: name })
    assert.deepEqual((await expect(asMember('release'), 200, 'valid signed release')).json, envelope)
    const signed = await expect(asMember('package/' + digest), 200, 'valid signed archive')
    assert.ok(Buffer.from(signed.json.data, 'base64').equals(bytes))
    const link = await expect(asMember('download-link/' + digest), 200, 'member can obtain a signed download ticket')
    assert.equal(link.json.url, origin + '/v1/project/receivers/download')
    const response = await fetch(fixture.project + '/v1/project/receivers/download', {
      headers: { Authorization: 'Bearer ' + link.json.download_token }, redirect: 'manual'
    })
    assert.equal(response.status, 200)
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes))
    await board?.verify(fixture, session, 'signed-published', digest)
  }, { publicOrigin: origin, projectEnv: { ...projectEnv, CLOISTER_INSTANCE_FILE: signedProfile } })
  console.log('PASS signed install becomes available only after the pinned manifest and archive verify; digest and member-bound ticket resolve the same bytes')
  await board?.writeEvidence()
} finally {
  try {
    for (const close of browserCleanups.reverse()) await close()
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}
