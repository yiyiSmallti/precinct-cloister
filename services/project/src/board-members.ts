import { readFileSync } from 'node:fs'
import type { optionalInstance } from '../../gitea-mcp/instance.mjs'

type Members = Record<string, string>
const invalid = () => new Error('invalid CLOISTER_WEB_GITEA_MEMBERS')

export function loadBoardMembers(env: NodeJS.ProcessEnv, site: ReturnType<typeof optionalInstance>): Members {
  const file = env.CLOISTER_WEB_GITEA_MEMBERS_FILE
  const raw = file ? readFileSync(file, 'utf8') : env.CLOISTER_WEB_GITEA_MEMBERS
  let members: unknown
  try {
    members = raw === undefined ? site?.boardMembers : JSON.parse(raw)
  } catch {
    throw invalid()
  }
  if (!members || typeof members !== 'object' || Array.isArray(members)) throw invalid()

  const byUid = new Map(site?.gitea.humans.map(person => [String(person.id), person.member]))
  const byMember = new Map(site?.gitea.humans.map(person => [person.member.toLowerCase(), String(person.id)]))
  const seen = new Set<string>()
  for (const [uid, member] of Object.entries(members)) {
    if (!/^[1-9]\d*$/.test(uid) || !Number.isSafeInteger(Number(uid)) ||
        typeof member !== 'string' || !member.length || member.length > 128 ||
        member.trim() !== member || /[\x00-\x1f\x7f]/.test(member)) throw invalid()

    const canonical = member.toLowerCase()
    if (seen.has(canonical)) throw new Error('ambiguous CLOISTER_WEB_GITEA_MEMBERS')
    seen.add(canonical)
    if ((byUid.has(uid) && byUid.get(uid) !== member) ||
        (byMember.has(canonical) && byMember.get(canonical) !== uid)) {
      throw new Error('CLOISTER_WEB_GITEA_MEMBERS disagrees with configured Gitea humans')
    }
  }
  return members as Members
}
