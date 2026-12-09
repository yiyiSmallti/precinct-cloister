import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';
import { CookieJar } from 'tough-cookie';
import { loadInstance } from '../../gitea-mcp/instance.mjs';

const defaultProfile = fileURLToPath(new URL('../../../deploy/xjr-cloister/instance.json', import.meta.url));
export const site = loadInstance(process.env.CLOISTER_INSTANCE_FILE ?? defaultProfile);
export const origin = site.publicOrigin;
const forgeOrigin = new URL(site.gitea.webUrl).origin;
export const resource = new URL('/cloister-mcp', origin);
export const forgeMcp = new URL('/gitea-mcp', origin);
export const boardCallback = '/v1/project/web/gitea/callback';
export const issuerUrl = new URL('/cloister-mcp/oauth', origin);
const initialConsent = issuerUrl.pathname + '/consent';
const memberConsent = issuerUrl.pathname + '/finish';
const memberDenied = issuerUrl.pathname + '/denied';

export class AcceptanceError extends Error {}
export function check(condition, reason) {
  if (!condition) throw new AcceptanceError(reason);
}

export function sameSite(raw) {
  const url = new URL(raw instanceof Request ? raw.url : raw);
  check(url.origin === origin && !url.username && !url.password, '认证导航离开了固定的 HTTPS 源');
  return url;
}

export function keychain(login, service) {
  let credential;
  try {
    credential = execFileSync('/usr/bin/security', [
      'find-generic-password', '-a', login, '-s', service, '-w'
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 25_000 }).replace(/\r?\n$/, '');
  } catch {
    throw new AcceptanceError('无法读取验收所需的 Mac 钥匙串条目');
  }
  check(credential, '验收所需的 Mac 钥匙串条目为空');
  return credential;
}

function visit(node, tag) {
  return (node.childNodes ?? []).flatMap(child => [
    ...(child.tagName === tag ? [child] : []), ...visit(child, tag)
  ]);
}
const attr = (node, name) => node?.attrs?.find(entry => entry.name === name)?.value;
const text = node => node?.value ?? (node?.childNodes ?? []).map(text).join(' ');
const type = node => (attr(node, 'type') ?? (node.tagName === 'button' ? 'submit' : 'text')).toLowerCase();
const controls = form => [...visit(form, 'input'), ...visit(form, 'button')].filter(n => attr(n, 'disabled') === undefined);

function formRequest(form, button, current) {
  const target = browserUrl(new URL(attr(button, 'formaction') ?? attr(form, 'action') ?? current.href, current));
  check(target.origin === current.origin, '表单目标与原页面跨源');
  const method = (attr(button, 'formmethod') ?? attr(form, 'method') ?? 'get').toUpperCase();
  const encoding = attr(button, 'formenctype') ?? attr(form, 'enctype') ?? 'application/x-www-form-urlencoded';
  check(method === 'POST' && encoding === 'application/x-www-form-urlencoded' && !target.hash, '实际网页表单使用了未支持的提交方式');
  const body = new URLSearchParams();
  for (const input of controls(form)) {
    const name = attr(input, 'name');
    if (!name) continue;
    if (input === button || type(input) === 'hidden' ||
        (['checkbox', 'radio'].includes(type(input)) && attr(input, 'checked') !== undefined)) {
      body.append(name, attr(input, 'value') ?? (['checkbox', 'radio'].includes(type(input)) ? 'on' : ''));
    }
  }
  return { target, body };
}

function approval(button) {
  const value = attr(button, 'value')?.trim().toLowerCase();
  const label = (attr(button, 'aria-label') ?? text(button)).trim().replace(/\s+/g, ' ');
  return type(button) === 'submit' && (
    (attr(button, 'name') === 'granted' && value === 'true') ||
    /^(allow|approve|authorize|accept|agree|confirm|continue|yes)$/.test(value ?? '') ||
    /^(?:allow(?: access)?|approve|accept|authorize(?: application)?|confirm|continue(?: to .+)?|sign in(?: with .+)?)$/i.test(label) ||
    /^(?:同意|允许|授权|确认|继续|登录)(?!拒绝)/.test(label)
  );
}

function refusal(button) {
  const value = attr(button, 'value')?.trim().toLowerCase();
  const label = (attr(button, 'aria-label') ?? text(button)).trim();
  return type(button) === 'submit' && (
    /^(deny|reject|cancel|decline)$/.test(value ?? '') || /^(?:deny|reject|cancel|decline|拒绝|取消)$/i.test(label)
  );
}

