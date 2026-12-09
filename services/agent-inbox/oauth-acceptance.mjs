// Offline OAuth client integration. The configured public origin is rewritten in this test process
// to a temporary mock issuer/resource; no production credential, receiver or network call.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes,createHash} from 'node:crypto';
import {openState} from './state.mjs';
import {loadInstance} from './instance.mjs';
import {connectRemote,forget,safeFailure} from './oauth.mjs';

const d=await mkdtemp('/tmp/receiver-oauth-'),helper=join(d,'helper.mjs');
const legacyOrigin='https://xjrckj.com:18081';
const {publicOrigin:origin}=loadInstance();
const foreignOrigin=origin===legacyOrigin?'https://receiver.other.invalid:8443':legacyOrigin;
const bearer=()=>randomBytes(32).toString('base64url');
const resource=origin+'/cloister-mcp',issuer=resource+'/oauth';
const prm=origin+'/.well-known/oauth-protected-resource/cloister-mcp';
const expectedMember='local-fixture';
const clientId=bearer(),code=bearer();
let access=bearer(),refresh=bearer(),authorizations=0,refreshes=0,challenge='',uri='',rejected=false;
let errorLabel='',inject=null;
const check=(ok,label)=>{if(!ok)throw Error(label);};
const state=openState(d);state.set('credentialStore','file');
const server=createServer(async(req,res)=>{
  function reply(n,data,headers={}){res.writeHead(n,{'Content-Type':'application/json',...headers});res.end(JSON.stringify(data));}
  let raw='';for await(const b of req)raw+=b;
  try{
    if(req.url==='/cloister-mcp'){
      check(req.headers['x-cloister-receiver-proof']===state.proof,'missing receiver proof');
      if(req.headers.authorization!=='Bearer '+access)return reply(401,{}, {'WWW-Authenticate':'Bearer resource_metadata="'+prm+'", scope="mcp"'});
      if(req.method==='GET')return reply(405,{});
      if(inject==='initialize')return reply(503,{});
      const rpc=JSON.parse(raw);
      if(rpc.method==='initialize')return reply(200,{jsonrpc:'2.0',id:rpc.id,result:{protocolVersion:rpc.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'qa',version:'1'}}});
      if(rpc.method==='tools/call' && rpc.params.name==='cloister_inbox')return reply(200,{jsonrpc:'2.0',id:rpc.id,result:{isError:true,content:[{type:'text',text:'private test detail intentionally omitted'}]}});
      if(rpc.method==='tools/call')return reply(200,{jsonrpc:'2.0',id:rpc.id,result:{content:[{type:'text',text:JSON.stringify({platform:'cloister',member:expectedMember})}]}});
      res.writeHead(202);return res.end();
    }
    check(!req.headers['x-cloister-receiver-proof'],'proof escaped resource');
    if(req.url==='/.well-known/oauth-protected-resource/cloister-mcp')return reply(200,{resource,authorization_servers:[issuer],scopes_supported:['mcp']});
    if(req.url==='/.well-known/oauth-authorization-server/cloister-mcp/oauth')return reply(200,{issuer:inject==='issuer'?foreignOrigin+'/cloister-mcp/oauth':issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none'],scopes_supported:['mcp']});
    if(req.url==='/cloister-mcp/oauth/register')return reply(201,{...JSON.parse(raw),client_id:clientId});
    if(req.url==='/cloister-mcp/oauth/token'){
      if(inject==='code')return reply(400,{error:'invalid_grant'});
      const form=new URLSearchParams(raw);
      check(form.get('client_id')===clientId && form.get('resource')===resource,'token client and resource binding');
      if(form.get('grant_type')==='authorization_code')check(form.get('code')===code && form.get('redirect_uri')===uri &&
        createHash('sha256').update(form.get('code_verifier')).digest('base64url')===challenge,'code exchange PKCE');
      else{check(form.get('refresh_token')===refresh,'refresh rotation');refreshes++;}
      access=bearer();refresh=bearer();return reply(200,{access_token:access,refresh_token:refresh,token_type:'Bearer',expires_in:600,scope:'mcp'});
    }
    if(req.url==='/qa-helper'){
      const envelope=JSON.parse(raw),auth=new URL(envelope.authorization_url);
      check(envelope.purpose==='receiver_login' && auth.origin+auth.pathname===issuer+'/authorize','helper handoff');
      challenge=auth.searchParams.get('code_challenge');uri=auth.searchParams.get('redirect_uri');
      const back=new URL(uri);
      check(back.hostname==='127.0.0.1' && back.pathname==='/callback','callback audience');
      back.search=new URLSearchParams({state:auth.searchParams.get('state'),iss:issuer,code}).toString();
      const wrong=new URL(back);wrong.searchParams.set('state','not-expected');
      check((await network(wrong)).status===400,'wrong state rejected');
      wrong.searchParams.set('state',back.searchParams.get('state'));
      wrong.searchParams.set('iss',foreignOrigin+'/cloister-mcp/oauth');
      check((await network(wrong)).status===400,'foreign OAuth callback issuer rejected');
      authorizations++;
      return reply(200,{to:back.href});
    }
    reply(404,{});
  }catch(e){errorLabel=e.message;reply(400,{});}
});
const network=globalThis.fetch;
let first,second;
try{
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const local='http://127.0.0.1:'+server.address().port;
  globalThis.fetch=async(input,init)=>{
    const u=new URL(input instanceof Request?input.url:input);
    check(u.origin===origin,'unexpected test destination');
    return network(local+u.pathname+u.search,init);
  };
  const wait=process.argv.includes('--slow-helper')?65000:10;
  await writeFile(helper,'#!/usr/bin/env node\nlet input="";for await(const b of process.stdin)input+=b;'+
    'const r=await fetch('+JSON.stringify(local+'/qa-helper')+',{method:"POST",body:input});if(!r.ok)process.exit(2);'+
    'const {to}=await r.json();await new Promise(r=>setTimeout(r,'+wait+'));if(!(await fetch(to)).ok)process.exit(3);\n',{mode:0o700});
  const stages=[];
  first=await connectRemote(state,true,helper,name=>stages.push(name));
  check(stages.join(',')==='credential_read,loopback_listener,initialize,browser_helper,browser_callback,code_exchange,authenticated_initialize,member_verification,credential_storage','ordered stage trace');
  let inboxError;try{await first.call('cloister_inbox',{receiver:state.receiver});}catch(e){inboxError=safeFailure('cloister_inbox',e);}
  check(inboxError?.inboxStage==='cloister_inbox' && inboxError.inboxReason==='tool_rejected','inbox diagnostic');
  await first.close();first=null;
  check(state.get('member')===expectedMember,'first login member');
  check(((await stat(join(d,'oauth.json'))).mode&0o777)===0o600,'private file storage');
  const foreign=join(d,'other-site.json');
  await writeFile(foreign,JSON.stringify({version:1,publicOrigin:foreignOrigin}));
  state.set('binding',{type:'stdio',executable:'/local/receiver',conversation:'existing'});
  if(origin===legacyOrigin)state.db.exec("DELETE FROM settings WHERE k='publicOrigin'");
  const cli=spawnSync(process.execPath,[join(import.meta.dirname,'inbox.mjs'),'login',
    '--state-dir',d,'--credential-store','file','--login-helper',helper],{
    encoding:'utf8',timeout:5000,env:{...process.env,CLOISTER_INSTANCE_FILE:foreign}
  });
  assert.equal(cli.error,undefined);
  assert.equal(cli.status,1);
  assert.match(cli.stderr,/profile belongs to a different Cloister instance/);
  const reopened=openState(d);
  assert.equal(reopened.receiver,state.receiver);
  assert.equal(reopened.proof,state.proof);
  assert.equal(reopened.get('member'),expectedMember);
  assert.equal(reopened.get('binding').conversation,'existing');
  reopened.db.close();
  await assert.rejects(connectRemote({get(key){
    assert.equal(key,'publicOrigin','the foreign origin must be refused before reading credentials');
    return foreignOrigin;
  }}),/profile belongs to a different Cloister instance/);
  const vault=join(d,'oauth.json');
  const saved=JSON.parse(await readFile(vault,'utf8'));
  await writeFile(vault,JSON.stringify({...saved,publicOrigin:foreignOrigin}));
  await assert.rejects(connectRemote(state),{inboxStage:'credential_read',inboxReason:'unexpected_destination'});
  if(origin===legacyOrigin)delete saved.publicOrigin;
  await writeFile(vault,JSON.stringify(saved));
  access=bearer(); // Existing access is rejected, while the stored refresh remains valid.
  second=await connectRemote(state);await second.call('whoami',{});await second.close();second=null;
  check(authorizations===1 && refreshes===1,'single browser and refresh');
  state.set('member','someone-else');
  try {const c=await connectRemote(state);await c.close();}catch(e){rejected=e.inboxStage==='member_verification' && e.inboxReason==='member_mismatch';}
  check(rejected,'cross-member denial');
  if(wait<1000){
    state.set('member',expectedMember);
    for(const [kind,stage,reason] of [['issuer','initialize','unexpected_destination'],['code','code_exchange','invalid_grant'],['initialize','authenticated_initialize','http_5xx']]){
      inject=kind;let failure;
      try {const c=await connectRemote(state,true,helper);await c.close();}catch(e){failure=safeFailure('qa_setup',e);}
      check(failure?.inboxStage===stage && failure?.inboxReason===reason,'fault isolation '+kind);
    }
    inject=null;
    check(safeFailure('codex_adapter_init',{code:'ECONNREFUSED',message:'sensitive address'}).inboxReason==='adapter_disconnected','adapter diagnostic');
    console.log('PASS redacted diagnostics: code exchange invalid_grant, authenticated initialize HTTP 503, member mismatch, inbox tool error, Codex disconnect');
  }
  console.log('PASS '+origin+' loopback login, PKCE, issuer, refresh and profile isolation; helper delay '+wait+'ms');
}catch(e){console.error('FAIL isolated OAuth',e.inboxStage??'setup',errorLabel?'test server rejected request':e.message);process.exitCode=1;}
finally{globalThis.fetch=network;await first?.close();await second?.close();forget(state);state.db.close();server.closeAllConnections();await new Promise(r=>server.close(r));await rm(d,{recursive:true,force:true});}
