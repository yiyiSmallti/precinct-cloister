import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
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
import { instance } from '../services/gitea-mcp/instance.mjs';
import { startFakeWecom } from './fake-wecom.ts';

const site = instance();
export const origin = site.publicOrigin;
export const wecomOrigin = 'https://wecom-board.fixture.invalid';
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
  shared: { id: 113, uid: 'shared-browser-member', name: 'Shared browser member' },
  secondAdmin: { id: 114, uid: 'second-directory-admin', name: 'Second directory administrator' },
  legacyPending: { id: 115, uid: 'legacy-pending', name: 'Legacy pending member' },
  native: { id: 116, uid: 'native-member', name: 'Native member' },
  removed: { id: 117, uid: 'removed-member', name: 'Removed member' },
  legacyUnmapped: { id: 118, uid: 'legacy-unmapped-member', name: 'Unmapped legacy member' },
  legacyAmbiguous: { id: 119, uid: 'legacy-ambiguous-member', name: 'Ambiguous legacy member' },
  activation: { id: 121, uid: 'activation-applicant', name: 'Activation applicant' },
  activationDecision: { id: 122, uid: 'activation-decision', name: 'Activation decision applicant' },
  wecomRejected: { id: 123, uid: 'wecom-rejected-member', name: 'Rejected WeCom member' },
  wecomRevoked: { id: 124, uid: 'wecom-revoked-member', name: 'Revoked WeCom member' },
  lcdt: { id: 125, uid: 'lcdt', name: 'lcdt' },
  reviewPending: { id: 126, uid: 'review-pending', name: 'Pending review member' },
  departed: { id: 106, uid: 'left-member', name: 'Former member' },
  unmapped: { id: 199, name: 'Applicant A' },
};
export const opaque = () => randomBytes(32).toString('base64url');
export const challenge = value => createHash('sha256').update(value).digest('base64url');
const sha256 = value => createHash('sha256').update(value).digest('hex');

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

