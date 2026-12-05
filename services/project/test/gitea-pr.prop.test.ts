// Property tests for how the project service recognises a delivery's PR on Gitea and which CI it waits for
// (gitea-sync.ts ours, gitea-client.ts ciContexts). Fixes covered (docs/property-tests.md):
//   B124 a PR a member opened was still taken for the delivery after its target branch was changed: a human row must
//        match the base branch recorded when the PR was discovered, on every sync
//   B134 the required CI of a PR came from main's branch protection whatever branch the PR targets
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { marker, ours } from '../src/gitea-sync.ts'
import { ciContexts } from '../src/gitea-client.ts'

const branch = fc.constantFrom('main', 'master', 'develop', 'release/1.0', 'issue-7-g2', 'issue-7-g3')
const repoId = fc.constantFrom(1, 2, '1')
const row = fc.record({
  issue_id: fc.constantFrom('i1', 'i2'), generation: fc.integer({ min: 1, max: 3 }), ticket_id: fc.constantFrom('t1', 't2'),
  branch, base: branch, upstream_id: repoId, opened_by_human: fc.boolean()
})
const pr = (r: any) => fc.record({
  head: fc.record({ ref: fc.oneof(fc.constant(r.branch), branch), repo: fc.record({ id: fc.oneof(fc.constant(r.upstream_id), repoId) }) }),
  base: fc.record({ ref: fc.oneof(fc.constant(r.base), branch), repo: fc.record({ id: fc.oneof(fc.constant(r.upstream_id), repoId) }) }),
  user: fc.record({ login: fc.constantFrom('cloister-bot', 'CLOISTER-BOT', 'zhangsan') }),
  body: fc.oneof(fc.constant(marker(r)), fc.constant('fixes #7'), fc.constant('x ' + marker({ ...r, generation: r.generation + 1 })))
})
const client = { config: { bot: 'Cloister-Bot' } } as any

test('a PR is the delivery only on the recorded branch pair; a human PR keeps the base it was discovered with', () => {
  fc.assert(fc.property(row.chain(r => fc.tuple(fc.constant(r), pr(r))), ([r, p]) => {
    const sameRepo = String(p.base.repo.id) === String(r.upstream_id) && String(p.head.repo.id) === String(r.upstream_id)
    const want = r.opened_by_human
      ? p.head.ref === r.branch && p.base.ref === r.base && sameRepo
      : p.head.ref === r.branch && p.base.ref === 'main' && sameRepo && p.user.login.toLowerCase() === 'cloister-bot' && p.body.includes(marker(r))
    assert.equal(ours(p, r, client), want)
  }), { numRuns: 2000 })
})

test('the required CI is the protection of the branch the PR targets', async () => {
  const protection = fc.record({
    protected: fc.boolean(), enable_status_check: fc.boolean(),
    status_check_contexts: fc.oneof(fc.constant(undefined), fc.array(fc.oneof(fc.constantFrom('ci/build', 'ci/test', 'lint', ' ', ''), fc.constant(7)), { maxLength: 4 }))
  })
  await fc.assert(fc.asyncProperty(fc.dictionary(branch, protection, { minKeys: 1 }), branch, async (branches, base) => {
    fc.pre(base in branches)
    const asked: string[] = []
    const fake = { request: async (path: string) => { asked.push(path); const b = decodeURIComponent(path.replace('/repos/o/r/branches/', '')); return { name: b, ...branches[b] } } } as any
    const got = await ciContexts(fake, 'o/r', base)
    const b = branches[base]
    const want = b.protected && b.enable_status_check && Array.isArray(b.status_check_contexts)
      ? b.status_check_contexts.filter((s: unknown) => typeof s === 'string' && s.trim()) : []
    assert.deepEqual(got, want, `base ${base}`)
    assert.deepEqual(asked, ['/repos/o/r/branches/' + encodeURIComponent(base)])
  }), { numRuns: 500 })
})
