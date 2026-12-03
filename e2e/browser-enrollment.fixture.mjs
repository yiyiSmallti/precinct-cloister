import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildApp as buildAccess } from '../services/access/src/app.ts';
import { connect, migrate } from '../services/access/src/db.ts';
import { EventHub } from '../services/access/src/events.ts';
import { ensureEdition } from '../services/access/src/policy.ts';
import { loadConfig } from '../services/project/src/config.ts';
import { Flow } from '../services/project/src/flow.ts';

export const origin = 'https://xjrckj.com:18081';
export const resource = origin + '/cloister-mcp';
export const oauth = '/cloister-mcp/oauth';
export const finish = oauth + '/finish';
export const enroll = '/v1/project/web/enroll';
export const boardCookie = 'cloister_board';
export const accounts = {
  applicant: { id: 101, uid: '00013', name: 'Applicant A' },
  approved: { id: 102, uid: 'already-approved', name: 'Existing member' },
  rejected: { id: 103, uid: 'rejected-member', name: 'Rejected member' },
  expired: { id: 104, uid: 'expired-member', name: 'Expired member' },
  other: { id: 105, uid: 'other-client', name: 'Applicant B' },
  switched: { id: 107, uid: 'switched-member', name: 'Original browser member' },
  tampered: { id: 108, uid: 'tampered-member', name: 'Payload test member' },
  tabs: { id: 110, uid: 'same-browser-tabs', name: 'Tab test member' },
  substitute: { id: 109, uid: 'substitution-member', name: 'Member binding test' },
  directoryBrowser: { id: 111, uid: 'directory-browser', name: 'Directory browser member' },
  directoryNative: { id: 112, uid: 'directory-native', name: 'Directory native member' },
  twoDevices: { id: 113, uid: 'two-browser-devices', name: 'Two browser devices member' },
  departed: { id: 106, uid: 'left-member', name: 'Former member' },
  unmapped: { id: 199, name: 'Applicant A' },
};
export const opaque = () => randomBytes(32).toString('base64url');
export const challenge = value => createHash('sha256').update(value).digest('base64url');

export class CheckError extends Error {}
export function check(condition, label) {
  if (!condition) throw new CheckError(label);
}

async function listen(server, cleanup) {
  cleanup.push(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function startIdentityProvider(cleanup, clientId, clientSecret) {
  const codes = new Map();
  const tokens = new Map();
  let exchanges = 0;
  const callback = origin + '/v1/project/web/gitea/callback';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const q = url.searchParams;
    const fail = () => res.writeHead(400).end();
    if (req.method === 'GET' && url.pathname === '/login/oauth/authorize') {
      const account = Object.values(accounts).find(a => String(a.id) === req.headers['x-fixture-gitea-account']);
      if (!account || !q.get('state') || q.get('client_id') !== clientId || q.get('redirect_uri') !== callback ||
          q.get('scope') !== 'read:user' || q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' ||
          !/^[\w-]{43}$/.test(q.get('code_challenge') ?? '')) return fail();
      const code = opaque();
      codes.set(code, { account, challenge: q.get('code_challenge') });
      const target = new URL(callback);
      target.search = new URLSearchParams({ code, state: q.get('state') });
      return res.writeHead(302, { location: target.href }).end();
    }
    if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
      const fields = new URLSearchParams(await readRequest(req));
      const code = fields.get('code');
      const issued = codes.get(code);
      if (!issued || fields.get('grant_type') !== 'authorization_code' || fields.get('redirect_uri') !== callback ||
          fields.get('client_id') !== clientId || fields.get('client_secret') !== clientSecret ||
          challenge(fields.get('code_verifier') ?? '') !== issued.challenge) return fail();
      codes.delete(code);
      const token = opaque();
      tokens.set(token, issued.account);
      exchanges++;
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: token }));
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/user') {
      const account = tokens.get(req.headers.authorization?.slice('Bearer '.length));
      if (!account) return fail();
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: account.id, login: account.name, active: true, prohibit_login: false,
      }));
    }
    res.writeHead(404).end();
  });
  return { url: await listen(server, cleanup), exchanges: () => exchanges };
}

async function readRequest(req) {
  const buffers = [];
  for await (const buffer of req) buffers.push(buffer);
  return Buffer.concat(buffers).toString('utf8');
}

