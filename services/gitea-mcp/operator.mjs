// Run through the host operator's authenticated SSH session. Numeric IDs come from Gitea.
import { run } from './store.mjs';
const [command, a, b] = process.argv.slice(2);
const positive = x => /^[1-9][0-9]{0,12}$/.test(x || '');
if (command === 'reserve' && /^[a-z0-9][a-z0-9-]{0,35}$/.test(a) && positive(b)) {
  run('INSERT INTO reservation VALUES (?,?)', a, Number(b));
} else if (command === 'delegate' && positive(a) && positive(b)) {
  run('INSERT OR IGNORE INTO delegate VALUES (?,?)', Number(a), Number(b));
} else if (command === 'personal' && positive(a) && positive(b)) {
  run('INSERT OR IGNORE INTO personal VALUES (?,?)', Number(a), Number(b));
} else if (command === 'revoke' && positive(a) && positive(b)) {
  run('DELETE FROM delegate WHERE org=? AND actor=?', Number(a), Number(b));
} else {
  throw Error('Expected reserve ORG ACTOR_ID | delegate/revoke ORG_ID ACTOR_ID | personal REPO_ID OWNER_ID');
}
