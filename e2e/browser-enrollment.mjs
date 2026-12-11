import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { CookieJar } from '../services/cloister-mcp/acceptance/node_modules/tough-cookie/dist/index.js';
import { auth } from '../services/cloister-mcp/acceptance/node_modules/@modelcontextprotocol/sdk/dist/esm/client/auth.js';
import {
  accounts, boardCookie, challenge, check, CheckError, enroll, finish, oauth, opaque, origin, resource, startFixture,
  wecomOrigin,
} from './browser-enrollment.fixture.mjs';

const [stage, evidence = join(import.meta.dirname, 'report/browser-enrollment.json')] = process.argv.slice(2);
const report = { startedAt: new Date().toISOString(), node: process.version, checks: [] };
const cleanup = [];
let active;
let env;
const approved = accounts.approved;
const submitPath = enroll + '/submit';
const completePath = enroll + '/complete';
const statusPath = enroll + '/status';
const boardMe = '/v1/project/web/me';
const loginPath = '/v1/project/web/login';
const logoutPath = '/v1/project/web/logout';
const requestsPath = '/v1/admin/member-requests';
const reviewPath = '/v1/admin/gitea-member-review';
const directoryRequestsPath = '/v1/internal/directory/member-requests';
const deniedPath = oauth + '/denied';
const invalid = [400, 401, 403, 409, 410, 422];
const unique = value => typeof value === 'string' && value.length > 0;
const attemptUrl = (path, attempt) => path + '?' + new URLSearchParams({ enrollment: attempt });
const attestPath = '/internal/v1/browser-enrollment/attest';

function record(entry) { active?.http.push(entry); }

async function scenario(name, run) {
  const result = { name, outcome: 'failed', http: [] };
  report.checks.push(result);
  active = result;
  const start = performance.now();
  try {
    await run();
    result.outcome = 'passed';
    console.log('PASS', name);
    return true;
  } catch (error) {
    result.error = error instanceof CheckError ? error.message : error.name + (error.code ? ' (' + error.code + ')' : '');
    const missingExport = error instanceof SyntaxError && /does not provide an export named '[\w$]+'/.exec(error.message);
    if (missingExport) result.error += ': ' + missingExport[0];
    console.error('FAIL', name, '—', result.error);
    return false;
  } finally {
    result.ms = Math.round(performance.now() - start);
    active = undefined;
  }
}

function expect(response, statuses, action) {
  const allowed = Array.isArray(statuses) ? statuses : [statuses];
  check(allowed.includes(response.status), action + ': expected HTTP ' + allowed.join('/') + ', got ' + response.status);
  return response;
}
async function json(response, statuses, action) {
  expect(response, statuses, action);
  check(response.headers.get('content-type')?.includes('application/json'), action + ': expected JSON');
  return response.json();
}
function location(response) {
  const raw = response.headers.get('location');
  check(raw, 'redirect had no Location');
  return new URL(raw, origin);
}
function at(response, path, action) {
  expect(response, [302, 303], action);
  const next = location(response);
  check(next.origin === origin && next.pathname === path, action + ': unexpected destination');
  return next;
}
function noCode(response, action) {
  const raw = response.headers.get('location');
  const target = raw && new URL(raw, origin);
  check(!target?.searchParams?.has('code'), action + ': issued an authorization code');
  check(!target || [origin, env.callbackUrl].includes(target.origin), action + ': redirected outside the fixture');
  check(!response.headers.getSetCookie().some(c => c.startsWith(boardCookie + '=wbs_')),
    action + ': unexpectedly issued a board session');
}
function form(fields) { return new URLSearchParams(fields); }

class Browser {
  cookies = new CookieJar();
  constructor(account, { userAgent, board = origin } = {}) {
    this.account = account;
    this.userAgent = userAgent;
    this.board = board;
  }
  async request(input, { method = 'GET', headers = {}, body } = {}) {
    const url = new URL(input, this.board);
    const identityProvider = this.board === wecomOrigin ? env.wecom.url : env.forge.url;
    check([this.board, identityProvider].includes(url.origin), 'browser navigation escaped its local board or IdP');
    const requestHeaders = new Headers(headers);
    if (this.userAgent) requestHeaders.set('User-Agent', this.userAgent);
    const cookies = await this.cookies.getCookieString(url.href);
    if (cookies) requestHeaders.set('Cookie', cookies);
    if (url.origin === env.forge.url) requestHeaders.set('X-Fixture-Gitea-Account', String(this.account.id));
    const response = await fetch(url, {
      method, headers: requestHeaders, body, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    for (const cookie of response.headers.getSetCookie()) await this.cookies.setCookie(cookie, url.href);
    return response;
  }
  get(input, headers) { return this.request(input, { headers }); }
  post(input, body, headers = {}) { return this.request(input, { method: 'POST', headers: { Origin: this.board, ...headers }, body }); }
  json(input, csrf, payload, headers = {}) {
    return this.post(input, payload === undefined ? undefined : JSON.stringify(payload),
      { 'X-Cloister-CSRF': csrf, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers });
  }
  async clone() {
    const browser = new Browser(this.account, { userAgent: this.userAgent, board: this.board });
    browser.cookies = await this.cookies.clone();
    return browser;
  }
}

function newAgent(label) {
  const redirectUrl = new URL('/callback/' + label, env.callbackUrl);
  const state = opaque();
  const name = 'Enrollment Agent ' + label;
  const agent = { name, redirectUrl, state };
  const provider = {
    redirectUrl, clientMetadata: { client_name: name, redirect_uris: [redirectUrl.href], token_endpoint_auth_method: 'none' },
    clientInformation: () => agent.client,
    saveClientInformation: value => { agent.client = value; },
    codeVerifier: () => agent.verifier,
    saveCodeVerifier: value => { agent.verifier = value; },
    state: () => state,
    tokens: () => agent.tokens,
    saveTokens: value => { agent.tokens = value; },
    redirectToAuthorization: value => { agent.authorizationUrl = value; },
  };
  agent.auth = options => auth(provider, {
    serverUrl: resource,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/cloister-mcp', origin),
    fetchFn: fetch,
    ...options,
  });
  return agent;
}

function hidden(html, field) {
  const input = html.match(new RegExp('<input\\b[^>]*\\bname=["\\x27]' + field + '["\\x27][^>]*>', 'i'))?.[0];
  const value = input?.match(/\bvalue=["']([\w.-]+)["']/i)?.[1];
  check(value, 'missing OAuth consent input ' + field);
  return value;
}

async function openConsent(agent, browser) {
  check(await agent.auth() === 'REDIRECT', 'MCP SDK discovery and registration did not reach authorization');
  const url = agent.authorizationUrl;
  check(url.origin === origin && url.pathname === oauth + '/authorize', 'unexpected authorization endpoint');
  check(url.searchParams.get('code_challenge') === challenge(agent.verifier) &&
    url.searchParams.get('code_challenge_method') === 'S256' && url.searchParams.get('state') === agent.state,
  'Agent did not send its own S256 PKCE challenge and state');
  const consent = at(await browser.get(url), oauth + '/consent', 'Agent authorization');
  const page = await browser.get(consent);
  expect(page, 200, 'OAuth consent page');
  const html = await page.text();
  check(html.includes(agent.name) && html.includes(agent.redirectUrl.href), 'consent page did not show this client and callback');
  return { consent, csrf: hidden(html, 'csrf') };
}

async function startConsent(agent, browser) {
  const { consent, csrf } = await openConsent(agent, browser);
  at(await browser.post(consent, form({ decision: 'allow', csrf })), finish, 'initial consent');
}

async function startOAuth(agent, browser) {
  await startConsent(agent, browser);
  const login = at(await browser.get(finish), loginPath, 'Agent handoff to board login');
  check(login.searchParams.get('return') === finish && /^[\w-]{43}$/.test(login.searchParams.get('mcp_attempt') ?? ''),
    'Agent handoff did not include a current enrollment attempt');
  return login;
}

async function giteaCallback(browser, login) {
  const authorize = await browser.get(login);
  expect(authorize, [302, 303], 'Project sent browser to Gitea');
  const target = location(authorize);
  check(target.origin === env.forge.url && target.pathname === '/login/oauth/authorize', 'unexpected identity provider destination');
  const identity = await browser.get(target);
  return at(identity, '/v1/project/web/gitea/callback', 'Gitea returned code to Project');
}

async function giteaLogin(browser, login) {
  const callback = await giteaCallback(browser, login);
  const exchanges = env.forge.exchanges();
  const response = await browser.get(callback);
  check(env.forge.exchanges() === exchanges + 1, 'Project did not perform the expected Gitea PKCE exchange');
  return response;
}

async function wecomTicket(browser) {
  env.wecom.setLogin(browser.account.uid);
  const begin = expect(await browser.get(loginPath + '?return=%2Fboard%2F'), 302, 'WeCom Project starts sign-in');
  const login = location(begin);
  check(login.origin === wecomOrigin && login.pathname === '/v1/access/web/login', 'WeCom Project did not send browser to Access');
  const authorize = location(expect(await browser.get(login), 302, 'WeCom Access starts OAuth'));
  check(authorize.origin === env.wecom.url && authorize.pathname === '/wwlogin/sso/login', 'Access did not send browser to WeCom');
  const callback = location(expect(await browser.get(authorize), 302, 'WeCom returns authorization to Access'));
  check(callback.origin === wecomOrigin && callback.pathname === '/v1/access/web/callback', 'WeCom returned to the wrong Access callback');
  const result = expect(await browser.get(callback), 302, 'WeCom Access validates the member and device');
  const next = location(result);
  check(next.origin === wecomOrigin && ['/board/', '/v1/project/web/session'].includes(next.pathname), 'unexpected WeCom Access result');
  return { result, next };
}

async function wecomLogin(browser) {
  const { result, next } = await wecomTicket(browser);
  return next.pathname === '/board/' ? result : expect(await browser.get(next), 302, 'WeCom Project redeems the browser ticket');
}

async function status(browser, member, headers) {
  const current = await json(await browser.get(statusPath, headers), 200, 'enrollment status');
  check(current.member === member, 'enrollment status exposes a different member');
  for (const key of ['member', 'state', 'approvalId', 'returnTo', 'mcpAttempt', 'csrf', 'pageId']) {
    check(Object.hasOwn(current, key), 'enrollment status is missing ' + key);
  }
  check(!Object.hasOwn(current, 'deviceId') && !Object.hasOwn(current, 'deviceName'),
    'member enrollment status still exposes a device');
  check(unique(current.csrf) && unique(current.pageId) && current.pageId !== current.csrf,
    'enrollment status needs distinct CSRF and tab identifiers');
  const next = new URL(current.returnTo, origin);
  check(next.origin === origin && next.pathname === finish, 'enrollment status has an unexpected continuation');
  return current;
}
async function startEnrollment(label, account, browser = new Browser(account)) {
  const agent = newAgent(label);
  const login = await startOAuth(agent, browser);
  const page = at(await giteaLogin(browser, login), enroll, 'unapproved Gitea member reached enrollment');
  const html = await browser.get(page);
  expect(html, 200, 'enrollment page');
  check(html.headers.get('content-type')?.startsWith('text/html'), 'enrollment page must be HTML');
  const current = await status(browser, account.uid);
  check(current.mcpAttempt === login.searchParams.get('mcp_attempt'), 'Project enrollment lost the Agent attempt identifier');
  check(page.hash.slice(1) === current.pageId && !page.search && current.pageId !== current.mcpAttempt,
    'enrollment redirect must carry only the matching tab identifier in its fragment');
  if (label === 'A') {
    const js = await browser.get(enroll + '/app.js');
    expect(js, 200, 'enrollment JavaScript is served');
    check(js.headers.get('content-type')?.includes('javascript'), 'enrollment script has the wrong content type');
    const enrollmentCookie = (await browser.cookies.getCookies(page.href)).find(c => c.key === 'cloister_enrollment');
    check(enrollmentCookie && enrollmentCookie.value !== current.pageId, 'enrollment fragment exposed the session cookie');
    const withoutCookies = new Browser(account);
    expect(await withoutCookies.get(page), 200, 'enrollment HTML is reachable by pathname');
    expect(await withoutCookies.get(statusPath + '?pageId=' + current.pageId), [401, 403, 410],
      'tab identifier alone cannot authenticate to enrollment');
  }
  const mcp = await json(await browser.get(finish, { 'X-Cloister-Enrollment': current.mcpAttempt }), 200, 'MCP enrollment disclosure');
  check(mcp.clientName === agent.name && mcp.redirectUri === agent.redirectUrl.href && unique(mcp.csrf),
    'MCP enrollment consent disclosed the wrong client, callback or CSRF');
  return { browser, agent, current, mcp, account, page };
}
function preConsent(flow, fields = {}, headers = {}) {
  return flow.browser.post(finish, form({
    enrollment_attempt: flow.current.mcpAttempt, csrf: flow.mcp.csrf,
    member: flow.account.uid, applicant_proof: flow.current.csrf, decision: 'approve_enrollment', ...fields,
  }), headers);
}

function consentInfo(flow) {
  return flow.browser.get(finish, { 'X-Cloister-Enrollment': flow.current.mcpAttempt })
    .then(response => json(response, 200, 'MCP enrollment consent state'));
}

async function expectAttestation(flow, fields, statusCode, label) {
  const offset = active.http.length;
  const response = await preConsent(flow, fields);
  expect(response, statusCode, label);
  noCode(response, label);
  const attestations = active.http.slice(offset).filter(entry => entry.path === attestPath);
  check(attestations.length === 1 && attestations[0].service === 'Project' &&
    attestations[0].method === 'POST' && attestations[0].status === statusCode,
  label + ': MCP did not get the expected live Project attestation');
}

async function submit(flow) {
  const { browser, current } = flow;
  const response = await browser.json(submitPath, current.csrf, {});
  expect(response, [200, 201, 202, 204], 'submit member request with no device fields');
  noCode(response, 'submit member request');
  flow.current = await status(browser, flow.account.uid);
  check(flow.current.state === 'pending' && /^mad_[a-f0-9]{32}$/.test(flow.current.approvalId),
    'submitted member request did not become pending with a valid approval ID');
  await assertNoDevices(flow.account);
  return flow.current;
}
async function preApprove(flow) {
  await expectAttestation(flow, {}, 204, 'explicit MCP pre-consent');
  check((await consentInfo(flow)).preapprovedMember === flow.account.uid, 'MCP did not remember the attested member');
}
async function preApproveAndSubmit(flow) {
  await preApprove(flow);
  return submit(flow);
}

function api(path, options = {}) {
  return fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(10_000), ...options });
}
const adminHeader = () => ({ Authorization: 'Bearer ' + env.adminToken });
function apiJson(path, payload, headers = {}) {
  return api(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload) });
}
async function devices(member) {
  const rows = await json(await api('/v1/admin/devices', { headers: adminHeader() }), 200, 'read Access device list');
  return rows.filter(row => row.org_user_id === member);
}

