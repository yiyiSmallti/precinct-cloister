import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { InvalidClientMetadataError, InvalidGrantError, TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { canLogin, human } from './gitea.mjs';
import { db, oauthStorageKey } from './store.mjs';
import { hash, now, opaque, openOAuthStore } from './oauth-store.mjs';
import { instance } from './instance.mjs';

const { publicOrigin: origin, gitea } = instance();
const path = '/gitea-mcp/oauth';
const resource = origin+'/gitea-mcp';
const issuer = origin+path;
const callback = issuer+'/callback';
const upstreamScopes = 'read:user read:repository read:issue read:organization';
const writeScopes = 'read:user read:organization write:repository write:issue';
const cookieName = 'xjr_mcp_oauth';
const cookieOptions = {httpOnly:true,secure:true,sameSite:'lax',path};
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const randomPattern = /^[A-Za-z0-9_-]{43}$/;
const invalid = () => new InvalidGrantError('Invalid or expired grant');
const unavailable = () => new TemporarilyUnavailableError('Gitea temporarily unavailable');
class UpstreamStatus extends Error {
  constructor(status) { super('Gitea answered HTTP '+status); this.status=status; }
}
// Gitea answers a spent, revoked or unknown refresh token with 4xx. Timeouts, network errors,
// 5xx, 408 and 429 say nothing about the grant and must not end it.
function upstreamDenied(error) {
  return error instanceof InvalidGrantError || (error instanceof UpstreamStatus &&
    error.status>=400 && error.status<500 && error.status!==408 && error.status!==429);
}

function loopbackRedirect(value) {
  if (typeof value!=='string' || value.length>512 ||
      !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\/[A-Za-z0-9._~/-]*$/.test(value)) return false;
  try {
    const uri = new URL(value);
    return !uri.pathname.includes('//') && !value.split('/').some(p=>p==='.' || p==='..');
  } catch { return false; }
}
function loadRedirectPolicy(secretDir) {
  let approved = [];
  try {
    approved = JSON.parse(readFileSync(join(secretDir,'oauth-https-redirects.json'),'utf8'));
  } catch (err) {
    if (err.code!=='ENOENT') throw Error('Invalid OAuth HTTPS redirect configuration');
  }
  function canonicalHttps(value) {
    if (typeof value!=='string' || value.length>2048 || !value.startsWith('https://') ||
        /[#\\\s*]/.test(value) || value.split('/')[2].includes('@')) return false;
    try {
      const url=new URL(value);
      return url.href===value && !url.username && !url.password &&
        !['code','state','iss','error'].some(k=>url.searchParams.has(k));
    } catch { return false; }
  }
  if (!Array.isArray(approved) || !approved.every(canonicalHttps)) throw Error('Invalid OAuth HTTPS redirect configuration');
  const https=new Set(approved);
  return {
    valid:value=>https.has(value) || loopbackRedirect(value),
    matches:(requested,registered)=>https.has(requested) ? requested===registered :
      loopbackRedirect(requested) && loopbackRedirect(registered) && redirectUriMatches(requested,registered)
  };
}
function clientRedirect(res, flow, fields) {
  const query=new URLSearchParams(fields);
  if (flow.state) query.set('state',flow.state);
  query.set('iss',issuer);
  const separator=flow.redirect.includes('?')?'&':'?';
  res.clearCookie(cookieName,cookieOptions);
  res.status(303).set('Location',flow.redirect+separator+query.toString()).end();
}
function clientMetadata(input, redirects) {
  const name = input.client_name ?? 'Local MCP client';
  if (typeof name!=='string' || !name.trim() || name.length>100 || /[\p{Cc}\p{Cf}]/u.test(name) ||
      input.token_endpoint_auth_method!=='none' || !input.redirect_uris?.length || input.redirect_uris.length>8 ||
      !input.redirect_uris.every(redirects.valid) || (input.scope && input.scope!=='mcp') ||
      input.grant_types?.some(t=>!['authorization_code','refresh_token'].includes(t)) ||
      input.response_types?.some(t=>t!=='code')) throw new InvalidClientMetadataError('Unsupported public client metadata');
  return {client_id:input.client_id, client_id_issued_at:input.client_id_issued_at,
    client_name:name.trim(), redirect_uris:input.redirect_uris, scope:'mcp',
    token_endpoint_auth_method:'none', grant_types:['authorization_code','refresh_token'],response_types:['code']};
}
function binding(req) {
  const values = (req.headers.cookie ?? '').split(';').map(c=>c.trim()).filter(c=>c.startsWith(cookieName+'='));
  const raw = values.length===1 && values[0].slice(cookieName.length+1);
  return raw && randomPattern.test(raw) ? hash(raw) : undefined;
}
function freshBrowser(res) {
  const raw = opaque();
  res.cookie(cookieName,raw,{...cookieOptions,maxAge:600000});
  return hash(raw);
}
// This AS serves exactly one resource. Older clients can omit the RFC 8707 parameter;
// an explicit value must match literally at authorization, code exchange and refresh.
function validTarget(params) {
  return params.audience===undefined && (params.resource===undefined || params.resource===resource);
}
function safeState(state) {
  return state===undefined || (typeof state==='string' && state.length<=1024 && /^[\x21-\x7e]+$/.test(state));
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
}
function consentPage(data) {
  const uri = new URL(data.redirect);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权 MCP 客户端</title><main><h1>授权 MCP 客户端</h1>
<p>请核对发起登录的客户端、回调地址和权限。同意后将前往 Gitea，使用届时登录账号的权限完成授权。</p>
<dl><dt>客户端自报名称</dt><dd>${escapeHtml(data.name)}</dd><dt>客户端 ID</dt><dd>${escapeHtml(data.client)}</dd>
<dt>回调来源</dt><dd>${escapeHtml(uri.origin)}</dd><dt>完整回调 URI</dt><dd>${escapeHtml(data.redirect)}</dd>
<dt>资源</dt><dd>${escapeHtml(resource)}</dd><dt>授权范围</dt><dd><code>mcp</code>：读取已授权的 Gitea 仓库、组织、Issue 和 PR。选择“本人读写”将允许该客户端在已授权仓以本人账号提交文件、参与 Issue 讨论、创建和合并 PR；后续命令可直接执行。客户端可在 30 天内续期。</dd></dl>
<form method="post" action="${path}/consent"><input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}">
<button name="decision" value="deny">拒绝</button> <button name="decision" value="allow">同意并前往 Gitea（只读）</button> <button name="decision" value="write">授权本人读写并前往 Gitea</button></form></main></html>`;
}
function jsonError(res, status, error) { return res.status(status).json({error}); }

export function installOAuth(app, {database=db,secretDir='/secret',fetchImpl=fetch}={}) {
  const readSecret = filename => readFileSync(join(secretDir,filename));
  const upstreamId = readSecret('oauth-client-id').toString('utf8').trim();
  const upstreamSecret = readSecret('oauth-client-secret').toString('utf8').trim();
  if (!upstreamId || !upstreamSecret) throw Error('Missing Gitea OAuth application credentials');
  const redirects = loadRedirectPolicy(secretDir);
  const store = openOAuthStore(database,oauthStorageKey(database,readSecret('oauth-key')),resource);
  store.sweep();
  const sweep = setInterval(()=>store.sweep(),60000).unref();

  async function upstreamRequest(endpoint, params) {
    const response = await fetchImpl(gitea.apiUrl+endpoint,{
      ...params,redirect:'error',signal:AbortSignal.timeout(15000)
    });
    if (!response.ok) { await response.body?.cancel(); throw new UpstreamStatus(response.status); }
    return response.json();
  }
  async function upstreamToken(params) {
    const body = new URLSearchParams({...params,client_id:upstreamId,client_secret:upstreamSecret});
    const data = await upstreamRequest('/login/oauth/access_token',{method:'POST',body,headers:{Accept:'application/json'}});
    if (typeof data.access_token!=='string' || !data.access_token || !Number.isSafeInteger(data.expires_in) ||
        data.expires_in<=0 || typeof (data.refresh_token ?? params.refresh_token)!=='string') throw invalid();
    return {access:data.access_token,refresh:data.refresh_token ?? params.refresh_token,until:now()+data.expires_in};
  }
  async function identity(upstream) {
    const user = await upstreamRequest('/api/v1/user',{headers:{Authorization:'Bearer '+upstream.access,Accept:'application/json'}});
    if (!Number.isSafeInteger(user.id) || user.id<1 || typeof user.login!=='string' || !user.login ||
        !canLogin(user,{accessToken:upstream.access})) throw invalid();
    return {uid:user.id,login:user.login};
  }

  const clientsStore = {
    getClient:id=>store.client(id),
    registerClient(input) {
      const client = clientMetadata(input,redirects);
      store.addClient(client);
      return client;
    }
  };
  const provider = {
    clientsStore,
    // The verifier and exact callback must be checked in the same transaction that consumes the code.
    skipLocalPkceValidation:true,
    exchangeAuthorizationCode(client,code,verifier,redirect,target) {
      if (target && target.href!==resource) throw invalid();
      if (!randomPattern.test(code) || !verifierPattern.test(verifier) || !redirects.valid(redirect)) throw invalid();
      return store.transaction(()=>{
        const entry = store.pending('code',code,client.client_id);
        if (!entry || entry.redirect!==redirect || entry.resource!==resource || entry.challenge!==hash(verifier)) throw invalid();
        store.pending('code',code,client.client_id,true);
        return store.createGrant(client.client_id,entry.uid,entry.upstream);
      });
    },
    async exchangeRefreshToken(client,raw,scopes,target) {
      if (target && target.href!==resource) throw invalid();
      if (scopes && !(scopes.length===1 && scopes[0]==='mcp')) throw invalid();
      // Read without consuming: the refresh token stays usable until a rotation commits.
      const {row,upstream} = store.readRefresh(raw,client.client_id);
      let current = upstream;
      try {
        if (upstream.until<=now()+600) {
          current = await upstreamToken({grant_type:'refresh_token',refresh_token:upstream.refresh});
          if (upstream.writeUid===row.uid) current.writeUid=row.uid;
          store.keepUpstream(row,current);
        }
        const actor=await identity(current);
        if (actor.uid!==row.uid || (upstream.writeUid && !human({id:actor.uid,login:actor.login}))) throw invalid();
      } catch (err) {
        if (upstreamDenied(err)) {
          store.revoke(row.id);
          throw invalid();
        }
        // Expiry, revocation or reuse during the outage still takes precedence.
        store.readRefresh(raw,client.client_id);
        throw unavailable();
      }
      return store.rotateRefresh(row,current);
    }
  };

  function metadata(url, data) {
    app.get(url,(req,res)=>res.set({'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}).json(data));
  }
  metadata('/.well-known/oauth-protected-resource/gitea-mcp',{
    resource,authorization_servers:[issuer],scopes_supported:['mcp'],bearer_methods_supported:['header']
  });
  metadata('/.well-known/oauth-authorization-server/gitea-mcp/oauth',{
    issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',
    authorization_response_iss_parameter_supported:true,token_endpoint_auth_methods_supported:['none'],response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
    scopes_supported:['mcp'],code_challenge_methods_supported:['S256'],client_id_metadata_document_supported:false
  });

  const routes = express.Router({strict:true,caseSensitive:true});
  app.use(path,routes);
  routes.use((req,res,next)=>{
    res.set({'Cache-Control':'no-store','Pragma':'no-cache','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
      'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
    if (!['/authorize','/callback','/consent','/register','/token'].includes(req.path)) return jsonError(res,404,'invalid_request');
    if (req.originalUrl.includes('?') && !['/authorize','/callback'].includes(req.path)) return jsonError(res,400,'invalid_request');
    next();
  });
  const form = express.urlencoded({extended:false,limit:'8kb',parameterLimit:16});
  routes.post('/register',express.json({limit:'8kb'}),(req,res,next)=>{
    if (!req.is('application/json') || !Array.isArray(req.body?.redirect_uris) ||
        !req.body.redirect_uris.every(redirects.valid)) return jsonError(res,400,'invalid_client_metadata');
    req.body.token_endpoint_auth_method ??= 'none';
    next();
  });
  routes.use('/register',clientRegistrationHandler({clientsStore}));
  routes.post('/token',form,(req,res,next)=>{
    if (!req.is('application/x-www-form-urlencoded') || !req.body ||
        Object.values(req.body).some(v=>typeof v!=='string') || req.headers.authorization || req.body.client_secret!==undefined)
      return jsonError(res,400,'invalid_request');
    if (req.body.scope!==undefined && req.body.scope!=='mcp') return jsonError(res,400,'invalid_scope');
    if (!validTarget(req.body)) return jsonError(res,400,'invalid_target');
    next();
  });
  routes.use('/token',tokenHandler({provider}));

  routes.get('/authorize',rateLimit({windowMs:60000,limit:100,legacyHeaders:false,standardHeaders:'draft-7'}),(req,res)=>{
    const q=req.query;
    if (typeof q.client_id!=='string' || !safeState(q.state) || q.response_type!=='code' ||
        q.code_challenge_method!=='S256' || typeof q.code_challenge!=='string' || !randomPattern.test(q.code_challenge) ||
        (q.response_mode!==undefined && q.response_mode!=='query')) return jsonError(res,400,'invalid_request');
    if (!validTarget(q)) return jsonError(res,400,'invalid_target');
    if (q.scope!==undefined && q.scope!=='mcp') return jsonError(res,400,'invalid_scope');
    const client=store.client(q.client_id);
    if (!client || !redirects.valid(q.redirect_uri) || !client.redirect_uris.some(r=>redirects.matches(q.redirect_uri,r)))
      return jsonError(res,400,'invalid_request');
    const session=freshBrowser(res);
    store.put('consent',session,session,{
      client:client.client_id,name:client.client_name,redirect:q.redirect_uri,state:q.state,resource,
      challenge:q.code_challenge,csrf:opaque()
    },600);
    res.status(303).set('Location',issuer+'/consent').end();
  });
  routes.get('/consent',(req,res)=>{
    const session=binding(req);
    const data=session && store.pending('consent',session,session);
    if (!data || data.resource!==resource || !redirects.valid(data.redirect)) return jsonError(res,400,'invalid_request');
    // A consent POST can redirect the browser to the forge or back to the registered client.
    const formTargets = new Set([new URL(gitea.webUrl).origin, new URL(data.redirect).origin]);
    res.set('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' "+[...formTargets].join(' '));
    res.set('Referrer-Policy', 'same-origin').type('html').send(consentPage(data));
  });
  routes.post('/consent',form,(req,res)=>{
    if (req.headers.origin!==origin || !req.is('application/x-www-form-urlencoded')) return jsonError(res,403,'access_denied');
    const session=binding(req);
    const data=session && store.pending('consent',session,session);
    if (!data || data.resource!==resource || !redirects.valid(data.redirect) || data.csrf!==req.body?.csrf || !['allow','deny','write'].includes(req.body?.decision)) return jsonError(res,403,'access_denied');
    if (!store.pending('consent',session,session,true)) return jsonError(res,403,'access_denied');
    if (req.body.decision==='deny') return clientRedirect(res,data,{error:'access_denied'});

    // A browser-bound upstream login exists only after this client and callback were approved.
    const state=opaque(), verifier=opaque();
    const {csrf, ...flow}=data;
    store.put('login',state,freshBrowser(res),{...flow,verifier,wantsWrite:req.body.decision==='write'},600);
    const to=new URL(gitea.webUrl+'/login/oauth/authorize');
    to.search=new URLSearchParams({response_type:'code',client_id:upstreamId,redirect_uri:callback,scope:req.body.decision==='write'?writeScopes:upstreamScopes,
      state,code_challenge_method:'S256',code_challenge:hash(verifier)}).toString();
    res.status(303).set('Location',to.href).end();
  });
  routes.get('/callback',async (req,res)=>{
    const browser=binding(req);
    const {state,code,error}=req.query;
    if (!browser || typeof state!=='string' || !randomPattern.test(state)) return jsonError(res,400,'invalid_request');
    const login=store.pending('login',state,browser,true);
    if (!login || login.resource!==resource || !redirects.valid(login.redirect)) return jsonError(res,400,'invalid_grant');
    if (error!==undefined) return clientRedirect(res,login,{error:'access_denied'});
    if (typeof code!=='string' || !code || code.length>4096) return jsonError(res,400,'invalid_grant');
    try {
      const upstream=await upstreamToken({grant_type:'authorization_code',code,code_verifier:login.verifier,redirect_uri:callback});
      const actor=await identity(upstream);
      if (login.wantsWrite) {
        if (!human({id:actor.uid,login:actor.login})) throw invalid();
        upstream.writeUid=actor.uid;
      }
      const downstreamCode=opaque();
      store.put('code',downstreamCode,login.client,{redirect:login.redirect,challenge:login.challenge,resource,
        uid:actor.uid,upstream},60);
      clientRedirect(res,login,{code:downstreamCode});
    } catch {
      res.clearCookie(cookieName,cookieOptions);
      jsonError(res,403,'access_denied');
    }
  });
  // Prevent parser errors or upstream diagnostics from escaping to the host logger.
  routes.use((err,req,res,next)=>{
    if (!res.headersSent) jsonError(res,err.status===413?413:400,'invalid_request');
  });
  return {close:()=>clearInterval(sweep), resolveBearer(raw) {
    const grant=store.readAccess(raw);
    if (!grant) return null;
    return {id:grant.principal,token:{accessToken:grant.credential.access,
      writeUid:grant.credential.writeUid===grant.principal ? grant.principal : undefined}};
  }};
}
