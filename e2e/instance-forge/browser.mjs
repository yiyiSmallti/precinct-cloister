import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { check, launch, until } from './runtime.mjs';

export async function chrome(context, binary, pin, label) {
  const profile = join(context.dir, 'chrome-' + label);
  // On macOS the Chrome network process stalls with a synthetic home even for loopback.
  const env = process.platform === 'darwin' ? { ...context.env, HOME: userInfo().homedir } : context.env;
  const running = launch('chrome-' + label, binary, [
    '--headless', '--no-first-run', '--disable-background-networking', '--disable-component-update',
    '--disable-extensions', '--no-proxy-server', '--host-resolver-rules=MAP *.localhost 127.0.0.1',
    '--ignore-certificate-errors-spki-list=' + pin, '--user-data-dir=' + profile,
    '--remote-debugging-port=0', 'about:blank'
  ], context, env);
  const port = await until('Chrome DevTools port', async () => {
    running();
    const data = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    return data.split('\n')[0];
  });
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const target = targets.find(row => row.type === 'page');
  check(target?.webSocketDebuggerUrl, 'Chrome page target missing');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('Chrome DevTools connection failed')), { once: true });
  });
  context.cleanups.push(() => ws.close());
  const inflight = new Map();
  const seen = [];
  let next = 0;
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Network.responseReceived' && message.params.type === 'Document') {
      const { url, status } = message.params.response;
      const parsed = new URL(url);
      seen.push({ path: parsed.origin + parsed.pathname, status });
    }
    const waiter = inflight.get(message.id);
    if (!waiter) return;
    inflight.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error('Chrome DevTools command failed'));
    else waiter.resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => {
      inflight.delete(id);
      reject(new Error('Chrome DevTools timed out: ' + method));
    }, 15_000);
    inflight.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return response.exceptionDetails ? undefined : response.result.value;
  };
  const button = async selector => {
    const arg = JSON.stringify(selector);
    await until('browser control ' + selector, () => evaluate('Boolean(document.querySelector(' + arg + '))'));
    await evaluate('document.querySelector(' + arg + ').click()');
  };
  await send('Network.enable');
  async function waitForLocation(label, match) {
    let last;
    try {
      return await until(label, async () => {
        const value = await evaluate('location.href');
        if (!value) return;
        last = new URL(value);
        return match(last) && last;
      });
    } catch (error) {
      const lastStatus = seen.at(-1)?.status;
      throw new Error(error.message + (last ? ' at ' + last.origin + last.pathname : '')
        + (lastStatus ? ' (last document HTTP ' + lastStatus + ')' : ''));
    }
  }
  return {
    seen, evaluate, button,
    navigate: url => send('Page.navigate', { url }),
    waitForLocation
  };
}

export async function signInToGitea(browser, webUrl, actor) {
  const base = new URL(webUrl);
  await browser.waitForLocation('Gitea sign-in form',
    url => url.origin === base.origin && url.pathname === base.pathname + '/user/login');
  await until('Gitea sign-in fields',
    () => browser.evaluate('Boolean(document.querySelector("input[name=user_name]") && document.querySelector("input[name=password]"))'));
  const entered = await browser.evaluate(`(() => {
    const username = document.querySelector('input[name=user_name]');
    const password = document.querySelector('input[name=password]');
    if (!username.form || username.form !== password.form || username.form.method !== 'post' ||
      new URL(username.form.action).origin !== location.origin ||
      new URL(username.form.action).pathname !== location.pathname) return false;
    username.value = ${JSON.stringify(actor.login)};
    password.value = ${JSON.stringify(actor.password)};
    const submit = username.form.querySelector('button[type=submit], input[type=submit], button:not([type])');
    if (!submit) return false;
    submit.click();
    return true;
  })()`);
  check(entered, 'Gitea login did not expose the expected same-origin form');
  await browser.waitForLocation('Gitea OAuth authorize page',
    url => url.origin === base.origin && url.pathname === base.pathname + '/login/oauth/authorize');
  await browser.button('form[action$="/login/oauth/grant"] button[type=submit], form[action$="/login/oauth/grant"] input[type=submit]');
}
