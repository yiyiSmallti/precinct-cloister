import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { extractWWWAuthenticateParams, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { AcceptanceError, authorizeInBrowser, requireCheck } from './browser.mjs';
import { instance } from '../instance.mjs';
import { profileLogin } from '../keychain-profile.mjs';

let resource, issuer, login;
const requestOptions = { timeout: 25_000 };
const clientInfo = { name: 'precinct-gitea-mcp-oauth-acceptance', version: '1.0.0' };
let stage = '启动';

class MemoryOAuthProvider {
  constructor(redirectUrl) {
    this.redirectUrl = redirectUrl;
    this.clientMetadata = {
      client_name: 'Precinct MCP OAuth acceptance',
      redirect_uris: [redirectUrl.href],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code']
    };
  }

  state() {
    this.expectedState = randomBytes(32).toString('base64url');
    return this.expectedState;
  }

  clientInformation() { return this.info; }
  saveClientInformation(value) { this.info = value; }
  tokens() { return this.currentTokens; }
  saveTokens(value) { this.currentTokens = value; }
  saveDiscoveryState(value) { this.discovery = value; }
  discoveryState() { return this.discovery; }
  saveCodeVerifier(value) { this.verifier = value; }
  codeVerifier() { return this.verifier; }
  redirectToAuthorization(value) { this.authorizationUrl = value; }
}

function pinned(value) {
  const url = new URL(value instanceof Request ? value.url : value);
  requireCheck(url.origin === resource.origin && !url.username && !url.password,
    'SDK 发现的入口与实例的 MCP 地址不符');
  return url;
}

function sdkFetch(input, init) {
  pinned(input);
  const sourceSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const timeout = AbortSignal.timeout(20_000);
  return fetch(input, { ...init, redirect: 'error', signal: sourceSignal ? AbortSignal.any([sourceSignal, timeout]) : timeout });
}

function newClient() {
  const client = new Client(clientInfo);
  // The SDK's asynchronous transport hooks may contain remote error bodies.
  client.onerror = () => {};
  return client;
}

async function unauthenticated(cookie) {
  const headers = new Headers({
    accept: 'application/json, text/event-stream', 'content-type': 'application/json'
  });
  if (cookie) headers.set('cookie', cookie);
  const res = await sdkFetch(resource, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo } })
  });
  await res.body?.cancel();
  requireCheck(res.status === 401 && !res.headers.has('mcp-session-id'),
    `未授权的 initialize 得到 HTTP ${res.status} 或意外会话头`);
  const challenge = res.headers.get('www-authenticate') ?? '';
  const { resourceMetadataUrl } = extractWWWAuthenticateParams(res);
  requireCheck(/\bBearer\b/i.test(challenge) && resourceMetadataUrl, '401 未公布 Bearer resource_metadata');
  return pinned(resourceMetadataUrl);
}

async function checkDiscovery() {
  const metadataUrl = await unauthenticated();
  const res = await sdkFetch(metadataUrl);
  requireCheck(res.ok, `Protected Resource Metadata 返回 HTTP ${res.status}`);
  const metadata = await res.json();
  requireCheck(metadata.resource === resource.href &&
    Array.isArray(metadata.authorization_servers) && metadata.authorization_servers.length > 0,
  '资源元数据未绑定 /gitea-mcp 或没有公布授权服务器');
  requireCheck(metadata.authorization_servers.includes(issuer), '资源元数据未公布预期的 MCP 授权服务器');
  metadata.authorization_servers.forEach(pinned);
  console.log('通过  匿名 initialize 返回带资源元数据的 401，无会话头');
}

async function startCallback() {
  let received, expectedState;
  const listener = createServer((req, reply) => {
    let valid = false;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const states = url.searchParams.getAll('state');
      valid = req.method === 'GET' && req.url.startsWith('/callback?') &&
        url.pathname === '/callback' && expectedState && states.length === 1 &&
        states[0] === expectedState && !received;
      if (valid) received = url.searchParams;
    } catch {
      // Do not include the incoming URL in diagnostics.
    }
    reply.writeHead(valid ? 200 : 400, { 'cache-control': 'no-store', 'content-type': 'text/plain' });
    reply.end(valid ? 'OAuth callback received.' : 'Invalid OAuth callback.');
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {
    url: new URL(`http://127.0.0.1:${listener.address().port}/callback`),
    expect: value => { expectedState = value; },
    received: () => received,
    close: async () => {
      const closed = new Promise(resolve => listener.close(resolve));
      listener.closeAllConnections();
      await closed;
    }
  };
}

async function getIdentity(client) {
  requireCheck(client.getServerVersion(), 'SDK initialize 未完成');
  const names = new Set(), cursors = new Set();
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, requestOptions);
    for (const item of page.tools) names.add(item.name);
    cursor = page.nextCursor;
    requireCheck(!cursor || (!cursors.has(cursor) && cursors.size < 20), 'tools/list 返回异常分页');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  requireCheck(names.has('whoami'), '认证后的 tools/list 缺少 whoami');
  const result = await client.callTool({ name: 'whoami', arguments: {} }, undefined, requestOptions);
  requireCheck(!result.isError, 'whoami 返回工具错误');
  const content = result.content.find(item => item.type === 'text');
  const identity = result.structuredContent ?? (content ? JSON.parse(content.text) : undefined);
  requireCheck(identity?.login === login && Number.isSafeInteger(identity.id) && identity.id > 0,
    'whoami 未返回预期的普通 Gitea 账号');
  return { id: identity.id, count: names.size };
}