async function assertNoDevices(account) {
  const rows = await env.db.query('SELECT device_id FROM devices WHERE org_user_id=$1', [account.uid]);
  check(rows.rowCount === 0, 'browser approval created a device for ' + account.uid);
}

async function admissions(account) {
  const { rows } = await env.db.query(`SELECT approval_id, org_user_id, state, invite_id, gitea_policy_approved FROM member_admissions
    WHERE org_user_id=$1 ORDER BY approval_id`, [account.uid]);
  return rows;
}

async function assertAdmission(account, approvalId, state) {
  const rows = await admissions(account);
  check(rows.length === 1 && rows[0].approval_id === approvalId && rows[0].state === state,
    'expected a single ' + state + ' approval for ' + account.uid);
  return rows[0];
}

async function decideMember(flow, action) {
  const id = flow.current.approvalId;
  const answer = await json(await api(`${requestsPath}/${id}/${action}`,
    { method: 'POST', headers: adminHeader() }), 200, 'Access administrator member ' + action);
  const state = { approve: 'approved', reject: 'rejected', revoke: 'revoked' }[action];
  check(answer.approval_id === id && answer.org_user_id === flow.account.uid && answer.state === state,
    'Access changed the wrong member approval or status');
  await assertAdmission(flow.account, id, state);
}

async function decideDevice(device, action) {
  const answer = await json(await api('/v1/admin/devices/' + device + '/' + action,
    { method: 'POST', headers: adminHeader() }), 200, 'Access administrator ' + action);
  const decision = { approve: 'approved', reject: 'rejected', revoke: 'revoked' }[action];
  check(answer.device_id === device && answer.state === decision, 'Access changed the wrong device or state');
  const history = await env.db.query('SELECT event FROM device_events WHERE device_id=$1 ORDER BY id', [device]);
  check(history.rows.some(({ event }) => event.type === 'device.state' && event.device_state === decision),
    'Access device state event did not persist');
  if (action === 'revoke') check(history.rows.at(-1)?.event?.type === 'wipe', 'device revocation did not persist a wipe event');
}

function nativeJoin(code, name) {
  return apiJson('/v1/access/join', { invite_code: code, device: { name, platform: 'macos' } });
}

async function assertNativePending(native, account) {
  check(native.org_user_id === account.uid && native.display_name === account.name && native.device_state === 'pending' &&
    unique(native.device_id) && unique(native.refresh_token) && !native.org_token, 'native join did not return a pending device grant');
  const pending = await json(await apiJson('/v1/access/refresh', { refresh_token: native.refresh_token }),
    403, 'native refresh while waiting for approval');
  check(pending.error === 'device_pending' && !pending.org_token, 'native refresh did not enforce device approval');
}

async function assertNativeApproved(native) {
  const grant = await json(await apiJson('/v1/access/refresh', { refresh_token: native.refresh_token }),
    200, 'native refresh after approval');
  check(grant.device_id === native.device_id && grant.org_user_id === native.org_user_id &&
    grant.device_state === 'approved' && unique(grant.org_token), 'native refresh did not authorize the approved device');
  expect(await api('/v1/access/policy', { headers: { Authorization: 'Bearer ' + grant.org_token } }),
    200, 'Access policy with native organization token');
  return grant;
}

function mcpRequest(method, params, token) {
  return api('/cloister-mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}
const initialize = token => mcpRequest('initialize', {
  protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Enrollment acceptance Agent', version: '1' },
}, token);

async function assertNoPrivileges(flow) {
  const { browser, account } = flow;
  expect(await browser.get(boardMe), 401, 'unenrolled browser member identity');
  expect(await browser.get('/v1/projects'), 401, 'unenrolled browser project list');
  const anonymous = await initialize();
  expect(anonymous, 401, 'unauthenticated MCP');
  check(anonymous.headers.get('www-authenticate')?.includes('resource_metadata='), 'missing standard MCP OAuth challenge');
  const session = (await browser.cookies.getCookies(origin + '/')).find(cookie => cookie.key === boardCookie);
  check(!session, 'enrollment browser has a member board cookie before approval');
  const sessionCount = await env.db.query(`SELECT count(*)::int AS n FROM web_sessions
    WHERE org_user_id=$1 AND web_auth_method IS DISTINCT FROM 'wecom'`, [account.uid]);
  check(sessionCount.rows[0].n === 0, 'Project persisted a Gitea session before approval');
  const grant = env.mcpState.prepare('SELECT count(*) AS n FROM oauth_grants WHERE uid=?').get(account.uid);
  check(grant.n === 0, 'MCP persisted a member grant before approval');
  check(!env.received.has(flow.agent.redirectUrl.pathname) && !flow.agent.tokens,
    'Agent received a callback or tokens before approval');
}

async function deliverCallback(response, agent) {
  expect(response, 303, 'MCP returned to the original Agent');
  const target = location(response);
  check(target.origin + target.pathname === agent.redirectUrl.href &&
    target.searchParams.get('state') === agent.state && target.searchParams.get('iss') === origin + oauth,
  'authorization response lost the original redirect, state or issuer');
  expect(await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }), 200, 'Agent loopback callback');
  const arrived = env.received.get(target.pathname);
  check(arrived?.toString() === target.searchParams.toString(), 'original Agent did not receive its own authorization response');
  return arrived;
}

async function callbackCode(response, agent) {
  const arrived = await deliverCallback(response, agent);
  check(unique(arrived.get('code')) && !arrived.has('error'), 'approved Agent did not receive an authorization code');
  return arrived.get('code');
}

async function memberConfirmation(account, agent, page) {
  expect(page, 200, 'ordinary MCP member confirmation page');
  const html = await page.text();
  check(html.includes(account.uid) && html.includes(agent.redirectUrl.href),
    'member confirmation displayed the wrong identity or callback');
  return hidden(html, 'csrf');
}

async function confirmMember(browser, account, agent, page) {
  const csrf = await memberConfirmation(account, agent, page);
  return browser.post(finish, form({ decision: 'allow', csrf }));
}

async function assertClientDenied(response, agent) {
  noCode(response, 'OAuth client denial');
  const arrived = await deliverCallback(response, agent);
  check(arrived.get('error') === 'access_denied' && !arrived.has('code'), 'denial callback did not report access_denied');
}

async function assertDenied(browser, agent, attempt) {
  const url = attemptUrl(deniedPath, attempt);
  const wrong = await browser.get(attemptUrl(deniedPath, opaque()));
  expect(wrong, 400, 'denial with another attempt');
  noCode(wrong, 'denial with another attempt');
  const unbound = await new Browser(browser.account).get(url);
  expect(unbound, 400, 'denial without its browser session');
  noCode(unbound, 'denial without its browser session');
  const replayBrowser = await browser.clone();
  await assertClientDenied(await browser.get(url), agent);
  const replay = await replayBrowser.get(url);
  expect(replay, 400, 'denial replay');
  noCode(replay, 'denial replay');
}

function exchange(agent, code, fields = {}) {
  return api(oauth + '/token', { method: 'POST', body: form({
    grant_type: 'authorization_code', client_id: agent.client.client_id, redirect_uri: agent.redirectUrl.href,
    code, code_verifier: agent.verifier, resource, ...fields,
  }) });
}
function refreshAgent(agent) {
  return api(oauth + '/token', { method: 'POST', body: form({
    grant_type: 'refresh_token', client_id: agent.client.client_id, refresh_token: agent.tokens.refresh_token, resource,
  }) });
}
async function invalidGrant(response, action) {
  const error = await json(response, 400, action);
  check(error.error === 'invalid_grant', action + ': expected invalid_grant');
}
async function redeem(agent, code, account, displayName) {
  check(await agent.auth({ authorizationCode: code }) === 'AUTHORIZED' && unique(agent.tokens?.access_token),
    'original Agent PKCE exchange through the MCP SDK failed');
  await assertWhoami(agent.tokens.access_token, account, displayName);
}
async function assertWhoami(token, account, displayName = account === approved ? account.name : account.uid) {
  expect(await initialize(token), 200, 'authenticated MCP initialization');
  const result = await json(await mcpRequest('tools/call', { name: 'whoami', arguments: {} }, token),
    200, 'real MCP whoami');
  const content = result.result?.content?.[0];
  check(!result.result?.isError && !result.error && content?.type === 'text', 'MCP whoami tool failed');
  const who = JSON.parse(content.text);
  check(who.platform === 'cloister' && who.member === account.uid && who.user_id === account.uid &&
    who.display_name === displayName,
    'MCP whoami did not resolve the original Gitea-mapped member');
}

async function sessionBinding(browser) {
  const cookie = (await browser.cookies.getCookies(browser.board + '/')).find(c => c.key === boardCookie);
  check(cookie, 'browser is missing the live board session cookie');
  const sessionHash = createHash('sha256').update(cookie.value).digest('hex');
  const session = await env.db.query(`SELECT org_user_id, enrollment_attempt, enrollment_device_id, member_approval_id, web_auth_method
    FROM web_sessions WHERE session_hash=$1`, [sessionHash]);
  check(session.rowCount === 1, 'board cookie was not persisted as a session');
  return { cookie, row: session.rows[0] };
}

async function boardSessionOnFlow(flow, boardBrowser) {
  const { cookie } = await sessionBinding(boardBrowser);
  const browser = await flow.browser.clone();
  await browser.cookies.setCookie(cookie.toString(), origin);
  return browser;
}

async function assertMemberSession(browser, account, approvalId, attempt = null) {
  const me = await json(await browser.get(boardMe), 200, 'member board identity');
  check(me.user_id === account.uid && (me.enrollment_attempt ?? null) === attempt,
    'board identity lost the member or its exact enrollment attempt');
  const { row } = await sessionBinding(browser);
  check(row.org_user_id === account.uid && row.enrollment_attempt === attempt &&
    row.member_approval_id === approvalId && row.enrollment_device_id === null,
  'board session is not bound to the approved member and its own attempt without a device');
}

async function assertWecomSession(browser, action) {
  const me = await json(await browser.get(boardMe), 200, action + ' board identity');
  check(me.user_id === browser.account.uid && me.provider === 'wecom', action + ': incorrect WeCom identity');
  expect(await browser.get('/v1/projects'), 200, action + ' project access');
  const { row } = await sessionBinding(browser);
  check(row.web_auth_method === 'wecom' && row.member_approval_id === null && row.enrollment_attempt === null,
    action + ': session did not retain WeCom device authorization');
}

