import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chrome, signInToGitea } from './browser.mjs';
import { callTool, challenge, check, command, freePort, isolatedEnv, json, launch, listen, mcpClient,
  ready, secret, tlsGateway, until } from './runtime.mjs';

const { values: flags } = parseArgs({ options: {
  'board-script': { type: 'string' }, 'board-only': { type: 'boolean' }, 'no-board': { type: 'boolean' },
  'tea-only': { type: 'boolean' }, 'no-tea': { type: 'boolean' }
} });
const siblingBoardScript = fileURLToPath(new URL('../instance-board-login.mjs', import.meta.url));
const boardScript = flags['no-board'] || flags['tea-only'] ? undefined
  : flags['board-script'] ?? (existsSync(siblingBoardScript) ? siblingBoardScript : undefined);
if (flags['board-only'] && !boardScript) throw new Error('--board-only requires a board script');
if (flags['tea-only'] && flags['no-tea']) throw new Error('--tea-only and --no-tea are mutually exclusive');
const giteaBinary = process.env.GITEA_BIN || 'gitea';
const teaBinary = process.env.TEA_BIN || 'tea';
const defaultChrome = process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome';
const chromeBinary = process.env.CHROME_BIN || defaultChrome;
const forgeHost = 'forge.instance.localhost';
const boardHost = 'board.instance.localhost';
// Chrome and the optional PostgreSQL harness create Unix sockets under this directory.
const dir = await mkdtemp('/tmp/cloister-instance-forge-');
const context = { dir, env: isolatedEnv(dir), cleanups: [] };
const routes = {};
const hostedRepo = 'pinned-private';
const outsideRepo = 'outside-policy';
const base = 'main';
const head = 'oauth-work';
const spare = 'oauth-spare';
const member = 'qa-board-human';
let stage = 'initialize';
let cleanupResult;

function cleanupFixture() {
  return cleanupResult ??= (async () => {
    for (const cleanup of context.cleanups.reverse()) {
      try { await cleanup(); }
      catch { console.error('FAIL a fixture resource did not shut down'); process.exitCode = 1; }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    console.log('CLEAN disposable Gitea, OAuth policy DB, Chrome profiles and temporary credentials removed');
  })();
}

for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    cleanupFixture().then(() => process.exit(status), () => process.exit(1));
  });
}

