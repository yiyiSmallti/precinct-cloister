import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { withProjectFixture } from '../dispatch-approval-fixture.ts';
import { createApp } from '../../services/cloister-mcp/server.mjs';
import { checkProjectReviews } from './project-reviews.mjs';
import { chrome, signInToGitea } from './browser.mjs';
import { callTool, challenge, check, isolatedEnv, json, listen, mcpClient, secret, until } from './runtime.mjs';

const profile = 'instance-acceptance';
const branch = 'tea-work';
const prTitle = 'Cloister prepared human tea PR';
const exec = promisify(execFile);

async function teaProfile(context, binary, webUrl, token) {
  const home = await mkdtemp(join(context.dir, 'tea-'));
  const env = isolatedEnv(home);
  const call = async (argv, extraEnv = {}) => {
    check(argv[0] === 'tea', 'Cloister returned an unexpected executable');
    try {
      return (await exec(binary, argv.slice(1), { cwd: home, env: { ...env, ...extraEnv }, timeout: 20_000 })).stdout;
    } catch (error) {
      throw new Error('tea ' + argv[1] + ' failed (' + (error.code ?? error.signal ?? 'unknown error') + ')');
    }
  };
  check(new URL(webUrl).hostname === 'forge.instance.localhost', 'tea profile requires the disposable HTTPS forge');
  // macOS tea uses the system trust store. Scope the TLS exception to this ephemeral profile.
  await call(['tea', 'logins', 'add', '--name', profile, '--url', webUrl, '--no-version-check', '--insecure'],
    { GITEA_SERVER_TOKEN: token });
  return call;
}

async function verifyProfile(prepared, call) {
  const required = prepared.required_identity;
  const selected = JSON.parse(await call(prepared.check_profile_argv)).find(row => row.name === required.tea_login);
  check(selected?.url?.replace(/\/$/, '') === required.origin, 'tea profile points outside the prepared instance');
  const actor = JSON.parse(await call(prepared.check_identity_argv));
  check(actor.id === required.id && actor.login === required.login && actor.is_admin === false,
    'tea profile has the wrong Gitea actor');
}

async function nativeSession(context, { chromeBinary, pin, publicOrigin, webUrl, human, member }) {
  const browser = await chrome(context, chromeBinary, pin, 'prepare-tea-board');
  await browser.navigate(publicOrigin + '/v1/project/web/login?return=%2Fboard%2F');
  await signInToGitea(browser, webUrl, human);
  await browser.waitForLocation('Cloister native session', url => url.href === publicOrigin + '/board/');
  const me = await browser.evaluate("(async () => (await fetch('/v1/project/web/me')).json())()");
  check(me?.provider === 'gitea' && me.user_id === member, 'real native session did not map to the expected Cloister member');
  return browser;
}

async function authorizeCloisterMcp({ browser, local, publicOrigin, callback, member }) {
  const host = new URL(publicOrigin).host;
  const resource = publicOrigin + '/cloister-mcp';
  const issuer = resource + '/oauth';
  const endpoint = local + '/cloister-mcp/oauth';
  const metadata = await json(local + '/.well-known/oauth-authorization-server/cloister-mcp/oauth',
    { headers: { Host: host } });
  check(metadata.issuer === issuer && metadata.authorization_endpoint === issuer + '/authorize' &&
    metadata.registration_endpoint === issuer + '/register' && metadata.token_endpoint === issuer + '/token' &&
    metadata.code_challenge_methods_supported.includes('S256'), 'Cloister OAuth metadata does not match the bound instance');
  const clientName = 'Instance prepare acceptance';
  const registered = await json(endpoint + '/register', { method: 'POST', status: 201, headers: { Host: host },
    body: { client_name: clientName, redirect_uris: [callback], token_endpoint_auth_method: 'none' } });
  check(registered.client_id && registered.redirect_uris?.length === 1 && registered.redirect_uris[0] === callback &&
    registered.token_endpoint_auth_method === 'none', 'Cloister DCR did not register the loopback PKCE client');

  const verifier = secret();
  const state = secret();
  const authorization = new URL(metadata.authorization_endpoint);
  authorization.search = new URLSearchParams({ client_id: registered.client_id, redirect_uri: callback,
    response_type: 'code', scope: 'mcp', resource, state, code_challenge: challenge(verifier), code_challenge_method: 'S256' });
  await browser.navigate(authorization.href);
  await browser.waitForLocation('initial Cloister OAuth consent', url => url.href === issuer + '/consent');
  const confirm = 'form button[name=decision][value=allow]';
  await browser.button(confirm);
  await browser.waitForLocation('Cloister member confirmation', url => url.href === issuer + '/finish');
  await until('OAuth confirmation uses the signed-in board member', () => browser.evaluate(
    `document.querySelector('.intro code')?.textContent === ${JSON.stringify(member)}`));
  await browser.button(confirm);
  const returned = await browser.waitForLocation('Cloister OAuth callback', url => url.origin + url.pathname === callback);
  const code = returned.searchParams.get('code');
  check(code && returned.searchParams.get('state') === state && returned.searchParams.get('iss') === issuer,
    'Cloister OAuth callback did not return the registered issuer, state and code');

  const exchange = (proof, status) => json(endpoint + '/token', { method: 'POST', status, headers: { Host: host },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: registered.client_id, redirect_uri: callback,
      code, code_verifier: proof, resource }) });
  check((await exchange(secret(), 400)).error === 'invalid_grant', 'Cloister accepted the wrong PKCE verifier');
  const token = await exchange(verifier, 200);
  check(token.token_type?.toLowerCase() === 'bearer' && typeof token.access_token === 'string',
    'Cloister token endpoint did not issue a bearer');
  return mcpClient(local + '/cloister-mcp', host, token.access_token);
}