async function websiteFlow(choice) {
  const callback = await startCallback();
  const provider = new MemoryOAuthProvider(callback.url);
  const initialClient = newClient();
  const initialTransport = new StreamableHTTPClientTransport(resource, { authProvider: provider, fetch: sdkFetch });
  try {
    let needsAuth = false;
    try {
      await initialClient.connect(initialTransport, requestOptions);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error;
      needsAuth = true;
    }
    requireCheck(needsAuth && provider.authorizationUrl && provider.verifier && !provider.tokens(),
      'SDK 未从资源 401 启动新的 OAuth 授权');
    requireCheck(provider.discoveryState()?.authorizationServerUrl === issuer &&
      provider.discoveryState()?.authorizationServerMetadata?.issuer === issuer,
    '授权服务器元数据的 issuer 与发现入口不一致');
    const authorize = pinned(provider.authorizationUrl);
    const q = authorize.searchParams;
    const challenge = createHash('sha256').update(provider.verifier).digest('base64url');
    requireCheck(q.get('response_type') === 'code' && q.get('code_challenge_method') === 'S256' &&
      q.get('code_challenge') === challenge && q.get('state') === provider.expectedState &&
      q.get('redirect_uri') === callback.url.href && q.get('resource') === resource.href && q.get('scope') === 'mcp',
    'SDK 授权请求缺少正确的资源绑定、回调或 PKCE S256');
    callback.expect(provider.expectedState);

    const browser = await authorizeInBrowser({ url: authorize, callback: callback.url, origin: resource.origin,
      resource, user: login, clientName: provider.clientMetadata.client_name, choice });
    const params = callback.received();
    requireCheck(params, '未收到通过绑定校验的 OAuth 回调');
    const issuers = params.getAll('iss');
    requireCheck(issuers.length === 1 && issuers[0] === issuer,
      '回调签发者与 SDK 元数据发现结果不一致');
    const codes = params.getAll('code');
    requireCheck(!['access_token', 'id_token', 'refresh_token'].some(key => params.has(key)),
      '授权回调意外带回凭据');
    if (choice === 'deny') {
      requireCheck(params.getAll('error').length === 1 && params.get('error') === 'access_denied' &&
        codes.length === 0 && !provider.tokens(), '拒绝授权没有返回标准拒绝，或意外生成了客户端凭据');
      await unauthenticated(browser.cookieForResource);
      console.log('通过  登录前拒绝返回 access_denied，未访问 Gitea；同一浏览上下文的 initialize 仍返回 401');
      return;
    }

    requireCheck(codes.length === 1 && codes[0] && !params.has('error'), '授权回调未返回唯一的成功授权码');
    await initialTransport.finishAuth(codes[0]);
    requireCheck(provider.tokens()?.access_token, 'SDK PKCE 换票未得到 MCP 访问凭据');

    const client = newClient();
    const transport = new StreamableHTTPClientTransport(resource, { authProvider: provider, fetch: sdkFetch });
    try {
      await client.connect(transport, requestOptions);
      const identity = await getIdentity(client);
      console.log(browser.accountConfirmed
        ? '通过  登录前确认、Gitea 表单登录、回调后账号确认'
        : '通过  登录前确认、Gitea 表单登录；本次没有第二确认页');
      console.log(`通过  OAuth SDK initialize / tools/list (${identity.count} 项) / whoami (${login})`);
      return identity;
    } finally {
      await client.close();
    }
  } finally {
    await initialClient.close();
    await callback.close();
  }
}

async function legacy() {
  const client = newClient();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../keychain-client.mjs', import.meta.url)), login],
    env: process.env.CLOISTER_INSTANCE_FILE ? {CLOISTER_INSTANCE_FILE:process.env.CLOISTER_INSTANCE_FILE} : {},
    stderr: 'ignore'
  });
  try {
    await client.connect(transport, requestOptions);
    const identity = await getIdentity(client);
    console.log(`通过  原 Mac 钥匙串 PAT stdio initialize / tools/list (${identity.count} 项) / whoami (${login})`);
    return identity;
  } finally {
    await client.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    console.log('用法 npm run accept -- --live [--skip-web-login]。仅在收到上线通知后启用生产验收。');
    return;
  }
  const skipWebLogin = args.length === 2 && args[1] === '--skip-web-login';
  requireCheck(args[0] === '--live' && (args.length === 1 || skipWebLogin), '需要显式的 --live 验收开关');
  requireCheck(process.platform === 'darwin', '生产验收需要当前 Mac 登录钥匙串');
  requireCheck(!process.env.NODE_DEBUG && !process.env.NODE_DEBUG_NATIVE, '请先关闭 Node HTTP 调试输出');

  resource = new URL(instance().publicOrigin + '/gitea-mcp');
  issuer = resource.href + '/oauth';
  login = profileLogin();
  stage = '匿名认证挑战与资源元数据';
  await checkDiscovery();
  // Use separate browser jars and public clients for denial and approval.
  stage = '独立 Gitea 网页会话拒绝授权';
  await websiteFlow('deny');
  let oauth;
  if (!skipWebLogin) {
    stage = '独立 Gitea 网页会话同意授权';
    oauth = await websiteFlow('approve');
  }
  stage = '旧钥匙串 PAT stdio';
  const pat = await legacy();
  if (skipWebLogin) {
    console.log('本次验收未运行 Gitea 网页同意和 OAuth 换票');
    return;
  }
  requireCheck(pat.id === oauth.id, '网页 OAuth 与旧 PAT 返回不同的 Gitea 数值账号');
  console.log('通过  两种客户端认证对应同一个数值 Gitea 账号');
}

function fail(error) {
  const detail = error instanceof AcceptanceError ? error.message : '请求或 SDK 异常，原始报文已隐藏';
  console.error(`验收失败 [${stage}] ${detail}`);
  process.exitCode = 1;
}

process.on('unhandledRejection', fail);
process.on('uncaughtException', fail);
await main().catch(fail);