export async function startIdentityProvider(cleanup, clientId, clientSecret, identities = Object.values(accounts)) {
  const codes = new Map();
  const tokens = new Map();
  let exchanges = 0;
  const callback = origin + '/v1/project/web/gitea/callback';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const q = url.searchParams;
    const fail = () => res.writeHead(400).end();
    if (req.method === 'GET' && url.pathname === '/login/oauth/authorize') {
      const account = identities.find(a => String(a.id) === req.headers['x-fixture-gitea-account']);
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

const migrations = service => fileURLToPath(new URL(`../services/${service}/migrations`, import.meta.url));

async function migrateLegacy(db, stage, service, lastLegacyFile) {
  const source = migrations(service);
  const target = join(stage, service + '-legacy-migrations');
  await mkdir(target);
  for (const file of await readdir(source)) {
    if (file.endsWith('.sql') && file <= lastLegacyFile) await copyFile(join(source, file), join(target, file));
  }
  await migrate(db, target);
}

async function seedLegacy(db) {
  for (const account of [accounts.approved, accounts.secondAdmin, accounts.legacyPending, accounts.departed,
    accounts.legacyUnmapped, accounts.legacyAmbiguous]) {
    await db.query('INSERT INTO users(org_user_id, display_name) VALUES ($1,$2)', [account.uid, account.name]);
  }
  await db.query('UPDATE users SET left_at=now() WHERE org_user_id=$1', [accounts.departed.uid]);
  for (const [id, account, state] of [
    ['fixture-existing', accounts.approved, 'approved'],
    ['fixture-mixed-pending', accounts.approved, 'pending'],
    ['fixture-second-admin', accounts.secondAdmin, 'approved'],
    ['fixture-pending-only', accounts.legacyPending, 'pending'],
    ['fixture-departed', accounts.departed, 'revoked'],
    ['fixture-unmapped', accounts.legacyUnmapped, 'approved'],
    ['fixture-ambiguous', accounts.legacyAmbiguous, 'approved'],
  ]) {
    await db.query(`INSERT INTO devices(device_id,org_user_id,name,platform,state,approved_at)
      VALUES ($1,$2,$1,'macos',$3,CASE WHEN $3='approved' THEN now() END)`, [id, account.uid, state]);
  }

  const sessions = {};
  for (const [key, account, device, expires, revoked] of [
    ['ordinary', accounts.approved, null, '1 hour', false],
    ['bound', accounts.approved, 'fixture-existing', '1 hour', false],
    ['wrongDevice', accounts.approved, 'fixture-mixed-pending', '1 hour', false],
    ['pending', accounts.legacyPending, null, '1 hour', false],
    ['expired', accounts.approved, 'fixture-existing', '-1 hour', false],
    ['loggedOut', accounts.approved, 'fixture-existing', '1 hour', true],
    ['departed', accounts.departed, 'fixture-departed', '1 hour', false],
    ['unmapped', accounts.legacyUnmapped, null, '1 hour', false],
    ['ambiguous', accounts.legacyAmbiguous, 'fixture-ambiguous', '1 hour', false],
  ]) {
    const cookie = 'wbs_' + opaque();
    const attempt = device ? opaque() : null;
    await db.query(`INSERT INTO web_sessions(session_hash,org_user_id,expires_at,revoked_at,enrollment_attempt,enrollment_device_id)
      VALUES ($1,$2,now()+$3::interval,CASE WHEN $4 THEN now() END,$5,$6)`,
    [sha256(cookie), account.uid, expires, revoked, attempt, device]);
    sessions[key] = { account, cookie, attempt };
  }

  const token = 'wbe_' + opaque();
  const proof = sha256('cloister:browser-enrollment:csrf:' + token);
  const inviteId = 'inv_' + randomBytes(10).toString('hex');
  await db.query(`INSERT INTO org_invites(invite_id,code_hash,org_user_id,display_name,created_by,created_at,expires_at,
      used_at,used_by_device,directory_managed)
    VALUES ($1,$2,$3,$4,$5,now()-interval '2 days',now()-interval '1 day',now()-interval '2 days','fixture-pending-only',true)`,
  [inviteId, sha256(opaque()), accounts.legacyPending.uid, accounts.legacyPending.name, accounts.approved.uid]);
  await db.query(`INSERT INTO project_browser_enrollments(token_hash,proof_hash,forge_uid,org_user_id,return_to,mcp_attempt,
      invite_id,device_id,departure_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'fixture-pending-only',0)`,
  [sha256(token), sha256(proof), String(accounts.legacyPending.id), accounts.legacyPending.uid, finish, opaque(), inviteId]);
  return { sessions, pendingEnrollment: { token, proof, inviteId } };
}

export async function startFixture(stage, cleanup, record) {
  const databaseUrl = 'postgresql://enrollment@localhost/postgres?host=' + encodeURIComponent(stage);
  const db = connect(databaseUrl);
  cleanup.push(() => db.end());
  await migrateLegacy(db, stage, 'access', '009_web_enrollment_binding.sql');
  await migrate(db, migrations('sync'));
  await migrateLegacy(db, stage, 'project', '515_browser_enrollment.sql');
  const legacy = await seedLegacy(db);
  await migrate(db);
  await migrate(db, migrations('project'));
  await ensureEdition(db);

  // Exercise the real submit route with a syntactically and cryptographically valid pre-existing attempt.
  const activationToken = 'wma_' + opaque();
  const activationProof = sha256('cloister:member-enrollment:csrf:' + activationToken);
  await db.query(`INSERT INTO project_member_enrollments(token_hash,proof_hash,forge_uid,org_user_id,return_to,departure_count)
    VALUES ($1,$2,$3,$4,'/board/',0)`,
  [sha256(activationToken), sha256(activationProof), String(accounts.activation.id), accounts.activation.uid]);
  const { rows: [activationRequest] } = await db.query(`INSERT INTO member_admissions(org_user_id,state,departure_count,requested_by)
    VALUES ($1,'pending',0,$1) RETURNING approval_id`, [accounts.activationDecision.uid]);

  const events = new EventHub(db, databaseUrl);
  cleanup.push(() => events.stop());
  await events.start();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const orgId = 'browser-enrollment-fixture';
  const adminToken = opaque();
  const accessConfig = {
    host: '127.0.0.1', port: 0, publicUrl: origin, databaseUrl, orgId,
    signingKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    kek: randomBytes(32), adminToken, webBoardUrl: origin, clientRedirectAllow: /^http:\/\/127\.0\.0\.1:/,
    directoryAdmins: [accounts.approved.uid, accounts.secondAdmin.uid],
  };
  async function startAccess(cfg) {
    const access = buildAccess({ db, events, cfg });
    cleanup.push(() => access.close());
    return access.listen({ host: '127.0.0.1', port: 0 });
  }
  const accessUrl = await startAccess(accessConfig);
  const nativeFetch = globalThis.fetch;

  const wecomSecret = opaque();
  const wecom = await startFakeWecom({ port: 0, host: '127.0.0.1', secret: wecomSecret,
    members: Object.values(accounts).filter(a => a.uid).map(a => ({ userid: a.uid, name: a.name, department: [1] })) });
  cleanup.push(() => wecom.close());
  const wecomAccessUrl = await startAccess({ ...accessConfig, publicUrl: wecomOrigin, webBoardUrl: wecomOrigin,
    wecom: { corpId: wecom.corpId, secret: wecomSecret, agentId: '1000002', apiBase: wecom.url,
      loginBase: wecom.url, openBase: wecom.url } });

  const forgeClient = opaque();
  const forgeSecret = opaque();
  const forge = await startIdentityProvider(cleanup, forgeClient, forgeSecret);
  process.env.CLOISTER_ORG_ID = orgId;
  process.env.CLOISTER_MCP_DIRECTORY_ADMINS = [accounts.approved.uid, accounts.secondAdmin.uid].join(',');
  const members = Object.fromEntries(Object.values(accounts).filter(a => a.uid && a !== accounts.legacyUnmapped)
    .map(a => [a.id, a.uid]));
  const config = loadConfig({
    HOST: '127.0.0.1', PORT: '0', DATABASE_URL: databaseUrl, CLOISTER_ORG_ID: orgId,
    CLOISTER_SIGNING_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }),
    CLOISTER_SERVICE_TOKEN: opaque(), CLOISTER_BOTHOST_URL: 'http://127.0.0.1:1',
    CLOISTER_SYNC_URL: 'http://127.0.0.1:1', CLOISTER_ORCHESTRATOR_URL: 'http://127.0.0.1:1',
    CLOISTER_WEB_BOARD_URL: origin, CLOISTER_ACCESS_PUBLIC_URL: origin, CLOISTER_MCP_PUBLIC_URL: resource,
    CLOISTER_WEB_LOGIN_PROVIDER: 'gitea', CLOISTER_WEB_GITEA_URL: forge.url,
    CLOISTER_WEB_GITEA_CLIENT_ID: forgeClient, CLOISTER_WEB_GITEA_CLIENT_SECRET: forgeSecret,
    CLOISTER_WEB_GITEA_MEMBERS: JSON.stringify(members),
  });
  // The old deployment could enter activation with an ambiguous map. Inject this
  // legacy input after the current startup check so the migration defense is still exercised.
  config.forgeLogin.members[120] = accounts.legacyAmbiguous.uid;
  const { ensureMemberAdmissionBaseline } = await import('@precinct/cloister-access/member-admission');
  const ensureBaseline = () => ensureMemberAdmissionBaseline(db, config.forgeLogin.members);
  async function withGiteaMapping(changes, run) {
    const map = config.forgeLogin.members;
    const previous = { ...map };
    function apply(mapping) {
      for (const [uid, member] of mapping) {
        if (member === undefined) delete map[uid];
        else map[uid] = member;
      }
    }
    apply(changes);
    try {
      return await run();
    } finally {
      apply(changes.map(([uid]) => [uid, previous[uid]]));
    }
  }
  const { buildApp: buildProject } = await import('../services/project/src/app.ts');
  async function startProject(cfg) {
    const project = buildProject(db, cfg, new Flow(events));
    cleanup.push(() => project.close());
    return project.listen({ host: '127.0.0.1', port: 0 });
  }
  process.env.CLOISTER_MEMBER_ADMISSION_ACTIVATION = 'verified-release';
  const projectUrl = await startProject(config);
  const wecomProjectUrl = await startProject({ ...config, forgeLogin: undefined, webBoardUrl: wecomOrigin, accessPublicUrl: wecomOrigin });
  const mcpState = new DatabaseSync(join(stage, 'mcp.sqlite'));
  cleanup.push(() => mcpState.close());
  await writeFile(join(stage, 'oauth-key'), randomBytes(32), { mode: 0o600 });
  const stagedProfile = join(stage, 'instance.json');
  await writeFile(stagedProfile, JSON.stringify({ ...site, projectUrl, accessUrl,
    gitea: { ...site.gitea, webUrl: forge.url, apiUrl: forge.url }
  }), { mode: 0o600 });
  // The staged service loads its own copy of the instance module.
  const previousProfile = process.env.CLOISTER_INSTANCE_FILE;
  process.env.CLOISTER_INSTANCE_FILE = stagedProfile;
  cleanup.push(() => {
    if (previousProfile === undefined) delete process.env.CLOISTER_INSTANCE_FILE;
    else process.env.CLOISTER_INSTANCE_FILE = previousProfile;
  });
  const { createApp } = await import(pathToFileURL(join(stage, 'services/cloister-mcp/server.mjs')));
  async function startMcp() {
    const mcp = createApp({ secretDir: stage, database: mcpState,
      fetchImpl: (...args) => globalThis.fetch(...args) });
    return listen(createServer(mcp), cleanup);
  }
  let mcpUrl = await startMcp();
  async function switchMcpReplica() {
    mcpUrl = await startMcp();
  }

  const received = new Map();
  const callbackUrl = await listen(createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || !url.pathname.startsWith('/callback/')) return res.writeHead(404).end();
    received.set(url.pathname, url.searchParams);
    res.writeHead(200, { 'content-type': 'text/plain' }).end('Callback received');
  }), cleanup);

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
    } else if (url.origin === wecomOrigin) {
      [target, service] = url.pathname.startsWith('/v1/access/') ? [wecomAccessUrl, 'WeCom Access'] : [wecomProjectUrl, 'WeCom Project'];
    } else if (url.origin === wecom.url) {
      [target, service] = [wecom.url, 'WeCom fixture'];
    } else if (url.origin === projectUrl) {
      [target, service] = [projectUrl, 'Project'];
    } else if (url.origin === accessUrl) {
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
    const path = url.pathname.replace(/(\/v1\/(?:admin\/(?:devices|users|invites|member-requests)|internal\/directory\/(?:invites|member-requests))\/)[^/]+/, '$1:id')
      .replace(/\/callback\/[^/]+$/, '/callback/:agent');
    record({ service, method: request.method, path, status: response.status });
    if (request.redirect === 'error' && response.status >= 300 && response.status < 400) {
      throw new CheckError('unexpected redirect on a back-channel request');
    }
    return response;
  };
  cleanup.push(() => { globalThis.fetch = nativeFetch; });
  return {
    db, mcpState, adminToken, forge, wecom, callbackUrl, received, legacy, ensureBaseline,
    activation: { token: activationToken, proof: activationProof, approvalId: activationRequest.approval_id },
    switchMcpReplica, withGiteaMapping,
  };
}
