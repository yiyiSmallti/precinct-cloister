import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { extractWWWAuthenticateParams, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { AcceptanceError, check, createBrowser, followConsent, forgeMcp, issuerUrl, keychain,
  readBoard, resource, sameSite, site } from './browser.mjs';

const selectedMember = process.env.CLOISTER_MCP_QA_MEMBER;
const human = selectedMember === undefined ? site.gitea.humans[0] :
  site.gitea.humans.find(account => account.member === selectedMember);
const member = human && {...human, service: process.env.CLOISTER_MCP_QA_MEMBER_KEYCHAIN ??
  ('Gitea ' + new URL(site.gitea.webUrl).host + new URL(site.gitea.webUrl).pathname.replace(/\/$/, ''))};
const unmapped = { login: process.env.CLOISTER_MCP_QA_UNMAPPED_LOGIN ?? 'cloister-agent',
  service: process.env.CLOISTER_MCP_QA_UNMAPPED_KEYCHAIN ?? 'Precinct Gitea account' };
const repo = process.env.CLOISTER_MCP_QA_REPO ?? site.gitea.botRepositories.find(row => row.review)?.fullName ??
  site.gitea.botRepositories[0]?.fullName;
const clientName = 'Cloister native MCP acceptance';
const clientInfo = { name: clientName, version: '1.0.0' };
const rpc = { timeout: 25_000 };
const boardMe = '/v1/project/web/me';
let stage = '启动';

class MemoryProvider {
  constructor(callback) {
    this.redirectUrl = callback;
    this.clientMetadata = { client_name: clientName, redirect_uris: [callback.href],
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] };
  }
  state() { return this.expectedState = randomBytes(32).toString('base64url'); }
  tokens() { return this.tokenSet; }
  saveTokens(value) { this.tokenSet = value; }
  clientInformation() { return this.client; }
  saveClientInformation(value) { this.client = value; }
  discoveryState() { return this.discovery; }
  saveDiscoveryState(value) { this.discovery = value; }
  codeVerifier() { return this.verifier; }
  saveCodeVerifier(value) { this.verifier = value; }
  redirectToAuthorization(value) { this.authorization = value; }
}

function request(input, init) {
  sameSite(input);
  const timeout = AbortSignal.timeout(18_000);
  const old = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return fetch(input, { ...init, redirect: 'error', signal: old ? AbortSignal.any([old, timeout]) : timeout });
}

function client() {
  const sdk = new Client(clientInfo);
  sdk.onerror = () => {};
  return sdk;
}

function initialize(endpoint, headers = {}) {
  return request(endpoint, {
    method: 'POST',
    headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo } })
  });
}

async function rejectInitialize(endpoint, headers = {}) {
  const response = await initialize(endpoint, headers);
  await response.body?.cancel();
  check(response.status === 401 && !response.headers.has('mcp-session-id'),
    `非法凭据或匿名 initialize 得到 HTTP ${response.status} 或意外会话头`);
  return response;
}

async function nativeDiscovery() {
  const challenge = await rejectInitialize(resource);
  const { resourceMetadataUrl } = extractWWWAuthenticateParams(challenge);
  check(resourceMetadataUrl && /^Bearer\b/i.test(challenge.headers.get('www-authenticate') ?? ''),
    'Cloister 401 没有公布 Bearer resource_metadata');
  const metadataReply = await request(resourceMetadataUrl);
  check(metadataReply.ok, `Cloister 资源元数据返回 HTTP ${metadataReply.status}`);
  const metadata = await metadataReply.json();
  check(metadata.resource === resource.href &&
    Array.isArray(metadata.authorization_servers) && metadata.authorization_servers.length === 1,
  '资源元数据没有独立绑定 Cloister');
  const issuer = sameSite(metadata.authorization_servers[0]);
  check(issuer.href === issuerUrl.href && metadata.scopes_supported?.includes('mcp'),
    'Cloister 资源未公布预期的独立签发者和 mcp 范围');
  console.log('通过  Cloister 匿名 initialize 返回资源挑战，issuer 与 Gitea MCP 分离');
  return issuer;
}

