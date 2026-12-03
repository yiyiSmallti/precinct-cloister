// Run auth-acceptance.sh with Node 24+, the service dependencies and PostgreSQL tools installed.
// Project, Access, native session issuance, policy checks and PostgreSQL run locally.
// The repository's WeCom test provider stands in for the external identity provider.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import express from 'express';
import { rejects } from 'node:assert/strict';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { startCloud } from '../../e2e/cloud-env.ts';
import { TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createApp } from './server.mjs';
import { installAuth } from './auth.mjs';

const work=await mkdtemp('/tmp/cloister-member-auth-');
const origin='https://xjrckj.com:18081',resource=origin+'/cloister-mcp',issuer=resource+'/oauth';
const finish='/cloister-mcp/oauth/finish';
const callback='http://127.0.0.1:43567/callback';
const opaque=()=>randomBytes(32).toString('base64url');
const digest=s=>createHash('sha256').update(s).digest('hex');
const me='00013';
let env, sql, server, as, store, binaryDir, pgStarted=false, stage='initialize';
let peer, peerDb, peerUrl, faultServer, faultUrl, faultPath, holdNextPolicy;
let local, target, client, verifier, tokens;
const clientState=opaque();
const provider={
  redirectUrl:callback, clientMetadata:{client_name:'Cloister member acceptance',redirect_uris:[callback],token_endpoint_auth_method:'none'},
  clientInformation:()=>client,saveClientInformation:c=>{client=c;},
  codeVerifier:()=>verifier,saveCodeVerifier:v=>{verifier=v;},
  tokens:()=>tokens,saveTokens:t=>{tokens=t;},state:()=>clientState,redirectToAuthorization:u=>{target=u;}
};
function check(value,label){if(!value)throw Error(label);}
function call(url,options={}) {
  const u=new URL(url,origin);
  check(u.origin===origin,'MCP origin');
  return fetch(local+u.pathname+u.search,{...options,redirect:'manual'});
}
const sdk=extra=>auth(provider,{serverUrl:resource,resourceMetadataUrl:new URL(origin+'/.well-known/oauth-protected-resource/cloister-mcp'),fetchFn:call,...extra});
function takeCookie(r,name) {
  const line=r.headers.getSetCookie().find(v=>v.startsWith(name+'='));
  check(line,'expected cookie');
  return line.split(';')[0];
}
function boardGet(url,headers={}) {
  const u=new URL(url,env.project);
  check([env.project,env.access,env.wecom.url].includes(u.origin),'local login destination');
  return fetch(u,{headers,redirect:'manual'});
}
async function boardLogin(location,member,refuseDevice=false) {
  env.wecom.setLogin(member);
  const begin=await boardGet(location);
  check(begin.status===302,'board login');
  const nonce=takeCookie(begin,'cloister_login');
  const access=await boardGet(begin.headers.get('location'));
  const wecom=await boardGet(access.headers.get('location'));
  const returned=await boardGet(wecom.headers.get('location'));
  // Lose the fixture member's approved device after the IdP return but before ticket redemption.
  if(refuseDevice) await sql.query("UPDATE devices SET state='revoked' WHERE org_user_id=$1",[member]);
  const signed=await boardGet(returned.headers.get('location'),{Cookie:nonce});
  if(refuseDevice) {
    check(signed.status===302 && signed.headers.get('location')==='/cloister-mcp/oauth/denied','Project denial continuation');
    await sql.query("UPDATE devices SET state='approved' WHERE org_user_id=$1",[member]);
    return signed.headers.get('location');
  }
  check(signed.status===302 && signed.headers.get('location')===finish,'board returned to the single allowed finish route');
  return takeCookie(signed,'cloister_board');
}
async function form(path,cookie,params) {
  return call(issuer+'/'+path,{method:'POST',headers:{Origin:origin,Cookie:cookie},body:new URLSearchParams(params)});
}
async function consent(boardCookie,decision='allow',loginDenied=false) {
  const start=await call(target);
  check(start.status===303,'OAuth authorize');
  const binding=takeCookie(start,'cloister_mcp_oauth');
  const page=await call(start.headers.get('location'),{headers:{Cookie:binding}});
  const html=await page.text();
  check(html.includes(callback) && html.includes('Cloister member acceptance') && html.includes(resource),'per-client consent');
  const csrf=html.match(/name="csrf" value="([\w-]+)"/)?.[1];
  const approved=await form('consent',binding,{decision,csrf});
  check(approved.status===303,'consent decision');
  if(decision==='deny') {
    check(new URL(approved.headers.get('location')).searchParams.get('error')==='access_denied','denial before board login');
    return;
  }
  let handoff=takeCookie(approved,'cloister_mcp_oauth');
  check((await call(issuer+'/denied',{headers:{Cookie:handoff}})).status===400,'login must have been attempted before denial');
  let result=await call(finish,{headers:{Cookie:[handoff,boardCookie].filter(Boolean).join('; ')}});
  if(!boardCookie) {
    check(result.status===303,'missing board session redirects');
    const login=new URL(result.headers.get('location'),origin);
    check(login.pathname==='/v1/project/web/login' && login.searchParams.get('return')===finish,'fixed return');
    handoff=takeCookie(result,'cloister_mcp_oauth');
    if(loginDenied) {
      check((await call(issuer+'/denied')).status===400,'denial is browser-bound');
      const refused=await boardLogin(login.pathname+login.search,'member-b',true);
      const rejected=await call(refused,{headers:{Cookie:handoff}});
      const dest=new URL(rejected.headers.get('location'));
      check(rejected.status===303 && dest.origin+dest.pathname===callback && dest.searchParams.get('error')==='access_denied' &&
        dest.searchParams.get('state')===clientState && !dest.searchParams.has('code'),'registered client receives a terminal denial');
      check((await call(issuer+'/denied',{headers:{Cookie:handoff}})).status===400,'denial cannot replay');
      check((await call(finish,{headers:{Cookie:handoff}})).status===400,'denial cannot be redeemed');
      return;
    }
    boardCookie=await boardLogin(login.pathname+login.search,me);
    result=await call(finish,{headers:{Cookie:handoff+'; '+boardCookie}});
  }
  check(result.status===200,'member confirmation');
  const identityPage=await result.text();
  check(identityPage.includes(me) && identityPage.includes('确认连廊成员身份'),'actual member displayed');
  return {binding:takeCookie(result,'cloister_mcp_oauth'),boardCookie,csrf:identityPage.match(/name="csrf" value="([\w-]+)"/)?.[1]};
}
async function grant(flow) {
  const result=await form('finish',flow.binding+'; '+flow.boardCookie,{decision:'allow',csrf:flow.csrf});
  check(result.status===303,'approved member grant');
  const uri=new URL(result.headers.get('location'));
  check(uri.origin+uri.pathname===callback && uri.searchParams.get('state')===clientState,'downstream callback');
  check(await sdk({authorizationCode:uri.searchParams.get('code')})==='AUTHORIZED','SDK code exchange');
  return tokens;
}
// Only the selected board call crosses the fault listener. All healthy checks use real Project data.
async function boardFetch(input, init) {
  const path=new URL(input).pathname;
  const response=await fetch(path===faultPath ? faultUrl+path : input, init);
  if (path==='/v1/projects' && response.ok && holdNextPolicy) {
    const gate=holdNextPolicy;
    holdNextPolicy=null;
    gate.arrived.resolve();
    await gate.release.promise;
  }
  return response;
}
function pausePolicy() {
  const gate={arrived:Promise.withResolvers(),release:Promise.withResolvers()};
  holdNextPolicy=gate;
  return gate;
}
async function afterPolicy(gate, action) {
  try {
    await Promise.race([gate.arrived.promise, new Promise((_,reject)=>
      AbortSignal.timeout(5000).addEventListener('abort',()=>reject(Error('policy barrier timeout'))))]);
    await action();
  } finally { gate.release.resolve(); }
}
function initialize(access) {
  return fetch(peerUrl+'/cloister-mcp',{method:'POST',headers:{Authorization:'Bearer '+access,
    'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',
      capabilities:{},clientInfo:{name:'isolated receiver',version:'1'}}})});
}
function refresh(raw, base=local, clientId=client.client_id) {
  return fetch(base+'/cloister-mcp/oauth/token',{method:'POST',body:new URLSearchParams({
    grant_type:'refresh_token',refresh_token:raw,client_id:clientId,resource})});
}
async function expectInvalid(response) {
  check(response.status===400 && (await response.json()).error==='invalid_grant','expected invalid_grant');
}
async function unavailable(pair) {
  const access=await initialize(pair.access_token);
  check(access.status===503 && !access.headers.has('WWW-Authenticate'),'temporary outage challenged bearer');
  const response=await refresh(pair.refresh_token);
  check(response.status===503 && (await response.json()).error==='temporarily_unavailable','temporary refresh response');
  await rejects(sdk,TemporarilyUnavailableError);
  check(tokens===pair,'SDK must keep original tokens during outage');
}
try {
  binaryDir=execFileSync('pg_config',['--bindir'],{encoding:'utf8'}).trim();
  const pgTool=(bin,args)=>execFileSync(join(binaryDir,bin),args,{stdio:'ignore'});
  pgTool('initdb',['-D',join(work,'pg'),'-A','trust','-U','mcpqa','--no-locale']);
  pgTool('pg_ctl',['-D',join(work,'pg'),'-l',join(work,'postgres.log'),'-o',"-k "+work+" -c listen_addresses='' ",'-w','start']);
  pgStarted=true;
  process.env.DATABASE_URL='postgresql://mcpqa@localhost/postgres?host='+encodeURIComponent(work);
  delete process.env.CLOISTER_E2E_REAL_BOT;
  stage='real Access and Project services';
  env=await startCloud('member-auth',{project:true,sandbox:false,fakeOrch:true,members:[
    {userid:me,name:'Member A',department:[2]},{userid:'member-b',name:'Member B',department:[2]}]});
  const enrolled=await env.enroll(me,'acceptance device');
  await env.enroll('member-b','second member device');
  sql=new pg.Client({connectionString:env.databaseUrl});await sql.connect();
  await writeFile(join(work,'oauth-key'),randomBytes(32),{mode:0o600});
  const app=express();store=new DatabaseSync(join(work,'mcp.sqlite'));
  const options={secretDir:work,projectUrl:env.project,fetchImpl:boardFetch};
  as=installAuth(app,{...options,database:store});
  // A second receiver uses its own SQLite connection against the same token families.
  peerDb=new DatabaseSync(join(work,'mcp.sqlite'));
  peer=createApp({...options,database:peerDb}).listen(0,'127.0.0.1');
  await once(peer,'listening');peerUrl='http://127.0.0.1:'+peer.address().port;
  faultServer=createServer((req,res)=>{
    if (req.url==='/v1/project/web/me') return req.socket.destroy();
    res.writeHead(503).end();
  }).listen(0,'127.0.0.1');
  await once(faultServer,'listening');faultUrl='http://127.0.0.1:'+faultServer.address().port;
  server=app.listen(0,'127.0.0.1');await once(server,'listening');local='http://127.0.0.1:'+server.address().port;

  stage='discovery, PKCE, consent and real board login';
  check(await sdk()==='REDIRECT','SDK discovery');
  await consent(null,'deny');
  await consent(null,'allow',true);
  check((await call(finish)).status===400,'no OAuth browser context');
  const initial=await consent(null);
  const realSession=initial.boardCookie.slice('cloister_board='.length);
  const second=await boardLogin('/v1/project/web/login?return='+encodeURIComponent(finish),'member-b');
  stage='member switch';
  const switched=await form('finish',initial.binding+'; '+second,{decision:'allow',csrf:initial.csrf});
  check(switched.status===403,'board session switch denied');
  stage='native session deadline and string member identity';
  await sql.query("UPDATE web_sessions SET expires_at=now()+interval '120 seconds' WHERE session_hash=$1",[digest(realSession)]);
  const approved=await consent(initial.boardCookie);
  const granted=await grant(approved);
  const caller=await as.resolveBearer(granted.access_token);
  check(caller?.member===me && caller?.session===realSession,'string member and native session');
  const row=store.prepare('SELECT uid,expires,access_until FROM oauth_grants').get();
  check(row.uid===me && row.expires<=Math.floor(Date.now()/1000)+120 && row.access_until<=row.expires,'family lifetime bounded by board');
  check(!await as.resolveBearer('mca_'+opaque()),'Gitea bearer excluded');
  stage='healthy MCP initialize and transient Project failures';
  check((await initialize(granted.access_token)).status===200,'valid receiver initialize');
  for (const path of ['/v1/project/web/me','/v1/projects']) {
    faultPath=path;
    await unavailable(granted);
    faultPath=null;
    check((await initialize(granted.access_token)).status===200,'same access recovered');
  }
  stage='actual Project 500 on policy database failure';
  await sql.query('ALTER TABLE policy_layers RENAME TO offline_policy_layers');
  try {
    check((await boardGet('/v1/projects',{Cookie:initial.boardCookie})).status===500,'Project must expose database failure');
    await unavailable(granted);
  } finally { await sql.query('ALTER TABLE offline_policy_layers RENAME TO policy_layers'); }
  stage='rotation while an old bearer check is in flight';
  const reading=pausePolicy();
  const oldAccess=initialize(granted.access_token);
  await afterPolicy(reading, async()=>{
    check(await sdk()==='AUTHORIZED' && tokens.refresh_token!==granted.refresh_token,'SDK refresh rotation');
  });
  check((await oldAccess).status===401,'in-flight old bearer rejected after rotation');
  check(!await as.resolveBearer(granted.access_token),'old access discarded');

  stage='refresh overlap across receivers and replay';
  const registered=await call(issuer+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(provider.clientMetadata)});
  check(registered.status===201,'second public client');
  const otherClient=(await registered.json()).client_id;
  await expectInvalid(await refresh(granted.refresh_token,local,otherClient));
  await expectInvalid(await refresh(tokens.refresh_token,local,otherClient));
  const race=tokens;
  const gate=pausePolicy();
  const pending=refresh(race.refresh_token,peerUrl);
  let winner;
  await afterPolicy(gate,async()=>{
    const response=await refresh(race.refresh_token);
    check(response.status===200,'concurrent winner');
    winner=await response.json();
    check((await initialize(winner.access_token)).status===200,'winner valid before reuse');
  });
  await expectInvalid(await pending);
  check((await initialize(winner.access_token)).status===401,'family revoked on reuse');
  await expectInvalid(await refresh(winner.refresh_token));
  await expectInvalid(await refresh(race.refresh_token));
  stage='family expires during validation';
  const expiring=await grant(await consent(initial.boardCookie));
  const expiringGate=pausePolicy();
  const expiringRefresh=refresh(expiring.refresh_token,peerUrl);
  await afterPolicy(expiringGate,async()=>{
    store.prepare('UPDATE oauth_grants SET expires=unixepoch() WHERE client=?').run(client.client_id);
  });
  await expectInvalid(await expiringRefresh);
  faultPath='/v1/projects';
  check((await initialize(expiring.access_token)).status===401,'locally expired grant during outage');
  await expectInvalid(await refresh(expiring.refresh_token));
  faultPath=null;

  const policyAccess=await grant(await consent(initial.boardCookie));
  const policyRefresh=await grant(await consent(initial.boardCookie));
  stage='organization policy denial and token-family revocation';
  await sql.query("UPDATE policy_layers SET rules=jsonb_set(rules,'{projects}','{\"enabled\": false}') WHERE level='edition'");
  check(!await as.resolveBearer(policyAccess.access_token),'project policy denied');
  await expectInvalid(await refresh(policyRefresh.refresh_token));
  await sql.query("UPDATE policy_layers SET rules=rules-'projects' WHERE level='edition'");
  check(!await as.resolveBearer(policyRefresh.access_token),'policy revocation persisted');
  await expectInvalid(await refresh(policyAccess.refresh_token));
  stage='approved-device revocation';
  await grant(await consent(initial.boardCookie));
  await sql.query("UPDATE devices SET state='revoked' WHERE device_id=$1",[enrolled.device]);
  check(!await as.resolveBearer(tokens.access_token),'last approved device lost');
  stage='native logout';
  await sql.query("UPDATE devices SET state='approved' WHERE device_id=$1",[enrolled.device]);
  await grant(await consent(initial.boardCookie));
  const beforeLogout=tokens;
  const logoutRefresh=await grant(await consent(initial.boardCookie));
  const delayed=pausePolicy();
  const refreshing=refresh(beforeLogout.refresh_token,peerUrl);
  await afterPolicy(delayed,async()=>{
    const logout=await fetch(env.project+'/v1/project/web/logout',{method:'POST',headers:{Cookie:initial.boardCookie,'X-Cloister-Web':'1'}});
    check(logout.status===204 && (await initialize(beforeLogout.access_token)).status===401,'board logout revoked access');
    await expectInvalid(await refresh(logoutRefresh.refresh_token));
  });
  await expectInvalid(await refreshing);
  await expectInvalid(await refresh(beforeLogout.refresh_token));
  console.log('PASS native member OAuth: SDK login, consent, browser-bound login denial, session switch denial, expiry bound, connection loss, HTTP 503, Project 500, SDK retry, client binding, concurrent rotation and replay, in-flight bearer rejection and expiry, edition policy, device revocation, in-flight logout.');
} catch(error) {
  // The OAuth SDK and browser transports may include sensitive URLs in exception messages.
  console.error('FAIL '+stage);process.exitCode=1;
} finally {
  if(server){server.closeAllConnections();await new Promise(done=>server.close(done));}
  for(const listener of [peer,faultServer]) if(listener){
    listener.closeAllConnections();await new Promise(done=>listener.close(done));
  }
  peerDb?.close();
  as?.close();store?.close();await sql?.end();await env?.stop();
  if(pgStarted)execFileSync(join(binaryDir,'pg_ctl'),['-D',join(work,'pg'),'-m','immediate','-w','stop'],{stdio:'ignore'});
  await rm(work,{recursive:true,force:true});
}
