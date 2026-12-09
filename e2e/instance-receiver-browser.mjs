// Browser evidence for instance-project-policy.ts. The gateway and browser profile are disposable.
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { chrome } from './instance-forge/browser.mjs';
import { check, isolatedEnv, listen, tlsGateway, until } from './instance-forge/runtime.mjs';

export async function receiverBoardBrowser(dir, cleanups) {
  const context = { dir, env: isolatedEnv(dir), cleanups };
  const host = 'board.instance.localhost';
  const label = 'receiver-agent-install';
  let target;
  let login;
  const relay = createServer((req, res) => {
    // Deliver a Project-issued test cookie once, without placing it in URLs or browser output.
    if (req.url === '/__fixture_sign_in' && login) {
      const { session, state } = login;
      login = undefined;
      res.writeHead(302, {
        'Set-Cookie': ['cloister', 'board'].join('_') + '=' + session + '; Path=/; Secure; HttpOnly; SameSite=Lax',
        Location: '/board/?case=' + encodeURIComponent(state) + '#/agents'
      }).end();
      return;
    }
    if (!target || req.url.startsWith('/__fixture_')) return res.writeHead(404).end();
    const upstream = request(target + req.url, { method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  const relayPort = await listen(relay, cleanups);
  const gateway = await tlsGateway(context, 'forge.instance.localhost', host, { project: 'http://127.0.0.1:' + relayPort });
  const origin = 'https://' + host + ':' + gateway.port;
  const chromeBin = process.env.CHROME_BIN || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
  const browser = await chrome(context, chromeBin, gateway.pin, label);
  const port = (await readFile(join(dir, 'chrome-' + label, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const ws = new WebSocket(targets.find(item => item.type === 'page').webSocketDebuggerUrl);
  await once(ws, 'open');
  cleanups.push(() => ws.close());
  let next = 0;
  async function cdp(method, params = {}) {
    const id = ++next;
    return new Promise((resolve, reject) => {
      const end = setTimeout(() => {
        ws.removeEventListener('message', receive);
        reject(new Error('Chrome evidence command timed out: ' + method));
      }, 6000);
      function receive(event) {
        const reply = JSON.parse(event.data);
        if (reply.id !== id) return;
        ws.removeEventListener('message', receive);
        clearTimeout(end);
        if (reply.error) reject(new Error('Chrome evidence command failed: ' + method));
        else resolve(reply.result);
      }
      ws.addEventListener('message', receive);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  const errors = [];
  ws.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    if (event.method === 'Runtime.exceptionThrown') errors.push('uncaught exception');
    if (event.method === 'Network.responseReceived') {
      const { url, status } = event.params.response;
      const path = new URL(url).pathname;
      if (status >= 400 && (path.startsWith('/board/') || path.startsWith('/v1/project/'))) {
        errors.push(path + ' HTTP ' + status);
      }
    }
  });
  const viewport = { width: 1280, height: 1050, deviceScaleFactor: 1, mobile: false };
  await cdp('Emulation.setDeviceMetricsOverride', viewport);
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  const version = (await cdp('Browser.getVersion')).product;
  const evidenceDir = await mkdtemp('/tmp/cloister-receiver-chrome-evidence-');
  const cases = [];
  const inspect = `(() => {
    if (document.querySelector('#agents-title')?.textContent !== '接入 Agent') return null;
    const panel = [...document.querySelectorAll('section.panel')].find(node =>
      node.querySelector('h2')?.textContent.includes('自动接收派单'));
    const prompt = panel?.querySelector('pre');
    return {
      title: document.querySelector('#agents-title').textContent,
      mcpPrompt: Boolean([...document.querySelectorAll('section.panel')].find(node =>
        node.querySelector('h2')?.textContent === '连接连廊 MCP' && node.querySelector('button.primary'))),
      receiverPanel: Boolean(panel),
      installButton: Boolean(panel?.querySelector('button.primary')),
      unpublished: panel?.querySelector('.alert')?.textContent === '收件端安装包暂未发布。',
      manualLink: Boolean(document.querySelector('a[href^="/board/agents/download/"]')),
      downloadViaAgent: Boolean(prompt?.textContent.includes('cloister_receiver_download_link')),
      receiverPrompt: prompt?.textContent ?? '',
      receiverRequests: performance.getEntriesByType('resource').filter(entry =>
        new URL(entry.name).pathname.startsWith('/v1/project/receivers/')).map(entry => ({
          path: new URL(entry.name).pathname, status: entry.responseStatus
        }))
    };
  })()`;

  return {
    origin,
    async verify(fixture, session, state, checksum) {
      target = fixture.project;
      login = { session, state };
      const startErrors = errors.length;
      await browser.navigate(origin + '/__fixture_sign_in');
      await browser.waitForLocation('receiver board ' + state, url =>
        url.origin === origin && url.pathname === '/board/' && url.searchParams.get('case') === state && url.hash === '#/agents');
      let result = await until('receiver board controls ' + state, () => browser.evaluate(inspect));
      check(result.title === '接入 Agent' && result.mcpPrompt && !result.manualLink,
        state + ' board renders MCP access without adding a manual download');
      if (state === 'ordinary-only') {
        check(!result.receiverPanel && !result.installButton && result.receiverRequests.length === 0,
          'ordinary-only board never queries or renders signed install');
      } else {
        check(result.receiverPanel && result.receiverRequests.length === 1 &&
          result.receiverRequests[0].path === '/v1/project/receivers/installation' &&
          result.receiverRequests[0].status === 200, 'signed mode reads the live installation route once');
        if (state === 'signed-unpublished') {
          check(!result.installButton && result.unpublished, 'missing signed package shows the existing unpublished state');
        } else {
          check(result.installButton && result.downloadViaAgent && result.receiverPrompt.includes(checksum),
            'signed package shows the Agent install prompt with the verified digest');
          await browser.evaluate(`[...document.querySelectorAll('[role=tab]')].find(button => button.textContent === 'Codex').click()`);
          result = await until('Codex receives an Agent install prompt', async () => {
            const view = await browser.evaluate(inspect);
            return view?.receiverPrompt.includes('bind-codex') && view;
          });
        }
        await browser.evaluate(`[...document.querySelectorAll('section.panel')].find(node =>
          node.querySelector('h2')?.textContent.includes('自动接收派单'))?.scrollIntoView({ block: 'center' })`);
      }
      const caseErrors = errors.slice(startErrors);
      check(caseErrors.length === 0, state + ' has no board request failures or uncaught exceptions');
      const screenshot = join(evidenceDir, state + '.png');
      await writeFile(screenshot, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      const { receiverPrompt, ...evidence } = result;
      cases.push({ state, ...evidence, codexBinding: receiverPrompt.includes('bind-codex'), errors: caseErrors, screenshot });
      console.log('PASS Chrome ' + state);
    },
    async writeEvidence() {
      const file = join(evidenceDir, 'evidence.json');
      await writeFile(file, JSON.stringify({ version, viewport, origin, cases }, null, 2) + '\n');
      console.log('Chrome evidence: ' + file);
    }
  };
}
