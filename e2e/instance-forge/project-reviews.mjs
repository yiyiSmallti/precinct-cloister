import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { giteaConfigFromEnv, GiteaClient } from '../../services/project/src/gitea-client.ts';
import { reconcile } from '../../services/project/src/gitea-sync.ts';

export async function checkProjectReviews({ fixture, projectId, member, instanceFile, forge, owner, reader, reviewer, repo, pr }) {
  const site = JSON.parse(await readFile(instanceFile, 'utf8'));
  const reviewerMember = 'board-reviewer';
  const profile = join(fixture.folder, 'project-review.json');
  const env = {
    GITEA_URL: forge.apiUrl, GITEA_BOT: reader.login, GITEA_READONLY_PAT: reader.token,
    GITEA_TOKEN_KEY: randomBytes(32).toString('base64'), CLOISTER_PROJECT_PUBLIC_URL: site.publicOrigin,
    CLOISTER_BIZ_PUBLIC_KEY: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }),
    GITEA_USER_MAP: JSON.stringify({ [reviewerMember]: reviewer.login })
  };
  const client = config => new GiteaClient(fixture.db, giteaConfigFromEnv(config));
  const identity = { login: reviewer.login, id: reviewer.id, member: reviewerMember };
  assert.ok([2, 3, 4, 13, 20, 24].includes(reviewer.id), 'fixture reviewer must exercise a historical machine UID');
  await fixture.enroll(reviewerMember);
  await fixture.db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'member')", [projectId, reviewerMember]);
  const issue = randomUUID();
  await fixture.db.query(`INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,repo,state,ticket_id)
    VALUES ($1,$2,$3,$3,'review identity','','code',true,$4,'review',$1)`, [issue, projectId, member, repo.full_name]);
  await fixture.db.query(`INSERT INTO gitea_pulls(issue_id,generation,ticket_id,project_id,repo,branch,pr,opened_by_human,base)
    VALUES ($1,1,$1,$2,$3,$4,$5,true,$6)`, [issue, projectId, repo.full_name, pr.head.ref, pr.number, pr.base.ref]);
  const review = await forge.api(reviewer.token, '/repos/' + repo.full_name + '/pulls/' + pr.number + '/reviews', {
    method: 'POST', status: 200, body: { event: 'REQUEST_CHANGES', body: 'Please revise.', commit_id: pr.head.sha }
  });
  assert.equal(review.user.id, reviewer.id);
  async function decisions(config, types = ['approved', 'rejected']) {
    const events = [];
    await config.verifyIdentity();
    await reconcile(config, async (_db, event) => {
      if (types.includes(event.type)) events.push([event.type, event.actor]);
    });
    return events;
  }
  async function instanceClient(person, overrides = {}, policy = {}) {
    const humans = [...site.gitea.humans, ...(person ? [person] : [])];
    await writeFile(profile, JSON.stringify({ ...site,
      boardMembers: Object.fromEntries(humans.map(h => [h.id, h.member])),
      gitea: { ...site.gitea, humans, ...policy, projectReader: { id: reader.id, login: reader.login } }
    }));
    return client({ ...env, CLOISTER_INSTANCE_FILE: profile, ...overrides });
  }
  const legacy = client(env);
  assert.deepEqual(await decisions(legacy), [], 'legacy deployments still exclude historical machine reviews');
  await assert.rejects(client({ ...env, GITEA_BOT_UID: String(reader.id + 1) }).verifyIdentity());
  console.log('PASS environment-only Project reader identity and legacy review exclusions');
  assert.deepEqual(await decisions(await instanceClient(undefined)), [], 'legacy aliases cannot grant instance review authority');
  assert.deepEqual(await decisions(await instanceClient({ ...identity, id: 9001 })), [], 'matching login with a different UID');
  assert.deepEqual(await decisions(await instanceClient({ ...identity, login: 'renamed-reviewer' })), [], 'matching UID with a different login');
  const pinned = await instanceClient(identity);
  assert.throws(() => client({ ...env, CLOISTER_INSTANCE_FILE: profile, GITEA_BOT_UID: String(reader.id + 1) }));
  await fixture.db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [projectId, reviewerMember]);
  assert.deepEqual(await decisions(pinned), [], 'configured human outside this project');
  await fixture.db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'member')", [projectId, reviewerMember]);
  assert.deepEqual(await decisions(pinned), [['rejected', reviewerMember]], 'configured human at historical machine UID');
  // Gitea marks approvals as official only under the target branch's review protection.
  await forge.api(owner.token, '/repos/' + repo.full_name + '/branch_protections', {
    method: 'POST', status: 201, body: { rule_name: pr.base.ref, required_approvals: 1,
      enable_approvals_whitelist: true, approvals_whitelist_username: [reviewer.login] }
  });
  const approval = await forge.api(reviewer.token, '/repos/' + repo.full_name + '/pulls/' + pr.number + '/reviews', {
    method: 'POST', status: 200, body: { event: 'APPROVED', body: 'Reviewed.', commit_id: pr.head.sha }
  });
  assert.equal(approval.state, 'APPROVED');
  assert.equal(approval.official, true);
  assert.deepEqual(await decisions(pinned), [['approved', reviewerMember]], 'official approval on the same PR head');
  const mappingFile = join(fixture.folder, 'web-members.json');
  const boardEnv = { CLOISTER_WEB_GITEA_MEMBERS_FILE: mappingFile };
  const writeMapping = (id, memberId) => writeFile(mappingFile, JSON.stringify({ [id]: memberId }));
  const comments = '/repos/' + repo.full_name + '/issues/' + pr.number + '/comments';
  const addComment = () => forge.api(reviewer.token, comments, { method: 'POST', status: 201, body: { body: 'Board member comment' } });
  await addComment();
  await forge.api(reviewer.token, '/repos/' + repo.full_name + '/pulls/' + pr.number + '/reviews', {
    method: 'POST', status: 200, body: { event: 'REQUEST_CHANGES', body: 'Board member review', commit_id: pr.head.sha }
  });
  const fromBoard = config => decisions(config, ['comment', 'rejected']);
  await writeMapping(9001, reviewerMember);
  assert.deepEqual(await fromBoard(await instanceClient(undefined, boardEnv)), [], 'board login alone cannot identify a reviewer');
  await writeMapping(reviewer.id, reviewerMember);
  assert.deepEqual(await fromBoard(await instanceClient(undefined, { ...boardEnv, GITEA_USER_MAP: '{}' })), [],
    'board UID alone cannot identify a reviewer');
  assert.deepEqual(await fromBoard(await instanceClient(undefined, boardEnv, { readerIds: [reader.id, reviewer.id] })), [],
    'board mapping does not turn an instance service UID into a reviewer');
  assert.deepEqual(await fromBoard(await instanceClient(undefined, boardEnv)), [['comment', reviewerMember], ['rejected', reviewerMember]],
    'board-only project member retains native Gitea comments and reviews');
  await fixture.enroll(reviewer.login);
  await fixture.db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'member')", [projectId, reviewer.login]);
  await writeMapping(reviewer.id, reviewer.login);
  await addComment();
  assert.deepEqual(await fromBoard(await instanceClient(undefined, { ...boardEnv, GITEA_USER_MAP: '{}' })), [['comment', reviewer.login]],
    'board-only member with the same login needs no user alias');
  console.log('PASS board-only Project attribution via UID file with aliased and same-name logins; service UID refused');
  console.log('PASS Project synchronized REQUEST_CHANGES and official APPROVED from UID ' + reviewer.id + ' as ' + reviewerMember);
}
