// Run auth-acceptance.sh with Node 24+, the service dependencies and PostgreSQL tools installed.
// Project, Access, native session issuance, policy checks and PostgreSQL run locally.
// Local WeCom and Gitea fixtures stand in for the external identity providers.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import express from 'express';
import Fastify from 'fastify';
import { connect } from '@precinct/cloister-access/db';
import { registerWeb } from '@precinct/cloister-project/src/web.ts';
import { rejects } from 'node:assert/strict';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { startIdentityProvider } from '../../e2e/browser-enrollment.fixture.mjs';
import { startCloud } from '../../e2e/cloud-env.ts';
import { TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createApp } from './server.mjs';
import { installAuth } from './auth.mjs';
import { instance } from '../gitea-mcp/instance.mjs';

const {publicOrigin:origin}=instance();
const resource=origin+'/cloister-mcp',issuer=resource+'/oauth';
const work=await mkdtemp('/tmp/cloister-member-auth-');
const finish='/cloister-mcp/oauth/finish';
const callback='http://127.0.0.1:43567/callback';
const nativeCallback='com.example.cloister-acceptance:/oauth/callback';
const otherNativeCallback='com.example.cloister-acceptance:/oauth/other';
const httpsCallback='https://callback.example.invalid/oauth?channel=desktop&flow=mcp';
const otherHttpsCallback='https://callback.example.invalid/oauth?channel=other&flow=mcp';
const opaque=()=>randomBytes(32).toString('base64url');
const digest=s=>createHash('sha256').update(s).digest('hex');
const me='00013';
const applicant={id:13,uid:'gitea-member',name:'Gitea member'};
const enrollmentPath='/v1/project/web/enroll';
const attestPath='/internal/v1/browser-enrollment/attest';
const sessionValidationPath='/internal/v1/project/web/sessions/validate';
let enrollmentApi,enrollmentDb,enrollmentUrl,forge,attestStatus;
const cleanup=[];
let env, sql, server, as, store, binaryDir, pgStarted=false, stage='initialize';
let peer, peerDb, peerUrl, faultServer, faultUrl, faultPath, heldRequest;
let sessionValidationCalls=0;
let local, target, client, verifier, tokens;
const clientState=opaque();
const provider={
  redirectUrl:callback, clientMetadata:{client_name:'QA Cloister member acceptance',redirect_uris:[callback],token_endpoint_auth_method:'none'},
  clientInformation:()=>client,saveClientInformation:c=>{client=c;},
  codeVerifier:()=>verifier,saveCodeVerifier:v=>{verifier=v;},
  tokens:()=>tokens,saveTokens:t=>{tokens=t;},state:()=>clientState,redirectToAuthorization:u=>{target=u;}
};
class CheckError extends Error {}
function check(value,label){if(!value)throw new CheckError(label);}
function call(url,options={}) {
  const u=new URL(url,origin);
  check(u.origin===origin,'MCP origin');
  return fetch(local+u.pathname+u.search,{...options,redirect:'manual'});
}
const sdk=extra=>auth(provider,{serverUrl:resource,resourceMetadataUrl:new URL(origin+'/.well-known/oauth-protected-resource/cloister-mcp'),fetchFn:call,...extra});
function takeCookie(r,name) {
  const cookie=r.headers.getSetCookie().findLast(v=>v.startsWith(name+'='))?.split(';')[0];
  check(cookie && cookie.length>name.length+1,'expected live '+name+' cookie');
  return cookie;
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
function readConsent(page,html,metadata) {
  const {redirect=callback,name=provider.clientMetadata.client_name,formSource}=metadata;
  const escapedRedirect=redirect.replaceAll('&','&amp;');
  check(page.status===200 && html.includes('<dd>'+escapedRedirect+'</dd>') &&
    html.includes('<dd>'+name+'</dd>') && html.includes('<dd>'+resource+'</dd>'),'per-client consent');
  if(formSource) {
    const formAction=page.headers.get('content-security-policy')?.split(';')
      .map(directive=>directive.trim().split(/\s+/)).find(([name])=>name==='form-action');
    check(formAction?.length===3 && formAction.includes("'self'") && formAction.includes(formSource) &&
      html.includes('<dd>'+formSource+'</dd>') && !html.includes('<dd>null</dd>'),'private scheme in consent and CSP form-action');
  }
  const csrf=html.match(/name="csrf" value="([\w-]+)"/)?.[1];
  check(csrf,'consent CSRF');
  return csrf;
}
async function beginConsent(decision,previous,authorizationUrl=target,metadata={}) {
  const start=await call(authorizationUrl,{headers:previous ? {Cookie:previous} : {}});
  check(start.status===303,'OAuth authorize');
  const binding=takeCookie(start,'cloister_mcp_oauth');
  const page=await call(start.headers.get('location'),{headers:{Cookie:binding}});
  const csrf=readConsent(page,await page.text(),metadata);
  const approved=await form('consent',binding,{decision,csrf});
  check(approved.status===303,'consent decision');
  return approved;
}
function loginHandoff(result) {
  check(result.status===303,'missing board session redirects');
  const login=new URL(result.headers.get('location'),origin);
  const attempt=login.searchParams.get('mcp_attempt');
  check(/^[A-Za-z0-9_-]{43}$/.test(attempt) &&
    login.href===origin+'/v1/project/web/login?return='+encodeURIComponent(finish)+'&mcp_attempt='+attempt,'exact board login URL');
  check(result.headers.getSetCookie().some(line=>line.includes('Max-Age=86400;')),'waiting cookie lasts one day');
  return {login,attempt,binding:takeCookie(result,'cloister_mcp_oauth')};
}
async function consent(boardCookie,decision='allow',loginDenied=false,metadata={}) {
  const approved=await beginConsent(decision,undefined,metadata.url,metadata);
  if(decision==='deny') {
    check(new URL(approved.headers.get('location')).searchParams.get('error')==='access_denied','denial before board login');
    return;
  }
  let handoff=takeCookie(approved,'cloister_mcp_oauth');
  check((await call(issuer+'/denied',{headers:{Cookie:handoff}})).status===400,'login must have been attempted before denial');
  let result=await call(finish,{headers:{Cookie:[handoff,boardCookie].filter(Boolean).join('; ')}});
  if(!boardCookie) {
    const {login,binding}=loginHandoff(result);
    handoff=binding;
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
  check(identityPage.includes(metadata.member ?? me) && identityPage.includes('确认连廊成员身份'),'actual member displayed');
  return {binding:takeCookie(result,'cloister_mcp_oauth'),boardCookie,csrf:readConsent(result,identityPage,metadata)};
}
async function grant(flow) {
  const result=await form('finish',flow.binding+'; '+flow.boardCookie,{decision:'allow',csrf:flow.csrf});
  check(result.status===303,'approved member grant');
  const uri=new URL(result.headers.get('location'));
  check(uri.origin+uri.pathname===callback && uri.searchParams.get('state')===clientState,'downstream callback');
  check(await sdk({authorizationCode:uri.searchParams.get('code')})==='AUTHORIZED','SDK code exchange');
  return tokens;
}
function registerClient(metadata) {
  return call(issuer+'/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(metadata)});
}
async function redirectFlow(label,registered,redirect,mismatch,formSource,name='Cloister redirect acceptance') {
  const registration=await registerClient({client_name:name,redirect_uris:[registered],token_endpoint_auth_method:'none'});
  check(registration.status===201,'DCR returned HTTP '+registration.status);
  const info=await registration.json();
  check(info.client_id && info.token_endpoint_auth_method==='none' && !('client_secret' in info) &&
    info.redirect_uris?.length===1 && info.redirect_uris[0]===registered,'public client registered its callback');

  const verifier=opaque(),state=opaque();
  const url=new URL(issuer+'/authorize');
  url.search=new URLSearchParams({response_type:'code',client_id:info.client_id,redirect_uri:redirect,
    code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',state,resource});
  const wrong=new URL(url);
  wrong.searchParams.set('redirect_uri',mismatch);
  const denied=await call(wrong);
  check(denied.status===400 && !denied.headers.has('location') &&
    (await denied.json()).error==='invalid_request','authorize rejects a mismatched redirect_uri');

  const flow=await consent(null,'allow',false,{url,name,redirect,formSource});
  const result=await form('finish',flow.binding+'; '+flow.boardCookie,{decision:'allow',csrf:flow.csrf});
  check(result.status===303,'member confirmation sends a callback redirect');
  // Stop at Location. The harness does not follow the callback or invoke an OS scheme handler.
  const location=result.headers.get('location');
  check(location?.startsWith(redirect+(redirect.includes('?') ? '&' : '?')),'303 Location preserves the exact callback');
  const destination=new URL(location);
  const code=destination.searchParams.get('code');
  check(/^[\w-]{43}$/.test(code ?? '') && destination.searchParams.get('state')===state &&
    destination.searchParams.get('iss')===issuer && !destination.searchParams.has('error'),'callback carries code, state and issuer');
  const original=new URL(redirect);
  for (const key of ['code','state','iss']) {
    check(destination.searchParams.getAll(key).length===1,'one callback parameter: '+key);
    destination.searchParams.delete(key);
  }
  check(destination.href===original.href,'303 Location matches the authorized callback');

  const exchange=(redirect_uri,code_verifier)=>form('token','',{grant_type:'authorization_code',client_id:info.client_id,
    redirect_uri,code,code_verifier,resource});
  // For loopback, the registered port is valid at authorize. The code binds the actual port.
  const wrongTokenRedirect=registered===redirect ? mismatch : registered;
  const invalidExchange=await exchange(wrongTokenRedirect,verifier);
  check(invalidExchange.status===400 && (await invalidExchange.json()).error==='invalid_grant',
    'token rejects a mismatched redirect_uri (HTTP '+invalidExchange.status+')');
  const redeemed=await exchange(redirect,verifier);
  check(redeemed.status===200,'PKCE token exchange returned HTTP '+redeemed.status);
  const token=await redeemed.json();
  check(token.token_type?.toLowerCase()==='bearer' && token.access_token && token.refresh_token,'issued MCP token pair');
  check((await initialize(token.access_token)).status===200,'the issued bearer initializes the real MCP receiver');
  const identity=await as.resolveBearer(token.access_token);
  check(identity?.member===me && flow.boardCookie==='cloister_board='+identity.session,'token uses the signed-in member session');
  console.log('PASS Issue #48 '+label+': DCR, authorize, consent, member login, 303 Location and PKCE token; callback navigation and OS launch untested.');
}
async function rejectedRedirectRegistration(metadata,expectedCode) {
  const marker='untrusted-dcr-acceptance-input';
  const response=await registerClient({client_name:marker,token_endpoint_auth_method:'none',...metadata});
  check(response.status===400 && !response.headers.has('location'),'DCR rejects callback metadata with HTTP 400');
  const body=await response.text();
  const error=JSON.parse(body);
  check(!body.includes(marker),'DCR error does not echo client input');
  check(error.error===expectedCode && typeof error.error_description==='string' &&
    /\bredirect_uris\b/.test(error.error_description),'DCR error_description identifies redirect_uris');
}
async function redirectAcceptance() {
  let failures=0;
  async function run(label,action) {
    try { await action(); }
    catch (error) {
      if (!(error instanceof CheckError)) throw error;
      failures++;
      console.error('FAIL Issue #48 '+label+': '+error.message);
    }
  }
  for (const scheme of ['http','https']) {
    for (const host of ['localhost','127.0.0.1','[::1]']) {
      const base=scheme+'://'+host;
      const label=scheme+' '+host;
      await run(label,()=>redirectFlow(label,base+':43567/oauth/callback',base+':43568/oauth/callback',base+':43568/oauth/other'));
    }
  }
  await run('configured native redirect',()=>redirectFlow('configured native redirect',nativeCallback,nativeCallback,
    otherNativeCallback,new URL(nativeCallback).protocol));
  for (const redirect of ['workbuddy://oauth/callback','vscode://workbuddy/oauth/callback']) {
    const scheme=new URL(redirect).protocol;
    await run('configured '+scheme+' desktop callback',()=>redirectFlow('configured '+redirect,redirect,redirect,redirect+'/other',scheme));
  }
  await run('configured remote HTTPS',()=>redirectFlow('configured remote HTTPS',httpsCallback,httpsCallback,otherHttpsCallback));

  const invalidRegistrations=[
    ['missing redirect_uris',{},'invalid_client_metadata'],
    ['empty redirect_uris',{redirect_uris:[]},'invalid_client_metadata'],
    ['unconfigured native redirect',{redirect_uris:['com.example.cloister-acceptance:/untrusted-dcr-acceptance-input']},'invalid_redirect_uri'],
    ['unconfigured remote HTTPS',{redirect_uris:['https://callback.example.invalid/untrusted-dcr-acceptance-input']},'invalid_redirect_uri']
  ];
  for (const [label,metadata,expectedCode] of invalidRegistrations) {
    await run(label,async()=>{
      await rejectedRedirectRegistration(metadata,expectedCode);
      console.log('PASS Issue #48 '+label+': DCR returns an actionable redirect_uris error without echoing input.');
    });
  }
  await run('WorkBuddy loopback fallback',async()=>{
    const name='WorkBuddy Connector';
    // The deep-link base is installation-specific. WorkBuddy 5.9/5.11 inspect
    // the DCR response and retry with an ephemeral HTTP listener on this code.
    const first=await registerClient({client_name:name,token_endpoint_auth_method:'none',
      redirect_uris:['com.example.workbuddy:/custom-mcp%3Acloister/oauth/callback']});
    check(first.status===400 && (await first.json()).error==='invalid_redirect_uri','fallback signal for private callback');
    const local='http://127.0.0.1:33418/oauth/callback';
    await redirectFlow('WorkBuddy registration retry',local,local,local+'/other',undefined,name);
  });
  check(failures===0,failures+' redirect regression cases failed');
}
async function forgeLogin(location) {
  const url=new URL(location,origin);
  check(url.origin===origin && url.pathname==='/v1/project/web/login','local Forge login destination');
  const start=await fetch(enrollmentUrl+url.pathname+url.search,{redirect:'manual'});
  check(start.status===302,'Gitea login started');
  const authorize=new URL(start.headers.get('location'));
  check(authorize.origin===forge.url && authorize.pathname==='/login/oauth/authorize','local Gitea authorize destination');
  const authorized=await fetch(authorize,{headers:{'X-Fixture-Gitea-Account':String(applicant.id)},redirect:'manual'});
  check(authorized.status===302,'Gitea authorized the fixture identity');
  const callback=new URL(authorized.headers.get('location'));
  check(callback.origin===origin && callback.pathname==='/v1/project/web/gitea/callback','local Project callback');
  return fetch(enrollmentUrl+callback.pathname+callback.search,{headers:{Cookie:takeCookie(start,'cloister_login')},redirect:'manual'});
}
function enrollmentRequest(path,cookie,proof) {
  return fetch(enrollmentUrl+enrollmentPath+path,{
    headers:proof ? {Cookie:cookie,Origin:origin,'X-Cloister-CSRF':proof,'Content-Type':'application/json'} : {Cookie:cookie},
    ...(proof ? {method:'POST',body:'{}'} : {}),redirect:'error'
  });
}
async function enrollmentStatus(cookie,attempt) {
  const response=await enrollmentRequest('/status',cookie);
  check(response.status===200,'Project enrollment status');
  const status=await response.json();
  check(status.member===applicant.uid && status.mcpAttempt===attempt && status.returnTo===finish &&
    /^[a-f0-9]{64}$/.test(status.csrf),'Project status bound to original applicant and attempt');
  return status;
}
async function waiting(previous,authorizationUrl=target) {
  const start=await beginConsent('allow',previous,authorizationUrl);
  check(start.headers.getSetCookie().some(line=>line.includes('Max-Age=600;')),'initial finish cookie TTL');
  const flow=loginHandoff(await call(finish,{headers:{Cookie:takeCookie(start,'cloister_mcp_oauth')}}));
  const signed=await forgeLogin(flow.login);
  const page=new URL(signed.headers.get('location'),origin);
  check(signed.status===302 && page.origin===origin && page.pathname===enrollmentPath,'Gitea applicant reached member request');
  const cookie=takeCookie(signed,'cloister_enrollment');
  const status=await enrollmentStatus(cookie,flow.attempt);
  check(status.state==='new' && !status.approvalId && page.hash==='#'+status.pageId,'fresh member request');
  return {...flow,cookie,proof:status.csrf};
}
function context(flow,attempt=flow.attempt) {
  return call(finish,{headers:{Cookie:flow.binding,'X-Cloister-Enrollment':attempt}});
}
const resume=(flow,boardCookie,attempt=flow.attempt)=>call(finish+'?enrollment='+attempt,
  {headers:{Cookie:flow.binding+'; '+boardCookie}});
async function preapprove(flow,member) {
  const response=await context(flow);
  check(response.status===200,'browser-bound context');
  const info=await response.json();
  check(info.clientId===client.client_id && info.clientName===provider.clientMetadata.client_name &&
    info.redirectUri===callback && info.preapprovedMember===null && /^[\w-]{43}$/.test(info.csrf),'new enrollment context');
  const params={decision:'approve_enrollment',enrollment_attempt:flow.attempt,csrf:info.csrf,member,applicant_proof:flow.proof};
  const wrongOrigin=await call(finish,{method:'POST',headers:{Cookie:flow.binding,Origin:'https://different.example'},
    body:new URLSearchParams(params)});
  check(wrongOrigin.status===403 && (await form('finish',flow.binding,{...params,csrf:opaque()})).status===403,'exact origin and CSRF');
  const malformed=await form('finish',flow.binding,{...params,applicant_proof:'invalid'});
  const wrongProof=await form('finish',flow.binding,{...params,applicant_proof:digest(opaque())});
  const wrongMember=await form('finish',flow.binding,{...params,member:'member-b'});
  check(malformed.status===400 && wrongProof.status===403 && wrongMember.status===403,'first preapproval requires attested identity');
  check((await (await context(flow)).json()).preapprovedMember===null,'rejected proof leaves flow unapproved');
  for(let i=0;i<2;i++) {
    const saved=await form('finish',flow.binding,params);
    check(saved.status===204 && !saved.headers.has('location'),'idempotent preapproval without redirect');
  }
  check((await form('finish',flow.binding,{...params,member:'other'})).status===403,'cannot rebind member');
  check((await (await context(flow)).json()).preapprovedMember===member,'preapproved identity restored on refresh');
}
async function startAuthorizationServer() {
  store=new DatabaseSync(join(work,'mcp.sqlite'));
  const app=express();
  as=installAuth(app,{secretDir:work,projectUrl:env.project,fetchImpl:boardFetch,database:store});
  server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  local='http://127.0.0.1:'+server.address().port;
}
async function stopAuthorizationServer() {
  if (server) {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
  }
  as?.close();
  store?.close();
  server=as=store=null;
}
async function startEnrollmentProject() {
  const clientId=opaque(),clientSecret=opaque();
  forge=await startIdentityProvider(cleanup,clientId,clientSecret,[applicant]);
  enrollmentDb=connect(env.databaseUrl);
  enrollmentApi=Fastify();
  registerWeb(enrollmentApi,enrollmentDb,{orgId:'org_e2e',webBoardUrl:origin,accessPublicUrl:env.access,
    forgeLogin:{publicUrl:forge.url,apiUrl:forge.url,clientId,clientSecret,members:{[applicant.id]:applicant.uid}}});
  enrollmentUrl=await enrollmentApi.listen({host:'127.0.0.1',port:0});
}
async function decideMember(approvalId,action,state) {
  const response=await fetch(env.access+'/v1/admin/member-requests/'+encodeURIComponent(approvalId)+'/'+action,{
    method:'POST',headers:{Authorization:'Bearer '+env.adminToken},redirect:'error'
  });
  check(response.status===200,'Access member '+action+' returned HTTP '+response.status);
  const result=await response.json();
  check(result.approval_id===approvalId && result.org_user_id===applicant.uid && result.state===state,
    'Access decision matches the member request');
}
async function approveMember(flow,otherBrowsers) {
  let approvalId;
  for (const browser of [flow,...otherBrowsers]) {
    const submitted=await enrollmentRequest('/submit',browser.cookie,browser.proof);
    check(submitted.status===200,'Project submitted a member request without device fields');
    const pending=await enrollmentStatus(browser.cookie,browser.attempt);
    check(pending.state==='pending' && typeof pending.approvalId==='string' && pending.approvalId,'member request pending');
    approvalId ??= pending.approvalId;
    check(pending.approvalId===approvalId,'separate browsers share the same member request');
  }
  const early=await enrollmentRequest('/complete',flow.cookie,flow.proof);
  check(early.status===409 && !early.headers.getSetCookie().some(line=>line.startsWith('cloister_board=')),
    'pending request cannot issue a board session');
  await decideMember(approvalId,'approve','approved');
  return approvalId;
}
async function enrolledSession(flow,approvalId) {
  const approved=await enrollmentStatus(flow.cookie,flow.attempt);
  check(approved.state==='approved' && approved.approvalId===approvalId,'Project status recognizes the Access approval');
  const completed=await enrollmentRequest('/complete',flow.cookie,flow.proof);
  check(completed.status===200 && (await completed.json()).next===finish+'?enrollment='+flow.attempt,
    'Project completes the original enrollment attempt');
  const cookie=takeCookie(completed,'cloister_board');
  const session=await sql.query(`SELECT org_user_id,enrollment_attempt,member_approval_id FROM web_sessions WHERE session_hash=$1`,
    [digest(cookie.slice('cloister_board='.length))]);
  const row=session.rows[0];
  check(row?.org_user_id===applicant.uid && row.enrollment_attempt===flow.attempt && row.member_approval_id===approvalId,
    'Project issued a session for this attempt and member approval');
  return cookie;
}
async function enrollmentAcceptance(boardCookie,otherBoardCookie) {
  const old=await waiting();
  await preapprove(old,applicant.uid);
  const nextAuthorization=new URL(target);
  const nextState=opaque();
  nextAuthorization.searchParams.set('state',nextState);
  const live=await waiting(old.binding,nextAuthorization);
  check(old.attempt!==live.attempt && (await context(old)).status===400 && (await context(live,old.attempt)).status===400,
    'superseded tab cannot read enrollment');
  const stale=await resume(live,boardCookie,old.attempt);
  check(stale.status===400 && !stale.headers.has('location') && (await stale.text()).includes('原 Agent'),'stale tab restart');
  await preapprove(live,applicant.uid);
  check((await resume(live,otherBoardCookie)).status===403,'other member session rejected');

  const deny=(query,binding=live.binding)=>call(issuer+'/denied?'+query,{headers:{Cookie:binding}});
  const query='enrollment='+live.attempt;
  for (const invalid of ['enrollment='+old.attempt,query+'&'+query,query+'&extra=1',query.slice(0,-1)]) {
    const mismatch=await deny(invalid);
    check(mismatch.status===400 && !mismatch.headers.has('location'),'mismatched or malformed denial');
  }
  check((await deny(query,old.binding)).status===400 && (await (await context(live)).json()).preapprovedMember===applicant.uid,
    'stale denial preserves the current flow');
  const denied=await deny(query);
  check(denied.status===303,'matching Gitea denial');
  const refusal=new URL(denied.headers.get('location'));
  check(refusal.origin+refusal.pathname===callback && refusal.searchParams.get('state')===nextState &&
    refusal.searchParams.get('iss')===issuer && refusal.searchParams.get('error')==='access_denied' &&
    !refusal.searchParams.has('code') && (await deny(query)).status===400,'single denial to original Agent');

  const expired=await waiting();
  store.prepare("UPDATE oauth_pending SET expires=unixepoch() WHERE id LIKE 'finish.%'").run();
  check((await context(expired)).status===400 && (await resume(expired,boardCookie)).status===400,'expired enrollment');
  const manual=await waiting();
  check((await resume(manual,boardCookie)).status===403,'manual fallback also requires enrollment session');
  const plainFlow=await waiting();
  await preapprove(plainFlow,applicant.uid);
  const logoutFlow=await waiting();
  await preapprove(logoutFlow,applicant.uid);

  const superseded=await waiting();
  const info=await (await context(superseded)).json();
  const params={decision:'approve_enrollment',enrollment_attempt:superseded.attempt,member:applicant.uid,
    csrf:info.csrf,applicant_proof:superseded.proof};
  for (const [upstream,expected] of [[410,410],[503,503],[200,503]]) {
    attestStatus=upstream;
    const failed=await form('finish',superseded.binding,params);
    check(failed.status===expected && (await (await context(superseded)).json()).preapprovedMember===null,
      'only a Project 204 can save preapproval');
  }
  attestStatus=undefined;
  const attesting=pauseRequest(attestPath);
  const late=form('finish',superseded.binding,params);
  let approved;
  await whilePaused(attesting,async()=>{approved=await waiting(superseded.binding);});
  check((await late).status===410,'superseded during Project attestation');
  await preapprove(approved,applicant.uid);

  // The browsers share one member decision and keep their own Agent attempts.
  const approvalId=await approveMember(approved,[manual,plainFlow,logoutFlow]);
  const manualSession=await enrolledSession(manual,approvalId);
  const confirmation=await resume(manual,manualSession);
  check(confirmation.status===200 && (await confirmation.text()).includes('确认连廊成员身份'),'matching return without preapproval');
  // Without an MCP attempt, a successful Gitea login returns to the board.
  const signed=await forgeLogin('/v1/project/web/login?return='+encodeURIComponent(finish));
  check(signed.status===302 && signed.headers.get('location')==='/board/','approved Gitea member can sign in again');
  const ordinary=takeCookie(signed,'cloister_board');
  const {rows:[session]}=await sql.query(
    'SELECT org_user_id,enrollment_attempt,member_approval_id FROM web_sessions WHERE session_hash=$1',
    [digest(ordinary.slice('cloister_board='.length))]);
  check(session?.org_user_id===applicant.uid && session.member_approval_id===approvalId && session.enrollment_attempt===null,
    'ordinary session belongs to the approved member and has no enrollment attempt');
  check((await resume(plainFlow,ordinary)).status===403,'ordinary session of attested member rejected');
  check((await call(finish,{headers:{Cookie:plainFlow.binding+'; '+ordinary}})).status===403,
    'omitting the query must not authorize with a different board session');
  const plainSession=await enrolledSession(plainFlow,approvalId);
  const plain=await call(finish,{headers:{Cookie:plainFlow.binding+'; '+plainSession}});
  check(plain.status===200 && (await plain.text()).includes('确认连廊成员身份') &&
    plain.headers.getSetCookie().some(line=>line.includes('Max-Age=600;')),'plain return requires short-lived confirmation');

  const logoutSession=await enrolledSession(logoutFlow,approvalId);
  const logout=await fetch(enrollmentUrl+'/v1/project/web/logout',{
    method:'POST',headers:{Cookie:logoutSession,'X-Cloister-Web':'1'},redirect:'error'
  });
  check(logout.status===204 && (await resume(logoutFlow,logoutSession)).status===401,
    'logged-out enrollment cannot issue a code');
  check((await resume(approved,manualSession)).status===403,'same member session from another enrollment rejected');
  const approvedSession=await enrolledSession(approved,approvalId);
  await stopAuthorizationServer();
  await startAuthorizationServer();
  const restored=await (await context(approved)).json();
  check(restored.clientId===client.client_id && restored.preapprovedMember===applicant.uid,'enrollment restored after MCP restart');
  faultPath='/v1/projects';
  try { check((await resume(approved,approvedSession)).status===503,'policy must be available'); }
  finally { faultPath=null; }
  const gate=pauseRequest();
  const delayed=resume(approved,approvedSession);
  let success;
  await whilePaused(gate,async()=>{success=await resume(approved,approvedSession);});
  check(success.status===303 && (await delayed).status===400,'only one enrollment callback');
  const dest=new URL(success.headers.get('location'));
  const code=dest.searchParams.get('code');
  check(dest.origin+dest.pathname===callback && dest.searchParams.get('state')===clientState &&
    dest.searchParams.get('iss')===issuer && /^[\w-]{43}$/.test(code),'original Agent callback');
  const exchange=v=>form('token','',{grant_type:'authorization_code',client_id:client.client_id,
    redirect_uri:callback,code,code_verifier:v,resource});
  await expectInvalid(await exchange(opaque()));
  check(await sdk({authorizationCode:code})==='AUTHORIZED','enrollment code exchanged by original SDK client');
  const issued=await as.resolveBearer(tokens.access_token);
  check(issued?.member===applicant.uid && approvedSession==='cloister_board='+issued.session &&
    (await initialize(tokens.access_token)).status===200,
    'enrollment token initializes MCP as the approved member');
  await expectInvalid(await exchange(verifier));
  check(!(await sql.query('SELECT 1 FROM devices WHERE org_user_id=$1',[applicant.uid])).rowCount,
    'Gitea enrollment authorized without creating a device');
  await decideMember(approvalId,'revoke','revoked');
  check((await initialize(tokens.access_token)).status===401,'revoked member approval invalidates MCP access');
  await expectInvalid(await refresh(tokens.refresh_token));
}
// The Forge and WeCom Project instances use the same isolated database.
async function boardFetch(input, init) {
  const url=new URL(input);
  const path=url.pathname;
  let response;
  if (path===sessionValidationPath) sessionValidationCalls++;
  if (path===attestPath) {
    check(url.origin===env.project && !url.search && init.method==='POST' && init.redirect==='error' &&
      init.headers['Content-Type']==='application/json' && !init.headers.Cookie,'trusted Project attestation request');
    response=await fetch(enrollmentUrl+path,init);
    if (attestStatus!==undefined) {
      await response.body?.cancel();
      response=new Response(null,{status:attestStatus});
    }
  } else {
    response=await fetch(path===faultPath ? faultUrl+path : input, init);
  }
  if (heldRequest?.path===path && response.ok) {
    const gate=heldRequest;
    heldRequest=null;
    gate.arrived.resolve();
    await gate.release.promise;
  }
  return response;
}
function pauseRequest(path='/v1/projects') {
  const gate={path,arrived:Promise.withResolvers(),release:Promise.withResolvers()};
  heldRequest=gate;
  return gate;
}
async function whilePaused(gate, action) {
  try {
    await Promise.race([gate.arrived.promise, new Promise((_,reject)=>
      AbortSignal.timeout(5000).addEventListener('abort',()=>reject(Error('Project barrier timeout'))))]);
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
async function grantListAcceptance(otherMemberCookie) {
  const login=() => boardLogin('/v1/project/web/login?return='+encodeURIComponent(finish),me);
  const [viewer,liveSession,loggedOutSession,expiredSession]=await Promise.all([login(),login(),login(),login()]);
  const rowFor=pair=>store.prepare('SELECT id,expires FROM oauth_grants WHERE access_hash=?').get(
    createHash('sha256').update(pair.access_token).digest('base64url'));
  const issue=async browserCookie=>rowFor(await grant(await consent(browserCookie)));
  const live=await grant(await consent(liveSession));
  const visible=rowFor(live);
  const loggedOut=[await issue(loggedOutSession),await issue(loggedOutSession)];
  const expired=await issue(expiredSession);
  const other=rowFor(await grant(await consent(otherMemberCookie,'allow',false,{member:'member-b'})));
  const list=browserCookie=>call(issuer+'/grants',{headers:browserCookie ? {Cookie:browserCookie} : {}});
  const listed=async (browserCookie,expected) => {
    const before=sessionValidationCalls;
    const r=await list(browserCookie);
    check(r.status===200 && r.headers.get('cache-control')==='no-store','authorized uncached grant list');
    const {grants}=await r.json();
    check(grants.map(g=>g.id).sort().join()===expected.map(g=>g.id).sort().join(),'only expected member grants listed');
    check(grants.every(g=>Object.keys(g).sort().join()==='client_id,client_name,expires_at,id' &&
      g.client_name===provider.clientMetadata.client_name),'grant metadata preserved without returning session data');
    return sessionValidationCalls-before;
  };
  check((await list()).status===401,'anonymous grant list denied');
  await listed(viewer,[visible,...loggedOut,expired]);
  const logout=await fetch(env.project+'/v1/project/web/logout',{method:'POST',
    headers:{Cookie:loggedOutSession,'X-Cloister-Web':'1'}});
  check(logout.status===204 && (await list(loggedOutSession)).status===401,'signed-out browser cannot list grants');
  const sessionHash=c=>digest(c.slice('cloister_board='.length));
  await sql.query("UPDATE web_sessions SET expires_at=now()-interval '1 second' WHERE session_hash=$1",[sessionHash(expiredSession)]);
  check([...loggedOut,expired].every(g=>g.expires>Date.now()/1000),'invalid sessions still have unexpired OAuth rows');
  check(await listed(viewer,[visible])===1,'single Project session validation request for the list');
  await listed(otherMemberCookie,[other]);
  const validate=(headers={})=>fetch(env.project+sessionValidationPath,{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify({session_hashes:[
      sessionHash(liveSession),sessionHash(otherMemberCookie),sessionHash(loggedOutSession),sessionHash(expiredSession)
    ]})});
  check((await validate({'X-Cloister-Web':'1'})).status===401 &&
    (await validate({Authorization:'Bearer '+env.serviceToken,'X-Cloister-Web':'1'})).status===401 &&
    (await validate({Cookie:viewer})).status===403,'batch endpoint requires a board session and the web header');
  const valid=await validate({Cookie:viewer,'X-Cloister-Web':'1'});
  check(valid.status===200 && (await valid.json()).valid_session_hashes.join()===sessionHash(liveSession),
    'batch endpoint filters expired, logged-out and other-member sessions');
  faultPath=sessionValidationPath;
  try {
    const failed=await list(viewer);
    check(failed.status===503 && (await failed.json()).error==='unavailable','batch failure returns unavailable');
    check(rowFor(live)?.id===visible.id,'batch failure preserves the live grant');
  } finally { faultPath=null; }
  await listed(viewer,[visible]);
  check((await initialize(live.access_token)).status===200 && (await refresh(live.refresh_token)).status===200,
    'original grant still initializes and refreshes after Project recovers');
  const gate=pauseRequest(sessionValidationPath);
  const pending=list(viewer);
  await whilePaused(gate,async()=>{
    const revoke=await call(issuer+'/revoke-grant',{method:'POST',headers:{Cookie:viewer,'X-Cloister-Web':'1',
      'Content-Type':'application/json'},body:JSON.stringify({grant_id:visible.id})});
    check(revoke.status===204,'member can revoke a grant during in-flight validation');
  });
  check((await (await pending).json()).grants.length===0,'in-flight list omits the concurrently revoked grant');
  console.log('PASS OAuth grant list: current board sessions only, browser and member isolation, one batch, outage recovery and concurrent revocation.');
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
  await startEnrollmentProject();
  await writeFile(join(work,'oauth-key'),randomBytes(32),{mode:0o600});
  await writeFile(join(work,'oauth-native-redirects.json'),JSON.stringify([nativeCallback,otherNativeCallback,'workbuddy://oauth/callback','vscode://workbuddy/oauth/callback']),{mode:0o600});
  await writeFile(join(work,'oauth-https-redirects.json'),JSON.stringify([httpsCallback,otherHttpsCallback]),{mode:0o600});
  await startAuthorizationServer();
  const options={secretDir:work,projectUrl:env.project,fetchImpl:boardFetch};
  // A second receiver uses its own SQLite connection against the same token families.
  peerDb=new DatabaseSync(join(work,'mcp.sqlite'));
  peer=createApp({...options,database:peerDb}).listen(0,'127.0.0.1');
  await once(peer,'listening');peerUrl='http://127.0.0.1:'+peer.address().port;
  faultServer=createServer((req,res)=>{
    if (req.url==='/v1/project/web/me') return req.socket.destroy();
    res.writeHead(503).end();
  }).listen(0,'127.0.0.1');
  await once(faultServer,'listening');faultUrl='http://127.0.0.1:'+faultServer.address().port;

  stage='discovery, PKCE, consent and real board login';
  check(await sdk()==='REDIRECT','SDK discovery');
  await consent(null,'deny');
  await consent(null,'allow',true);
  check((await call(finish)).status===400,'no OAuth browser context');
  const initial=await consent(null);
  const realSession=initial.boardCookie.slice('cloister_board='.length);
  const second=await boardLogin('/v1/project/web/login?return='+encodeURIComponent(finish),'member-b');
  stage='Gitea member approval, preapproval and original Agent callback';
  await enrollmentAcceptance(initial.boardCookie,second);
  console.log('PASS Gitea member OAuth: real application and Access approval, no device, attempt-bound sessions, status and attestation, tab isolation, idempotent preapproval, concurrent original Agent callback, restart, PKCE, logout and member revocation.');
  stage='member switch';
  const switched=await form('finish',initial.binding+'; '+second,{decision:'allow',csrf:initial.csrf});
  check(switched.status===403,'board session switch denied');
  stage='native session deadline and string member identity';
  await sql.query("UPDATE web_sessions SET expires_at=now()+interval '120 seconds' WHERE session_hash=$1",[digest(realSession)]);
  const approved=await consent(initial.boardCookie);
  const granted=await grant(approved);
  const caller=await as.resolveBearer(granted.access_token);
  check(caller?.member===me && caller?.session===realSession,'string member and native session');
  const row=store.prepare('SELECT uid,expires,access_until FROM oauth_grants WHERE access_hash=?').get(
    createHash('sha256').update(granted.access_token).digest('base64url'));
  check(row.uid===me && row.expires<=Math.floor(Date.now()/1000)+120 && row.access_until<=row.expires,'family lifetime bounded by board');
  const nativeSession=await sql.query('SELECT member_approval_id FROM web_sessions WHERE session_hash=$1',[digest(realSession)]);
  check(nativeSession.rows[0]?.member_approval_id===null,'WeCom session uses native device authorization');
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
  const reading=pauseRequest();
  const oldAccess=initialize(granted.access_token);
  await whilePaused(reading, async()=>{
    check(await sdk()==='AUTHORIZED' && tokens.refresh_token!==granted.refresh_token,'SDK refresh rotation');
  });
  check((await oldAccess).status===401,'in-flight old bearer rejected after rotation');
  check(!await as.resolveBearer(granted.access_token),'old access discarded');

  stage='refresh overlap across receivers and replay';
  const registered=await registerClient(provider.clientMetadata);
  check(registered.status===201,'second public client');
  const otherClient=(await registered.json()).client_id;
  await expectInvalid(await refresh(granted.refresh_token,local,otherClient));
  await expectInvalid(await refresh(tokens.refresh_token,local,otherClient));
  const race=tokens;
  const gate=pauseRequest();
  const pending=refresh(race.refresh_token,peerUrl);
  let winner;
  await whilePaused(gate,async()=>{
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
  const expiringGate=pauseRequest();
  const expiringRefresh=refresh(expiring.refresh_token,peerUrl);
  await whilePaused(expiringGate,async()=>{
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
  const delayed=pauseRequest();
  const refreshing=refresh(beforeLogout.refresh_token,peerUrl);
  await whilePaused(delayed,async()=>{
    const logout=await fetch(env.project+'/v1/project/web/logout',{method:'POST',headers:{Cookie:initial.boardCookie,'X-Cloister-Web':'1'}});
    check(logout.status===204 && (await initialize(beforeLogout.access_token)).status===401,'board logout revoked access');
    await expectInvalid(await refresh(logoutRefresh.refresh_token));
  });
  await expectInvalid(await refreshing);
  await expectInvalid(await refresh(beforeLogout.refresh_token));
  console.log('PASS WeCom/native OAuth: SDK login, consent, browser-bound denial, session switch denial, expiry bound, connection loss, HTTP 503, Project 500, SDK retry, client binding, concurrent rotation and replay, in-flight bearer rejection and expiry, edition policy, device revocation and in-flight logout.');
  stage='grant list uses live board sessions';
  await grantListAcceptance(second);
  stage='Issue #48 redirect acceptance';
  // The redirect matrix needs its own token request budget on the shared loopback address.
  await stopAuthorizationServer();
  await startAuthorizationServer();
  await redirectAcceptance();
} catch(error) {
  // The OAuth SDK and browser transports may include sensitive URLs in exception messages.
  console.error('FAIL '+stage+(error instanceof CheckError ? ': '+error.message : ' ('+error.name+')'));process.exitCode=1;
} finally {
  await stopAuthorizationServer();
  for(const listener of [peer,faultServer]) if(listener){
    listener.closeAllConnections();await new Promise(done=>listener.close(done));
  }
  await enrollmentApi?.close();
  await enrollmentDb?.end();
  for (const close of cleanup.reverse()) await close();
  peerDb?.close();
  await sql?.end();await env?.stop();
  if(pgStarted)execFileSync(join(binaryDir,'pg_ctl'),['-D',join(work,'pg'),'-m','immediate','-w','stop'],{stdio:'ignore'});
  await rm(work,{recursive:true,force:true});
}