const forgePath = suffix => new URL(site.gitea.webUrl + suffix).pathname;
const nativeSignIn = forgePath('/user/login');
const nativeAuthorize = forgePath('/login/oauth/authorize');
const nativeGrant = forgePath('/login/oauth/grant');
const nativePaths = new Set([nativeSignIn, nativeAuthorize, nativeGrant]);
const forgePage = url => url.origin === forgeOrigin && nativePaths.has(url.pathname);
function browserUrl(raw) {
  const url = new URL(raw);
  return forgePage(url) && !url.username && !url.password ? url : sameSite(raw);
}
const projectWeb = '/v1/project/web/';
const safeWebPath = path => path.startsWith('/cloister-mcp/') || path.startsWith(projectWeb) || /^\/board(?:\/|$)/.test(path);
const allowedForms = path => safeWebPath(path) && !/(?:^|\/)(?:register|token|callback|logout|me)(?:\/|$)/.test(path);

export function readForm(html, current, account, expected) {
  const page = parse(html);
  const forms = visit(page, 'form');
  if (forgePage(current) && current.pathname === nativeSignIn) {
    const loginForms = forms.filter(form => controls(form).some(input => type(input) === 'password'));
    check(loginForms.length === 1, '实际 Gitea 登录表单缺失或不唯一');
    const form = loginForms[0], inputs = controls(form);
    const user = inputs.find(input => attr(input, 'name') === 'user_name' || attr(input, 'autocomplete') === 'username');
    const pass = inputs.find(input => type(input) === 'password');
    check(attr(user, 'name') && attr(pass, 'name'), '实际 Gitea 登录表单缺少账号字段');
    const request = formRequest(form, inputs.find(input => type(input) === 'submit'), current);
    check(request.target.pathname === nativeSignIn, '拒绝向 Gitea 标准登录入口之外提交密码');
    return { ...request, action: 'login', loginField: attr(user, 'name'), passwordField: attr(pass, 'name') };
  }

  const forge = forgePage(current) && current.pathname === nativeAuthorize;
  check(forge || (current.origin === origin && safeWebPath(current.pathname)), '收到未知的网页授权流程');
  const declines = expected.decline && current.pathname === initialConsent;
  const candidates = forms.flatMap(form => controls(form).filter(declines ? refusal : approval)
    .map(button => ({ form, button })));
  check(candidates.length === 1, '实际网页没有唯一可识别的同意或继续按钮');
  const { form, button } = candidates[0];
  const request = formRequest(form, button, current);
  check(forge ? request.target.pathname === nativeGrant : allowedForms(request.target.pathname), '实际授权表单目标超出验收范围');
  if (!forge) {
    const main = visit(page, 'main')[0] ?? page;
    const content = text(main);
    check(content.includes(expected.clientName) && content.includes(expected.callback.href) &&
      content.includes(resource.href) && /授权范围/.test(content) &&
      visit(main, 'code').some(node => text(node).trim() === 'mcp'), 'Cloister 的实际确认页缺少客户端、回调、资源或 mcp 范围');
    if (current.pathname === memberConsent) {
      check(visit(main, 'code').some(node => text(node).trim() === account.member),
        '最终确认页的 Cloister 成员与当前验收账号不同');
    }
  }
  return { ...request, action: forge ? 'gitea-consent' : 'cloister-consent' };
}

export function createBrowser() {
  const jar = new CookieJar();
  async function request(raw, body, source, { method = body ? 'POST' : 'GET', headerFields } = {}) {
    const target = browserUrl(raw);
    const headers = new Headers({ 'accept-language': 'en-US,en;q=0.9', accept: '*/*', ...headerFields });
    const cookies = await jar.getCookieString(target.href);
    if (cookies) headers.set('cookie', cookies);
    if (method === 'POST') {
      headers.set('origin', source.origin);
      headers.set('referer', source.origin + source.pathname);
      headers.set('sec-fetch-site', 'same-origin');
    }
    const reply = await fetch(target, {
      headers, method, redirect: 'manual', body, signal: AbortSignal.timeout(18_000)
    });
    for (const value of reply.headers.getSetCookie()) await jar.setCookie(value, target.href);
    return reply;
  }
  const logout = () => request(origin + '/v1/project/web/logout', undefined, new URL('/board/', origin), {
    method: 'POST', headerFields: { 'x-cloister-web': '1' }
  });
  return { request, logout, cookieFor: url => jar.getCookieString(sameSite(url).href) };
}

