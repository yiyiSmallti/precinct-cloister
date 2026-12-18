// Write permission on the organisation's repositories for members' Gitea accounts (API 1.16.0). Off unless the site
// says so (CLOISTER_GITEA_GRANT_PROJECT_WRITE=true): by default people give repository permissions in Gitea, as the
// site's policy for human writes has it (docs/instance-configuration.md). Turned on, each member of a project gets
// write permission on the repositories bound to it, for the account their devices push as, while they are a member
// of the organisation with at least one approved device; Cloister takes it back when that ends (they leave, their
// devices are all revoked, they leave the project, the repository is unbound, they bind another account).
// Only what Cloister added is taken back: an account a person had already given access keeps it (granted false).
import { audit } from './audit.ts'
import type { Forge } from './forge.ts'
import { addGiteaCollaborator, isGiteaCollaborator, removeGiteaCollaborator } from './gitea-admin.ts'

const key = (repo: string, login: string) => repo.toLowerCase() + '\n' + login.toLowerCase()

/** Brings Gitea's collaborators in line with project membership; run from the forge sweep. */
export async function syncRepoGrants(f: Forge) {
  const { db, cfg } = f
  if (!cfg.grantProjectWrite) return
  let want: { repo: string; gitea_login: string; org_user_id: string }[]
  try {
    want = (await db.query(`SELECT DISTINCT r.repo, m.gitea_login, m.org_user_id FROM project_repos r
      JOIN project_members pm ON pm.project_id = r.project_id
      JOIN users u ON u.org_user_id = pm.user_id
      JOIN forge_member_mappings m ON lower(m.org_user_id) = lower(pm.user_id)
      WHERE u.left_at IS NULL AND EXISTS (SELECT 1 FROM devices d WHERE d.org_user_id = u.org_user_id AND d.state = 'approved')`)).rows
  } catch (e) {
    // Without the project service there are no projects to grant for.
    if ((e as { code?: string }).code === '42P01') return
    throw e
  }
  const have = (await db.query('SELECT repo, gitea_login, org_user_id, granted FROM forge_repo_grants')).rows
  const wanted = new Map(want.map(w => [key(w.repo, w.gitea_login), w]))
  const held = new Set(have.map(h => key(h.repo, h.gitea_login)))
  for (const h of have) {
    if (wanted.has(key(h.repo, h.gitea_login))) continue
    try {
      if (h.granted) await removeGiteaCollaborator(cfg, h.repo, h.gitea_login)
      await db.query('DELETE FROM forge_repo_grants WHERE repo = $1 AND gitea_login = $2', [h.repo, h.gitea_login])
      if (h.granted) await audit(db, { origin: 'access', actor: 'access', action: 'forge.repo_revoke', resource: `user:${h.org_user_id}`, reason: `gitea:${h.gitea_login} write on ${h.repo}` })
    } catch (e) { f.log?.(e) }
  }
  for (const [k, w] of wanted) {
    if (held.has(k)) continue
    try {
      const already = await isGiteaCollaborator(cfg, w.repo, w.gitea_login)
      if (!already) await addGiteaCollaborator(cfg, w.repo, w.gitea_login)
      await db.query('INSERT INTO forge_repo_grants(repo, gitea_login, org_user_id, granted) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [w.repo, w.gitea_login, w.org_user_id, !already])
      await audit(db, { origin: 'access', actor: 'access', action: 'forge.repo_grant', resource: `user:${w.org_user_id}`,
        reason: already ? `gitea:${w.gitea_login} already has access to ${w.repo}; left to people` : `gitea:${w.gitea_login} write on ${w.repo}` })
    } catch (e) { f.log?.(e) }
  }
}
