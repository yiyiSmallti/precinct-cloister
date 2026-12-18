// CLOISTER_ORG_ADMINS: administrators by account. Without it the stored role alone decides.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { canManageDirectory, canReadAllCustomers, canReadAllProfiles, canReadAllSessions, canReadAudit, effectiveOrgRole, effectivePermissions,
  loadActorAuth, orgAdminAccounts } from '../src/roles.ts'

const before = process.env.CLOISTER_ORG_ADMINS
beforeEach(() => { delete process.env.CLOISTER_ORG_ADMINS })
afterEach(() => { if (before === undefined) delete process.env.CLOISTER_ORG_ADMINS; else process.env.CLOISTER_ORG_ADMINS = before })

test('without the setting the stored role and permissions decide', () => {
  for (const unset of [undefined, '', ' , ']) {
    if (unset !== undefined) process.env.CLOISTER_ORG_ADMINS = unset
    assert.deepEqual(orgAdminAccounts(), [])
    for (const role of ['member', 'dept_lead', 'org_admin', 'org_owner']) assert.equal(effectiveOrgRole('u', role), role)
    assert.equal(effectiveOrgRole('u', 'nonsense'), 'member')
    assert.deepEqual(effectivePermissions('u', ['directory.manage']), ['directory.manage'])
  }
})

test('a listed account is an administrator whatever its stored role; nobody else is', () => {
  process.env.CLOISTER_ORG_ADMINS = ' rc001 , second'
  const roles = (id: string) => ['member', 'dept_lead', 'org_admin', 'org_owner', null].map(r => effectiveOrgRole(id, r))
  for (const id of ['rc001', 'second']) assert.deepEqual(roles(id), ['org_admin', 'org_admin', 'org_admin', 'org_owner', 'org_admin'])
  // IDs match exactly: an account differing only in case is another account.
  for (const id of ['rc002', 'RC001', 'rc0011', '']) assert.deepEqual(roles(id), ['member', 'dept_lead', 'member', 'member', 'member'])
  assert.deepEqual(effectivePermissions('rc002', ['directory.manage', 'knowledge.review']), ['knowledge.review'])
  assert.deepEqual(effectivePermissions('rc001', ['directory.manage']), ['directory.manage'])
})

test('loadActorAuth, which sync and project ask, gives administrator reach to rc001 only', async () => {
  process.env.CLOISTER_ORG_ADMINS = 'rc001'
  const stored: Record<string, string> = { rc001: 'member', rc002: 'org_owner' }
  const db = { query: async (_sql: string, [id]: string[]) => ({ rows: [{ org_user_id: id, org_role: stored[id], department: '', managed_departments: [], permissions: ['directory.manage'], wecom_userid: null }] }) } as any
  const can = (a: any) => [canManageDirectory(a), canReadAllProfiles(a), canReadAllCustomers(a), canReadAllSessions(a), canReadAudit(a)]
  assert.deepEqual(can(await loadActorAuth(db, 'rc001')), [true, true, true, true, true])
  assert.deepEqual(can(await loadActorAuth(db, 'rc002')), [false, false, false, false, false])
})