async function loopback() {
  let expectedState, parameters;
  const server = createServer((req, res) => {
    let valid = false;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const states = url.searchParams.getAll('state');
      valid = req.method === 'GET' && req.url.startsWith('/callback?') && url.pathname === '/callback' &&
        states.length === 1 && states[0] === expectedState && !parameters;
      if (valid) parameters = url.searchParams;
    } catch {
      // Never include the incoming path or query in diagnostics.
    }
    res.writeHead(valid ? 200 : 400, { 'cache-control': 'no-store', 'content-type': 'text/plain' });
    res.end(valid ? 'OAuth callback received.' : 'Invalid OAuth callback.');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: new URL(`http://127.0.0.1:${server.address().port}/callback`),
    expect: value => { expectedState = value; },
    parameters: () => parameters,
    close: async () => {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  };
}

function verifyCallback(params, issuer) {
  check(params, '未收到通过 state 校验的本机回调');
  const values = params.getAll('iss');
  check(values.length <= 1 && (!values.length || values[0] === issuer.href), '回调签发者与 Cloister 发现结果不符');
  check(!['access_token', 'id_token', 'refresh_token'].some(field => params.has(field)), '回调查询包含意外凭据');
}

async function authorize(issuer, account, scenario) {
  const callback = await loopback();
  const provider = new MemoryProvider(callback.url);
  const transport = new StreamableHTTPClientTransport(resource, { authProvider: provider, fetch: request });
  const sdk = client();
  const browser = createBrowser();
  try {
    const anonymous = await readBoard(browser, boardMe, 401);
    check(anonymous.provider === 'gitea', '看板未配置 Gitea IdP');
    let challenged = false;
    try {
      await sdk.connect(transport, rpc);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
      challenged = true;
    }
    check(challenged && provider.authorization && provider.verifier && !provider.tokens(), 'SDK 未启动 Cloister 授权流程');
    const info = provider.discoveryState();
    check(info?.authorizationServerUrl === issuer.href &&
      info?.authorizationServerMetadata?.issuer === issuer.href &&
      info.authorizationServerMetadata.code_challenge_methods_supported?.includes('S256'),
    'SDK 发现的 Cloister 授权服务器或 PKCE 声明不匹配');
    const authorizeUrl = sameSite(provider.authorization);
    const query = authorizeUrl.searchParams;
    const expectedChallenge = createHash('sha256').update(provider.verifier).digest('base64url');
    check(query.get('response_type') === 'code' && query.get('state') === provider.expectedState &&
      query.get('resource') === resource.href && query.get('redirect_uri') === callback.url.href &&
      query.get('code_challenge_method') === 'S256' && query.get('code_challenge') === expectedChallenge,
    'SDK 授权请求的资源、回调或 PKCE 绑定错误');
    check(query.get('scope') === 'mcp', 'SDK 未请求 Cloister 的 mcp 范围');
    callback.expect(provider.expectedState);

    await followConsent({ browser, start: authorizeUrl, callback: callback.url, account, clientName, scenario });
    const params = callback.parameters();
    verifyCallback(params, issuer);
    if (info.authorizationServerMetadata.authorization_response_iss_parameter_supported) {
      check(params.has('iss'), '授权服务器承诺的回调签发者缺失');
    }
    if (scenario !== 'member') {
      check(params.getAll('error').length === 1 && params.get('error') === 'access_denied' &&
        !params.has('code'), '拒绝流程未返回唯一 access_denied，或错误获得授权码');
      await readBoard(browser, boardMe, 401);
      const cookie = await browser.cookieFor(resource);
      await rejectInitialize(resource, cookie ? { cookie } : {});
      check(!provider.tokens(), '看板拒绝路径意外建立了 MCP 授权');
      console.log(scenario === 'decline'
        ? '通过  初始同意页主动拒绝，未访问看板登录或 Gitea IdP；客户端收到拒绝且初始化仍为 401'
        : '通过  未映射账号完成 Gitea IdP 登录，Cloister 看板和 MCP 均拒绝');
      return;
    }
    const codes = params.getAll('code');
    check(codes.length === 1 && codes[0] && !params.has('error'), '已批准成员未收到有效授权码');
    const who = await readBoard(browser, boardMe);
    check(who.user_id === account.member && who.provider === 'gitea' &&
      Date.parse(who.session_expires_at) > Date.now(), '实际看板会话不是预期的有效 Cloister 成员会话');
    await transport.finishAuth(codes[0]);
    check(provider.tokens()?.access_token, 'SDK 没有换得 Cloister MCP 访问凭据');
    return { provider, browser };
  } finally {
    await sdk.close();
    await callback.close();
  }
}

async function listTools(sdk) {
  const tools = [], seen = new Set();
  let cursor;
  do {
    const page = await sdk.listTools(cursor ? { cursor } : undefined, rpc);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    check(!cursor || (!seen.has(cursor) && seen.size < 20), '工具列表分页异常');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return tools;
}

async function call(sdk, name, args = {}) {
  const result = await sdk.callTool({ name, arguments: args }, undefined, rpc);
  check(!result.isError, `只读工具 ${name} 返回业务错误`);
  const body = result.content.find(i => i.type === 'text');
  return result.structuredContent ?? (body ? JSON.parse(body.text) : undefined);
}

async function checkDirectory(sdk) {
  const visited = new Set();
  let after;
  do {
    const page = await call(sdk, 'cloister_directory_members', {limit: 20, ...(after ? {after} : {})});
    check(Array.isArray(page?.members) && page.members.every(row => typeof row.org_user_id === 'string'),
      '目录返回了无效的成员 ID 列表');
    if (page.members.some(row => row.org_user_id === member.member)) {
      console.log('通过  cloister_directory_members 可读，确认验收成员位于 ID 列表');
      return;
    }
    after = page.next_after;
    check(!after || (typeof after === 'string' && !visited.has(after) && visited.size < 20), '目录成员分页异常');
    if (after) visited.add(after);
  } while (after);
  throw new AcceptanceError('目录只读工具未返回验收成员 ID');
}

export async function verifyMember(sdk, browser) {
  check(sdk.getServerVersion(), 'Cloister SDK initialize 未完成');
  const tools = await listTools(sdk);
  const find = name => tools.find(tool => tool.name === name);
  check(['whoami', 'cloister_projects', 'cloister_versions', 'cloister_directory_members', 'cloister_git_repo_info']
    .every(find), '原生 MCP 缺少预期的只读工具');
  const who = await call(sdk, 'whoami');
  check(who?.platform === 'cloister' && who.user_id === member.member && who.member === member.member,
    'MCP whoami 未返回配置的 Cloister 成员身份');

  const sources = await readBoard(browser, '/v1/project/release-sources');
  const source = sources.sources?.find(i => i.repo === repo);
  check(source?.project_id && /^\d+$/.test(String(source.upstream_id)), '看板未返回验收仓库的真实绑定');
  const boardProjects = await readBoard(browser, '/v1/projects');
  const expected = boardProjects.projects?.find(i => i.id === source.project_id);
  check(expected, '看板会话没有验收项目权限');
  const projects = await call(sdk, 'cloister_projects');
  check(Array.isArray(projects) && projects.some(i => i.id === source.project_id && i.name === expected.name),
    'cloister_projects 未返回与看板一致的验收项目');

  const { versions: nativeVersions } = await call(sdk, 'cloister_versions', {upstream_id: String(source.upstream_id), page: 1});
  const webVersions = await readBoard(browser, '/v1/project/release-sources/' + encodeURIComponent(source.upstream_id) + '/versions?page=1');
  const tags = rows => rows.map(i => i.tag).sort();
  check(Array.isArray(nativeVersions) && Array.isArray(webVersions.versions) &&
    nativeVersions.every(i => typeof i.tag === 'string') &&
    JSON.stringify(tags(nativeVersions)) === JSON.stringify(tags(webVersions.versions)),
  '原生版本列表与同一看板会话的验收仓库版本不一致');
  console.log(`通过  whoami 与配置一致，cloister_projects 包含已绑定验收仓库的项目；版本第 1 页 ${nativeVersions.length} 项与看板一致`);
  await checkDirectory(sdk);
  const repository = await call(sdk, 'cloister_git_repo_info', {project_id: source.project_id, repo: repo});
  check(repository?.name === repo && String(repository.id) === String(source.upstream_id) &&
    repository.permissions?.pull === true, 'Git 工具返回的仓库身份或可读权限与看板仓库绑定不符');
  console.log('通过  cloister_git_repo_info 可读；仓库名称与数值 ID 均匹配看板仓库绑定');
}

async function crossResource(cloisterToken) {
  const pat = keychain(unmapped.login, process.env.CLOISTER_MCP_QA_PAT_KEYCHAIN ?? 'Precinct Gitea MCP PAT');
  const exchange = await request(new URL(forgeMcp.href + '/login'), {
    method: 'POST', headers: { authorization: 'token ' + pat }
  });
  check(exchange.ok, `旧 Gitea PAT 交换返回 HTTP ${exchange.status}`);
  const old = await exchange.json();
  check(typeof old.access_token === 'string' && old.access_token, '旧 Gitea PAT 未换得可验证的原服务会话');
  const original = await initialize(forgeMcp, { authorization: 'Bearer ' + old.access_token });
  await original.body?.cancel();
  check(original.status === 200, '旧 Gitea bearer 无法初始化原资源，不能作为跨资源对照');
  await rejectInitialize(resource, { authorization: 'token ' + pat });
  await rejectInitialize(resource, { authorization: 'Bearer ' + pat });
  await rejectInitialize(resource, { authorization: 'Bearer ' + old.access_token });
  await rejectInitialize(forgeMcp, { authorization: 'Bearer ' + cloisterToken });
  console.log('通过  旧 PAT 与 Gitea bearer 均被 Cloister 拒绝，Cloister bearer 也被 Gitea MCP 拒绝');
}

async function verifyQaLogout(signed) {
  const original = { authorization: 'Bearer ' + signed.provider.tokens().access_token };
  const before = await initialize(resource, original);
  await before.body?.cancel();
  const logout = await signed.browser.logout();
  await logout.body?.cancel();
  check(logout.status === 204, `当前 QA 看板会话注销得到 HTTP ${logout.status}`);
  await readBoard(signed.browser, boardMe, 401);
  await rejectInitialize(resource, original);
  check(before.status === 200, '注销前的 QA bearer 未建立有效的对照');
  console.log('通过  仅注销本次 QA 看板会话：注销 204，看板及刚才可用的原生 bearer 均变为 401');
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    console.log('用法 npm run accept -- --live [--member-only]。仅在收到上线通知后接入生产。');
    return;
  }
  const memberOnly = args.length === 2 && args[1] === '--member-only';
  check(args[0] === '--live' && (args.length === 1 || memberOnly), '生产验收需要显式的 --live');
  check(process.platform === 'darwin', '生产验收需要当前 Mac 登录钥匙串');
  check(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, '请先关闭 Node HTTP 调试输出');
  check(member && repo, '实例未配置验收成员或仓库');
  check(memberOnly || !site.gitea.humans.some(human => human.login.toLowerCase() === unmapped.login.toLowerCase()),
    '未映射账号不能使用已登记的真人登录名');
  stage = '匿名挑战和原生 OAuth 发现';
  const discovery = await nativeDiscovery();
  if (!memberOnly) {
    stage = '初始确认页主动拒绝';
    await authorize(discovery, unmapped, 'decline');
    stage = '无看板映射的 Gitea 账号';
    await authorize(discovery, unmapped, 'unmapped');
  }
  stage = '已批准成员的实际看板登录';
  const signed = await authorize(discovery, member, 'member');
  stage = 'Cloister 原生只读工具';
  const sdk = client();
  const transport = new StreamableHTTPClientTransport(resource, { authProvider: signed.provider, fetch: request });
  let failedStage;
  let failure;
  try {
    try {
      await sdk.connect(transport, rpc);
      await verifyMember(sdk, signed.browser);
    } finally {
      await sdk.close();
    }
    if (!memberOnly) {
      stage = 'Gitea PAT 与 Cloister 令牌的跨资源隔离';
      await crossResource(signed.provider.tokens().access_token);
    }
  } catch (error) {
    failure = error;
    failedStage = stage;
  }
  stage = '当前 QA 看板会话注销及 MCP bearer 撤销';
  try {
    await verifyQaLogout(signed);
  } catch (error) {
    if (!failure) throw error;
    fail(error);
  }
  if (failure) {
    stage = failedStage;
    throw failure;
  }
}

function fail(error) {
  const message = error instanceof AcceptanceError ? error.message : '请求或 SDK 异常，原始报文已隐藏';
  console.error(`验收失败 [${stage}] ${message}`);
  process.exitCode = 1;
}

process.on('unhandledRejection', fail);
process.on('uncaughtException', fail);
await main().catch(fail);