export async function readBoard(browser, path, expected = 200) {
  const reply = await browser.request(origin + path);
  if (reply.status !== expected) {
    await reply.body?.cancel();
    throw new AcceptanceError(`Cloister 看板只读接口返回 HTTP ${reply.status}，预期 ${expected}`);
  }
  return reply.json();
}

export async function followConsent({ browser, start, callback, account, clientName, scenario }) {
  let current = sameSite(start), body, source, redirectedFrom;
  let mcpAttempt;
  let postedLogin = false, boardRoute = false, idpReturn = false, denialRoute = false;
  const submitted = new Set();
  for (let steps = 0; steps < 40; steps++) {
    if (current.origin + current.pathname === callback.href) {
      check(!current.username && !current.password && !current.hash, '本机回调 URL 含意外字段');
      if (scenario === 'decline') {
        check(submitted.has('cloister-consent ' + initialConsent) && !postedLogin && !boardRoute && !idpReturn,
          '主动拒绝回调未按初始授权页结束');
      } else {
        check(postedLogin && boardRoute && idpReturn &&
          (scenario === 'unmapped' ? denialRoute : submitted.has('cloister-consent ' + memberConsent)),
        'MCP 回调未经过实际看板拒绝或成员确认');
      }
      const receipt = await fetch(current, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      await receipt.body?.cancel();
      check(receipt.status === 200, '本机回调绑定校验失败');
      return;
    }
    browserUrl(current);
    const path = current.pathname;
    const isForge = forgePage(current);
    const isBoard = current.origin === origin && path.startsWith(projectWeb);
    check(isForge || (current.origin === origin && safeWebPath(path)), '登录被重定向到未授权的站点或路径');
    if (isBoard || isForge) {
      check(scenario !== 'decline', '主动拒绝后试图访问看板或 Gitea，未发出该请求');
      check(submitted.has('cloister-consent ' + initialConsent), 'Cloister 在初次确认之前跳转到了看板或 Gitea');
    }
    if (isBoard) boardRoute = true;
    if (path === projectWeb + 'login' && current.searchParams.has('mcp_attempt')) mcpAttempt=current.searchParams.get('mcp_attempt');
    if (isForge && path === nativeAuthorize) {
      const redirect = current.searchParams.get('redirect_uri');
      if (redirect) check(boardRoute && new URL(redirect).href === origin + boardCallback &&
        current.searchParams.get('scope') === 'read:user', 'Gitea 授权未绑定到 Cloister 看板 IdP 回调或请求范围不符');
    }
    if (path === boardCallback) idpReturn = Boolean(current.searchParams.get('code'));
    if (path === memberDenied) {
      check(scenario === 'unmapped' && idpReturn && redirectedFrom === boardCallback && (mcpAttempt ? current.search === '?enrollment=' + mcpAttempt : !current.search),
        'Cloister 进入了意外的成员拒绝回跳');
      denialRoute = true;
    }
    if (/^\/board(?:\/|$)/.test(path) && current.searchParams.get('login_error') === 'not_member') {
      throw new AcceptanceError('看板拒绝了成员，但客户端没有收到 OAuth access_denied 回调');
    }
    const reply = await browser.request(current, body, source);
    if ([301, 302, 303, 307, 308].includes(reply.status)) {
      const next = reply.headers.get('location');
      await reply.body?.cancel();
      check(next && (!body || ![307, 308].includes(reply.status)), '拒绝重发认证表单或跟随无目标的跳转');
      redirectedFrom = path;
      current = new URL(next, current);
      body = undefined;
      continue;
    }
    if (reply.status !== 200 || !reply.headers.get('content-type')?.includes('text/html')) {
      await reply.body?.cancel();
      throw new AcceptanceError(`认证网页阶段返回意外 HTTP ${reply.status}`);
    }
    const form = readForm(await reply.text(), current, account, { clientName, callback, decline: scenario === 'decline' });
    const marker = form.action + ' ' + form.target.pathname;
    check(!submitted.has(marker), '实际认证表单重复出现，停止自动重试');
    submitted.add(marker);
    if (form.action === 'login') {
      check(boardRoute && !postedLogin, 'Gitea 密码登录发生在看板 IdP 流程之外');
      form.body.set(form.loginField, account.login);
      form.body.set(form.passwordField, keychain(account.login, account.service));
      postedLogin = true;
    }
    source = current;
    current = form.target;
    body = form.body;
  }
  throw new AcceptanceError('认证网页跳转超过验收上限');
}