async function fixtureFile(name, value) {
  const path = join(dir, name);
  await writeFile(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
}

async function startGitea(webUrl) {
  const port = await freePort();
  const config = await fixtureFile('app.ini', `APP_NAME = Disposable Instance Forge
RUN_MODE = prod
WORK_PATH = ${dir}
[server]
DOMAIN = ${forgeHost}
ROOT_URL = ${webUrl}/
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
APP_DATA_PATH = ${dir}/data
DISABLE_SSH = true
[repository]
ROOT = ${dir}/repositories
DEFAULT_BRANCH = main
[database]
DB_TYPE = sqlite3
PATH = ${dir}/gitea.sqlite
[security]
INSTALL_LOCK = true
INTERNAL_TOKEN = ${secret()}
SECRET_KEY = ${secret()}
[service]
DISABLE_REGISTRATION = true
[oauth2]
ENABLE = true
JWT_SECRET = ${secret()}
[actions]
ENABLED = false
[packages]
ENABLED = false
[log]
LEVEL = Warn
`);
  const common = ['--work-path', dir, '--config', config];
  const running = launch('gitea', giteaBinary, [...common, 'web'], context);
  const apiUrl = 'http://127.0.0.1:' + port;
  routes.forge = apiUrl;
  await ready(apiUrl + '/api/v1/version', running);
  const version = await json(apiUrl + '/api/v1/version');
  console.log('PASS Gitea ' + version.version + ' on ' + webUrl);

  const cli = args => command(giteaBinary, [...common, ...args], { env: context.env });
  const api = (token, path, options = {}) => json(apiUrl + '/api/v1' + path, {
    ...options, headers: { Authorization: 'token ' + token }
  });
  const addUser = async (login, { admin = false, scopes = 'all' } = {}) => {
    const password = secret() + 'a9!';
    cli(['admin', 'user', 'create', '--username', login, '--email', login + '@instance.invalid',
      '--password', password, '--must-change-password=false', ...(admin ? ['--admin'] : [])]);
    const token = cli(['admin', 'user', 'generate-access-token', '--username', login,
      '--token-name', 'fixture-setup', '--raw', '--scopes', scopes]);
    check(/^[0-9a-f]{40}$/.test(token), 'Gitea generated a malformed setup token');
    const user = await api(token, '/user');
    check(user.login === login && user.is_admin === admin, 'Gitea fixture identity mismatch');
    return { login, id: user.id, password, token };
  };
  const newOAuth = async (token, name, redirect) => {
    const app = await api(token, '/user/applications/oauth2', { method: 'POST', status: 201,
      body: { name, confidential_client: true, redirect_uris: [redirect] } });
    check(app.client_id && app.client_secret && app.redirect_uris.includes(redirect),
      'Gitea did not register the exact OAuth callback');
    return { clientId: app.client_id, clientSecret: app.client_secret };
  };
  return { apiUrl, api, addUser, newOAuth };
}

function browserActor({ id, login, password }) {
  return { id, login, password };
}

async function runBoardScript({ publicOrigin, projectPort, instanceFile, forge, webUrl, setup, human, wrong, reader, repo, gateway }) {
  console.log('Running sibling Cloister board OAuth acceptance');
  const oauth = await forge.newOAuth(setup.token, 'Instance board acceptance',
    publicOrigin + '/v1/project/web/gitea/callback');
  const fixture = await fixtureFile('board-fixture.json', {
    publicOrigin, projectPort, forge: { webUrl, apiUrl: forge.apiUrl, caFile: gateway.certFile },
    actor: { ...browserActor(human), member, token: human.token }, unmappedActor: browserActor(wrong),
    reader: { id: reader.id, login: reader.login, token: reader.token },
    repository: { fullName: repo.full_name, id: repo.id, ownerId: repo.owner.id, defaultBranch: repo.default_branch },
    oauth, chrome: { binary: chromeBinary, spki: gateway.pin }
  });
  const child = spawn(process.execPath, [resolve(boardScript)], {
    cwd: process.cwd(), env: { ...context.env, CLOISTER_INSTANCE_FILE: instanceFile, INSTANCE_BOARD_FIXTURE: fixture },
    stdio: 'inherit'
  });
  const exit = once(child, 'exit');
  context.cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exit;
    }
  });
  const [code] = await exit;
  check(code === 0, 'Cloister board acceptance subprocess failed');
}

