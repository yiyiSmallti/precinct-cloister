import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { CookieJar } from '../services/cloister-mcp/acceptance/node_modules/tough-cookie/dist/index.js';
import { auth } from '../services/cloister-mcp/acceptance/node_modules/@modelcontextprotocol/sdk/dist/esm/client/auth.js';
import {
  accounts, boardCookie, challenge, check, CheckError, enroll, finish, oauth, opaque, origin, resource, startFixture,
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
  constructor(account) { this.account = account; }
  async request(input, { method = 'GET', headers = {}, body } = {}) {
    const url = new URL(input, origin);
    check([origin, env.forge.url].includes(url.origin), 'browser navigation escaped its local board or IdP');
    const requestHeaders = new Headers(headers);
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
  post(input, body, headers = {}) { return this.request(input, { method: 'POST', headers: { Origin: origin, ...headers }, body }); }
  json(input, csrf, payload, headers = {}) {
    return this.post(input, payload === undefined ? undefined : JSON.stringify(payload),
      { 'X-Cloister-CSRF': csrf, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers });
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

async function startOAuth(agent, browser) {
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
  at(await browser.post(consent, form({ decision: 'allow', csrf: hidden(html, 'csrf') })), finish, 'initial consent');
  const login = at(await browser.get(finish), loginPath, 'Agent handoff to board login');
  check(login.searchParams.get('return') === finish && /^[\w-]{43}$/.test(login.searchParams.get('mcp_attempt') ?? ''),
    'Agent handoff did not include a current enrollment attempt');
  return login;
}

async function giteaLogin(browser, login) {
  const authorize = await browser.get(login);
  expect(authorize, [302, 303], 'Project sent browser to Gitea');
  const target = location(authorize);
  check(target.origin === env.forge.url && target.pathname === '/login/oauth/authorize', 'unexpected identity provider destination');
  const identity = await browser.get(target);
  const callback = at(identity, '/v1/project/web/gitea/callback', 'Gitea returned code to Project');
  const exchanges = env.forge.exchanges();
  const response = await browser.get(callback);
  check(env.forge.exchanges() === exchanges + 1, 'Project did not perform the expected Gitea PKCE exchange');
  return response;
}

async function status(browser, member) {
  const current = await json(await browser.get(statusPath), 200, 'enrollment status');
  check(current.member === member, 'enrollment status exposes a different member');
  for (const key of ['member', 'state', 'deviceId', 'returnTo', 'mcpAttempt', 'csrf', 'pageId']) {
    check(Object.hasOwn(current, key), 'enrollment status is missing ' + key);
  }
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
  return { browser, agent, current, mcp, account, page, name: 'Browser device ' + label };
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
  const { browser, current, name } = flow;
  const response = await browser.json(submitPath, current.csrf, { name, platform: 'macos' });
  expect(response, [200, 201, 202, 204], 'submit browser device');
  noCode(response, 'submit browser device');
  flow.current = await status(browser, flow.account.uid);
  check(flow.current.state === 'pending' && unique(flow.current.deviceId), 'submitted device did not become pending');
  if (flow.current.deviceName !== undefined) check(flow.current.deviceName === name, 'pending device name changed');
  return flow.current;
}
async function preApproveAndSubmit(flow) {
  await expectAttestation(flow, {}, 204, 'explicit MCP pre-consent');
  check((await consentInfo(flow)).preapprovedMember === flow.account.uid, 'MCP did not remember the attested member');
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
async function decide(device, action) {
  const answer = await json(await api('/v1/admin/devices/' + device + '/' + action,
    { method: 'POST', headers: adminHeader() }), 200, 'Access administrator ' + action);
  const decision = { approve: 'approved', reject: 'rejected' }[action];
  check(answer.device_id === device && answer.state === decision, 'Access changed the wrong device or state');
  const history = await env.db.query('SELECT event FROM device_events WHERE device_id=$1 ORDER BY id DESC LIMIT 1', [device]);
  check(history.rows[0]?.event?.device_state === decision, 'Access approval event did not persist');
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
  const sessionCount = await env.db.query('SELECT count(*)::int AS n FROM web_sessions WHERE org_user_id=$1', [account.uid]);
  check(sessionCount.rows[0].n === 0, 'Project persisted a member session before approval');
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

async function confirmMember(browser, account, agent, page) {
  expect(page, 200, 'ordinary MCP member confirmation page');
  const html = await page.text();
  check(html.includes(account.uid) && html.includes(agent.redirectUrl.href),
    'member confirmation displayed the wrong identity or callback');
  return browser.post(finish, form({ decision: 'allow', csrf: hidden(html, 'csrf') }));
}

async function assertDenied(browser, agent, attempt) {
  const url = attemptUrl(deniedPath, attempt);
  const wrong = await browser.get(attemptUrl(deniedPath, opaque()));
  expect(wrong, 400, 'denial with another attempt');
  noCode(wrong, 'denial with another attempt');
  const unbound = await new Browser(browser.account).get(url);
  expect(unbound, 400, 'denial without its browser session');
  noCode(unbound, 'denial without its browser session');
  const replayBrowser = new Browser(browser.account);
  replayBrowser.cookies = await browser.cookies.clone();
  const response = await browser.get(url);
  noCode(response, 'bound enrollment denial');
  const arrived = await deliverCallback(response, agent);
  check(arrived.get('error') === 'access_denied' && !arrived.has('code'), 'denial callback did not report access_denied');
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
  const cookie = (await browser.cookies.getCookies(origin + '/')).find(c => c.key === boardCookie);
  check(cookie, 'browser is missing the live board session cookie');
  const sessionHash = createHash('sha256').update(cookie.value).digest('hex');
  const session = await env.db.query(`SELECT org_user_id, enrollment_attempt, enrollment_device_id
    FROM web_sessions WHERE session_hash=$1`, [sessionHash]);
  check(session.rowCount === 1, 'board cookie was not persisted as a session');
  return { cookie, row: session.rows[0] };
}

async function boardSessionOnFlow(flow, boardBrowser) {
  const { cookie } = await sessionBinding(boardBrowser);
  const browser = new Browser(flow.account);
  browser.cookies = await flow.browser.cookies.clone();
  await browser.cookies.setCookie(cookie.toString(), origin);
  return browser;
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
  const me = await json(await flow.browser.get(boardMe), 200, 'completed board identity');
  check(me.user_id === flow.account.uid && me.enrollment_attempt === current.mcpAttempt,
    '/me did not return the completed member and exact enrollment attempt');
  const { row } = await sessionBinding(browser);
  check(row.org_user_id === flow.account.uid && row.enrollment_attempt === current.mcpAttempt &&
    row.enrollment_device_id === current.deviceId, 'board session is not bound to the enrolled device and Agent attempt');
  return next;
}

async function expireProjectEnrollment(flow) {
  const changed = await env.db.query(`UPDATE project_browser_enrollments
    SET expires_at=clock_timestamp()-interval '1 second' WHERE org_user_id=$1 AND device_id=$2 AND mcp_attempt=$3`,
  [flow.account.uid, flow.current.deviceId, flow.current.mcpAttempt]);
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
    FROM project_browser_enrollments WHERE device_id=$1 AND mcp_attempt=$2`, [flow.current.deviceId, flow.current.mcpAttempt]);
  const projectLeft = project.rows[0]?.remaining;
  check(projectLeft > day - 60 && projectLeft <= day, 'Project did not keep the original device live for the 24-hour approval window');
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
  await decide(flow.current.deviceId, 'approve');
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
  const modified = await flow.browser.json(submitPath, flow.current.csrf, { name: flow.name, platform: 'macos', ...fields });
  expect(modified, [400, 403, 422], 'submission with member and redirect overrides');
  noCode(modified, 'tampered device submission');
  check((await devices(flow.account.uid)).length === 0 && (await devices(approved.uid)).length === 1,
    'tampered submission wrote a device for either member');

  await preApproveAndSubmit(flow);
  expect(await preConsent(flow, { member: approved.uid }), [400, 403], 'MCP pre-consent member replacement');
  const disclosure = await json(await flow.browser.get(finish, { 'X-Cloister-Enrollment': flow.current.mcpAttempt }),
    200, 'MCP client after member tampering');
  check(disclosure.redirectUri === flow.agent.redirectUrl.href, 'client redirect changed after a tampered request');

  await decide(flow.current.deviceId, 'approve');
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

async function directoryInvite(token, account) {
  const invite = await directoryTool(token, 'invite', { org_user_id: account.uid, display_name: account.name });
  check(invite.org_user_id === account.uid && invite.state === 'open' && invite.pickup_state === 'pending' &&
    unique(invite.pickup_url) && !Object.hasOwn(invite, 'code'), 'directory tool did not create a private pickup link');
  const pickup = new URL(invite.pickup_url);
  check(pickup.origin === origin && pickup.pathname === '/v1/access/directory/pickup' &&
    pickup.searchParams.get('invite') === invite.invite_id, 'directory invite returned the wrong pickup URL');
  return { id: invite.invite_id, pickup };
}

async function approveDirectoryInvite(token, invite, account, device) {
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

async function sourceFingerprint() {
  const root = join(import.meta.dirname, '..');
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'e2e/browser-enrollment.*', 'contracts', 'services/access', 'services/project', 'services/cloister-mcp',
    'services/gitea-mcp/oauth-store.mjs', 'services/sync/migrations'], { cwd: root, encoding: 'utf8' });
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
  await decide('fixture-existing', 'approve');
  const removed = await api('/v1/admin/users/' + accounts.departed.uid + '/remove', { method: 'POST', headers: adminHeader() });
  expect(removed, 200, 'Access administrator marked departed identity');
});

if (ready) {
  let oldBearer;
  const directoryBrowser = new Browser(approved);
  await scenario('Already-approved Gitea member uses ordinary MCP confirmation without a new device', async () => {
    const browser = directoryBrowser;
    const agent = newAgent('already-approved');
    const login = await startOAuth(agent, browser);
    at(await giteaLogin(browser, login), finish, 'approved member skipped enrollment');
    const code = await callbackCode(await confirmMember(browser, approved, agent, await browser.get(finish)), agent);
    await redeem(agent, code, approved);
    oldBearer = agent.tokens.access_token;
    check((await devices(approved.uid)).length === 1, 'approved member acquired an extra device');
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
      check((await devices(account.uid ?? accounts.applicant.uid)).length === 0, 'ineligible identity created a device');
      await assertDenied(browser, agent, attempt);
    });
  }

  let a;
  let b;
  const pending = await scenario('Agent pre-consent, CSRF/Origin enforcement, pending permissions and refresh idempotence', async () => {
    a = await startEnrollment('A', accounts.applicant);
    await assertNoPrivileges(a);
    expect(await a.browser.json(submitPath, opaque(), { name: a.name, platform: 'macos' }), [400, 403], 'wrong enrollment CSRF');
    expect(await a.browser.json(submitPath, a.current.csrf, { name: a.name, platform: 'macos' }, { Origin: 'https://foreign.invalid' }),
      [400, 403], 'wrong enrollment origin');
    const before = await devices(a.account.uid);
    check(before.length === 0, 'invalid submissions created a device');
    check((await env.db.query('SELECT 1 FROM users WHERE org_user_id=$1', [a.account.uid])).rowCount === 0,
      'login alone created an organization user');
    const wrongConsent = await preConsent(a, { csrf: opaque() });
    expect(wrongConsent, [400, 403], 'wrong MCP pre-consent CSRF');
    noCode(wrongConsent, 'wrong MCP pre-consent CSRF');
    await expectAttestation(a, { applicant_proof: createHash('sha256').update(opaque()).digest('hex') },
      403, 'well-formed but unrelated Project applicant proof');
    check((await consentInfo(a)).preapprovedMember === null, 'proof mismatch persisted pre-consent');
    const { deviceId } = await preApproveAndSubmit(a);
    await assertApprovalWindow(a);
    const after = await devices(a.account.uid);
    check(after.length === 1 && after[0].device_id === deviceId && after[0].state === 'pending' &&
      after[0].name === a.name && after[0].platform === 'macos', 'Access did not see exactly the pending device created by Project');
    for (let i = 0; i < 2; i++) {
      expect(await a.browser.get(a.page), 200, 'refresh enrollment page');
      const refreshed = await status(a.browser, a.account.uid);
      check(refreshed.deviceId === deviceId && refreshed.pageId === a.current.pageId,
        'refresh returned a different device or tab identifier');
    }
    // Re-deliver the same submit as a browser might after a network retry.
    const retry = await a.browser.json(submitPath, a.current.csrf, { name: a.name, platform: 'macos' });
    expect(retry, [200, 201, 202, 204, 409], 'submit retry');
    const rows = await devices(a.account.uid);
    check(rows.length === 1 && rows[0].device_id === deviceId, 'refresh or submit retry duplicated a device');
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
    check(a.current.deviceId !== b.current.deviceId && a.current.mcpAttempt !== b.current.mcpAttempt &&
      a.current.pageId !== b.current.pageId && a.agent.client.client_id !== b.agent.client.client_id,
    'the independent flows shared device, attempt, tab identifier or Client ID');
    await assertNoPrivileges(b);
  });

  await scenario('A valid Web session for the same member cannot finish A’s pending device attempt', async () => {
    check(pending, 'requires Agent A to reach pending');
    const invite = await json(await apiJson('/v1/admin/invites', {
      org_user_id: a.account.uid, display_name: a.account.uid,
    }, adminHeader()), 201, 'Access administrator creates a native invite for the same member');
    const native = await json(await nativeJoin(invite.code, 'Independent native device'),
      200, 'register a separate native device through Access');
    check(native.device_id !== a.current.deviceId, 'independent native join reused the pending browser device');
    await assertNativePending(native, { ...a.account, name: a.account.uid });
    expect(await nativeJoin(invite.code, 'Duplicate native device'), 401, 'native invite is single use');
    await decide(native.device_id, 'approve');
    await assertNativeApproved(native);

    const olderBrowser = new Browser(a.account);
    at(await giteaLogin(olderBrowser, loginPath + '?return=%2Fboard%2F'), '/board/',
      'normal Gitea login on the strength of the separate device');
    const me = await json(await olderBrowser.get(boardMe), 200, 'independently approved Web session is usable');
    check(me.user_id === a.account.uid && !Object.hasOwn(me, 'enrollment_attempt'),
      'ordinary Web session did not maintain its independent member and enrollment state');
    const { row } = await sessionBinding(olderBrowser);
    check(row.enrollment_attempt === null && row.enrollment_device_id === null,
      'ordinary Web login unexpectedly inherited the pending enrollment');
    check((await status(a.browser, a.account.uid)).state === 'pending', 'the original device is no longer pending');
    const sessionCount = await env.db.query('SELECT count(*)::int AS n FROM web_sessions WHERE org_user_id=$1', [a.account.uid]);
    const browser = await boardSessionOnFlow(a, olderBrowser);
    const completeResponse = await browser.json(completePath, a.current.csrf, {});
    expect(completeResponse, 409, 'Project complete refuses the original device even with another approved same-member session');
    noCode(completeResponse, 'same-member session supplied to Project complete');
    const response = await browser.get(attemptUrl(finish, a.current.mcpAttempt));
    expect(response, 403, 'unbound but live same-member Web session cannot return an Agent code');
    noCode(response, 'same-member unbound Web session');
    check((await env.db.query('SELECT count(*)::int AS n FROM web_sessions WHERE org_user_id=$1', [a.account.uid])).rows[0].n ===
      sessionCount.rows[0].n, 'Project persisted another session for the still-pending enrollment');
    const rows = await devices(a.account.uid);
    check(rows.some(d => d.device_id === native.device_id && d.state === 'approved') &&
      rows.some(d => d.device_id === a.current.deviceId && d.state === 'pending'),
    'Access did not retain the independent approved device and original pending device');
  });

  await scenario('A Access approval returns the code only to the original Agent and PKCE verifier', async () => {
    check(pending && second, 'requires independent pending Clients A and B');
    await decide(a.current.deviceId, 'approve');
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

  await scenario('B keeps its separate pending device and completes only after its own approval', async () => {
    check(second, 'requires Agent B to reach pending');
    b.current = await status(b.browser, b.account.uid);
    check(b.current.state === 'pending', 'approval of A incorrectly approved B');
    await assertNoPrivileges(b);
    await decide(b.current.deviceId, 'approve');
    b.current = await status(b.browser, b.account.uid);
    const next = await complete(b);
    const code = await callbackCode(await b.browser.get(next), b.agent);
    await invalidGrant(await exchange(a.agent, code), 'Client A cannot exchange Client B code');
    await redeem(b.agent, code, b.account);
  });

  let originalDevice;
  let otherDevice;
  const devicesReady = await scenario('A session bound to another same-member browser device cannot complete the original attempt', async () => {
    const account = accounts.twoDevices;
    originalDevice = await startEnrollment('two-devices-original', account);
    await preApproveAndSubmit(originalDevice);
    otherDevice = await startEnrollment('two-devices-other', account);
    await preApproveAndSubmit(otherDevice);
    check(originalDevice.current.deviceId !== otherDevice.current.deviceId &&
      originalDevice.current.mcpAttempt !== otherDevice.current.mcpAttempt, 'same-member browser flows shared a device or attempt');

    await decide(otherDevice.current.deviceId, 'approve');
    const next = await complete(otherDevice);
    await redeem(otherDevice.agent, await callbackCode(await otherDevice.browser.get(next), otherDevice.agent), account);
    const browser = await boardSessionOnFlow(originalDevice, otherDevice.browser);
    const me = await json(await browser.get(boardMe), 200, 'other browser device has a valid board session');
    check(me.user_id === account.uid && me.enrollment_attempt === otherDevice.current.mcpAttempt,
      'the other browser device session did not carry its own attempt');
    const completion = await browser.json(completePath, originalDevice.current.csrf, {});
    expect(completion, 409, 'Project cannot complete the pending device with the other browser device’s session');
    noCode(completion, 'pending device with another bound session');
    const response = await browser.get(attemptUrl(finish, originalDevice.current.mcpAttempt));
    expect(response, 403, 'MCP cannot complete the original attempt with a different bound attempt');
    noCode(response, 'MCP attempt with another device’s session');
  });

  await scenario('The original enrollment still requires its own device when the MCP finish URL has no attempt query', async () => {
    check(devicesReady, 'requires two same-member browser device attempts');
    const browser = await boardSessionOnFlow(originalDevice, otherDevice.browser);
    check((await status(browser, originalDevice.account.uid)).state === 'pending', 'the original device is no longer pending');
    const response = await browser.get(finish);
    const final = response.status === 200 ? await confirmMember(browser, originalDevice.account, originalDevice.agent, response) : response;
    noCode(final, 'MCP finish without the attempt query while the original device is pending');
    expect(final, invalid, 'MCP must keep the original Agent waiting with another device’s board session');
  });

  await scenario('Rejected device does not turn into a board session or original-Agent code', async () => {
    const flow = await startEnrollment('rejected', accounts.rejected);
    await preApproveAndSubmit(flow);
    await decide(flow.current.deviceId, 'reject');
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

  await scenario('Expired enrollment cannot mint a session or code even after device approval', async () => {
    const flow = await startEnrollment('expired', accounts.expired);
    await preApproveAndSubmit(flow);
    await decide(flow.current.deviceId, 'approve');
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
    await expectAttestation(flow, {}, 403, 'a previously attested applicant cannot renew consent after Project expiry');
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

  await scenario('A second Agent in the same browser replaces the first tab but keeps its pending device', async () => {
    const first = await startEnrollment('tab-first', accounts.tabs);
    await preApproveAndSubmit(first);
    const next = await startEnrollment('tab-next', accounts.tabs, first.browser);
    check(first.page.hash !== next.page.hash && first.current.pageId !== next.current.pageId &&
      first.current.mcpAttempt !== next.current.mcpAttempt, 'a replacement Agent reused the old tab or attempt identifier');
    check(next.current.deviceId === first.current.deviceId && next.current.state === 'pending',
      'a replacement Agent lost the pending device');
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
    await decide(next.current.deviceId, 'approve');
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

  await scenario('A directory administrator can invite and approve a browser applicant through the existing MCP tools', async () => {
    check(oldBearer, 'requires the already-approved directory administrator');
    const account = accounts.directoryBrowser;
    const invite = await directoryInvite(oldBearer, account);
    const flow = await startEnrollment('directory-browser', account);
    await preApproveAndSubmit(flow);
    await assertNoPrivileges(flow);
    await approveDirectoryInvite(oldBearer, invite, account, flow.current.deviceId);
    const next = await complete(flow);
    await redeem(flow.agent, await callbackCode(await flow.browser.get(next), flow.agent), account, account.name);
    const offset = active.http.length;
    await directoryTool(flow.agent.tokens.access_token, 'invites', {}, true);
    check(active.http.slice(offset).some(entry => entry.service === 'Access' &&
      entry.path === '/v1/internal/directory/invites' && entry.status === 403),
    'ordinary approved member was not refused by the Access directory permission check');
  });

  await scenario('A directory administrator can still pick up a native invite and approve the registered device', async () => {
    check(oldBearer, 'requires the already-approved directory administrator');
    const account = accounts.directoryNative;
    const invite = await directoryInvite(oldBearer, account);
    const pickup = expect(await directoryBrowser.get(invite.pickup), 200, 'directory browser pickup form');
    const html = await pickup.text();
    check(hidden(html, 'invite') === invite.id, 'pickup form did not show the requested invitation');
    const fields = form({ invite: invite.id, csrf: hidden(html, 'csrf') });
    const issued = expect(await directoryBrowser.post(invite.pickup.pathname, fields), 200, 'directory invite code pickup');
    const code = (await issued.text()).match(/<code>([0-9A-Z]{4}(?:-[0-9A-Z]{4}){4})<\/code>/)?.[1];
    check(code, 'directory pickup did not issue a native invitation code');
    expect(await directoryBrowser.post(invite.pickup.pathname, fields), 409, 'directory code pickup is one-time');
    const native = await json(await nativeJoin(code, 'Directory native device'), 200, 'native join with directory-issued code');
    await assertNativePending(native, account);
    await approveDirectoryInvite(oldBearer, invite, account, native.device_id);
    await assertNativeApproved(native);
    expect(await nativeJoin(code, 'Duplicate directory native device'), 401, 'directory native invite is single use');
  });

  await scenario('Existing member MCP bearer remains usable after browser enrollment', async () => {
    check(oldBearer, 'requires pre-existing member MCP bearer');
    await assertWhoami(oldBearer, approved);
  });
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