async function complete(flow, extras) {
  const { browser, current } = flow;
  let response = await browser.json(completePath, current.csrf, extras ?? {});
  if (extras && [400, 403, 422].includes(response.status)) {
    noCode(response, 'rejected completion overrides');
    response = await browser.json(completePath, current.csrf, {});
  }
  const result = await json(response, 200, 'complete approved browser enrollment');
  const next = new URL(result.next, origin);
  check(next.origin === origin && next.pathname === finish &&
    next.searchParams.get('enrollment') === flow.current.mcpAttempt && [...next.searchParams.keys()].length === 1,
  'completion did not bind the continuation to the original MCP attempt');
  const cookie = response.headers.getSetCookie().find(c => c.startsWith(boardCookie + '=wbs_'));
  check(cookie && /;\s*HttpOnly/i.test(cookie) && /;\s*Secure/i.test(cookie), 'completion did not issue a secure HttpOnly board cookie');
  await assertMemberSession(browser, flow.account, current.approvalId, current.mcpAttempt);
  await assertNoDevices(flow.account);
  return next;
}

async function expireProjectEnrollment(flow) {
  const changed = await env.db.query(`UPDATE project_member_enrollments
    SET expires_at=clock_timestamp()-interval '1 second' WHERE org_user_id=$1 AND mcp_attempt=$2`,
  [flow.account.uid, flow.current.mcpAttempt]);
  check(changed.rowCount === 1, 'fixture did not advance the exact Project enrollment deadline');
}
async function mcpEnrollmentBinding(browser) {
  const cookie = (await browser.cookies.getCookies(origin + finish)).find(c => c.key === 'cloister_mcp_oauth');
  check(cookie, 'fixture has no MCP browser cookie to identify its deadline');
  const binding = challenge(cookie.value);
  return ['finish.' + challenge(binding), binding];
}

async function assertApprovalWindow(flow) {
  const day = 24 * 3600;
  const mcp = env.mcpState.prepare('SELECT expires FROM oauth_pending WHERE id=? AND binding=?')
    .get(...await mcpEnrollmentBinding(flow.browser));
  const mcpLeft = mcp?.expires - Math.floor(Date.now() / 1000);
  check(mcpLeft > day - 60 && mcpLeft <= day, 'MCP did not keep the original Agent live for the 24-hour approval window');
  const project = await env.db.query(`SELECT extract(epoch FROM expires_at - clock_timestamp())::float AS remaining
    FROM project_member_enrollments WHERE org_user_id=$1 AND mcp_attempt=$2`, [flow.account.uid, flow.current.mcpAttempt]);
  const projectLeft = project.rows[0]?.remaining;
  check(project.rowCount === 1 && projectLeft > day - 60 && projectLeft <= day,
    'Project did not keep the original enrollment live for the 24-hour approval window');
}

async function expireMcpEnrollment(browser) {
  const changed = env.mcpState.prepare(
    'UPDATE oauth_pending SET expires=0 WHERE id=? AND binding=?'
  ).run(...await mcpEnrollmentBinding(browser));
  check(changed.changes === 1, 'fixture did not advance the exact MCP enrollment deadline');
}

async function verifyAccountSwitch() {
  const flow = await startEnrollment('account-switch', accounts.switched);
  await preApproveAndSubmit(flow);
  await decideMember(flow, 'approve');
  flow.browser.account = approved;
  const signed = await giteaLogin(flow.browser, loginPath + '?return=%2Fboard%2F');
  at(signed, '/board/', 'same browser switched to a different Gitea account');
  const me = await json(await flow.browser.get(boardMe), 200, 'switched board identity');
  check(me.user_id === approved.uid && me.user_id !== flow.account.uid, 'browser did not actually change board identity');
  const stale = await flow.browser.get(statusPath);
  expect(stale, [401, 403, 410], 'stale enrollment status after account switch');
  const response = await flow.browser.json(completePath, flow.current.csrf, {});
  expect(response, invalid, 'old enrollment completion after account switch');
  noCode(response, 'old completion after account switch');
  const finishResponse = await flow.browser.get(finish + '?enrollment=' + flow.current.mcpAttempt);
  expect(finishResponse, invalid, 'MCP detects switched member on enrollment return');
  noCode(finishResponse, 'MCP account switch');
  check((await env.db.query('SELECT 1 FROM web_sessions WHERE org_user_id=$1', [flow.account.uid])).rowCount === 0,
    'switching accounts created a session for the original applicant');
}

async function verifyTampering() {
  const flow = await startEnrollment('payload', accounts.tampered);
  const replacement = env.callbackUrl + '/callback/replacement';
  const fields = {
    member: approved.uid, redirect: replacement, redirectUri: replacement, returnTo: replacement,
  };
  const modified = await flow.browser.json(submitPath, flow.current.csrf, fields);
  expect(modified, [400, 403, 422], 'submission with member and redirect overrides');
  noCode(modified, 'tampered member submission');
  await assertNoDevices(flow.account);
  check((await admissions(flow.account)).length === 0 && (await admissions(approved)).length === 1,
    'tampered submission wrote an approval for either member');

  await preApproveAndSubmit(flow);
  expect(await preConsent(flow, { member: approved.uid }), [400, 403], 'MCP pre-consent member replacement');
  const disclosure = await json(await flow.browser.get(finish, { 'X-Cloister-Enrollment': flow.current.mcpAttempt }),
    200, 'MCP client after member tampering');
  check(disclosure.redirectUri === flow.agent.redirectUrl.href, 'client redirect changed after a tampered request');

  await decideMember(flow, 'approve');
  const tamperedFinish = new URL(finish, origin);
  tamperedFinish.search = form({ enrollment: flow.current.mcpAttempt, redirect_uri: replacement });
  const response = await flow.browser.get(tamperedFinish);
  expect(response, [400, 403], 'MCP rejects extra redirect parameter');
  noCode(response, 'tampered MCP callback');
  const next = await complete(flow, fields);
  const code = await callbackCode(await flow.browser.get(next), flow.agent);
  check(!env.received.has('/callback/replacement'), 'replacement loopback callback received a request');
  await redeem(flow.agent, code, flow.account);
}

async function directoryTool(token, name, args, denied = false) {
  const action = 'MCP directory tool ' + name;
  const response = await json(await mcpRequest('tools/call', {
    name: 'cloister_directory_' + name, arguments: args,
  }, token), 200, action);
  const content = response.result?.content?.[0];
  check(!response.error && content?.type === 'text' && Boolean(response.result.isError) === denied,
    action + ': unexpected tool result');
  if (!denied) return JSON.parse(content.text);
}

async function directoryInvite(token, account, department) {
  const invite = await directoryTool(token, 'invite', { org_user_id: account.uid, display_name: account.name, department });
  check(invite.org_user_id === account.uid && invite.state === 'open' && invite.pickup_state === 'pending' &&
    unique(invite.pickup_url) && !Object.hasOwn(invite, 'code'), 'directory tool did not create a private pickup link');
  const pickup = new URL(invite.pickup_url);
  check(pickup.origin === origin && pickup.pathname === '/v1/access/directory/pickup' &&
    pickup.searchParams.get('invite') === invite.invite_id, 'directory invite returned the wrong pickup URL');
  return { id: invite.invite_id, pickup };
}

async function approveDirectoryDevice(token, invite, account, device) {
  const pending = await directoryTool(token, 'invite_status', { invite_id: invite.id });
  check(pending.org_user_id === account.uid && pending.state === 'used' && pending.device_state === 'pending',
    'directory administrator did not see the invited member’s pending device');
  const approval = await directoryTool(token, 'device_approve', { invite_id: invite.id });
  check(approval.invite_id === invite.id && approval.org_user_id === account.uid && approval.device_state === 'approved',
    'directory administrator did not approve the invited member');
  const rows = await devices(account.uid);
  check(rows.length === 1 && rows[0].device_id === device && rows[0].state === 'approved',
    'directory approval did not change the original device');
}

function directMcpDestination(login, response) {
  const attempt = login.searchParams.get('mcp_attempt');
  const destination = at(response, finish, 'authorized member skipped enrollment');
  check(destination.search === '?' + new URLSearchParams({ enrollment: attempt }),
    'direct login lost the original Agent attempt');
  return destination;
}

async function authorizeApproved(label, browser, { signedIn = false } = {}) {
  const agent = newAgent(label);
  let attempt = null;
  let destination = finish;
  if (signedIn) {
    await startConsent(agent, browser);
  } else {
    const login = await startOAuth(agent, browser);
    attempt = login.searchParams.get('mcp_attempt');
    destination = directMcpDestination(login, await giteaLogin(browser, login));
  }
  const code = await callbackCode(await confirmMember(browser, browser.account, agent, await browser.get(destination)), agent);
  return { agent, code, attempt };
}

async function assertRevokedBrowser(browser, label) {
  expect(await browser.get(boardMe), 401, label + ' board identity');
  expect(await browser.get('/v1/projects'), 401, label + ' project access');
}

async function legacyBrowser(entry) {
  const browser = new Browser(entry.account);
  await browser.cookies.setCookie(`${boardCookie}=${entry.cookie}; Path=/; Secure; HttpOnly`, origin);
  return browser;
}

async function expectReviewSetting(response, required, action) {
  const body = await json(response, 200, action);
  check(typeof body === 'object' && body !== null && body.required === required,
    action + ': expected required to be ' + required);
}

function updateReview(required, headers = adminHeader()) {
  return api(reviewPath, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ required }) });
}

async function setReviewWithRetries(required) {
  const results = await Promise.all([updateReview(required), updateReview(required)]);
  for (const response of results) await expectReviewSetting(response, required, 'concurrent site setting update');
  await expectReviewSetting(await updateReview(required), required, 'retry site setting update');
  await expectReviewSetting(await api(reviewPath, { headers: adminHeader() }), required, 'read persisted site setting');
}

async function assertReviewLockConflict(browser) {
  const { cookie } = await sessionBinding(browser);
  const hash = createHash('sha256').update(cookie.value).digest('hex');
  const connection = await env.db.connect();
  try {
    await connection.query('BEGIN');
    const locked = await connection.query('SELECT 1 FROM web_sessions WHERE session_hash=$1 FOR UPDATE', [hash]);
    check(locked.rowCount === 1, 'could not lock the active policy session for the conflict check');
    const result = await json(await updateReview(true), 409, 're-enable while a policy session is locked');
    check(result.error === 'conflict', 're-enable did not return a retryable conflict');
    await expectReviewSetting(await api(reviewPath, { headers: adminHeader() }), false, 'setting after rolled-back update');
  } finally {
    try { await connection.query('ROLLBACK'); } finally { connection.release(); }
  }
}

async function enrollmentSideEffectCounts() {
  const { rows: [counts] } = await env.db.query(`SELECT (SELECT count(*) FROM projects) AS projects,
    (SELECT count(*) FROM project_members) AS memberships, (SELECT count(*) FROM devices) AS devices`);
  return counts;
}

