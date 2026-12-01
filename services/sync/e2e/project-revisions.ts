import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, migrate, tx } from '@precinct/cloister-access/db'
import { EventHub } from '@precinct/cloister-access/events'
import { BlobStore } from '../src/blobs.ts'
import { buildApp } from '../src/app.ts'

const adminUrl = new URL(process.env.DATABASE_URL!)
const database = 'sync_revision_' + randomBytes(6).toString('hex')
const dir = await mkdtemp(join(tmpdir(), 'cloister-revision-'))
const admin = connect(adminUrl.href)
const serviceToken = randomBytes(32).toString('hex')
const project = '7e6c1733-5c48-4682-8e77-24dc76d51001'
const other = '7e6c1733-5c48-4682-8e77-24dc76d51002'
const prefix = (id = project) => '/internal/v1/sync/projects/' + id + '/workspaces/' + id + '/proposals'
const root = '/v1/sync/workspaces/' + project
const checks: string[] = []
try {
  await admin.query('CREATE DATABASE ' + database)
  adminUrl.pathname = '/' + database
  const db = connect(adminUrl.href)
  try {
    await migrate(db)
    await migrate(db, fileURLToPath(new URL('../migrations', import.meta.url)))
    await migrate(db, fileURLToPath(new URL('../../orchestrator/migrations', import.meta.url)))
    const blobs = new BlobStore(dir)
    await blobs.init()
    const app = buildApp({
      cfg: { host: '127.0.0.1', port: 0, databaseUrl: adminUrl.href, orgId: 'org_e2e',
        tokenKeyPem: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        blobDir: dir, blobMaxBytes: 256 << 20, leaseTtlS: 1800, serviceToken },
      db, blobs, events: new EventHub(db, adminUrl.href)
    })
    const origin = await app.listen({ port: 0, host: '127.0.0.1' })
    try {
      async function call(method: string, path: string, expected: number, body?: unknown, namespace = project, auth = true) {
        const headers: Record<string, string> = { 'x-cloister-on-behalf-of': 'project:' + namespace }
        if (auth) headers.authorization = 'Bearer ' + serviceToken
        if (body !== undefined) headers['content-type'] = Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json'
        const result = await fetch(origin + path, { method, headers, body: Buffer.isBuffer(body) ? body : JSON.stringify(body) })
        const contents = await result.text()
        assert.equal(result.status, expected, method + ' ' + path + ': ' + contents)
        return result.headers.get('content-type')?.includes('application/json') ? JSON.parse(contents) : contents
      }
      async function blob(data: string, path = 'draft.txt', namespace = project) {
        const bytes = Buffer.from(data)
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        await call('PUT', '/v1/sync/blobs/' + sha256, 200, bytes, namespace)
        return { path, sha256, size: bytes.length, mode: 420 }
      }
      async function task(id: string, parent: number, projectId = project) {
        const assignment = 'asg_' + id
        const issue = 'issue_' + id
        const spec = { ticket_id: 'ticket_' + id, profile: 'worker', executor: { kind: 'cloud' }, project: { project_id: projectId, issue_id: issue, assignment_id: assignment, generation: 1, kind: 'file' } }
        await db.query(`INSERT INTO tasks(task_id,org_user_id,workspace_id,spec,state,session_id,base_revision,run)
          VALUES($1,'member',$2,$3,'running',$1,$4,1)`, [id, projectId, spec, parent])
        return { issue_id: issue, task_id: id, assignment_id: assignment, run: 1, round: 1, parent }
      }
      function promote(proposal: any, projectID = project) {
        const args = [projectID, projectID, proposal.issue_id, proposal.task_id, proposal.assignment_id, proposal.run, proposal.round, proposal.proposal_id]
        return tx(db, async c => (await c.query('SELECT * FROM sync_promote_project_revision($1,$2,$3,$4,$5,$6,$7,$8)', args)).rows[0])
      }
      for (const id of [project, other]) await call('PUT', '/v1/sync/workspaces/' + id, 201, { name: id, data_class: 'internal' }, id)
      const jobA = await task('task_a', 0)
      const jobB = await task('task_b', 0)
      const a = await blob('draft from A\n')
      const b = await blob('draft from B\n')
      await call('POST', prefix(), 401, { ...jobA, entries: [a] }, project, false)
      await call('POST', prefix(other), 404, { ...jobA, entries: [a] }, other)
      await call('POST', prefix(), 400, { ...jobA, entries: [{ ...a, path: 'nested/../escape' }] })
      const pA = await call('POST', prefix(), 201, { ...jobA, entries: [a] })
      const pB = await call('POST', prefix(), 201, { ...jobB, entries: [b] })
      const repeat = await call('POST', prefix(), 201, { ...jobA, entries: [b] })
      assert.equal(repeat.proposal_id, pA.proposal_id)
      await call('GET', root + '/revisions/latest', 404)
      const selector = new URLSearchParams(Object.entries(jobA).map(([k, v]) => [k, String(v)]))
      const diff = prefix() + '/' + pA.proposal_id + '/diff?'
      const difference = await call('GET', diff + selector, 200)
      assert.ok(JSON.stringify(difference).includes('draft from A'))
      selector.set('assignment_id', jobB.assignment_id)
      await call('GET', diff + selector, 404)
      selector.set('assignment_id', jobA.assignment_id)
      selector.set('path', '../draft.txt')
      selector.set('side', 'after')
      await call('GET', prefix() + '/' + pA.proposal_id + '/file?' + selector, 404)
      selector.set('path', 'draft.txt')
      assert.equal(await call('GET', prefix() + '/' + pA.proposal_id + '/file?' + selector, 200), 'draft from A\n')
      checks.push('pending versions stay separate from the formal head and scoped diff reads enforce the exact identity')

      assert.equal((await promote(pA, other)).status, 'not_found')
      const rollback = new Error('abort approval after promotion')
      await assert.rejects(tx(db, async c => {
        const attempted = (await c.query('SELECT * FROM sync_promote_project_revision($1,$1,$2,$3,$4,$5,$6,$7)',
          [project, pA.issue_id, pA.task_id, pA.assignment_id, pA.run, pA.round, pA.proposal_id])).rows[0]
        assert.equal(attempted.status, 'promoted')
        throw rollback
      }), rollback)
      await call('GET', root + '/revisions/latest', 404)
      const [approvalA, approvalB] = await Promise.all([promote(pA), promote(pB)])
      assert.deepEqual([approvalA.status, approvalB.status].sort(), ['conflict', 'promoted'])
      const winner = approvalA.status === 'promoted' ? pA : pB
      assert.equal((await promote(winner)).revision, 1)
      assert.equal((await call('GET', root + '/revisions/latest', 200)).revision, 1)
      checks.push('promotion rolls back with the caller transaction, concurrent promotions use the parent CAS, and replay returns the original revision')

      const jobC = await task('task_c', 1)
      const archive = await call('POST', prefix(), 201, { ...jobC, round: 0, entries: [a] })
      await db.query("UPDATE tasks SET state='finished' WHERE task_id=$1", [jobC.task_id])
      const pC = await call('POST', prefix(), 201, { ...jobC, entries: [b] })
      assert.equal(pC.parent, archive.parent)
      const pC2 = await call('POST', prefix(), 201, { ...jobC, round: 2 })
      assert.equal((await promote(pC)).status, 'stale')
      await db.query('UPDATE tasks SET run=2 WHERE task_id=$1', [jobC.task_id])
      assert.equal((await promote(pC2)).status, 'stale')
      await db.query('SELECT sync_discard_project_proposals($1,$1,$2)', [project, jobC.issue_id])
      await call('POST', prefix(), 409, { ...jobC, run: 2, round: 3, entries: [b] })
      assert.equal((await call('GET', root + '/revisions/latest', 200)).revision, 1)
      checks.push('a finished worker uses its immutable archive and earlier rounds and runs cannot publish')
    } finally {
      await app.close()
    }
  } finally {
    await db.end()
  }
} finally {
  await admin.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)').finally(() => admin.end())
  await rm(dir, { recursive: true, force: true })
}
const output = JSON.stringify({ status: 'passed', checks }, null, 2) + '\n'
if (process.env.CLOISTER_E2E_REPORT) await writeFile(process.env.CLOISTER_E2E_REPORT, output)
process.stdout.write(output)
