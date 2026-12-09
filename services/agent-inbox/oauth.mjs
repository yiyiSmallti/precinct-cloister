import {spawnSync,spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {lstatSync,unlinkSync} from 'node:fs';
import {readPrivate,atomicPrivate,verifyFile} from './storage.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {UnauthorizedError} from '@modelcontextprotocol/sdk/client/auth.js';
import {assertProfileOrigin,loadInstance,stableInstallRoot} from './instance.mjs';
import {isLegacyOrigin} from './legacy-instance.mjs';

export {stableInstallRoot} from './instance.mjs';
const stages=new Set(['credential_read','loopback_listener','initialize','browser_helper','browser_callback','code_exchange','authenticated_initialize','member_verification','credential_storage','cloister_inbox','codex_adapter_init','ready_receipt','qa_setup','offer_selection','delivery','qa_cleanup']);
const reasons=new Set(['timeout','network_unavailable','unexpected_destination','invalid_grant','invalid_target','invalid_client','invalid_scope','access_denied','missing_code','missing_token','member_mismatch','invalid_response','login_required','helper_failed','keychain_locked','keychain_missing','keychain_unavailable','private_storage_error','tool_rejected','rpc_rejected','rpc_timeout','invalid_binding','adapter_disconnected','receipt_exists','protocol_error','http_400','http_401','http_403','http_404','http_409','http_429','http_5xx']);
export function diagnostic(stage,reason){
  const e=Error('Receiver operation failed');
  e.inboxStage=stages.has(stage)?stage:'qa_setup';
  e.inboxReason=reasons.has(reason)?reason:'protocol_error';
  return e;
}
function reasonFor(error) {
  if(reasons.has(error?.inboxReason))return error.inboxReason;
  if(reasons.has(error?.errorCode))return error.errorCode;
  if(error?.code===-32001 || ['AbortError','TimeoutError'].includes(error?.name))return 'timeout';
  if(error?.code==='EEXIST')return 'receipt_exists';
  if(error?.code==='EADDRINUSE')return 'invalid_binding';
  if(['ECONNREFUSED','ENOENT','ENOTSOCK'].includes(error?.code) && error?.inboxStage==='codex_adapter_init')return 'adapter_disconnected';
  if(error?.code===-32601)return 'rpc_rejected';
  if(error?.code==='ENOENT')return 'keychain_missing';
  if(error?.code==='EACCES'||error?.code==='EPERM')return 'private_storage_error';
  if(error?.name==='SyntaxError')return 'invalid_response';
  return 'protocol_error';
}
export function safeFailure(stage,error){
  if(stage==='codex_adapter_init' && !error?.inboxStage){
    if(['ECONNREFUSED','ENOENT','ENOTSOCK','EPIPE'].includes(error?.code))return diagnostic(stage,'adapter_disconnected');
    if(error?.message==='Codex request timed out')return diagnostic(stage,'rpc_timeout');
    if(error?.message==='Codex app-server disconnected')return diagnostic(stage,'adapter_disconnected');
    return diagnostic(stage,'rpc_rejected');
  }
  return diagnostic(stages.has(error?.inboxStage)?error.inboxStage:stage,reasonFor(error));
}
const keychainHelper=join(stableInstallRoot(),'agent-inbox','bin','keychain');
function vault(state,operation,value){
  const backend=state.get('credentialStore') ?? (process.platform==='darwin'?'keychain':null);
  if(backend==='file'){
    const path=join(state.dir,'oauth.json');
    if(operation==='get')return verifyFile(path)?JSON.parse(readPrivate(path)):{};
    if(operation==='set')return atomicPrivate(path,JSON.stringify(value));
    if(verifyFile(path))unlinkSync(path);
    return;
  }
  if(backend!=='keychain' || process.platform!=='darwin')throw Error('Select --credential-store file explicitly on Linux or Windows');
  const p=spawnSync(keychainHelper,[operation,state.receiver],{
    ...(value && {input:JSON.stringify(value)}),stdio:['pipe','pipe','ignore'],encoding:'utf8',timeout:60000
  });
  if(operation==='get' && p.status===3)return {};
  if(p.status!==0)throw diagnostic(operation==='get'?'credential_read':'credential_storage',
    p.error?.code==='ENOENT'?'keychain_missing':p.status===4?'keychain_locked':p.error?.code==='ETIMEDOUT'?'timeout':'keychain_unavailable');
  return operation==='get'?JSON.parse(p.stdout):undefined;
}
export function forget(state){
  assertProfileOrigin(state,loadInstance().publicOrigin);
  return vault(state,'delete');
}

async function callback(expected,issuer) {
  let settle;
  const result=new Promise(resolve=>{settle=resolve;});
  let used=false;
  const server=createServer((req,res)=>{
    let valid=false, code;
    try{
      const host='127.0.0.1:'+server.address().port;
      const u=new URL(req.url,'http://'+host);
      valid=!used && req.method==='GET' && req.headers.host===host && u.origin==='http://'+host &&
        u.pathname==='/callback' && u.searchParams.getAll('state').length===1 && u.searchParams.get('state')===expected &&
        u.searchParams.getAll('iss').length===1 && u.searchParams.get('iss')===issuer;
      if(valid && !u.searchParams.has('error') && u.searchParams.getAll('code').length===1)code=u.searchParams.get('code');
    }catch{}
    res.writeHead(valid?200:400,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    res.end(valid?'可以返回连廊收件端。':'无效的本机登录回调。');
    if(valid){used=true;settle({code,denied:new URL(req.url,'http://127.0.0.1').searchParams.has('error')});}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  let timeout;
  const expired=new Promise(resolve=>{timeout=setTimeout(()=>{settle(null);resolve([null]);},300000);});
  return {url:'http://127.0.0.1:'+server.address().port+'/callback',result,expired,
    close(){clearTimeout(timeout);server.closeAllConnections();server.close();}};
}

function launchBrowser(url,helper) {
  if(!helper) {
    if(process.platform==='win32') return spawn('rundll32.exe',['url.dll,FileProtocolHandler',url.href],{stdio:'ignore'});
    return spawn(process.platform==='darwin'?'/usr/bin/open':'xdg-open',[url.href],{stdio:'ignore'});
  }
  if(!isAbsolute(helper))throw Error('Expected absolute helper path');
  const st=lstatSync(helper);
  if(!st.isFile() || (process.platform!=='win32' && (st.uid!==process.getuid() || st.mode&0o022)))throw Error('Untrusted login helper');
  const env={HOME:process.env.HOME,PATH:process.env.PATH,LANG:process.env.LANG??'en_US.UTF-8',
    ...(process.platform==='win32' ? {USERPROFILE:process.env.USERPROFILE,LOCALAPPDATA:process.env.LOCALAPPDATA,APPDATA:process.env.APPDATA,SystemRoot:process.env.SystemRoot} : {})};
  const cmd=process.platform==='win32' && /\.(?:mjs|cjs|js)$/i.test(helper)?process.execPath:helper;
  const args=cmd===process.execPath?[helper]:[];
  const child=spawn(cmd,args,{stdio:['pipe','ignore','ignore'],env});
  child.stdin.on('error',()=>{});
  child.stdin.end(JSON.stringify({purpose:'receiver_login',authorization_url:url.href})+'\n');
  return child;
}

export async function connectRemote(state,interactive=false,loginHelper=null,onStage=()=>{},{preparing=false}={}) {
  const {publicOrigin:origin}=loadInstance();
  assertProfileOrigin(state,origin);
  const endpoint=new URL(origin+'/cloister-mcp'),issuer=endpoint.href+'/oauth';
  const resourceMetadata=origin+'/.well-known/oauth-protected-resource/cloister-mcp';
  const allowed=new Set([endpoint.href,issuer+'/token',issuer+'/register',
    resourceMetadata,origin+'/.well-known/oauth-authorization-server/cloister-mcp/oauth']);
  let stage='credential_read',lastHttpReason;
  function enter(next){stage=next;lastHttpReason=undefined;onStage(next);}
  enter('credential_read');
  let data,loop;
  try {data=vault(state,'get');}catch(e){throw safeFailure(stage,e);}
  if (!data || typeof data!=='object' || Array.isArray(data)) throw diagnostic(stage,'invalid_response');
  if (data.publicOrigin!==origin &&
      !(data.publicOrigin===undefined && (!Object.keys(data).length || isLegacyOrigin(origin))))
    throw diagnostic(stage,'unexpected_destination');
  data.publicOrigin=origin;
  const nonce=randomBytes(32).toString('base64url');
  if(!interactive && !data.tokens)throw diagnostic(stage,'login_required');
  if(interactive){
    enter('loopback_listener');
    try {loop=await callback(nonce,issuer);}catch(e){throw safeFailure(stage,e);}
  }
  if(interactive){delete data.tokens;data.redirect=loop.url;}
  let verifier,discovery,authorization,browserChild,consented=!interactive;
  enter('initialize');
  const persist=()=>{if(consented && !preparing)vault(state,'set',data);};
  const provider={
    get redirectUrl(){return data.redirect;},
    get clientMetadata(){return {client_name:'连廊成员桌面收件端',redirect_uris:[data.redirect],token_endpoint_auth_method:'none'};},
    state:()=>nonce,clientInformation:()=>data.client,saveClientInformation:c=>{data.client=c;persist();},
    tokens:()=>data.tokens,saveTokens:t=>{data.tokens=t;persist();},codeVerifier:()=>verifier,saveCodeVerifier:v=>{verifier=v;},
    // Return immediately. The SDK must finish anonymous initialize before the user spends
    // time in a browser. Waiting here consumes the SDK's initialization RPC timeout.
    redirectToAuthorization(value){
      if(!loop || value.href!==issuer+'/authorize'+value.search)throw diagnostic(stage,'unexpected_destination');
      authorization=value;
    },
    discoveryState:()=>discovery,
    saveDiscoveryState(value){
      const {resourceMetadata:resource,authorizationServerMetadata:auth}=value;
      if (value.authorizationServerUrl!==issuer || (value.resourceMetadataUrl && value.resourceMetadataUrl!==resourceMetadata) ||
          resource?.resource!==endpoint.href || resource.authorization_servers?.length!==1 ||
          resource.authorization_servers[0]!==issuer || auth?.issuer!==issuer ||
          auth.authorization_endpoint!==issuer+'/authorize' || auth.token_endpoint!==issuer+'/token' ||
          auth.registration_endpoint!==issuer+'/register') throw diagnostic(stage,'unexpected_destination');
      discovery=value;
    },
    invalidateCredentials(scope){
      if(!interactive)throw diagnostic(stage,'login_required');
      if(scope==='all'||scope==='tokens')delete data.tokens;
      if(scope==='all'||scope==='client')delete data.client;
      persist();
    }
  };
  async function request(url,init={}){
    const dest=new URL(url instanceof Request?url.url:url).href;
    if(!allowed.has(dest))throw diagnostic(stage,'unexpected_destination');
    // A candidate may prove it can use the current token. Token refresh and
    // registration during this probe could invalidate the live connection.
    if((preparing && dest!==endpoint.href) || (!interactive && dest===issuer+'/register'))
      throw diagnostic(stage,'login_required');
    const headers=new Headers(init.headers??(url instanceof Request?url.headers:undefined));
    if(dest===endpoint.href)headers.set('X-Cloister-Receiver-Proof',state.proof);
    try{
      const r=await fetch(url,{...init,headers,redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(25000),...(init.signal?[init.signal]:[])])});
      const status=r.status>=500?'http_5xx':'http_'+r.status;
      lastHttpReason=reasons.has(status)?status:undefined;
      return r;
    }catch(e){throw diagnostic(stage,['AbortError','TimeoutError'].includes(e.name)?'timeout':'network_unavailable');}
  }
  const transport=()=>new StreamableHTTPClientTransport(endpoint,{authProvider:provider,fetch:request});
  const client=()=>new Client({name:'cloister-member-inbox',version:'1.0'});
  let sdk=client(),t=transport();
  try{
    try{await sdk.connect(t);}
    catch(error){
      if(!loop || !(error instanceof UnauthorizedError))throw error;
      if(!authorization)throw Error('Missing local authorization request');
      enter('browser_helper');
      const child=browserChild=launchBrowser(authorization,loginHelper);
      const opened=once(child,'exit').then(([status])=>{
        if(status!==0)throw diagnostic('browser_helper','helper_failed');
      });
      enter('browser_callback');
      // The loopback deadline also bounds a hung helper. Never wait for the browser inside an MCP request.
      const [reply]=await Promise.race([Promise.all([loop.result,opened]),loop.expired]);
      if(!reply)throw diagnostic(stage,'timeout');
      if(!reply.code)throw diagnostic(stage,reply.denied?'access_denied':'missing_code');
      enter('code_exchange');
      await t.finishAuth(reply.code);
      if(typeof data.tokens?.access_token!=='string' || !data.tokens.access_token)throw diagnostic(stage,'missing_token');
      await sdk.close();
      enter('authenticated_initialize');
      sdk=client();t=transport();await sdk.connect(t);
    }
    async function invoke(name,args){
      const result=await sdk.callTool({name,arguments:args});
      if(result.isError)throw diagnostic(name==='cloister_inbox'?'cloister_inbox':stage,'tool_rejected');
      const value=result.structuredContent??JSON.parse(result.content.find(c=>c.type==='text').text);
      if(!value || typeof value!=='object')throw Error('Invalid MCP response');
      return value;
    }
    let previous=Promise.resolve();
    function call(name,args){
      // The release checker and the inbox share this SDK client and its OAuth
      // provider. Two simultaneous RPCs must not refresh the same token.
      const result=previous.then(()=>invoke(name,args));
      previous=result.catch(()=>{});
      return result;
    }
    enter('member_verification');
    const who=await call('whoami',{}),pinned=state.get('member');
    if(who.platform!=='cloister' || typeof who.member!=='string' || !who.member || (pinned && who.member!==pinned))
      throw diagnostic(stage,'member_mismatch');
    if(interactive){enter('credential_storage');consented=true;persist();state.set('member',who.member);}
    return {call,close:()=>sdk.close(),activate(){preparing=false;}};
  }catch(e){
    await sdk.close().catch(()=>{});
    const safe=safeFailure(stage,e);
    if(safe.inboxReason==='protocol_error' && lastHttpReason)throw diagnostic(stage,lastHttpReason);
    throw safe;
  }finally{
    loop?.close();
    if(loginHelper && browserChild && browserChild.exitCode===null && browserChild.signalCode===null)browserChild.kill();
  }
}