async function verifyMemberReview() {
  const { lcdt, reviewPending, activationDecision: manualAccount } = accounts;
  const manualBrowser = new Browser(manualAccount);
  let manualGrant, manualApproval, pending, before, project;
  let direct, pendingGrant, unredeemed;

  await scenario('Gitea member review defaults to required and an ordinary board session cannot read or change it', async () => {
    // The regression cases share a loopback IP and can exhaust a replica's per-IP registration limit.
    await env.switchMcpReplica();
    await expectReviewSetting(await api(reviewPath, { headers: adminHeader() }), true, 'default site setting');
    await json(await apiJson('/v1/admin/invites', { org_user_id: lcdt.uid, display_name: lcdt.name }, adminHeader()),
      201, 'provision the local lcdt fixture');
    const fresh = await startEnrollment('review-lcdt-default', lcdt);
    check(fresh.current.state === 'new' && fresh.current.approvalId === null, 'mapped lcdt skipped default review');
    await assertNoPrivileges(fresh);

    [manualApproval] = await admissions(manualAccount);
    check(manualApproval?.state === 'approved' && manualApproval.gitea_policy_approved === null,
      'manual approval should have no Gitea policy marker');
    // A v0.1.5 directory approval can carry this actor name without a policy marker.
    await env.db.query('UPDATE member_admissions SET decided_by=$1 WHERE approval_id=$2',
      ['policy:gitea-provisioned', manualApproval.approval_id]);
    manualGrant = await authorizeApproved('review-manual', manualBrowser);
    await redeem(manualGrant.agent, manualGrant.code, manualAccount);
    const headers = { Origin: origin, 'X-Cloister-Web': '1' };
    expect(await manualBrowser.get(reviewPath, headers), [401, 403], 'ordinary board cookie reads site setting');
    const response = await manualBrowser.request(reviewPath, {
      method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ required: false }),
    });
    expect(response, [401, 403], 'ordinary board cookie changes site setting');
    expect(await updateReview(false, {}), 401, 'anonymous caller changes site setting');
    await expectReviewSetting(await api(reviewPath, { headers: adminHeader() }), true, 'setting after rejected writes');

    project = await json(await manualBrowser.post('/v1/projects', JSON.stringify({ name: 'Private review fixture project' }),
      { 'Content-Type': 'application/json', 'X-Cloister-Web': '1' }), 201, 'create an unrelated private project');
    const list = await json(await manualBrowser.get('/v1/projects'), 200, 'private project is visible to its owner');
    check(list.projects.some(row => row.id === project.id && row.role === 'owner'), 'private project is missing its owner');
    pending = await startEnrollment('review-pending-default', reviewPending);
    await submit(pending);
    await assertNoPrivileges(pending);
    before = await enrollmentSideEffectCounts();
  });

  await scenario('Concurrent disable and retry admit mapped lcdt and an existing pending member by OAuth without project or device changes', async () => {
    check(before && pending, 'requires the pending member and private project fixtures');
    // A Gitea login initiated with review on must use the policy in effect when its callback is handled.
    const attempts = [];
    for (const label of ['review-lcdt-direct', 'review-lcdt-parallel']) {
      const browser = new Browser(lcdt);
      const agent = newAgent(label);
      const login = await startOAuth(agent, browser);
      attempts.push({ browser, agent, login, callback: await giteaCallback(browser, login) });
    }
    await setReviewWithRetries(false);
    const exchanges = env.forge.exchanges();
    const callbacks = await Promise.all(attempts.map(({ browser, callback }) => browser.get(callback)));
    check(env.forge.exchanges() === exchanges + attempts.length, 'both Gitea callbacks must exchange their own code');
    const grants = [];
    for (const [i, { agent, browser, login }] of attempts.entries()) {
      const destination = directMcpDestination(login, callbacks[i]);
      const code = await callbackCode(await confirmMember(browser, lcdt, agent, await browser.get(destination)), agent);
      grants.push({ agent, browser, code });
    }
    [direct, unredeemed] = grants;
    await redeem(direct.agent, direct.code, lcdt);

    // Resume the original pending browser and Agent after a fresh Gitea exchange.
    const { browser, agent, current } = pending;
    const stale = await browser.json(completePath, current.csrf, {});
    expect(stale, [403, 409, 410], 'pending proof cannot replace fresh Gitea sign-in');
    noCode(stale, 'pending proof without fresh Gitea sign-in');
    await assertNoPrivileges(pending);
    const view = await status(browser, reviewPending.uid, { 'X-Cloister-Enrollment-Reauth': '1' });
    const reauth = new URL(view.reauth, origin);
    check(view.state === 'pending' && view.approvalId === current.approvalId && view.reauthRequired === true &&
      reauth.origin === origin && reauth.pathname === loginPath && reauth.searchParams.get('reauth') === current.pageId,
    'pending browser did not receive a reauthentication link for its own tab');
    const destination = at(await giteaLogin(browser, reauth), finish, 'pending member resumed original OAuth');
    check(destination.search === '?' + new URLSearchParams({ enrollment: current.mcpAttempt }),
      'pending reauthentication lost its original MCP attempt');
    const code = await callbackCode(await confirmMember(browser, reviewPending, agent, await browser.get(destination)), agent);
    await redeem(agent, code, reviewPending);
    pendingGrant = { browser, agent };
    for (const account of [lcdt, reviewPending]) {
      await assertNoDevices(account);
      const rows = await admissions(account);
      check(rows.length === 1 && rows[0].state === 'approved' && rows[0].gitea_policy_approved === true,
        'expected one explicitly marked policy approval for ' + account.uid);
    }
    for (const { browser } of [direct, unredeemed, pendingGrant]) {
      const list = await json(await browser.get('/v1/projects'), 200, 'project list after policy admission');
      check(Array.isArray(list.projects) && list.projects.length === 0, 'policy admission gave project visibility');
      expect(await browser.get('/v1/projects/' + project.id + '/board'), [403, 404], 'policy member opens a private project');
    }
    const after = await enrollmentSideEffectCounts();
    check(after.projects === before.projects && after.memberships === before.memberships && after.devices === before.devices,
      'policy admission changed project, membership or device counts');
  });

  await scenario('Review off still requires initial OAuth client consent and final identity confirmation', async () => {
    await expectReviewSetting(await api(reviewPath, { headers: adminHeader() }), false, 'review is off during consent checks');
    const early = newAgent('review-deny-client');
    const browser = new Browser(lcdt);
    const exchanges = env.forge.exchanges();
    const { consent, csrf } = await openConsent(early, browser);
    await assertClientDenied(await browser.post(consent, form({ decision: 'deny', csrf })), early);
    const noConsent = await browser.get(finish);
    expect(noConsent, 400, 'no OAuth finish after refusing initial consent');
    noCode(noConsent, 'OAuth finish after refusing initial consent');
    check(env.forge.exchanges() === exchanges, 'refusing initial consent reached Gitea');
    await assertRevokedBrowser(browser, 'initial OAuth consent refused');

    const agent = newAgent('review-deny-final');
    const login = await startOAuth(agent, browser);
    const destination = directMcpDestination(login, await giteaLogin(browser, login));
    const page = await browser.get(destination);
    noCode(page, 'final member confirmation before an explicit decision');
    const confirmation = await memberConfirmation(lcdt, agent, page);
    await assertClientDenied(await browser.post(finish, form({ decision: 'deny', csrf: confirmation })), agent);
    const replay = await browser.post(finish, form({ decision: 'allow', csrf: confirmation }));
    expect(replay, [400, 403], 'cannot replay an explicit client refusal as approval');
    noCode(replay, 'final confirmation replay after refusal');
  });

  await scenario('Review off keeps rejected, revoked, departed and unmapped Gitea identities blocked', async () => {
    await expectReviewSetting(await api(reviewPath, { headers: adminHeader() }), false, 'review is off during denial checks');
    for (const [account, decision] of [[accounts.rejected, 'rejected'], [accounts.shared, 'revoked'],
      [accounts.departed, null], [accounts.unmapped, null]]) {
      if (decision) check((await admissions(account))[0]?.state === decision, 'requires a ' + decision + ' fixture');
      const browser = new Browser(account);
      const agent = newAgent('review-denied-' + account.id);
      const login = await startOAuth(agent, browser);
      const response = await giteaLogin(browser, login);
      noCode(response, 'ineligible identity after disabling review');
      at(response, deniedPath, 'ineligible identity after disabling review');
      await assertRevokedBrowser(browser, 'ineligible identity after disabling review');
      await assertDenied(browser, agent, login.searchParams.get('mcp_attempt'));
    }
  });

  await scenario('Concurrent re-enable preserves manual approval and invalidates policy cookies, tokens and unused codes', async () => {
    check(direct && pendingGrant?.agent && unredeemed && manualGrant, 'requires both policy and manual grants');
    await assertReviewLockConflict(direct.browser);
    await assertWhoami(direct.agent.tokens.access_token, lcdt);
    await assertWhoami(pendingGrant.agent.tokens.access_token, reviewPending);
    const wecom = new Browser(reviewPending, { board: wecomOrigin });
    const invite = await json(await apiJson('/v1/admin/invites',
      { org_user_id: reviewPending.uid, display_name: reviewPending.name }, adminHeader()), 201, 'invite a native device for the same member');
    const native = await json(await nativeJoin(invite.code, 'Independent WeCom device'), 200, 'register the native device');
    await assertNativePending(native, reviewPending);
    check(location(await wecomLogin(wecom)).searchParams.get('login_error') === 'not_member',
      'policy approval allowed WeCom sign-in while the device was pending');
    await assertRevokedBrowser(wecom, 'pending WeCom device during Gitea policy approval');
    await decideDevice(native.device_id, 'approve');
    await wecomLogin(wecom);
    await assertWecomSession(wecom, 'independent device-approved session before re-enable');
    await setReviewWithRetries(true);
    await assertWecomSession(wecom, 'independent device-approved session after re-enable');
    for (const { browser } of [direct, pendingGrant, unredeemed]) await assertRevokedBrowser(browser, 'policy session after re-enable');
    expect(await initialize(direct.agent.tokens.access_token), 401, 'policy access token after re-enable');
    await invalidGrant(await refreshAgent(pendingGrant.agent), 'policy refresh token after re-enable');
    await assertMemberSession(manualBrowser, manualAccount, manualApproval.approval_id, manualGrant.attempt);
    await assertAdmission(manualAccount, manualApproval.approval_id, 'approved');
    await assertWhoami(manualGrant.agent.tokens.access_token, manualAccount);

    for (const account of [lcdt, reviewPending]) {
      const flow = await startEnrollment('review-required-again-' + account.id, account);
      const row = await assertAdmission(account, flow.current.approvalId, 'pending');
      check(flow.current.state === 'pending' && row.gitea_policy_approved === null,
        're-enabling review did not clear the policy decision and retain the pending request');
      await assertRevokedBrowser(flow.browser, 'policy member waiting for review again');
      if (account === reviewPending) {
        const browser = await boardSessionOnFlow(flow, wecom);
        const response = await browser.get(attemptUrl(finish, flow.current.mcpAttempt));
        const result = response.status === 200 ? await confirmMember(browser, account, flow.agent, response) : response;
        expect(result, 403, 'independent WeCom session cannot finish a pending Gitea enrollment');
        noCode(result, 'WeCom session on pending Gitea enrollment');
      }
    }

    await decideDevice(native.device_id, 'revoke');
    await assertRevokedBrowser(wecom, 'pending member after independent WeCom device revocation');

    // Keep the unused code untouched until a new policy approval makes the same member eligible again.
    await setReviewWithRetries(false);
    const retry = await authorizeApproved('review-lcdt-after-second-disable', new Browser(lcdt));
    await redeem(retry.agent, retry.code, lcdt);
    for (const { browser } of [direct, pendingGrant, unredeemed]) await assertRevokedBrowser(browser, 'policy cookie during a second disable');
    expect(await initialize(direct.agent.tokens.access_token), 401, 'old access token after a new policy approval');
    await invalidGrant(await exchange(unredeemed.agent, unredeemed.code), 'old unused code after a new policy approval');
    await setReviewWithRetries(true);
    expect(await initialize(retry.agent.tokens.access_token), 401, 'second policy access token after re-enabling review');

    const fresh = await startEnrollment('review-lcdt-manual', lcdt);
    await preApproveAndSubmit(fresh);
    await decideMember(fresh, 'approve');
    check((await assertAdmission(lcdt, fresh.current.approvalId, 'approved')).gitea_policy_approved === null,
      'manual reapproval inherited the prior policy marker');
    const next = await complete(fresh);
    await redeem(fresh.agent, await callbackCode(await fresh.browser.get(next), fresh.agent), lcdt);
    await assertRevokedBrowser(direct.browser, 'old policy cookie after manual approval');
    expect(await initialize(direct.agent.tokens.access_token), 401, 'old policy token after manual approval');
  });
}

async function sourceFingerprint() {
  const root = join(import.meta.dirname, '..');
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'e2e/browser-enrollment.*', 'contracts', 'services/access', 'services/project', 'services/cloister-mcp',
    'e2e/fake-wecom.ts', 'services/gitea-mcp/oauth-store.mjs', 'services/sync/migrations'], { cwd: root, encoding: 'utf8' });
  const hash = createHash('sha256');
  for (const path of [...new Set(paths.split('\0').filter(Boolean))].sort()) {
    const contents = await readFile(join(root, path));
    hash.update(path + '\0' + contents.length + '\0').update(contents);
  }
  return hash.digest('hex');
}

const ready = await scenario('Temporary PostgreSQL, real services and Access administrator fixture', async () => {
  check(stage, 'run the acceptance shell to create a private PostgreSQL cluster');
  report.revision = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
  report.sourceSha256 = await sourceFingerprint();
  env = await startFixture(stage, cleanup, record);
  expect(await api('/v1/health'), 200, 'Project health');
  const attempt = await api('/v1/admin/devices/fixture-existing/approve', { method: 'POST' });
  expect(attempt, 401, 'non-admin cannot approve devices');
  expect(await api(requestsPath), 401, 'non-admin cannot list member requests');
});