async function clientOAuth({ actor, decision, mcpUrl, publicOrigin, webUrl, callback, pin, expectedDenial = false }) {
  const host = new URL(publicOrigin).host;
  const resource = publicOrigin + '/gitea-mcp';
  const issuer = resource + '/oauth';
  const endpoint = mcpUrl + '/gitea-mcp/oauth';
  const registration = await json(endpoint + '/register', {
    method: 'POST', headers: { Host: host }, status: 201, body: {
      client_name: 'Real Instance Forge acceptance', token_endpoint_auth_method: 'none', redirect_uris: [callback]
    }
  });
  const verifier = secret();
  const state = secret();
  const url = new URL(issuer + '/authorize');
  url.search = new URLSearchParams({ client_id: registration.client_id, redirect_uri: callback,
    response_type: 'code', scope: 'mcp', resource, state, code_challenge: challenge(verifier), code_challenge_method: 'S256' });
  const browser = await chrome(context, chromeBinary, pin, actor.login + '-' + decision);
  await browser.navigate(url.href);
  await browser.waitForLocation('MCP consent page', current => current.href === issuer + '/consent');
  await browser.button('button[name=decision][value=' + decision + ']');
  const forgeOrigin = new URL(webUrl).origin;
  await browser.waitForLocation('MCP handoff to Gitea', current => {
    check(!browser.seen.some(row => row.path === issuer + '/consent' && row.status === 403),
      'native MCP browser consent returned HTTP 403 before Gitea sign-in');
    return current.origin === forgeOrigin;
  });
  await signInToGitea(browser, webUrl, actor);
  if (expectedDenial) {
    const location = await browser.waitForLocation('wrong actor returned to MCP OAuth callback',
      current => current.origin + current.pathname === issuer + '/callback');
    check(location.searchParams.has('code'), 'wrong actor did not complete real upstream OAuth');
    await until('MCP wrong-actor denial HTTP 403',
      () => browser.seen.some(row => row.path === issuer + '/callback' && row.status === 403));
    console.log('PASS actor mismatch ' + actor.login + ' #' + actor.id + ' completed Gitea OAuth; MCP write consent returned HTTP 403');
    return null;
  }
  const redirect = await browser.waitForLocation('OAuth downstream callback', current => current.origin + current.pathname === callback);
  check(redirect.searchParams.get('state') === state && redirect.searchParams.get('iss') === issuer
    && redirect.searchParams.has('code'), 'downstream OAuth callback failed state, issuer or code validation');
  const token = await json(endpoint + '/token', {
    method: 'POST', headers: { Host: host }, body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: registration.client_id, redirect_uri: callback,
      code: redirect.searchParams.get('code'), code_verifier: verifier, resource
    })
  });
  check(typeof token.access_token === 'string', 'MCP authorization code exchange returned no bearer');
  return mcpClient(mcpUrl + '/gitea-mcp', host, token.access_token);
}

