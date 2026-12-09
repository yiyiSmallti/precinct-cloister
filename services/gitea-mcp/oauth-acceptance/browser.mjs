import { execFileSync } from 'node:child_process';
import { parse } from 'parse5';
import { CookieJar } from 'tough-cookie';
import { instance } from '../instance.mjs';
import { keychainService } from '../keychain-profile.mjs';

export class AcceptanceError extends Error {}

export function requireCheck(condition, message) {
  if (!condition) throw new AcceptanceError(message);
}

function elements(node, tag) {
  return (node.childNodes ?? []).flatMap(child => [
    ...(child.tagName === tag ? [child] : []), ...elements(child, tag)
  ]);
}

function attr(node, name) {
  return node?.attrs?.find(entry => entry.name === name)?.value;
}

function text(node) {
  return node.value ?? (node.childNodes ?? []).map(text).join('');
}

function inside(origin, value) {
  const url = new URL(value);
  return url.origin === origin && !url.username && !url.password;
}

const fieldType = input => (attr(input, 'type') ?? (input.tagName === 'button' ? 'submit' : 'text')).toLowerCase();
const enabled = input => attr(input, 'disabled') === undefined;
const routeOf = url => url.origin + url.pathname;
const mcpPath = '/gitea-mcp/oauth/';

