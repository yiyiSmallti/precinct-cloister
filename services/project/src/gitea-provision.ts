import type { Queryable } from '@precinct/cloister-access/db'

export { normalizeGiteaUsername, provisionGiteaAccount, type GiteaProvisionConfig, type ProvisionedGiteaUser } from '@precinct/cloister-access/gitea-admin'

/** Merges static web-members.json with dynamically provisioned WeCom->Gitea mappings. */
export async function loadEffectiveForgeMembers(q: Queryable, staticMembers: Record<string, string>): Promise<Record<string, string>> {
  const merged: Record<string, string> = { ...staticMembers }
  const seenMembers = new Set(Object.values(merged).map(m => m.toLowerCase()))
  const rows = (await q.query<{ forge_uid: string; org_user_id: string }>('SELECT forge_uid, org_user_id FROM forge_member_mappings')).rows
  for (const row of rows) {
    if (!Object.hasOwn(merged, row.forge_uid) && !seenMembers.has(row.org_user_id.toLowerCase())) {
      merged[row.forge_uid] = row.org_user_id
      seenMembers.add(row.org_user_id.toLowerCase())
    }
  }
  return merged
}
