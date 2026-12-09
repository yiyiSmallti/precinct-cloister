// Run locally with Node 24+. Only Gitea's token and identity endpoints are substituted.
// OAuth discovery, registration, browser redirects, consent, token grants and SQLite use the real module.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';

const dir=await mkdtemp(join(tmpdir(),'xjr-oauth-e2e-'));
process.env.MCP_DB=join(dir,'policy.sqlite');
const {installOAuth}=await import('./oauth.mjs');
const {db}=await import('./store.mjs');
const { instance }=await import('./instance.mjs');
const { publicOrigin:origin, gitea }=instance();
const humanAccount=gitea.humans[0];
const readerId=gitea.readerIds.find(id=>id!==gitea.ci.id && id!==gitea.reviewer.id);
assert(readerId);
const resource=origin+'/gitea-mcp', issuer=resource+'/oauth';
const prm=origin+'/.well-known/oauth-protected-resource/gitea-mcp';
const callback='http://127.0.0.1:54123/callback';
const secret=()=>randomBytes(32).toString('base64url');
const check=(v,why)=>assert.ok(Boolean(v),why);
let server, local, resolve, reopened;
let upstreamCalls=0;
let checks=0, stage='setup', siteAdmin=false;
const reader = {id:readerId,login:'test-agent'};
let upstreamActor=reader;
let upstreamCode, upstreamChallenge, upstreamAccess, upstreamRefresh;
// {at:'token'|'user', status?}: that Gitea endpoint answers with the status, or the connection fails.
let outage=null;
const fixtureClient=secret(),fixtureSecret=secret();
const samples=[];
async function upstream(url,init) {
  upstreamCalls++;
  check(init.redirect==='error' && url.startsWith(gitea.apiUrl+'/'),'upstream destination');
  if (outage?.at===(url.endsWith('/api/v1/user')?'user':'token')) {
    if (outage.status) return Response.json({error:'outage'},{status:outage.status});
    throw new TypeError('fetch failed');
  }
  if (url.endsWith('/api/v1/user')) {
    check(init.headers.Authorization==='Bearer '+upstreamAccess,'upstream bearer');
    return Response.json({id:upstreamActor.id,login:upstreamActor.login,is_admin:siteAdmin,prohibit_login:false});
  }
  check(url.endsWith('/login/oauth/access_token') && init.method==='POST','upstream exchange endpoint');
  const form=init.body;
  check(form.get('client_id')===fixtureClient && form.get('client_secret')===fixtureSecret,'upstream client');
  if (form.get('grant_type')==='authorization_code') {
    check(form.get('code')===upstreamCode && form.get('redirect_uri')===issuer+'/callback','upstream code binding');
    check(createHash('sha256').update(form.get('code_verifier')).digest('base64url')===upstreamChallenge,'upstream PKCE');
    upstreamCode=null;
  } else check(form.get('grant_type')==='refresh_token' && form.get('refresh_token')===upstreamRefresh,'upstream rotation');
  upstreamAccess=secret(); upstreamRefresh=secret();
  samples.push(upstreamAccess,upstreamRefresh);
  return Response.json({access_token:upstreamAccess,refresh_token:upstreamRefresh,expires_in:450});
}
async function start(database) {
  const app=express();
  ({resolveBearer:resolve}=installOAuth(app,{database,secretDir:dir,fetchImpl:upstream}));
  server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  local='http://127.0.0.1:'+server.address().port;
}
async function stop() {
  if (server) { server.closeAllConnections(); await new Promise(done=>server.close(done)); server=null; }
}
function http(url,init={}) {
  const u=new URL(url);
  check(u.origin===origin,'SDK requests stay on the AS origin');
  return fetch(local+u.pathname+u.search,{...init,redirect:'manual'});
}
function post(path,params,headers={}) {
  return http(issuer+path,{method:'POST',body:new URLSearchParams(params),headers});
}
function cookie(response) {
  const value=response.headers.get('set-cookie');
  check(value?.startsWith('xjr_mcp_oauth=') && /; Secure/i.test(value) && /; HttpOnly/i.test(value) &&
    value.includes('SameSite=Lax') && value.includes('Path=/gitea-mcp/oauth'),'browser cookie protections');
  return value.split(';')[0];
}
let target,client,verifier,tokens;
const clientState=secret();
const provider={
  redirectUrl:callback, clientMetadata:{client_name:'Local acceptance client',redirect_uris:[callback],token_endpoint_auth_method:'none'},
  clientInformation:()=>client, saveClientInformation:c=>{client=c;},
  tokens:()=>tokens, saveTokens:t=>{tokens=t;}, state:()=>clientState,
  codeVerifier:()=>verifier, saveCodeVerifier:v=>{verifier=v;},
  redirectToAuthorization:u=>{target=u;}
};
const sdk=extra=>auth(provider,{serverUrl:resource,resourceMetadataUrl:new URL(prm),fetchFn:http,...extra});
async function register(uri) {
  return http(issuer+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({client_name:'Other client',redirect_uris:[uri],token_endpoint_auth_method:'none'})});
}
async function browserFlow(decision, authorization=target, redirect=callback, expectedClient=client) {
  const callsBefore=upstreamCalls;
  const first=await http(authorization);
  check(first.status===303 && first.headers.get('location')===issuer+'/consent','local consent before upstream');
  const consentCookie=cookie(first);
  const page=await http(issuer+'/consent',{headers:{Cookie:consentCookie}});
  check(page.headers.get('content-security-policy')?.includes(new URL(gitea.webUrl).origin),'browser permits configured Gitea form redirect');
  const html=await page.text();
  check(page.status===200 && html.includes(expectedClient.client_name) && html.includes(expectedClient.client_id) &&
    html.includes(redirect.replaceAll('&','&amp;')) && html.includes(new URL(redirect).origin) &&
    html.includes('mcp') && html.includes('同意并前往 Gitea'),'client-specific consent');
  const csrf=html.match(/name="csrf" value="([\w-]+)"/)?.[1];
  const headers={Cookie:consentCookie,Origin:origin};
  check((await post('/consent',{decision,csrf:secret()},headers)).status===403,'CSRF binding');
  check((await post('/consent',{decision,csrf},{...headers,Origin:'https://other.invalid'})).status===403,'consent origin');
  const approved=await post('/consent',{decision,csrf},headers);
  check(approved.status===303,'consent redirected');
  check((await post('/consent',{decision,csrf},headers)).status===403,'one-time consent');
  const url=new URL(approved.headers.get('location'));
  if (decision==='deny') {
    check(url.origin+url.pathname===new URL(redirect).origin+new URL(redirect).pathname &&
      url.searchParams.get('error')==='access_denied' && !url.searchParams.has('code') &&
      upstreamCalls===callsBefore,'denial stays away from upstream');
    return;
  }
  const loginCookie=cookie(approved);
  check(loginCookie!==consentCookie && url.origin+url.pathname===gitea.webUrl+'/login/oauth/authorize' &&
    url.searchParams.get('code_challenge_method')==='S256' && url.searchParams.get('scope')===(decision==='write'?'read:user read:organization write:repository write:issue':'read:user read:repository read:issue read:organization'),'Gitea login after consent');
  upstreamCode=secret();
  upstreamChallenge=url.searchParams.get('code_challenge');
  const back=new URL(url.searchParams.get('redirect_uri'));
  back.search=new URLSearchParams({state:url.searchParams.get('state'),code:upstreamCode}).toString();
  check((await http(back,{headers:{Cookie:consentCookie}})).status===400,'callback bound to rotated browser cookie');
  const ret=await http(back,{headers:{Cookie:loginCookie}});
  check((await http(back,{headers:{Cookie:loginCookie}})).status===400,'single-use upstream state');
  const mapped = gitea.humans.find(h=>h.id===upstreamActor.id && h.login===upstreamActor.login);
  if ((siteAdmin && mapped?.allowAdminOAuth!==true) || (decision==='write' && !mapped)) {check(ret.status===403,'unapproved writer or site admin rejected');return;}
  check(ret.status===303 && ret.headers.get('location').startsWith(redirect+(redirect.includes('?')?'&':'?')),'exact approved callback');
  const result=new URL(ret.headers.get('location'));
  check(result.searchParams.get('state')===clientState && result.searchParams.get('iss')===issuer,'client state and issuer');
  return result.searchParams.get('code');
}
// Expose an ephemeral loopback test origin to a real CLI without contacting the production hostname.
async function codexLogin() {
  const proxy=express();
  let cli, responses=0, text='', started=false, failed=false;
  const site=proxy.listen(0,'127.0.0.1');
  await once(site,'listening');
  const host='http://127.0.0.1:'+site.address().port;
  proxy.use(express.raw({type:()=>true}));
  proxy.use(async(req,res)=>{
    const url=new URL(req.originalUrl,origin);
    if(url.pathname==='/gitea-mcp'){
      res.set('WWW-Authenticate','Bearer resource_metadata="'+host+new URL(prm).pathname+'", scope="mcp"').sendStatus(401);return;
    }
    const headers={}, init={method:req.method,headers,redirect:'manual'};
    if(req.method==='POST'){
      headers['Content-Type']=req.get('Content-Type');
      init.body=req.body;
      if(url.pathname.endsWith('/token')){
        const form=new URLSearchParams(req.body.toString());
        if(form.get('resource')===host+'/gitea-mcp')form.set('resource',resource);
        init.body=form;
      }
    }
    const r=await http(url,init);
    let body=await r.text();
    if(url.pathname.startsWith('/.well-known/'))body=body.replaceAll(origin,host);
    if(url.pathname.endsWith('/token') && r.ok) responses++;
    res.status(r.status).type('application/json').send(body);
  });
  const name='local_oauth_test';
  const args=['mcp','login',name,'--no-browser','--oauth-client-registration','dcr','-c','mcp_oauth_credentials_store="file"',
    '-c','mcp_servers.'+name+'.url="'+host+'/gitea-mcp"'];
  try {
    cli=spawn('codex',args,{
      env:{...process.env,CODEX_HOME:dir,NO_COLOR:'1'},stdio:['pipe','pipe','pipe']
    });
    const handle=chunk=>{
      text+=chunk.toString();
      if(started)return;
      const line=text.split(/\s+/).find(x=>x.startsWith(host+'/gitea-mcp/oauth/authorize?') && x.includes('code_challenge'));
      if(!line)return;
      started=true;
      (async()=>{
        const outbound=new URL(line);
        const url=new URL(outbound.pathname+outbound.search,origin);
        if(url.searchParams.get('resource')===host+'/gitea-mcp')url.searchParams.set('resource',resource);
        const first=await http(url);
        check(first.status===303,'Codex authorize');
        const consentCookie=cookie(first);
        const page=await (await http(issuer+'/consent',{headers:{Cookie:consentCookie}})).text();
        const csrf=page.match(/name="csrf" value="([\w-]+)"/)?.[1];
        const approved=await post('/consent',{csrf,decision:'allow'},{Cookie:consentCookie,Origin:origin});
        const state=new URL(approved.headers.get('location')).searchParams.get('state');
        upstreamChallenge=new URL(approved.headers.get('location')).searchParams.get('code_challenge');
        upstreamCode=secret();
        const callback=await http(issuer+'/callback?'+new URLSearchParams({state,code:upstreamCode}),{headers:{Cookie:cookie(approved)}});
        check(callback.status===303,'Codex callback');
        const downstream=new URL(callback.headers.get('location'));
        downstream.searchParams.set('iss',host+'/gitea-mcp/oauth');
        cli.stdin.write(downstream.href+'\n');
      })().catch(()=>{failed=true;cli.kill();});
    };
    cli.stdout.on('data',handle);cli.stderr.on('data',handle);
    const timer=setTimeout(()=>{failed=true;cli.kill();},15000);
    try {
      const [status]=await once(cli,'exit');
      if (status!==0 || responses!==1 || failed) {
        const reason=['terminal','TTY','input','issuer','callback','resource','PKCE','redirect','register','invalid_grant','parse'].filter(k=>text.toLowerCase().includes(k.toLowerCase()));
        console.error('Codex probe status',status,'authorization initiated',started,'successful exchanges',responses,'diagnostic categories',reason.join(','));
        throw Error('CLI login incomplete');
      }
    } finally {clearTimeout(timer);}
  } finally { cli?.kill();site.closeAllConnections();await new Promise(done=>site.close(done)); }
}
async function test(name,run) {
  stage=name;
  await run();
  checks++;
  console.log('PASS '+name);
}
try {
  await Promise.all([
    writeFile(join(dir,'oauth-client-id'),fixtureClient,{mode:0o600}),
    writeFile(join(dir,'oauth-client-secret'),fixtureSecret,{mode:0o600}),
    writeFile(join(dir,'oauth-key'),randomBytes(32),{mode:0o600})
  ]);
  await start(db);
  await test('SDK discovery, public client registration and S256 authorization',async()=>{
    check(await sdk()==='REDIRECT' && target.searchParams.get('resource')===resource && target.searchParams.get('scope')==='mcp','SDK discovery');
  });
  const other=(await (await register('http://localhost:51515/callback')).json()).client_id;
  await test('DCR callback policy, redirect matching and resource binding',async()=>{
    check(other && (await register('https://other.invalid/callback')).status===400,'loopback-only registration');
    for (const [key,value] of [['redirect_uri',callback+'/changed'],['resource',resource+'/other'],['code_challenge_method','plain']]) {
      const copy=new URL(target); copy.searchParams.set(key,value);
      const response=await http(copy);check(response.status===400 && !response.headers.has('location'),'rejected before redirect');
    }
    const dynamic=new URL(target); dynamic.searchParams.set('redirect_uri','http://127.0.0.1:54124/callback');
    check((await http(dynamic)).status===303,'native dynamic loopback port');
  });
  await test('operator-approved HTTPS callback with per-client consent',async()=>{
    const uri='https://approved.invalid/oauth/callback?product=mcp';
    check((await register(uri)).status===400,'HTTPS default deny');
    await stop();
    const file=join(dir,'oauth-https-redirects.json');
    for (const bad of ['http://other.invalid/callback','https://user@other.invalid/callback','https://other.invalid/callback#part']) {
      await writeFile(file,JSON.stringify([bad]));
      let rejected=false;
      try {installOAuth(express(),{database:db,secretDir:dir,fetchImpl:upstream});}
      catch {rejected=true;}
      check(rejected,'invalid allowlist prevents registration');
    }
    await writeFile(file,JSON.stringify([uri]));
    await start(db);
    const remote=await (await register(uri)).json();
    check(remote.client_id && (await register(uri+'2')).status===400,'HTTPS allowlist exact match');
    const url=new URL(target);
    url.searchParams.set('client_id',remote.client_id);
    url.searchParams.set('redirect_uri',uri+'2');
    check((await http(url)).status===400,'HTTPS query must match');
    url.searchParams.set('redirect_uri',uri);
    await browserFlow('allow',url,uri,remote);
  });
  await test('site-admin denial and explicit user refusal',async()=>{
    siteAdmin=true;await browserFlow('allow');siteAdmin=false;await browserFlow('deny');
  });
  await test('only explicitly enabled login and UID can complete administrator OAuth',async()=>{
    siteAdmin=true;
    for (const account of gitea.humans) {
      upstreamActor=account;
      const code=await browserFlow('allow');
      if (account.allowAdminOAuth===true) {
        check(await sdk({authorizationCode:code})==='AUTHORIZED','admin OAuth code exchange');
        check(resolve(tokens.access_token)?.id===account.id && resolve(tokens.access_token).token.writeUid===undefined,
          'admin read consent grants no write authority');
        upstreamActor={...account,login:'changed-login'};
        check(!await browserFlow('allow'),'renamed admin refused');
        upstreamActor={...account,id:99999};
        check(!await browserFlow('allow'),'different admin UID refused');
      } else check(!code,'mapped admin without explicit opt-in refused');
    }
    upstreamActor=reader;siteAdmin=false;
  });
  let code,params;
  await test('browser binding, single-use consent and exact callback on exchange',async()=>{
    code=await browserFlow('allow');
    params={grant_type:'authorization_code',client_id:client.client_id,code,code_verifier:verifier,redirect_uri:callback,resource};
    for (const overrides of [{client_id:other},{code_verifier:secret()},{redirect_uri:callback+'x'},{resource:resource+'/other'}]) {
      check((await post('/token',{...params,...overrides})).status===400,'wrong grant binding rejected');
    }
  });
  await test('official SDK code exchange, resolver and replay rejection',async()=>{
    check(await sdk({authorizationCode:code})==='AUTHORIZED','SDK exchanges code');
    check(tokens.access_token!==upstreamAccess && tokens.refresh_token!==upstreamRefresh,'tokens separated');
    check(resolve(tokens.access_token)?.id===readerId && resolve(tokens.access_token).token.accessToken===upstreamAccess,'identity contract');
    check(resolve(upstreamAccess)===null && resolve(tokens.refresh_token)===null,'only downstream access accepted');
    check((await post('/token',params)).status===400,'spent downstream code');
  });
  await test('database restart, encrypted upstream custody and refresh rotation',async()=>{
    await stop();
    reopened=new DatabaseSync(process.env.MCP_DB);
    await start(reopened);
    const bytes=await readFile(process.env.MCP_DB);
    for (const value of [...samples,code,tokens.access_token,tokens.refresh_token]) check(!bytes.includes(Buffer.from(value)),'plaintext persisted');
    check(resolve(tokens.access_token)?.id===readerId,'persisted access');
    const previous=tokens;
    const refresh={grant_type:'refresh_token',client_id:client.client_id,refresh_token:previous.refresh_token,resource};
    for (const overrides of [{client_id:other},{resource:resource+'/other'},{scope:'other'}]) {
      check((await post('/token',{...refresh,...overrides})).status===400,'cross-bound refresh denied');
    }
    check(await sdk()==='AUTHORIZED','SDK refreshes stored client grant');
    check(tokens.refresh_token!==previous.refresh_token && resolve(tokens.access_token)?.token.accessToken===upstreamAccess,'rotated upstream and downstream');
    check(!resolve(previous.access_token),'old access invalidated');
    check((await post('/token',refresh)).status===400 && !resolve(tokens.access_token),'refresh reuse revokes family');
  });
  await test('omitted resource remains single-resource; explicit wrong audience rejected',async()=>{
    const url=new URL(target);
    url.searchParams.delete('resource');
    const wrong=new URL(url);wrong.searchParams.set('audience','https://other.invalid/');
    check((await http(wrong)).status===400,'no alternate audience at authorize');
    const code=await browserFlow('allow',url);
    const params={grant_type:'authorization_code',client_id:client.client_id,code,code_verifier:verifier,redirect_uri:callback};
    check((await post('/token',{...params,audience:'https://other.invalid/'})).status===400,'no alternate audience at exchange');
    const token=await (await post('/token',params)).json();
    check(resolve(token.access_token)?.id===readerId,'fixed-resource fallback at exchange');
    const refresh={grant_type:'refresh_token',client_id:client.client_id,refresh_token:token.refresh_token};
    check((await post('/token',{...refresh,resource:''})).status===400,'empty is not omitted');
    const rotated=await (await post('/token',refresh)).json();
    check(resolve(rotated.access_token)?.id===readerId && rotated.refresh_token!==token.refresh_token,'fixed grant retained at refresh');
  });
  await test('only confirmed human write consent survives code exchange and refresh',async()=>{
    await browserFlow('write');
    upstreamActor=humanAccount;siteAdmin=humanAccount.allowAdminOAuth===true;
    for(const decision of ['allow','write']){
      const code=await browserFlow(decision);
      check(await sdk({authorizationCode:code})==='AUTHORIZED','human exchanges code');
      check(resolve(tokens.access_token)?.id===humanAccount.id,'human identity');
      check(resolve(tokens.access_token).token.writeUid===(decision==='write'?humanAccount.id:undefined),'explicit write consent');
      check(await sdk()==='AUTHORIZED' && resolve(tokens.access_token).token.writeUid===(decision==='write'?humanAccount.id:undefined),'refresh preserves, never elevates');
    }
    upstreamActor=reader;siteAdmin=false;
  });
  await test('Gitea outage at refresh keeps the grant; only a Gitea refusal ends it',async()=>{
    const grant=async()=>{
      check(await sdk({authorizationCode:await browserFlow('allow')})==='AUTHORIZED','fresh grant');
      return {held:tokens,refresh:{grant_type:'refresh_token',client_id:client.client_id,refresh_token:tokens.refresh_token,resource}};
    };
    const {held,refresh}=await grant();
    // The last outage hits /api/v1/user after Gitea already rotated its refresh token.
    for (const at of [{at:'token',status:503},{at:'token'},{at:'token',status:429},{at:'user',status:502}]) {
      outage=at;
      const response=await post('/token',refresh);
      outage=null;
      check((await response.json()).error==='temporarily_unavailable' && resolve(held.access_token)?.id===readerId,'outage keeps the grant');
    }
    const rotated=await post('/token',refresh);
    const next=await rotated.json();
    check(rotated.status===200 && resolve(next.access_token)?.token.accessToken===upstreamAccess &&
      !resolve(held.access_token),'retry rotates with the kept upstream refresh token');
    for (const at of [{at:'token',status:400},{at:'user',status:401}]) {
      const {held,refresh}=await grant();
      outage=at;
      const response=await post('/token',refresh);
      outage=null;
      check((await response.json()).error==='invalid_grant' && !resolve(held.access_token),'Gitea refusal revokes');
      check((await (await post('/token',refresh)).json()).error==='invalid_grant','revoked grant stays revoked');
    }
  });
  if (process.argv.includes('--codex')) await test('Codex CLI login through a loopback test origin',codexLogin);
  console.log('OAuth local acceptance groups passed: '+checks);
} catch {
  // A library exception can contain a protocol URL. Only report the failed group.
  console.error('FAIL '+stage);
  process.exitCode=1;
} finally {
  await stop(); reopened?.close();db.close();await rm(dir,{recursive:true,force:true});
}