function mcpDecisionTarget(path) {
  const route = path.slice(mcpPath.length);
  return path.startsWith(mcpPath) && /^[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*$/.test(route) &&
    !['register', 'token', 'callback'].includes(route.split('/')[0]);
}

function formControls(form) {
  return [...elements(form, 'input'), ...elements(form, 'button')].filter(enabled);
}

function decision(control) {
  if (fieldType(control) !== 'submit') return;
  const value = attr(control, 'value')?.trim().toLowerCase();
  const label = (attr(control, 'aria-label') ?? text(control)).trim().toLowerCase().replace(/\s+/g, ' ');
  if (attr(control, 'name') === 'granted' && ['false', 'true'].includes(value)) {
    return value === 'true' ? 'approve' : 'deny';
  }
  if (['approve', 'allow', 'accept', 'authorize', 'authorize application', 'allow access', 'confirm', 'continue',
    '同意', '授权', '同意授权', '继续', '确认', '确认授权', '允许'].some(word => value === word || label === word)) return 'approve';
  if (['deny', 'reject', 'cancel', 'decline', 'deny access', '拒绝', '拒绝授权', '取消', '不同意'].some(word => value === word || label === word)) return 'deny';
}

function targetOf(form, submit, current) {
  return new URL(attr(submit, 'formaction') ?? attr(form, 'action') ?? current.href, current);
}

function buildSubmission(form, submit, current) {
  const target = targetOf(form, submit, current);
  const method = (attr(submit, 'formmethod') ?? attr(form, 'method') ?? 'get').toUpperCase();
  const encoding = attr(submit, 'formenctype') ?? attr(form, 'enctype') ?? 'application/x-www-form-urlencoded';
  requireCheck(method === 'POST' && encoding === 'application/x-www-form-urlencoded', '网页表单使用了未支持的提交方式');
  const body = new URLSearchParams();
  for (const field of formControls(form)) {
    const name = attr(field, 'name');
    if (!name) continue;
    const type = fieldType(field);
    if (type === 'hidden' || field === submit ||
        (['checkbox', 'radio'].includes(type) && attr(field, 'checked') !== undefined)) {
      body.append(name, attr(field, 'value') ?? (['checkbox', 'radio'].includes(type) ? 'on' : ''));
    }
  }
  return { target, body };
}

export function readPageForm(html, current, choice, expected) {
  const web = instance().gitea.webUrl;
  const loginUrl = web + '/user/login';
  const page = parse(html);
  const forms = elements(page, 'form');
  const login = forms.find(form => formControls(form).some(input => fieldType(input) === 'password'));
  if (login) {
    const inputs = formControls(login);
    const user = inputs.find(input => ['text', 'email'].includes(fieldType(input)) &&
      (attr(input, 'name') === 'user_name' || attr(input, 'autocomplete') === 'username'));
    const password = inputs.find(input => fieldType(input) === 'password');
    requireCheck(user && attr(user, 'name') && attr(password, 'name'), '实际 Gitea 登录表单缺少可识别的账号字段');
    const loginSubmit = inputs.find(input => fieldType(input) === 'submit');
    const submission = buildSubmission(login, loginSubmit, current);
    requireCheck(inside(new URL(web).origin, submission.target) && routeOf(submission.target) === loginUrl &&
      routeOf(current) === loginUrl, '拒绝向非 Gitea 登录表单发送钥匙串密码');
    return { ...submission, kind: 'login', userField: attr(user, 'name'), passwordField: attr(password, 'name') };
  }
  // Gitea may ask for its own grant after the client has approved the MCP request.
  const native = routeOf(current) === web + '/login/oauth/authorize';
  requireCheck(native || (inside(instance().publicOrigin, current) && (mcpDecisionTarget(current.pathname) ||
    (expected.afterLogin && current.pathname === mcpPath + 'callback'))),
  '网页流程没有到达预期的 Gitea 或 MCP 授权页面');
  if (!native) {
    const display = text(elements(page, 'main')[0] ?? page);
    if (expected.afterLogin) {
      requireCheck(display.includes(expected.user), 'MCP 回调后的确认页没有展示已登录的普通账号');
    } else {
      requireCheck(display.includes(expected.clientName) && display.includes(expected.callback.href) &&
        /(?:范围|scope)/i.test(display) && /\bmcp\b/i.test(display),
      'Gitea 登录前的 MCP 确认页没有展示客户端名称、完整回调和 mcp 范围');
    }
  }
  const wanted = native ? 'approve' : choice;
  const candidates = forms.flatMap(form => formControls(form)
    .filter(control => {
      if (decision(control) !== wanted) return false;
      const target = targetOf(form, control, current);
      return native ? routeOf(target) === web + '/login/oauth/grant' : mcpDecisionTarget(target.pathname);
    })
    .map(control => ({ form, control })));
  requireCheck(candidates.length === 1, '实际授权页没有唯一可识别的同意或拒绝按钮');
  const { form, control } = candidates[0];
  const submission = buildSubmission(form, control, current);
  requireCheck(inside(current.origin, submission.target) && !submission.target.hash,
    '拒绝把授权表单提交到发现的认证入口之外');
  return { ...submission, kind: native ? 'gitea-consent' : expected.afterLogin ? 'mcp-account-confirmation' : 'mcp-pre-consent' };
}

function readKeychain(user) {
  let password;
  try {
    password = execFileSync('/usr/bin/security',
      ['find-generic-password', '-a', user, '-s', keychainService('Precinct Gitea account'), '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }).replace(/\r?\n$/, '');
  } catch {
    throw new AcceptanceError('无法从 Mac 登录钥匙串读取普通 Gitea 账号');
  }
  requireCheck(password, '普通 Gitea 账号的钥匙串条目为空');
  return password;
}

const redirects = new Set([301, 302, 303, 307, 308]);

export async function authorizeInBrowser({ url, callback, origin, resource, user, clientName, choice }) {
  const web = instance().gitea.webUrl;
  const forgeOrigin = new URL(web).origin;
  const jar = new CookieJar();
  let current = url, body, source;
  let loginSubmitted = false, forgeVisited = false;
  const decisions = new Set();

  for (let step = 0; step < 32; step++) {
    if (`${current.origin}${current.pathname}` === callback.href && !current.username && !current.password) {
      requireCheck(!current.hash, 'OAuth 回调返回了意外的 URL fragment');
      requireCheck(decisions.has('mcp-pre-consent'), '未在 Gitea 登录前提交实际 MCP 确认页上的选择');
      requireCheck(choice === 'deny' ? !forgeVisited && !loginSubmitted : forgeVisited && loginSubmitted,
        'OAuth 回调之前的 MCP 确认与 Gitea 登录顺序错误');
      const result = await fetch(current, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      await result.body?.cancel();
      requireCheck(result.status === 200, '本机 OAuth 回调未通过校验');
      return { cookieForResource: await jar.getCookieString(resource.href),
        accountConfirmed: decisions.has('mcp-account-confirmation') };
    }
    const mcp = inside(origin, current) && current.pathname.startsWith(mcpPath);
    const forge = inside(forgeOrigin, current) && (routeOf(current) === web || routeOf(current).startsWith(web + '/'));
    requireCheck(mcp || forge, 'OAuth 网页跳转离开了配置的 MCP 或 Gitea 入口');
    if (!mcp) {
      requireCheck(choice === 'approve' && decisions.has('mcp-pre-consent'),
        '服务端在用户同意之前或拒绝之后试图跳往 Gitea，验收已在请求前停止');
      forgeVisited = true;
    }
    const cookie = await jar.getCookieString(current.href);
    const headers = new Headers({
      accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.9'
    });
    if (cookie) headers.set('cookie', cookie);
    if (body) {
      headers.set('origin', source.origin);
      headers.set('referer', source.origin + source.pathname);
      headers.set('sec-fetch-site', 'same-origin');
    }
    const response = await fetch(current, {
      method: body ? 'POST' : 'GET', headers, redirect: 'manual', body, signal: AbortSignal.timeout(15_000)
    });
    for (const value of response.headers.getSetCookie()) await jar.setCookie(value, current.href);
    if (redirects.has(response.status)) {
      const next = response.headers.get('location');
      await response.body?.cancel();
      requireCheck(next, 'OAuth 网页重定向缺少 Location');
      requireCheck(!body || ![307, 308].includes(response.status), '拒绝在重定向时重发认证表单');
      current = new URL(next, current);
      body = undefined;
      continue;
    }
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) {
      await response.body?.cancel();
      throw new AcceptanceError(`OAuth 网页阶段得到意外 HTTP ${response.status}`);
    }
    const submission = readPageForm(await response.text(), current, choice, {
      user, callback, clientName, afterLogin: loginSubmitted
    });
    if (submission.kind === 'login') {
      requireCheck(choice === 'approve' && decisions.has('mcp-pre-consent') && !loginSubmitted, 'Gitea 重新展示登录表单，停止重试以免影响普通账号');
      submission.body.set(submission.userField, user);
      submission.body.set(submission.passwordField, readKeychain(user));
      loginSubmitted = true;
    } else {
      requireCheck(!decisions.has(submission.kind), 'OAuth 授权表单重复出现，未自动重试');
      decisions.add(submission.kind);
    }
    source = current;
    current = submission.target;
    body = submission.body;
  }
  throw new AcceptanceError('OAuth 网页跳转超过验收上限');
}