if (ready) {
  let oldBearer;
  let secondAdminBearer;
  const directoryBrowser = new Browser(approved);
  await scenario('Verified-release keeps Gitea sign-in, member requests and approval closed before the first baseline', async () => {
    const marker = await env.db.query('SELECT 1 FROM member_admission_baseline');
    check(marker.rowCount === 0, 'starting Project in verified-release mode activated the baseline');
    for (const account of [accounts.activation, approved]) {
      const browser = new Browser(account);
      const login = await browser.get(loginPath + '?return=%2Fboard%2F');
      expect(login, 503, 'Gitea sign-in before activation');
      noCode(login, 'Gitea sign-in before activation');
      await assertRevokedBrowser(browser, 'Gitea login before activation');
    }
    const { token, proof, approvalId } = env.activation;
    const browser = new Browser(accounts.activation);
    await browser.cookies.setCookie(`cloister_enrollment=${token}; Path=/v1/project/web; Secure; HttpOnly`, origin);
    for (const path of [submitPath, completePath]) {
      const result = await browser.json(path, proof, {});
      expect(result, 503, path + ' before activation');
      noCode(result, path + ' before activation');
    }
    const response = await api(`${requestsPath}/${approvalId}/approve`, { method: 'POST', headers: adminHeader() });
    expect(response, 503, 'site administrator approval before activation');
    await assertAdmission(accounts.activationDecision, approvalId, 'pending');
    check((await admissions(accounts.activation)).length === 0, 'inactive submit created a member request');
    const sideEffects = await env.db.query(`SELECT org_user_id FROM users WHERE org_user_id=ANY($1::text[])
      UNION ALL SELECT org_user_id FROM web_sessions WHERE org_user_id=ANY($1::text[])`,
    [[accounts.activation.uid, accounts.activationDecision.uid]]);
    check(sideEffects.rowCount === 0, 'inactive member write created a user or board session');
  });

  await scenario('Verified-release baseline rolls back atomically and concurrent activation opens it once', async () => {
    const initial = await env.db.query('SELECT count(*)::int AS n FROM web_sessions WHERE revoked_at IS NOT NULL');
    // Fail the final marker INSERT in the real transaction without changing the implementation.
    await env.db.query('ALTER TABLE member_admission_baseline ADD CONSTRAINT fixture_refuse_activation CHECK (NOT singleton)');
    let rejected = false;
    try {
      await env.ensureBaseline();
    } catch (error) {
      check(error.code === '23514' && error.constraint === 'fixture_refuse_activation', 'baseline failed before writing its marker');
      rejected = true;
    } finally {
      await env.db.query('ALTER TABLE member_admission_baseline DROP CONSTRAINT fixture_refuse_activation');
    }
    check(rejected, 'baseline was expected to fail when inserting its marker');
    const rolledBack = (await env.db.query(`SELECT (SELECT count(*) FROM member_admission_baseline)::int AS markers,
      (SELECT count(*) FROM member_admissions WHERE state='approved')::int AS approvals,
      (SELECT count(*) FROM web_sessions WHERE member_approval_id IS NOT NULL OR web_auth_method IS NOT NULL)::int AS converted,
      (SELECT count(*) FROM web_sessions WHERE revoked_at IS NOT NULL)::int AS revoked`)).rows[0];
    check(rolledBack.markers === 0 && rolledBack.approvals === 0 && rolledBack.converted === 0 &&
      rolledBack.revoked === initial.rows[0].n, 'failed baseline left changes to approvals, sessions or activation');
    expect(await new Browser(accounts.activation).get(loginPath), 503, 'Gitea stays closed after failed activation');

    await Promise.all([env.ensureBaseline(), env.ensureBaseline()]);
    check((await env.db.query('SELECT 1 FROM member_admission_baseline')).rowCount === 1,
      'concurrent baseline did not leave exactly one activation marker');
    await decideMember({ account: accounts.activationDecision, current: env.activation }, 'approve');
    const approvedBrowser = new Browser(accounts.activationDecision);
    at(await giteaLogin(approvedBrowser, loginPath + '?return=%2Fboard%2F'), '/board/', 'Gitea member can sign in after activation and approval');
    await assertMemberSession(approvedBrowser, accounts.activationDecision, env.activation.approvalId);
    const flow = await startEnrollment('after-activation', accounts.activation);
    await preApproveAndSubmit(flow);
    await assertAdmission(flow.account, flow.current.approvalId, 'pending');
    await assertNoPrivileges(flow);
  });

  await scenario('Concurrent upgrade baseline only admits uniquely mapped legacy members with eligible devices', async () => {
    const { sessions } = env.legacy;
    const [approval] = await admissions(approved);
    check(approval?.state === 'approved', 'the migration did not grandfather the approved member');
    await assertAdmission(approved, approval.approval_id, 'approved');
    for (const [key, entry] of Object.entries(sessions)) {
      const browser = await legacyBrowser(entry);
      if (key === 'ordinary' || key === 'bound') {
        const me = await json(await browser.get(boardMe), 200, 'valid legacy board session ' + key);
        const { row } = await sessionBinding(browser);
        check(me.user_id === approved.uid && (me.enrollment_attempt ?? null) === entry.attempt &&
          row.member_approval_id === approval.approval_id && row.enrollment_attempt === entry.attempt &&
          row.web_auth_method === 'legacy' && row.enrollment_device_id === (key === 'bound' ? 'fixture-existing' : null),
        'legacy session lost its identity, attempt or approval binding');
      } else if (key === 'unmapped') {
        const me = await json(await browser.get(boardMe), 200, 'unmapped legacy member retains device-dependent access');
        const { row } = await sessionBinding(browser);
        check(me.user_id === entry.account.uid && row.member_approval_id === null && row.web_auth_method === 'wecom',
          'unmapped legacy cookie received a Gitea grant or lost its device authorization');
      } else {
        await assertRevokedBrowser(browser, 'ineligible legacy ' + key);
        const hash = createHash('sha256').update(entry.cookie).digest('hex');
        const { rows } = await env.db.query('SELECT member_approval_id FROM web_sessions WHERE session_hash=$1', [hash]);
        check(!rows[0]?.member_approval_id, 'migration bound an ineligible legacy session to an approval');
      }
    }
    for (const account of [accounts.legacyPending, accounts.departed]) {
      check((await admissions(account)).every(row => row.state !== 'approved'), 'migration approved an ineligible legacy member');
    }
    for (const account of [accounts.legacyUnmapped, accounts.legacyAmbiguous]) {
      check((await admissions(account)).length === 0, 'migration created an admission without a unique Gitea mapping');
    }
  });

  await scenario('A pending legacy device and enrollment cookie cannot grant access or revive an old session', async () => {
    const account = accounts.legacyPending;
    const { pendingEnrollment, sessions } = env.legacy;
    const browser = new Browser(account);
    await browser.cookies.setCookie(`cloister_enrollment=${pendingEnrollment.token}; Path=/v1/project/web; Secure; HttpOnly`, origin);
    await browser.cookies.setCookie(`${boardCookie}=${sessions.pending.cookie}; Path=/; Secure; HttpOnly`, origin);
    const stale = await browser.json(completePath, pendingEnrollment.proof, {});
    expect(stale, invalid, 'legacy pending device completion');
    noCode(stale, 'legacy pending device completion');
    await assertRevokedBrowser(browser, 'pending legacy device');
    await env.withGiteaMapping([[account.id, undefined], [accounts.unmapped.id, account.uid]], async () => {
      const replacement = new Browser(accounts.unmapped);
      const refused = await giteaLogin(replacement, loginPath + '?return=%2Fboard%2F');
      noCode(refused, 'a different Gitea ID cannot reuse the old consumed invitation');
      const target = at(refused, '/board/', 'Project refuses the remapped legacy identity');
      check(target.searchParams.get('login_error') === 'not_member', 'remapped legacy login lacked its membership denial');
      expect(await replacement.get(statusPath), [401, 403, 410], 'remapped Gitea ID cannot start legacy enrollment');
      await assertRevokedBrowser(replacement, 'remapped legacy identity');
    });
    const flow = await startEnrollment('legacy-pending-new-attempt', account);
    await preApprove(flow);
    noCode(expect(await flow.browser.json(submitPath, flow.current.csrf, {}), [200, 201, 202, 204],
      'legacy pending member submits a fresh request'), 'fresh legacy member request');
    flow.current = await status(flow.browser, account.uid);
    check(flow.current.state === 'pending' && unique(flow.current.approvalId), 'legacy device bypassed the new approval');
    const request = await assertAdmission(account, flow.current.approvalId, 'pending');
    check(request.invite_id === pendingEnrollment.inviteId, 'verified legacy Gitea identity did not retain the original invitation');
    await decideMember(flow, 'approve');
    await assertRevokedBrowser(browser, 'legacy session after member approval');
    const retry = await browser.json(completePath, pendingEnrollment.proof, {});
    expect(retry, invalid, 'legacy incomplete attempt after fresh member approval');
    noCode(retry, 'legacy incomplete attempt after fresh member approval');
    const rows = await devices(account.uid);
    check(rows.length === 1 && rows[0].device_id === 'fixture-pending-only' && rows[0].state === 'pending',
      'member approval changed the unapproved legacy device');
    const fresh = new Browser(account);
    at(await giteaLogin(fresh, loginPath + '?return=%2Fboard%2F'), '/board/', 'fresh login after explicit approval');
    await assertMemberSession(fresh, account, flow.current.approvalId);
  });

  await scenario('Existing directory administrators use ordinary MCP confirmation after upgrade', async () => {
    const { agent, code, attempt } = await authorizeApproved('already-approved', directoryBrowser);
    await redeem(agent, code, approved);
    oldBearer = agent.tokens.access_token;
    const [approval] = await admissions(approved);
    await assertMemberSession(directoryBrowser, approved, approval.approval_id, attempt);
    check((await devices(approved.uid)).length === 2, 'approved member acquired an extra device');
    const secondBrowser = new Browser(accounts.secondAdmin);
    const second = await authorizeApproved('second-directory-admin', secondBrowser);
    await redeem(second.agent, second.code, secondBrowser.account, secondBrowser.account.name);
    secondAdminBearer = second.agent.tokens.access_token;
  });

  await scenario('Project denies both Gitea identities when two immutable IDs map to one member', async () => {
    await env.withGiteaMapping([[accounts.unmapped.id, accounts.applicant.uid]], async () => {
      for (const account of [accounts.applicant, accounts.unmapped]) {
        const browser = new Browser(account);
        const agent = newAgent('ambiguous-' + account.id);
        const login = await startOAuth(agent, browser);
        const response = await giteaLogin(browser, login);
        noCode(response, 'ambiguous Gitea identity');
        at(response, deniedPath, 'Project refused a non-unique mapping');
        await assertDenied(browser, agent, login.searchParams.get('mcp_attempt'));
        await assertRevokedBrowser(browser, 'ambiguous Gitea identity');
      }
    });
    check((await admissions(accounts.applicant)).length === 0, 'ambiguous mapping created a member request');
  });

  await scenario('Gitea callback requires the originating browser nonce and consumes state once', async () => {
    const browser = new Browser(accounts.approved);
    const callback = await giteaCallback(browser, loginPath + '?return=%2Fboard%2F');
    const exchanges = env.forge.exchanges();
    const other = new Browser(accounts.approved);
    noCode(expect(await other.get(callback), [302, 400, 403, 410], 'callback from a different browser'), 'foreign Gitea callback');
    expect(await other.get(boardMe), 401, 'foreign browser remains signed out');
    check(env.forge.exchanges() === exchanges, 'Project exchanged Gitea code without the browser nonce');
    const replay = await browser.clone();
    at(await browser.get(callback), '/board/', 'originating browser consumes the Gitea callback');
    noCode(expect(await replay.get(callback), [302, 400, 403, 410], 'replayed Gitea callback'), 'Gitea callback replay');
    check(env.forge.exchanges() === exchanges + 1, 'Gitea callback state was exchanged more than once');
  });

  for (const account of [accounts.unmapped, accounts.departed]) {
    await scenario(account.uid ? 'Departed Gitea-mapped member cannot enroll' : 'Unmapped Gitea ID cannot enroll under a matching login name', async () => {
      const browser = new Browser(account);
      const agent = newAgent(account.uid ?? 'unmapped-id');
      const login = await startOAuth(agent, browser);
      const refused = await giteaLogin(browser, login);
      noCode(refused, 'ineligible Gitea identity');
      const denied = at(refused, deniedPath, 'Project returned ineligible login to MCP denial');
      const attempt = login.searchParams.get('mcp_attempt');
      check(denied.search === '?' + new URLSearchParams({ enrollment: attempt }), 'Project denial lost the original attempt');
      const statusResponse = await browser.get(statusPath);
      expect(statusResponse, [401, 403, 410], 'ineligible enrollment status');
      noCode(statusResponse, 'ineligible enrollment status');
      expect(await browser.get(boardMe), 401, 'ineligible board identity');
      const target = account.uid ? account : accounts.applicant;
      check((await admissions(target)).length === 0, 'ineligible identity created a member request');
      check((await devices(target.uid)).length === (account.uid ? 1 : 0), 'ineligible identity changed device records');
      await assertDenied(browser, agent, attempt);
    });
  }

  let a;
  let b;
  const pending = await scenario('Agent pre-consent, CSRF/Origin enforcement, pending permissions and refresh idempotence', async () => {
    a = await startEnrollment('A', accounts.applicant);
    await assertNoPrivileges(a);
    check(a.current.approvalId === null && a.current.state === 'new', 'login created an approval before submit');
    expect(await a.browser.json(submitPath, opaque(), {}), [400, 403], 'wrong enrollment CSRF');
    expect(await a.browser.json(submitPath, a.current.csrf, {}, { Origin: 'https://foreign.invalid' }),
      [400, 403], 'wrong enrollment origin');
    expect(await a.browser.json(submitPath, a.current.csrf, { name: 'Old browser form', platform: 'macos' }),
      [400, 403, 422], 'member submission rejects the old device payload');
    await assertNoDevices(a.account);
    check((await admissions(a.account)).length === 0, 'invalid submissions created a member request');
    check((await env.db.query('SELECT 1 FROM users WHERE org_user_id=$1', [a.account.uid])).rowCount === 0,
      'login alone created an organization user');
    const wrongConsent = await preConsent(a, { csrf: opaque() });
    expect(wrongConsent, [400, 403], 'wrong MCP pre-consent CSRF');
    noCode(wrongConsent, 'wrong MCP pre-consent CSRF');
    await expectAttestation(a, { applicant_proof: createHash('sha256').update(opaque()).digest('hex') },
      403, 'well-formed but unrelated Project applicant proof');
    check((await consentInfo(a)).preapprovedMember === null, 'proof mismatch persisted pre-consent');
    const { approvalId } = await preApproveAndSubmit(a);
    await assertApprovalWindow(a);
    await assertAdmission(a.account, approvalId, 'pending');
    const pendings = await json(await api(requestsPath + '?state=pending', { headers: adminHeader() }), 200,
      'site administrator lists pending member requests');
    check(pendings.filter(row => row.approval_id === approvalId && row.org_user_id === a.account.uid &&
      row.state === 'pending').length === 1, 'Access did not list the pending request exactly once');
    expect(await api(`${requestsPath}/${approvalId}/approve`, { method: 'POST' }), 401,
      'unauthenticated caller cannot approve a member');
    check((await env.db.query('SELECT 1 FROM users WHERE org_user_id=$1', [a.account.uid])).rowCount === 0,
      'pending request created an organization user before approval');
    for (let i = 0; i < 2; i++) {
      expect(await a.browser.get(a.page), 200, 'refresh enrollment page');
      const refreshed = await status(a.browser, a.account.uid);
      check(refreshed.approvalId === approvalId && refreshed.pageId === a.current.pageId,
        'refresh returned a different member approval or tab identifier');
    }
    // Re-deliver the same submit as a browser might after a network retry.
    const retry = await a.browser.json(submitPath, a.current.csrf, {});
    expect(retry, [200, 201, 202, 204, 409], 'submit retry');
    await assertAdmission(a.account, approvalId, 'pending');
    await assertNoDevices(a.account);
    const incomplete = await a.browser.json(completePath, a.current.csrf, {});
    expect(incomplete, [403, 409, 410], 'pending complete');
    noCode(incomplete, 'pending complete');
    const early = await a.browser.get(attemptUrl(finish, a.current.mcpAttempt));
    expect(early, invalid, 'pending MCP continuation');
    noCode(early, 'pending MCP continuation');
    await assertNoPrivileges(a);
  });
  const second = await scenario('Two clients cannot inspect, pre-consent or finish each other’s enrollment', async () => {
    check(pending, 'requires Agent A to reach pending');
    b = await startEnrollment('B', accounts.other);
    const wrongLookup = await b.browser.get(finish, { 'X-Cloister-Enrollment': a.current.mcpAttempt });
    expect(wrongLookup, [400, 401, 403], 'B cannot look up A consent disclosure');
    expect(await preConsent(b, { enrollment_attempt: a.current.mcpAttempt, csrf: a.mcp.csrf, applicant_proof: a.current.csrf, member: a.account.uid }),
      [400, 403], 'B cannot submit A pre-consent');
    const wrongFinish = await b.browser.get(attemptUrl(finish, a.current.mcpAttempt));
    expect(wrongFinish, [400, 401, 403], 'B cannot finish A enrollment');
    noCode(wrongFinish, 'B finishing A enrollment');
    await preApproveAndSubmit(b);
    check(a.current.approvalId !== b.current.approvalId && a.current.mcpAttempt !== b.current.mcpAttempt &&
      a.current.pageId !== b.current.pageId && a.agent.client.client_id !== b.agent.client.client_id,
    'the independent flows shared an approval, attempt, tab identifier or Client ID');
    await assertNoPrivileges(b);
  });

  const nativeAccount = accounts.native;
  let native;
  let nativeGrant;
  const nativeReady = await scenario('Post-baseline native invite and device approval grant native credentials only', async () => {
    const invite = await json(await apiJson('/v1/admin/invites', {
      org_user_id: nativeAccount.uid, display_name: nativeAccount.name, department: 'Native department',
    }, adminHeader()), 201, 'site administrator creates a native invite');
    native = await json(await nativeJoin(invite.code, 'Independent native device'), 200, 'native device registration');
    await assertNativePending(native, nativeAccount);
    expect(await nativeJoin(invite.code, 'Duplicate native device'), 401, 'native invite is single use');
    const browser = new Browser(nativeAccount, { board: wecomOrigin });
    const refused = location(await wecomLogin(browser));
    check(refused.pathname === '/board/' && refused.searchParams.get('login_error') === 'not_member',
      'WeCom let a member sign in with a pending device');
    await assertRevokedBrowser(browser, 'pending native device on WeCom');
    await decideDevice(native.device_id, 'approve');
    nativeGrant = await assertNativeApproved(native);
    await env.ensureBaseline();
    check((await admissions(nativeAccount)).length === 0, 'rerunning the baseline imported a newly approved native device');
  });

  let wecomBrowser;
  const wecomReady = await scenario('WeCom login uses its own device authorization with the Gitea baseline already active', async () => {
    check(nativeReady, 'requires the post-baseline approved native device');
    wecomBrowser = new Browser(nativeAccount, { board: wecomOrigin });
    const result = await wecomLogin(wecomBrowser);
    check(location(result).pathname === '/board/' && !location(result).search, 'WeCom refused an approved native device');
    await assertWecomSession(wecomBrowser, 'new WeCom cookie after Gitea activation');
    check((await admissions(nativeAccount)).length === 0, 'WeCom sign-in created a Gitea member approval');
  });

  await scenario('An approved native device needs an independent site member request for Gitea access', async () => {
    check(wecomReady && oldBearer, 'requires the approved native device, live WeCom session and directory administrator');
    const flow = await startEnrollment('native-independent-member', nativeAccount);
    check(flow.current.approvalId === null && flow.current.state === 'new', 'native device approval admitted the Gitea member');
    await assertNoPrivileges(flow);
    await preApprove(flow);
    noCode(expect(await flow.browser.json(submitPath, flow.current.csrf, {}), [200, 201, 202, 204],
      'native member starts an independent request'), 'native member request');
    flow.current = await status(flow.browser, nativeAccount.uid);
    const id = flow.current.approvalId;
    const request = await assertAdmission(nativeAccount, id, 'pending');
    check(request.invite_id === null, 'independent request improperly inherited the spent native invitation');
    await assertNoPrivileges(flow);
    const offset = active.http.length;
    await directoryTool(oldBearer, 'member_decide', { approval_id: id, action: 'approve' }, true);
    check(active.http.slice(offset).some(entry => entry.service === 'Access' &&
      entry.path === directoryRequestsPath + '/:id/approve' && entry.status === 404),
    'directory administrator could act on a site-only member request');
    expect(await api(`${requestsPath}/${native.device_id}/approve`, { method: 'POST', headers: adminHeader() }), [400, 404],
      'member approval endpoint refuses a native device ID');
    expect(await api(`/v1/admin/devices/${id}/approve`, { method: 'POST', headers: adminHeader() }), [400, 404, 409],
      'device approval endpoint refuses a member request ID');
    await assertAdmission(nativeAccount, id, 'pending');

    await decideDevice(native.device_id, 'revoke');
    await assertRevokedBrowser(wecomBrowser, 'WeCom browser after the last native device is revoked');
    expect(await apiJson('/v1/access/refresh', { refresh_token: nativeGrant.refresh_token }), 401, 'revoked native device cannot refresh');
    await assertAdmission(nativeAccount, id, 'pending');
    await decideMember(flow, 'approve');
    const fresh = new Browser(nativeAccount);
    at(await giteaLogin(fresh, loginPath + '?return=%2Fboard%2F'), '/board/', 'explicit member approval enables Gitea login');
    await assertMemberSession(fresh, nativeAccount, id);
    const existing = await env.db.query('SELECT display_name, department, left_at FROM users WHERE org_user_id=$1', [nativeAccount.uid]);
    check(existing.rows[0]?.display_name === nativeAccount.name && existing.rows[0]?.department === 'Native department' &&
      existing.rows[0]?.left_at === null, 'member approval changed the existing native user');
    const nativeRows = await devices(nativeAccount.uid);
    check(nativeRows.length === 1 && nativeRows[0].device_id === native.device_id && nativeRows[0].state === 'revoked',
      'member approval reauthorized or added a native device');
    await assertRevokedBrowser(wecomBrowser, 'old WeCom cookie after independent member approval');
    const newWecom = new Browser(nativeAccount, { board: wecomOrigin });
    const refused = location(await wecomLogin(newWecom));
    check(refused.pathname === '/board/' && refused.searchParams.get('login_error') === 'not_member',
      'Gitea member approval bypassed the WeCom device requirement');
    await assertRevokedBrowser(newWecom, 'Gitea-approved member with no approved native device');
  });

  for (const [action, account] of [['reject', accounts.wecomRejected], ['revoke', accounts.wecomRevoked]]) {
    await scenario(`Member ${action} blocks live WeCom cookies and ticket redemption while the native device stays approved`, async () => {
      const invite = await json(await apiJson('/v1/admin/invites', { org_user_id: account.uid, display_name: account.name },
        adminHeader()), 201, 'create native invitation for member decision');
      const device = await json(await nativeJoin(invite.code, account.name + ' device'), 200, 'register real native device');
      await assertNativePending(device, account);
      await decideDevice(device.device_id, 'approve');
      const grant = await assertNativeApproved(device);

      const flow = await startEnrollment('wecom-decision-' + action, account);
      await preApprove(flow);
      noCode(expect(await flow.browser.json(submitPath, flow.current.csrf, {}), 200, 'submit independent member request'),
        'independent member request');
      flow.current = await status(flow.browser, account.uid);
      await assertAdmission(account, flow.current.approvalId, 'pending');
      if (action === 'revoke') await decideMember(flow, 'approve');

      const existing = new Browser(account, { board: wecomOrigin });
      await wecomLogin(existing);
      await assertWecomSession(existing, 'WeCom session before member ' + action);
      const waiting = new Browser(account, { board: wecomOrigin });
      const { next: ticket } = await wecomTicket(waiting);
      check(ticket.pathname === '/v1/project/web/session', 'WeCom Access did not issue a ticket before the member decision');
      const before = await env.db.query('SELECT count(*)::int AS n FROM web_sessions WHERE org_user_id=$1', [account.uid]);

      await decideMember(flow, action);
      expect(await api('/v1/access/policy', { headers: { Authorization: 'Bearer ' + grant.org_token } }), 200,
        'native organization token remains usable after the web admission decision');
      await assertNativeApproved(grant);

      const result = expect(await waiting.get(ticket), 302, 'redeem ticket issued before the member decision');
      const target = location(result);
      check(target.pathname === '/board/' && target.searchParams.get('login_error') === 'not_member',
        'Project let a pre-decision WeCom ticket through after member ' + action);
      await assertRevokedBrowser(waiting, 'pre-decision WeCom ticket after member ' + action);
      const fresh = new Browser(account, { board: wecomOrigin });
      const refused = location(await wecomLogin(fresh));
      check(refused.pathname === '/board/' && refused.searchParams.get('login_error') === 'not_member',
        'new WeCom login bypassed member ' + action);
      await assertRevokedBrowser(fresh, 'new WeCom browser after member ' + action);
      await assertRevokedBrowser(existing, 'existing WeCom cookie after member ' + action);
      const after = await env.db.query('SELECT count(*)::int AS n FROM web_sessions WHERE org_user_id=$1', [account.uid]);
      check(after.rows[0].n === before.rows[0].n, 'member ' + action + ' allowed another WeCom session to be persisted');
    });
  }

  await scenario('A Access approval returns the code only to the original Agent and PKCE verifier', async () => {
    check(pending && second, 'requires independent pending Clients A and B');
    await decideMember(a, 'approve');
    a.current = await status(a.browser, a.account.uid);
    check(a.current.state === 'approved', 'status did not observe Access approval');
    const wrongCsrf = await a.browser.json(completePath, opaque(), {});
    expect(wrongCsrf, [400, 403], 'complete with wrong CSRF');
    noCode(wrongCsrf, 'complete with wrong CSRF');
    const wrong = await a.browser.json(completePath, a.current.csrf, {}, { Origin: 'https://foreign.invalid' });
    expect(wrong, [400, 403], 'complete with wrong origin');
    noCode(wrong, 'complete with wrong origin');
    expect(await a.browser.get(boardMe), 401, 'approval alone does not issue a board cookie');
    const next = await complete(a);
    const code = await callbackCode(await a.browser.get(next), a.agent);
    await invalidGrant(await exchange(b.agent, code), 'Client B cannot exchange Client A code');
    await invalidGrant(await exchange(a.agent, code, { code_verifier: opaque() }), 'wrong PKCE verifier');
    await invalidGrant(await exchange(a.agent, code, { redirect_uri: a.agent.redirectUrl.href + '-replaced' }), 'wrong redirect URI');
    await redeem(a.agent, code, a.account);
    await invalidGrant(await exchange(a.agent, code), 'authorization code replay');
    const replay = await a.browser.get(next);
    expect(replay, invalid, 'completion URL replay');
    noCode(replay, 'completion URL replay');
  });

  await scenario('B keeps its separate pending member request until its own approval', async () => {
    check(second, 'requires Agent B to reach pending');
    b.current = await status(b.browser, b.account.uid);
    check(b.current.state === 'pending', 'approval of A incorrectly approved B');
    await assertNoPrivileges(b);
    await decideMember(b, 'approve');
    b.current = await status(b.browser, b.account.uid);
    const next = await complete(b);
    const code = await callbackCode(await b.browser.get(next), b.agent);
    await invalidGrant(await exchange(a.agent, code), 'Client A cannot exchange Client B code');
    await redeem(b.agent, code, b.account);
  });

  let sharedFirst;
  let sharedSecond;
  const sharedPending = await scenario('Two browsers submitting concurrently share one pending member request and keep distinct Agent attempts', async () => {
    const account = accounts.shared;
    sharedFirst = await startEnrollment('shared-first', account);
    sharedSecond = await startEnrollment('shared-second', account);
    const first = sharedFirst;
    const second = sharedSecond;
    check(first.current.mcpAttempt !== second.current.mcpAttempt && first.current.pageId !== second.current.pageId &&
      first.current.csrf !== second.current.csrf && first.agent.client.client_id !== second.agent.client.client_id,
    'same-member browsers shared an Agent, attempt, tab or proof');
    await expectAttestation(second, { applicant_proof: first.current.csrf }, 403,
      'first browser proof cannot attest the second attempt even for the same member');
    await preApprove(first);
    await preApprove(second);
    await Promise.all([submit(first), submit(second)]);
    check(first.current.approvalId === second.current.approvalId, 'same member got two pending approval IDs');
    await assertAdmission(account, first.current.approvalId, 'pending');
    for (const flow of [first, second]) {
      await assertNoPrivileges(flow);
      const premature = await flow.browser.json(completePath, flow.current.csrf, {});
      expect(premature, [403, 409, 410], 'each browser still needs the shared member approval');
      noCode(premature, 'pending shared member completion');
    }
  });

  const sharedApproved = await scenario('One approval allows both original Agents to finish with their own attempt and PKCE', async () => {
    check(sharedPending, 'requires the two same-member pending attempts');
    const first = sharedFirst;
    const second = sharedSecond;
    const approvalId = first.current.approvalId;
    await decideMember(first, 'approve');
    for (const flow of [first, second]) {
      flow.current = await status(flow.browser, flow.account.uid);
      check(flow.current.state === 'approved' && flow.current.approvalId === approvalId, 'approval did not reach both browsers');
    }

    const firstNext = await complete(first);
    const firstCode = await callbackCode(await first.browser.get(firstNext), first.agent);
    await invalidGrant(await exchange(second.agent, firstCode), 'second same-member Agent cannot exchange first Agent code');
    await redeem(first.agent, firstCode, first.account);

    const ordinary = new Browser(first.account);
    at(await giteaLogin(ordinary, loginPath + '?return=%2Fboard%2F'), '/board/', 'same member can log into the ordinary board');
    await assertMemberSession(ordinary, first.account, approvalId);
    for (const [kind, donor] of [['first attempt', first.browser], ['ordinary board', ordinary]]) {
      const browser = await boardSessionOnFlow(second, donor);
      const oldProof = await browser.json(completePath, first.current.csrf, {});
      expect(oldProof, [401, 403, 410], 'Project refuses proof from ' + kind + ' for the second attempt');
      noCode(oldProof, 'second attempt with first Project proof');
      for (const path of [attemptUrl(finish, second.current.mcpAttempt), finish]) {
        const response = await browser.get(path);
        const final = response.status === 200 ? await confirmMember(browser, second.account, second.agent, response) : response;
        noCode(final, kind + ' session cannot finish another attempt');
        expect(final, 403, 'MCP refuses a ' + kind + ' session for the second attempt');
      }
    }

    const next = await complete(second);
    const code = await callbackCode(await second.browser.get(next), second.agent);
    await invalidGrant(await exchange(first.agent, code), 'first same-member Agent cannot exchange second Agent code');
    await redeem(second.agent, code, second.account);
    await assertAdmission(first.account, approvalId, 'approved');
  });

  await scenario('A second local MCP instance accepts the same live OAuth grants', async () => {
    // Keep the registration IP quota active on each real SDK listener.
    await env.switchMcpReplica();
    check(oldBearer, 'requires a directory administrator grant issued by the first instance');
    await assertWhoami(oldBearer, approved);
  });

  await scenario('An approved member on a fresh computer or with a new Agent uses the same approval', async () => {
    check(sharedApproved, 'requires the approved member with two independent sessions');
    const account = sharedFirst.account;
    const approvalId = sharedFirst.current.approvalId;
    const fresh = new Browser(account, { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
    const { agent, code, attempt } = await authorizeApproved('fresh-computer', fresh);
    await assertMemberSession(fresh, account, approvalId, attempt);
    await redeem(agent, code, account);
    const next = await authorizeApproved('new-agent-same-browser', fresh, { signedIn: true });
    await redeem(next.agent, next.code, account);
    await assertAdmission(account, approvalId, 'approved');
    await assertNoDevices(account);
  });

  await scenario('A rejected member request cannot turn into a board session or original-Agent code', async () => {
    const flow = await startEnrollment('rejected', accounts.rejected);
    await preApproveAndSubmit(flow);
    await decideMember(flow, 'reject');
    flow.current = await status(flow.browser, flow.account.uid);
    check(flow.current.state === 'rejected', 'status did not report the administrator rejection');
    await expectAttestation(flow, {}, 403, 'a previously attested applicant cannot renew consent after rejection');
    const denied = await flow.browser.json(completePath, flow.current.csrf, {});
    expect(denied, invalid, 'rejected complete');
    noCode(denied, 'rejected complete');
    const next = await flow.browser.get(attemptUrl(finish, flow.current.mcpAttempt));
    expect(next, invalid, 'rejected MCP finish');
    noCode(next, 'rejected MCP continuation');
    await assertNoPrivileges(flow);
    await assertDenied(flow.browser, flow.agent, flow.current.mcpAttempt);
  });

  await scenario('Expired enrollment cannot mint a session or code even after member approval', async () => {
    const flow = await startEnrollment('expired', accounts.expired);
    await preApproveAndSubmit(flow);
    await decideMember(flow, 'approve');
    // Advance only the temporary database deadlines. Keep cookies to exercise server-side expiry.
    await expireProjectEnrollment(flow);
    const current = await flow.browser.get(statusPath);
    if (current.status === 200) {
      check((await current.json()).state === 'expired', 'status did not report an expired enrollment');
    } else {
      expect(current, [400, 401, 403, 410], 'expired status');
    }
    const denied = await flow.browser.json(completePath, flow.current.csrf, {});
    expect(denied, invalid, 'expired complete');
    noCode(denied, 'expired complete');
    await json(await flow.browser.get(finish, { 'X-Cloister-Enrollment': flow.current.mcpAttempt }), 200,
      'MCP attempt remains live after Project expiry');
    await expectAttestation(flow, {}, 410, 'a previously attested applicant cannot renew consent after Project expiry');
    await expireMcpEnrollment(flow.browser);
    const next = await flow.browser.get(attemptUrl(finish, flow.current.mcpAttempt));
    expect(next, invalid, 'expired MCP continuation');
    noCode(next, 'expired MCP continuation');
    const deniedReturn = await flow.browser.get(attemptUrl(deniedPath, flow.current.mcpAttempt));
    expect(deniedReturn, 400, 'expired MCP denial');
    noCode(deniedReturn, 'expired MCP denial');
    await assertNoPrivileges(flow);
  });

  await scenario('Browser account switch cannot redeem the first member’s Agent enrollment', verifyAccountSwitch);

  await scenario('A second Agent in the same browser replaces the first tab but keeps its pending member request', async () => {
    const first = await startEnrollment('tab-first', accounts.tabs);
    await preApproveAndSubmit(first);
    const next = await startEnrollment('tab-next', accounts.tabs, first.browser);
    check(first.page.hash !== next.page.hash && first.current.pageId !== next.current.pageId &&
      first.current.mcpAttempt !== next.current.mcpAttempt, 'a replacement Agent reused the old tab or attempt identifier');
    check(next.current.approvalId === first.current.approvalId && next.current.state === 'pending',
      'a replacement Agent lost the pending member request');
    const oldWrite = await first.browser.json(completePath, first.current.csrf, {});
    expect(oldWrite, [401, 403, 410], 'old tab CSRF rejected after replacing its enrollment cookie');
    noCode(oldWrite, 'old tab completion');
    expect(await first.browser.get(finish, { 'X-Cloister-Enrollment': first.current.mcpAttempt }), [400, 401, 403],
      'old Agent cannot use the new MCP browser cookie');
    const staleDenial = await next.browser.get(attemptUrl(deniedPath, first.current.mcpAttempt));
    expect(staleDenial, 400, 'old denial cannot consume the replacement Agent attempt');
    noCode(staleDenial, 'old denial on replacement Agent tab');
    await expectAttestation(next, { applicant_proof: first.current.csrf }, 403, 'old Project proof with the replacement Agent');
    await expectAttestation(next, {}, 204, 'new tab can consent to its own Agent');
    await decideMember(next, 'approve');
    const destination = await complete(next);
    const code = await callbackCode(await next.browser.get(destination), next.agent);
    await invalidGrant(await exchange(first.agent, code), 'old tab client cannot exchange the new tab code');
    await redeem(next.agent, code, next.account);
  });

  await scenario('Enrollment payload cannot replace the mapped member or registered client redirect', verifyTampering);

  await scenario('Initial MCP pre-consent refuses a member different from the Gitea-mapped applicant', async () => {
    const flow = await startEnrollment('initial-member-binding', accounts.substitute);
    await expectAttestation(flow, { member: approved.uid }, 403, 'real applicant proof with a substituted member');
    check((await consentInfo(flow)).preapprovedMember === null, 'first MCP pre-consent persisted the substituted member');
    await preApproveAndSubmit(flow);
  });

  await scenario('A directory administrator can list and approve only member requests from their own invitations', async () => {
    check(oldBearer && secondAdminBearer, 'requires two approved directory administrators');
    const account = accounts.directoryBrowser;
    const department = 'Browser enrollment QA';
    const invite = await directoryInvite(oldBearer, account, department);
    const flow = await startEnrollment('directory-browser', account);
    await preApproveAndSubmit(flow);
    await assertNoPrivileges(flow);
    const id = flow.current.approvalId;
    const row = await assertAdmission(account, id, 'pending');
    check(row.invite_id === invite.id, 'pending member approval did not bind its original invitation');
    const beforeApproval = await env.db.query('SELECT 1 FROM users WHERE org_user_id=$1', [account.uid]);
    check(beforeApproval.rowCount === 0, 'directory application created its user before approval');
    const used = await directoryTool(oldBearer, 'invite_status', { invite_id: invite.id });
    check(used.state === 'used' && !used.device_state, 'member enrollment did not consume the invitation without creating a device');
    const later = await startEnrollment('directory-browser-after-submit', account);
    check(later.current.approvalId === id && later.current.state === 'pending',
      'a fresh browser did not inherit the pending request from the consumed invitation');
    await preApproveAndSubmit(later);
    await assertNoPrivileges(later);
    const owner = await directoryTool(oldBearer, 'member_requests', { state: 'pending' });
    check(owner.requests.length === 1 && owner.requests[0].approval_id === id && owner.requests[0].org_user_id === account.uid,
      'owner member request list includes a request outside its invitation scope or omits its own');
    const outsider = await directoryTool(secondAdminBearer, 'member_requests', { state: 'pending' });
    check(outsider.requests.length === 0, 'a different directory administrator can view another owner’s request');
    const approveArgs = { approval_id: id, action: 'approve' };
    let offset = active.http.length;
    await directoryTool(secondAdminBearer, 'member_decide', approveArgs, true);
    check(active.http.slice(offset).some(entry => entry.service === 'Access' &&
      entry.path === directoryRequestsPath + '/:id/approve' && entry.status === 404),
    'Access did not refuse a decision by a different directory administrator');
    await assertAdmission(account, id, 'pending');

    const decision = await directoryTool(oldBearer, 'member_decide', approveArgs);
    check(decision.approval_id === id && decision.org_user_id === account.uid && decision.state === 'approved',
      'directory approval changed the wrong member request');
    await assertAdmission(account, id, 'approved');
    const user = (await env.db.query('SELECT display_name, department FROM users WHERE org_user_id=$1', [account.uid])).rows[0];
    check(user?.display_name === account.name && user.department === department,
      'approval did not preserve the invitation profile');
    const next = await complete(flow);
    await redeem(flow.agent, await callbackCode(await flow.browser.get(next), flow.agent), account, account.name);
    const laterNext = await complete(later);
    const laterCode = await callbackCode(await later.browser.get(laterNext), later.agent);
    await invalidGrant(await exchange(flow.agent, laterCode), 'first invited Agent cannot exchange the later Agent code');
    await redeem(later.agent, laterCode, account, account.name);
    const members = await directoryTool(oldBearer, 'members', {});
    check(members.members.some(member => member.org_user_id === account.uid && member.display_name === account.name),
      'directory members omitted an approved account with no devices');
    offset = active.http.length;
    await directoryTool(flow.agent.tokens.access_token, 'invites', {}, true);
    check(active.http.slice(offset).some(entry => entry.service === 'Access' &&
      entry.path === '/v1/internal/directory/invites' && entry.status === 403),
    'ordinary approved member was not refused by the Access directory permission check');
    offset = active.http.length;
    await directoryTool(flow.agent.tokens.access_token, 'member_requests', {}, true);
    check(active.http.slice(offset).some(entry => entry.service === 'Access' &&
      entry.path === directoryRequestsPath && entry.status === 403),
    'ordinary approved member was not refused by the Access member request permission check');
    expect(await api(`${requestsPath}/${id}/revoke`, { method: 'POST', headers: {
      Authorization: 'Bearer ' + oldBearer,
    } }), 401, 'a directory administrator bearer is not a site administrator credential');
    const revokeArgs = { approval_id: id, action: 'revoke' };
    offset = active.http.length;
    await directoryTool(secondAdminBearer, 'member_decide', revokeArgs, true);
    check(active.http.slice(offset).some(entry => entry.service === 'Access' &&
      entry.path === directoryRequestsPath + '/:id/revoke' && entry.status === 404),
    'Access did not refuse a revocation by a different directory administrator');
    await assertAdmission(account, id, 'approved');
    const revoked = await directoryTool(oldBearer, 'member_decide', revokeArgs);
    check(revoked.approval_id === id && revoked.state === 'revoked', 'owner did not revoke their invited member’s approval');
    await assertRevokedBrowser(flow.browser, 'member revoked by invitation owner');
    expect(await initialize(flow.agent.tokens.access_token), 401, 'Agent bearer after revocation by invitation owner');
  });

  await scenario('A directory administrator can still pick up a native invite and approve the registered device', async () => {
    check(oldBearer && secondAdminBearer, 'requires two approved directory administrators');
    const account = accounts.directoryNative;
    const invite = await directoryInvite(oldBearer, account);
    const pickup = expect(await directoryBrowser.get(invite.pickup), 200, 'directory browser pickup form');
    const html = await pickup.text();
    check(hidden(html, 'invite') === invite.id, 'pickup form did not show the requested invitation');
    const fields = form({ invite: invite.id, csrf: hidden(html, 'csrf') });
    const issued = expect(await directoryBrowser.post(invite.pickup.pathname, fields), 200, 'directory invite code pickup');
    const issuedHtml = await issued.text();
    const code = issuedHtml.match(/<code>([0-9A-Z]{4}(?:-[0-9A-Z]{4}){4})<\/code>/)?.[1];
    check(code, 'directory pickup did not issue a native invitation code');
    const joinHref = issuedHtml.match(/<a href="(alcove:\/\/plugin\/@precinct\/cloister\/join\?[^"]+)">/)?.[1]?.replaceAll('&amp;', '&');
    check(joinHref && new URL(joinHref).searchParams.get('invite') === code, 'directory pickup did not offer the Alcove join link for its code');
    expect(await directoryBrowser.post(invite.pickup.pathname, fields), 409, 'directory code pickup is one-time');
    const native = await json(await nativeJoin(code, 'Directory native device'), 200, 'native join with directory-issued code');
    await assertNativePending(native, account);
    await directoryTool(secondAdminBearer, 'device_approve', { invite_id: invite.id }, true);
    await assertNativePending(native, account);
    await approveDirectoryDevice(oldBearer, invite, account, native.device_id);
    await assertNativeApproved(native);
    expect(await nativeJoin(code, 'Duplicate directory native device'), 401, 'directory native invite is single use');
  });

  await scenario('Board logout immediately ends its browser session, Agent tokens and unredeemed codes', async () => {
    check(sharedApproved, 'requires approved sessions for the same member');
    const { account, browser, agent, current } = sharedFirst;
    const stale = await browser.clone();
    const pendingGrant = await authorizeApproved('logout-unredeemed', browser, { signedIn: true });
    expect(await browser.post(logoutPath), 403, 'logout without web request header');
    await assertMemberSession(stale, account, current.approvalId, current.mcpAttempt);
    expect(await browser.post(logoutPath, undefined, { 'X-Cloister-Web': '1' }), 204, 'logout with web request header');
    await assertRevokedBrowser(browser, 'logged-out browser');
    await assertRevokedBrowser(stale, 'replayed cookie after logout');
    await invalidGrant(await exchange(pendingGrant.agent, pendingGrant.code), 'unredeemed code for logged-out session');
    await invalidGrant(await refreshAgent(agent), 'refresh for logged-out session');
    expect(await initialize(agent.tokens.access_token), 401, 'Agent bearer for logged-out session');
    await assertWhoami(sharedSecond.agent.tokens.access_token, account);

    at(await giteaLogin(browser, loginPath + '?return=%2Fboard%2F'), '/board/', 'logged-out member can start a fresh session');
    await assertMemberSession(browser, account, current.approvalId);
    await assertRevokedBrowser(stale, 'replayed cookie after fresh login');
    expect(await initialize(agent.tokens.access_token), 401, 'logged-out Agent bearer after fresh login');
  });

  await scenario('Site administrator revocation immediately ends every member session and the original Agent credentials', async () => {
    check(sharedApproved, 'requires approved member sessions');
    const first = sharedFirst;
    const second = sharedSecond;
    const fresh = new Browser(first.account);
    const unredeemed = await authorizeApproved('revoked-unredeemed', fresh);
    const id = first.current.approvalId;
    expect(await api(`${requestsPath}/${id}/revoke`, { method: 'POST' }), 401, 'unauthenticated caller cannot revoke a member');
    await decideMember(first, 'revoke');
    for (const browser of [first.browser, second.browser, fresh]) await assertRevokedBrowser(browser, 'revoked member');
    await invalidGrant(await exchange(unredeemed.agent, unredeemed.code), 'unredeemed code after member revocation');
    await invalidGrant(await refreshAgent(second.agent), 'Agent refresh after member revocation');
    expect(await initialize(second.agent.tokens.access_token), 401, 'Agent bearer after member revocation');
    expect(await api(`${requestsPath}/${id}/approve`, { method: 'POST', headers: adminHeader() }), 409,
      'a revoked approval cannot be restored by replaying approval');
    await Promise.all([env.ensureBaseline(), env.ensureBaseline()]);
    await assertAdmission(first.account, id, 'revoked');
    await assertRevokedBrowser(second.browser, 'stale cookie after baseline retry');
    const browser = new Browser(first.account);
    const agent = newAgent('revoked-new-agent');
    const login = await startOAuth(agent, browser);
    const response = await giteaLogin(browser, login);
    noCode(response, 'new login after member revocation');
    at(response, deniedPath, 'revoked member cannot skip approval on a new computer');
    await assertDenied(browser, agent, login.searchParams.get('mcp_attempt'));
    await assertNoDevices(first.account);
  });

  await scenario('Removing an approved member immediately invalidates the board and MCP identity', async () => {
    const flow = await startEnrollment('remove-member', accounts.removed);
    await preApproveAndSubmit(flow);
    await decideMember(flow, 'approve');
    const next = await complete(flow);
    await redeem(flow.agent, await callbackCode(await flow.browser.get(next), flow.agent), flow.account);
    const removed = await api('/v1/admin/users/' + flow.account.uid + '/remove', { method: 'POST', headers: adminHeader() });
    expect(removed, 200, 'site administrator removes an approved member without devices');
    await assertRevokedBrowser(flow.browser, 'removed member');
    await invalidGrant(await refreshAgent(flow.agent), 'Agent refresh after member removal');
    expect(await initialize(flow.agent.tokens.access_token), 401, 'Agent bearer after member removal');
    const browser = new Browser(flow.account);
    const agent = newAgent('removed-new-agent');
    const login = await startOAuth(agent, browser);
    at(await giteaLogin(browser, login), deniedPath, 'removed member cannot enroll again with the same mapping');
    await assertDenied(browser, agent, login.searchParams.get('mcp_attempt'));
  });

  await scenario('Legacy cookies retain their original device checks while a new Gitea grant remains independent', async () => {
    check(oldBearer, 'requires pre-existing member MCP bearer');
    const { sessions } = env.legacy;
    const denied = await legacyBrowser(sessions.wrongDevice);
    const bound = await legacyBrowser(sessions.bound);
    const ordinary = await legacyBrowser(sessions.ordinary);
    await decideDevice('fixture-mixed-pending', 'approve');
    await Promise.all([env.ensureBaseline(), env.ensureBaseline()]);
    await assertRevokedBrowser(denied, 'old pending-device cookie after native device approval');
    await decideDevice('fixture-existing', 'revoke');
    await assertRevokedBrowser(bound, 'legacy pinned cookie after its device is revoked');
    expect(await ordinary.get(boardMe), 200, 'unbound legacy cookie still has a second approved device');
    await decideDevice('fixture-mixed-pending', 'revoke');
    await assertRevokedBrowser(ordinary, 'legacy unbound cookie after the last device is revoked');
    await assertWhoami(oldBearer, approved);
    const unmapped = await legacyBrowser(sessions.unmapped);
    expect(await unmapped.get(boardMe), 200, 'unmapped legacy cookie before device revocation');
    await decideDevice('fixture-unmapped', 'revoke');
    await assertRevokedBrowser(unmapped, 'unmapped legacy cookie after the last device is revoked');
  });

  await verifyMemberReview();
}

for (const dispose of cleanup.reverse()) {
  try {
    await dispose();
  } catch (error) {
    report.checks.push({ name: 'Fixture cleanup', outcome: 'failed', error: error.name });
  }
}
if (report.sourceSha256 && report.sourceSha256 !== await sourceFingerprint()) {
  report.checks.push({ name: 'Source fingerprint stability', outcome: 'failed', error: 'Source changed during the run; rerun on the current files.' });
}
report.outcome = report.checks.every(result => result.outcome === 'passed') ? 'passed' : 'failed';
report.finishedAt = new Date().toISOString();
await mkdir(dirname(evidence), { recursive: true });
await writeFile(evidence, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log('Evidence:', evidence);
process.exitCode = report.outcome === 'passed' ? 0 : 1;