export async function startFixture(stage, cleanup, record) {
  const databaseUrl = 'postgresql://enrollment@localhost/postgres?host=' + encodeURIComponent(stage);
  const db = connect(databaseUrl);
  cleanup.push(() => db.end());
  await migrate(db);
  for (const service of ['sync', 'project']) {
    await migrate(db, fileURLToPath(new URL(`../services/${service}/migrations`, import.meta.url)));
  }
  await ensureEdition(db);
  for (const account of [accounts.approved, accounts.departed]) {
    await db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1,$2)', [account.uid, account.name]);
  }
  // The only pre-existing device belongs to the already-approved fixture member.
  await db.query(`INSERT INTO devices(device_id,org_user_id,name,platform,state)
    VALUES ('fixture-existing',$1,'Existing device','macos','pending')`, [accounts.approved.uid]);

  const events = new EventHub(db, databaseUrl);
  cleanup.push(() => events.stop());
  await events.start();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const orgId = 'browser-enrollment-fixture';
  const adminToken = opaque();
  const access = buildAccess({ db, events, cfg: {
    host: '127.0.0.1', port: 0, publicUrl: origin, databaseUrl, orgId,
    signingKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    kek: randomBytes(32), adminToken, webBoardUrl: origin, clientRedirectAllow: /^http:\/\/127\.0\.0\.1:/,
    directoryAdmins: [accounts.approved.uid],
  } });
  cleanup.push(() => access.close());
  const accessUrl = await access.listen({ host: '127.0.0.1', port: 0 });

  const forgeClient = opaque();
  const forgeSecret = opaque();
  const forge = await startIdentityProvider(cleanup, forgeClient, forgeSecret);
  process.env.CLOISTER_ORG_ID = orgId;
  process.env.CLOISTER_MCP_DIRECTORY_ADMINS = accounts.approved.uid;
  const config = loadConfig({
    HOST: '127.0.0.1', PORT: '0', DATABASE_URL: databaseUrl, CLOISTER_ORG_ID: orgId,
    CLOISTER_SIGNING_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }),
    CLOISTER_SERVICE_TOKEN: opaque(), CLOISTER_BOTHOST_URL: 'http://127.0.0.1:1',
    CLOISTER_SYNC_URL: 'http://127.0.0.1:1', CLOISTER_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    CLOISTER_WEB_BOARD_URL: origin, CLOISTER_ACCESS_PUBLIC_URL: origin, CLOISTER_MCP_PUBLIC_URL: resource,
    CLOISTER_WEB_LOGIN_PROVIDER: 'gitea', CLOISTER_WEB_GITEA_URL: forge.url,
    CLOISTER_WEB_GITEA_CLIENT_ID: forgeClient, CLOISTER_WEB_GITEA_CLIENT_SECRET: forgeSecret,
    CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(Object.fromEntries(
      Object.values(accounts).filter(a => a.uid).map(a => [a.id, a.uid])
    )),
  });
  const { buildApp: buildProject } = await import('../services/project/src/app.ts');
  const project = buildProject(db, config, new Flow(events));
  cleanup.push(() => project.close());
  const projectUrl = await project.listen({ host: '127.0.0.1', port: 0 });
  const mcpState = new DatabaseSync(join(stage, 'mcp.sqlite'));
  cleanup.push(() => mcpState.close());
  await writeFile(join(stage, 'oauth-key'), randomBytes(32), { mode: 0o600 });
  const { createApp } = await import(pathToFileURL(join(stage, 'services/cloister-mcp/server.mjs')));
  const mcp = createApp({ secretDir: stage, projectUrl, database: mcpState,
    fetchImpl: (...args) => globalThis.fetch(...args) });
  const mcpUrl = await listen(createServer(mcp), cleanup);

  const received = new Map();
  const callbackUrl = await listen(createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || !url.pathname.startsWith('/callback/')) return res.writeHead(404).end();
    received.set(url.pathname, url.searchParams);
    res.writeHead(200, { 'content-type': 'text/plain' }).end('Callback received');
  }), cleanup);

  const nativeFetch = globalThis.fetch;
  // Preserve the deployed HTTPS origin for cookies, SDK metadata and Origin checks.
  // Every network request, including service-to-service calls, is sent only to listeners from this run.
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    let target, service;
    if (url.origin === origin) {
      if (url.pathname.startsWith('/cloister-mcp') || url.pathname.startsWith('/.well-known/')) {
        [target, service] = [mcpUrl, 'MCP'];
      } else if (url.pathname.startsWith('/v1/admin/') || url.pathname.startsWith('/v1/access/')) {
        [target, service] = [accessUrl, 'Access'];
      } else {
        [target, service] = [projectUrl, 'Project'];
      }
    } else if (url.origin === projectUrl || url.origin === 'http://127.0.0.1:18085') {
      [target, service] = [projectUrl, 'Project'];
    } else if (url.origin === accessUrl || url.origin === 'http://127.0.0.1:18086') {
      [target, service] = [accessUrl, 'Access'];
    } else if (url.origin === forge.url) {
      [target, service] = [forge.url, 'Gitea fixture'];
    } else if (url.origin === callbackUrl) {
      [target, service] = [callbackUrl, 'Agent callback'];
    } else {
      throw new CheckError('network request outside the isolated fixture');
    }
    const options = { method: request.method, headers: request.headers, redirect: 'manual', signal: request.signal };
    if (request.body) {
      options.body = request.body;
      options.duplex = 'half';
    }
    const response = await nativeFetch(target + url.pathname + url.search, options);
    const path = url.pathname.replace(/(\/v1\/(?:admin\/(?:devices|users|invites)|internal\/directory\/invites)\/)[^/]+/, '$1:id')
      .replace(/\/callback\/[^/]+$/, '/callback/:agent');
    record({ service, method: request.method, path, status: response.status });
    if (request.redirect === 'error' && response.status >= 300 && response.status < 400) {
      throw new CheckError('unexpected redirect on a back-channel request');
    }
    return response;
  };
  cleanup.push(() => { globalThis.fetch = nativeFetch; });
  return { db, mcpState, adminToken, forge, callbackUrl, received };
}
