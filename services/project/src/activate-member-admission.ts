// The xjr updater invokes this inside the verified Project container, as the
// same unprivileged user that runs the service, after recording a healthy release.
import { readFileSync } from 'node:fs'
import { connect } from '@precinct/cloister-access/db'
import { ensureMemberAdmissionBaseline } from '@precinct/cloister-access/member-admission'

if (process.env.CLOISTER_WEB_LOGIN_PROVIDER !== 'gitea' || process.env.CLOISTER_MEMBER_ADMISSION_ACTIVATION !== 'verified-release')
  throw new Error('verified Gitea deployment required')
const file = process.env.CLOISTER_WEB_GITEA_MEMBERS_FILE
const members = JSON.parse(file ? readFileSync(file,'utf8') : process.env.CLOISTER_WEB_GITEA_MEMBERS || '')
if (!members || typeof members !== 'object' || Array.isArray(members)) throw new Error('invalid Gitea member mapping')
const database = new URL('postgresql://cloister_project@postgres:5432/cloister')
database.password = readFileSync('/run/cloister/db-password','utf8').trim()
const db = connect(database.href)
try {
  await ensureMemberAdmissionBaseline(db, members)
} finally {
  await db.end()
}