async function run() {
  const gateway = await tlsGateway(context, forgeHost, boardHost, routes);
  const publicOrigin = 'https://' + boardHost + ':' + gateway.port;
  const webUrl = 'https://' + forgeHost + ':' + gateway.port + '/gitea';
  const callbackServer = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('OAuth response received'));
  const callback = 'http://127.0.0.1:' + await listen(callbackServer, context.cleanups) + '/callback';

  stage = 'real Gitea bootstrap';
  const forge = await startGitea(webUrl);
  const setup = await forge.addUser('instance-bootstrap', { admin: true });
  const wrong = await forge.addUser('outside-actor');
  const reader = await forge.addUser('instance-reader', { scopes: 'read:user,read:repository,read:issue' });
  const human = await forge.addUser('alternate-human');
  const reviewer = await forge.addUser('alternate-reviewer');
  const ci = await forge.addUser('alternate-ci');
  check(human.id > 3 && reviewer.id > 3 && ci.id > 3, 'test actor IDs must differ from the legacy IDs');

  stage = 'private repositories and controls';
  const newRepo = name => forge.api(human.token, '/user/repos', { method: 'POST', status: 201,
    body: { name, private: true, auto_init: true, default_branch: base } });
  const repo = await newRepo(hostedRepo);
  const outside = await newRepo(outsideRepo);
  const prefix = '/repos/' + repo.full_name;
  const outsidePrefix = '/repos/' + outside.full_name;
  check(repo.private && repo.owner.id === human.id && repo.default_branch === base && repo.permissions.push,
    'private repository setup failed');
  await forge.api(human.token, prefix + '/collaborators/' + wrong.login,
    { method: 'PUT', status: 204, body: { permission: 'write' } });
  await forge.api(human.token, prefix + '/collaborators/' + reader.login,
    { method: 'PUT', status: 204, body: { permission: 'read' } });
  check((await forge.api(wrong.token, prefix)).permissions.push,
    'wrong-actor control needs write access in Gitea');
  const readerPermissions = (await forge.api(reader.token, prefix)).permissions;
  check(readerPermissions.pull && !readerPermissions.push, 'fixture reader needs read-only repository permission');
  check(outside.private && (await forge.api(human.token, outsidePrefix)).permissions.push,
    'wrong-repo control needs write access in Gitea');
  await json(forge.apiUrl + '/api/v1' + prefix, { status: 404 });
  console.log('PASS private repo ' + repo.full_name + ' #' + repo.id + ' owner UID ' + repo.owner.id + '; anonymous GET HTTP 404');

  stage = 'alternate instance configuration';
  const projectPort = boardScript || !flags['no-tea'] ? await freePort() : 1;
  const projectUrl = 'http://127.0.0.1:' + projectPort;
  const instanceFile = await fixtureFile('instance.json', {
    version: 1, publicOrigin, projectUrl, accessUrl: 'http://127.0.0.1:1', boardMembers: { [human.id]: member },
    gitea: { webUrl, apiUrl: forge.apiUrl, humans: [{ member, login: human.login, id: human.id }],
      readerIds: [reader.id], reviewer: { login: reviewer.login, id: reviewer.id }, ci: { login: ci.login, id: ci.id },
      repositories: [{ fullName: repo.full_name, id: repo.id, ownerId: human.id, writers: [member] }],
      botRepositories: [{ fullName: repo.full_name, id: repo.id, ownerId: repo.owner.id,
        ciContext: 'acceptance/ci', review: true }] }
  });
  if (boardScript) {
    stage = 'sibling real Cloister board login';
    routes.project = projectUrl;
    await runBoardScript({ publicOrigin, projectPort, instanceFile, forge, webUrl, setup, human, wrong, reader, repo, gateway });
  }
  if (flags['board-only']) return;

  process.env.CLOISTER_INSTANCE_FILE = instanceFile;
  const runTea = async firstPr => {
    stage = 'Cloister prepare and real human tea';
    routes.project = projectUrl;
    const { runPreparedTea } = await import('./prepare-tea.mjs');
    await runPreparedTea({ context, routes, callback, instanceFile, projectPort, publicOrigin, webUrl, pin: gateway.pin,
      chromeBinary, teaBinary, forge, setup, human, wrong, reader, repo, outside, member, firstPr });
  };
  if (flags['tea-only']) return runTea();

  stage = 'production Gitea MCP instance';
  process.env.MCP_DB = join(dir, 'mcp.sqlite');
  const oauth = await forge.newOAuth(setup.token, 'Instance Gitea MCP acceptance', publicOrigin + '/gitea-mcp/oauth/callback');
  await fixtureFile('oauth-client-id', oauth.clientId);
  await fixtureFile('oauth-client-secret', oauth.clientSecret);
  await fixtureFile('oauth-key', randomBytes(32));
  const { db } = await import('../../services/gitea-mcp/store.mjs');
  context.cleanups.push(() => db.close());
  // The decoy is deliberately left in the legacy ACL to verify the site catalog governs this instance.
  db.prepare('INSERT INTO personal(repo, owner) VALUES (?, ?)').run(outside.id, outside.owner.id);
  const { createApp } = await import('../../services/gitea-mcp/server.mjs');
  const mcpUrl = 'http://127.0.0.1:' + await listen(createApp({ secretDir: dir }), context.cleanups);
  const metadata = mcpUrl + '/.well-known/oauth-protected-resource/gitea-mcp';
  check((await json(metadata)).resource === publicOrigin + '/gitea-mcp', 'MCP metadata did not use the alternate instance');
  routes.mcp = mcpUrl;

  const options = { mcpUrl, publicOrigin, webUrl, callback, pin: gateway.pin };
  stage = 'real browser OAuth with human write consent';
  const write = await clientOAuth({ ...options, actor: human, decision: 'write' });
  const identity = await callTool(write, 'whoami');
  assert.deepEqual(identity, { id: human.id, login: human.login });
  const listed = await write('tools/list', {});
  check(listed.tools.some(tool => tool.name === 'pr_open'), 'write OAuth did not expose pr_open');
  console.log('PASS MCP whoami ' + identity.login + ' #' + identity.id + ' with human write consent');

  stage = 'wrong actor read control and write denial';
  const wrongRead = await clientOAuth({ ...options, actor: wrong, decision: 'allow' });
  const outsider = await callTool(wrongRead, 'whoami');
  assert.deepEqual(outsider, { id: wrong.id, login: wrong.login });
  check((await callTool(wrongRead, 'repo_info', { owner: human.login, repo: hostedRepo })).id === repo.id,
    'wrong actor cannot read the positive control via read OAuth');
  check(!(await wrongRead('tools/list', {})).tools.some(tool => tool.name === 'pr_open'),
    'wrong actor exposed pr_open');
  await clientOAuth({ ...options, actor: wrong, decision: 'write', expectedDenial: true });

  stage = 'wrong repository rejected by production write tool';
  await forge.api(human.token, outsidePrefix + '/branches', { method: 'POST', status: 201,
    body: { old_branch_name: base, new_branch_name: head } });
  await forge.api(human.token, outsidePrefix + '/contents/control.txt', { method: 'POST', status: 201,
    body: { branch: head, message: 'Give the control PR a real diff', content: Buffer.from('control\n').toString('base64') } });
  const rejected = await write('tools/call', { name: 'pr_open', arguments: {
    owner: human.login, repo: outsideRepo, head, base, title: 'Blocked by MCP policy', body: ''
  } });
  check(rejected.isError && rejected.content?.[0]?.text === 'Outside delegation or insufficient Gitea permission',
    'wrong repository did not hit MCP delegation denial');
  assert.deepEqual(await forge.api(human.token, outsidePrefix + '/pulls?state=all'), []);
  console.log('PASS wrong repo ' + outside.full_name + ' #' + outside.id +
    ' denied by the MCP catalog despite Gitea write permission and a stale SQLite grant');

  stage = 'create actual branches, head commit and PR through MCP';
  const target = { owner: human.login, repo: hostedRepo };
  for (const branch of [head, spare]) {
    const created = await callTool(write, 'branch_create', { ...target, source: base, branch });
    check(created.name === branch, 'MCP did not create expected branch');
    const observed = await forge.api(human.token, prefix + '/branches/' + branch);
    check(observed.name === branch && observed.commit.id === created.sha, 'Gitea GET branch mismatch');
  }
  const commit = await callTool(write, 'file_commit', { ...target, branch: head, path: 'instance-acceptance.txt',
    message: 'Add disposable OAuth acceptance evidence', text: 'Created by the mapped human OAuth session.\n' });
  const title = 'Alternate instance human OAuth PR';
  const opened = await callTool(write, 'pr_open', { ...target, head, base, title, body: 'Real isolated Gitea acceptance.' });
  const actual = await forge.api(human.token, prefix + '/pulls/' + opened.number);
  const publicPr = new URL(webUrl + '/' + repo.full_name + '/pulls/' + opened.number);
  const giteaPr = new URL(actual.html_url);
  check([publicPr.origin, forge.apiUrl].includes(giteaPr.origin), 'Gitea returned a PR URL outside the instance');
  assert.deepEqual({
    number: actual.number, author: actual.user?.login, authorId: actual.user?.id,
    base: actual.base?.ref, head: actual.head?.ref, headSha: actual.head?.sha,
    baseRepo: actual.base?.repo?.id, headRepo: actual.head?.repo?.id, title: actual.title, state: actual.state,
    giteaPath: giteaPr.pathname, mcpUrl: opened.url
  }, {
    number: opened.number, author: human.login, authorId: human.id,
    base, head, headSha: commit.commit, baseRepo: repo.id, headRepo: repo.id, title, state: 'open',
    giteaPath: publicPr.pathname, mcpUrl: publicPr.href
  });
  console.log(JSON.stringify({ result: 'PASS', source: 'Gitea API GET', repository: repo.full_name,
    repositoryId: repo.id, number: actual.number, author: actual.user.login, authorId: actual.user.id,
    base: actual.base.ref, head: actual.head.ref, headSha: actual.head.sha, state: actual.state, secondBranch: spare, url: opened.url }));
  if (!flags['no-tea']) await runTea(actual.number);
}

try {
  await run();
} catch (error) {
  console.error('FAIL ' + stage + ': ' + error.message);
  process.exitCode = 1;
} finally {
  await cleanupFixture();
}
