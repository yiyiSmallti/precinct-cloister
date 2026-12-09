import { execFileSync, spawn } from 'node:child_process';
import { createHash, createPublicKey, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { openSync, closeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const secret = () => randomBytes(32).toString('base64url');
export const challenge = value => createHash('sha256').update(value).digest('base64url');

export function check(value, message) {
  if (!value) throw new Error(message);
}

export async function until(label, fn, timeout = 20_000) {
  const limit = Date.now() + timeout;
  while (Date.now() < limit) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(label + ' timed out');
}

export async function listen(server, cleanups) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  });
  return server.address().port;
}

export async function freePort() {
  const cleanups = [];
  const port = await listen(createServer(), cleanups);
  await cleanups[0]();
  return port;
}

export function isolatedEnv(dir) {
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, TMPDIR: dir, LC_ALL: 'C', NO_COLOR: '1' };
  for (const key of ['PATH', 'USER', 'LOGNAME', 'SYSTEMROOT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function command(bin, args, options = {}) {
  try {
    return execFileSync(bin, args, {
      ...options, encoding: 'utf8', timeout: 25_000, stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch (error) {
    throw new Error(bin + ' failed (' + (error.code ?? error.status ?? error.signal ?? 'unknown error') + ')');
  }
}

export function launch(label, bin, args, context, env = context.env) {
  const log = openSync(join(context.dir, label + '.log'), 'wx', 0o600);
  const child = spawn(bin, args, { env, cwd: context.dir, stdio: ['ignore', log, log] });
  closeSync(log);
  let ended = false;
  const exit = new Promise(resolve => {
    child.once('error', () => { ended = true; resolve(); });
    child.once('exit', () => { ended = true; resolve(); });
  });
  context.cleanups.push(async () => {
    if (ended) return;
    child.kill('SIGTERM');
    await Promise.race([exit, sleep(3000, undefined, { ref: false })]);
    if (!ended) {
      child.kill('SIGKILL');
      await exit;
    }
  });
  return () => check(!ended, label + ' exited before it was ready');
}

export async function ready(url, running) {
  await until('readiness for ' + new URL(url).pathname, async () => {
    running();
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(500) }).catch(() => null);
    await response?.body?.cancel();
    return response?.ok;
  }, 30_000);
}

export async function tlsGateway(context, forgeHost, boardHost, routes) {
  const keyFile = join(context.dir, 'tls.key');
  const certFile = join(context.dir, 'tls.pem');
  command('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=' + forgeHost, '-addext', 'subjectAltName=DNS:' + forgeHost + ',DNS:' + boardHost,
    '-keyout', keyFile, '-out', certFile], { env: context.env });
  const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
  const pin = createHash('sha256').update(createPublicKey(cert).export({ type: 'spki', format: 'der' })).digest('base64');
  const server = httpsServer({ key, cert }, (req, res) => {
    const hostname = req.headers.host?.split(':')[0];
    const path = req.url.split('?')[0];
    let target, forwardedPath;
    if (hostname === forgeHost && path.startsWith('/gitea/')) {
      target = routes.forge;
      forwardedPath = req.url.slice('/gitea'.length);
    } else if (hostname === boardHost) {
      const mcpRoute = endpoint => path === endpoint || path.startsWith(endpoint + '/')
        || (path.startsWith('/.well-known/') && path.includes(endpoint));
      target = mcpRoute('/cloister-mcp') ? routes.cloisterMcp
        : mcpRoute('/gitea-mcp') ? routes.mcp : routes.project;
      forwardedPath = req.url;
    }
    if (!target) return res.writeHead(404).end();
    const upstream = request(target + forwardedPath, {
      method: req.method,
      headers: {
        ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': req.headers.host
      }
    }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return { port: await listen(server, context.cleanups), pin, certFile };
}

export async function json(url, { method = 'GET', headers = {}, body, status = 200 } = {}) {
  const response = await fetch(url, {
    method, headers: body instanceof URLSearchParams || body === undefined
      ? headers : { ...headers, 'content-type': 'application/json' },
    body: body instanceof URLSearchParams || body === undefined ? body : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(15_000)
  });
  check(response.status === status,
    method + ' ' + new URL(url).pathname + ' expected HTTP ' + status + ', received ' + response.status);
  if (status === 204) return null;
  return response.json();
}

export function mcpClient(endpoint, host, bearer) {
  let id = 0;
  return async (method, params) => {
    const requestId = ++id;
    const payload = await json(endpoint, { method: 'POST',
      headers: { Host: host, Authorization: 'Bearer ' + bearer, Accept: 'application/json, text/event-stream' },
      body: { jsonrpc: '2.0', id: requestId, method, params } });
    check(payload.id === requestId && payload.result,
      'MCP rejected ' + method + ' (' + (payload.error?.code ?? 'missing result') + ')');
    return payload.result;
  };
}

export async function callTool(client, name, args = {}) {
  const result = await client('tools/call', { name, arguments: args });
  if (result.isError) throw new Error('MCP tool failed: ' + name + ' (' + result.content?.[0]?.text + ')');
  return JSON.parse(result.content[0].text);
}