export async function runPreparedTea({
  context, routes, callback, instanceFile, projectPort, publicOrigin, webUrl, pin, chromeBinary, teaBinary,
  forge, setup, human, wrong, reader, repo, outside, member, firstPr
}) {
  const oauth = await forge.newOAuth(setup.token, 'Instance prepare and tea acceptance',
    publicOrigin + '/v1/project/web/gitea/callback');
  const projectEnv = {
    CLOISTER_INSTANCE_FILE: instanceFile, CLOISTER_WEB_LOGIN_PROVIDER: 'gitea',
    CLOISTER_WEB_GITEA_CLIENT_ID: oauth.clientId, CLOISTER_WEB_GITEA_CLIENT_SECRET: oauth.clientSecret
  };
  await withProjectFixture(async fixture => {
    const browser = await nativeSession(context, { chromeBinary, pin, publicOrigin, webUrl, human, member });
    const secretDir = await mkdtemp(join(context.dir, 'cloister-mcp-'));
    const grants = join(secretDir, 'forge-grants.json');
    const previousGrants = process.env.CLOISTER_MCP_FORGE_GRANTS_FILE;
    process.env.CLOISTER_MCP_FORGE_GRANTS_FILE = grants;
    fixture.onClose(() => {
      if (previousGrants === undefined) delete process.env.CLOISTER_MCP_FORGE_GRANTS_FILE;
      else process.env.CLOISTER_MCP_FORGE_GRANTS_FILE = previousGrants;
    });
    await writeFile(join(secretDir, 'oauth-key'), randomBytes(32), { mode: 0o600 });
    const listeners = [];
    const port = await listen(createServer(createApp({ dbPath: join(secretDir, 'oauth.sqlite'), secretDir })), listeners);
    fixture.onClose(listeners[0]);
    const local = 'http://127.0.0.1:' + port;
    routes.cloisterMcp = local;
    fixture.onClose(() => { delete routes.cloisterMcp; });
    const client = await authorizeCloisterMcp({ browser, local, publicOrigin, callback, member });
    check((await callTool(client, 'whoami')).member === member, 'Cloister MCP did not authorize the native board member');
    console.log('PASS Cloister MCP DCR, signed-in browser consent and PKCE code exchange; wrong verifier rejected');
    const project = await callTool(client, 'cloister_project_create', { name: 'Instance prepare acceptance' });
    const projectId = project.id;
    const bindings = [repo, outside];
    for (const row of bindings) {
      await fixture.db.query('INSERT INTO project_repos(project_id, repo, upstream_id) VALUES ($1, $2, $3)',
        [projectId, row.full_name, row.id]);
    }
    await writeFile(grants, JSON.stringify({ version: 1, grants: [
      { member, projectId, actor: reader.login, actorId: reader.id, token: reader.token,
        repositories: bindings.map(row => ({ name: row.full_name, id: row.id, ownerId: row.owner.id })) }
    ] }), { mode: 0o600 });

    const target = { project_id: projectId, repo: repo.full_name };
    const args = { ...target, tea_login: profile };
    const ref = { head: branch, base: repo.default_branch, title: prTitle, body: 'Created by the verified local tea profile.' };
    const info = await callTool(client, 'cloister_git_repo_info', target);
    check(info.id === repo.id && info.permissions?.pull === true && info.permissions?.push === false,
      'Cloister did not read through the read-only Gitea identity');
    const expectDenied = async (parameters, message) => {
      const denied = await client('tools/call', { name: 'cloister_git_pr_open', arguments: { ...args, ...ref, ...parameters } });
      check(denied.isError && denied.content?.[0]?.text === message, 'Cloister prepare returned the wrong denial');
    };
    await expectDenied({ repo: outside.full_name }, '目标 Git 仓库与实例仓库目录不符');
    await fixture.db.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [projectId, member]);
    try { await expectDenied({}, '需要当前连廊成员的有效看板会话和项目负责人权限'); }
    finally {
      await fixture.db.query("UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2", [projectId, member]);
    }
    console.log('PASS Cloister prepare denies the catalog-excluded repository and a non-owner Project member');

    const humanTea = await teaProfile(context, teaBinary, webUrl, human.token);
    const wrongTea = await teaProfile(context, teaBinary, webUrl, wrong.token);
    const teaRepo = JSON.parse(await humanTea(['tea', 'api', '--login', profile, '--repo', repo.full_name, 'repos/' + repo.full_name]));
    check(teaRepo.id === repo.id && teaRepo.private && teaRepo.permissions?.push === true,
      'verified tea profile needs write permission on the same private repository');
    const prepare = async (name, parameters) => {
      const result = await callTool(client, 'cloister_git_' + name, { ...args, ...parameters });
      check(result.status === 'pending_user_write' && result.prepared === true && result.submitted === false,
        'Cloister did not prepare a pending human write');
      assert.deepEqual(result.required_identity, { origin: webUrl, login: human.login, id: human.id, tea_login: profile });
      return result;
    };
    const execute = async prepared => {
      await verifyProfile(prepared, humanTea);
      return humanTea(prepared.argv);
    };
    const prefix = '/repos/' + repo.full_name;
    const branchPath = prefix + '/branches/' + branch;
    const preparedBranch = await prepare('branch_create', { branch });
    await json(forge.apiUrl + '/api/v1' + branchPath, { status: 404, headers: { Authorization: 'token ' + human.token } });
    await execute(preparedBranch);
    const initialSha = (await forge.api(human.token, branchPath)).commit.id;
    const text = 'Written by the Cloister-prepared tea command.\n';
    const path = 'instance-tea-acceptance.txt';
    const preparedCommit = await prepare('file_commit', { branch, path, message: 'Add tea acceptance evidence', text });
    check((await forge.api(human.token, branchPath)).commit.id === initialSha, 'prepare committed before tea ran');
    await execute(preparedCommit);
    const headSha = (await forge.api(human.token, branchPath)).commit.id;
    check(headSha !== initialSha, 'tea did not advance the working branch');

    const list = () => forge.api(human.token, prefix + '/pulls?state=all');
    const before = await list();
    if (firstPr !== undefined) check(before.length === 1 && before[0].number === firstPr,
      'the first OAuth PR must exist in the same repository before the tea PR is prepared');
    const preparedPr = await prepare('pr_open', ref);
    await assert.rejects(() => verifyProfile(preparedPr, wrongTea), /tea profile has the wrong Gitea actor/);
    assert.deepEqual((await list()).map(row => row.number), before.map(row => row.number));
    console.log('PASS tea profile identity check rejects the other Gitea writer before executing argv');
    await execute(preparedPr);

    const after = await list();
    const added = after.filter(row => !before.some(previous => previous.number === row.number));
    check(added.length === 1 && after.length === before.length + 1, 'tea must create exactly one additional PR');
    const actual = await forge.api(human.token, prefix + '/pulls/' + added[0].number);
    assert.deepEqual({
      author: actual.user?.login, authorId: actual.user?.id, base: actual.base?.ref, head: actual.head?.ref,
      baseRepo: actual.base?.repo?.id, headRepo: actual.head?.repo?.id, headSha: actual.head?.sha,
      title: actual.title, state: actual.state
    }, {
      author: human.login, authorId: human.id, base: ref.base, head: branch, baseRepo: repo.id, headRepo: repo.id,
      headSha, title: prTitle, state: 'open'
    });
    const verified = await callTool(client, 'cloister_git_pr_get', { ...target, number: actual.number });
    check(verified.author === human.login && verified.head_sha === headSha, 'Cloister did not observe the real tea PR');
    console.log(JSON.stringify({ result: 'PASS', source: 'Cloister prepare and real tea, verified by Gitea API GET',
      repository: repo.full_name, repositoryId: repo.id, number: actual.number, firstPr,
      author: actual.user.login, authorId: actual.user.id, base: actual.base.ref, head: actual.head.ref,
      headSha: actual.head.sha, state: actual.state, url: verified.url }));
    await checkProjectReviews({ fixture, projectId, member, instanceFile, forge, owner: human, reader, reviewer: wrong, repo, pr: actual });
  }, { publicOrigin, projectPort, approvedDevices: [member], projectEnv });
}
