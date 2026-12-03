// Run from a checkout with Node 24+, the service dependencies and PostgreSQL tools installed.
// Project, Access, native session issuance, policy checks and PostgreSQL run locally.
// The repository's WeCom test provider stands in for the external identity provider.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import express from 'express';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { startCloud } from '../../e2e/cloud-env.ts';
import { installAuth } from './auth.mjs';

const work=await mkdtemp('/tmp/cloister-member-auth-');
const origin='https://xjrckj.com:18081',resource=origin+'/cloister-mcp',issuer=resource+'/oauth';
const finish='/cloister-mcp/oauth/finish';
const callback='http://127.0.0.1:43567/callback';
const opaque=()=>randomBytes(32).toString('base64url');
const digest=s=>createHash('sha256').update(s).digest('hex');
const me='00013';
let env, sql, server, as, store, binaryDir, pgStarted=false, stage='initialize';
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
  as=installAuth(app,{database:store,secretDir:work,projectUrl:env.project});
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
  check(await sdk()==='AUTHORIZED' && tokens.refresh_token!==granted.refresh_token,'SDK refresh rotation');
  check(!await as.resolveBearer(granted.access_token),'old access discarded');

  stage='organization policy denial and token-family revocation';
  await sql.query("UPDATE policy_layers SET rules=jsonb_set(rules,'{projects}','{\"enabled\": false}') WHERE level='edition'");
  check(!await as.resolveBearer(tokens.access_token),'project policy denied');
  await sql.query("UPDATE policy_layers SET rules=rules-'projects' WHERE level='edition'");
  check(!await as.resolveBearer(tokens.access_token),'policy revocation persisted');
  stage='approved-device revocation';
  await grant(await consent(initial.boardCookie));
  await sql.query("UPDATE devices SET state='revoked' WHERE device_id=$1",[enrolled.device]);
  check(!await as.resolveBearer(tokens.access_token),'last approved device lost');
  stage='native logout';
  await sql.query("UPDATE devices SET state='approved' WHERE device_id=$1",[enrolled.device]);
  await grant(await consent(initial.boardCookie));
  const logout=await fetch(env.project+'/v1/project/web/logout',{method:'POST',headers:{Cookie:initial.boardCookie,'X-Cloister-Web':'1'}});
  check(logout.status===204 && !await as.resolveBearer(tokens.access_token),'board logout revoked access');
  console.log('PASS native member OAuth: SDK login, consent, browser-bound login denial, session switch denial, expiry bound, rotation, edition policy, device revocation, logout.');
} catch(error) {
  // The OAuth SDK and browser transports may include sensitive URLs in exception messages.
  console.error('FAIL '+stage);process.exitCode=1;
} finally {
  if(server){server.closeAllConnections();await new Promise(done=>server.close(done));}
  as?.close();store?.close();await sql?.end();await env?.stop();
  if(pgStarted)execFileSync(join(binaryDir,'pg_ctl'),['-D',join(work,'pg'),'-m','immediate','-w','stop'],{stdio:'ignore'});
  await rm(work,{recursive:true,force:true});
}
