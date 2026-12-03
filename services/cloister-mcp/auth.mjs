import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { InvalidClientMetadataError, InvalidGrantError, TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { DatabaseSync } from 'node:sqlite';
import { boardIdentity, boardSessionPattern, BoardStatus } from './auth-board.mjs';
import { hash, now, opaque, openOAuthStore } from '../gitea-mcp/oauth-store.mjs';

const origin = 'https://xjrckj.com:18081';
const path = '/cloister-mcp/oauth';
const resource = origin+'/cloister-mcp';
const issuer = origin+path;
const finish = path+'/finish';
const boardLogin='/v1/project/web/login?return='+encodeURIComponent(finish);
const cookieName = 'cloister_mcp_oauth';
const cookieOptions = {httpOnly:true,secure:true,sameSite:'lax',path};
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const randomPattern = /^[A-Za-z0-9_-]{43}$/;
const invalid = () => new InvalidGrantError('Invalid or expired grant');

function boardDenied(error) {
  return error instanceof BoardStatus && (error.status===401 || error.status===403);
}
const unavailable = () => new TemporarilyUnavailableError('Cloister Project temporarily unavailable');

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
function cookie(req, name, pattern) {
  const parts=(req.headers.cookie ?? '').split(';').map(c=>c.trim()).filter(c=>c.startsWith(name+'='));
  const value=parts.length===1 && parts[0].slice(name.length+1);
  return value && pattern.test(value) ? value : null;
}
function binding(req) {
  const raw=cookie(req,cookieName,randomPattern);
  return raw && hash(raw);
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
function consentPage(data, confirmedMember=false) {
  const title=confirmedMember ? '确认连廊成员身份' : '授权连廊 MCP 客户端';
  const account=confirmedMember ? `<p>将使用连廊成员 <strong>${escapeHtml(data.display)}</strong>（<code>${escapeHtml(data.member)}</code>）完成授权。</p>` :
    '<p>请核对发起登录的客户端和回调地址。同意后将使用连廊看板登录，并确认实际成员身份。</p>';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><main><h1>${title}</h1>${account}
<dl><dt>客户端自报名称</dt><dd>${escapeHtml(data.name)}</dd><dt>客户端 ID</dt><dd>${escapeHtml(data.client)}</dd>
<dt>回调来源</dt><dd>${escapeHtml(new URL(data.redirect).origin)}</dd><dt>完整回调 URI</dt><dd>${escapeHtml(data.redirect)}</dd>
<dt>资源</dt><dd>${resource}</dd><dt>授权范围</dt><dd><code>mcp</code>：以该成员的现有权限调用连廊原生工具，包括访问项目和派工。授权最迟在本次看板会话到期时结束。</dd></dl>
<form method="post" action="${confirmedMember ? finish : path+'/consent'}"><input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}">
<button name="decision" value="deny">拒绝</button> <button name="decision" value="allow">${confirmedMember ? '确认并授权' : '同意并使用连廊看板登录'}</button></form></main></html>`;
}
function jsonError(res, status, error) { return res.status(status).json({error}); }

export function installAuth(app, {
  database, dbPath='/state/policy.db', secretDir='/secret',
  projectUrl=process.env.CLOISTER_PROJECT_URL || 'http://127.0.0.1:18085', fetchImpl=fetch
}={}) {
  const checkBoard=boardIdentity(projectUrl,fetchImpl);
  const redirects=loadRedirectPolicy(secretDir);
  const key=readFileSync(join(secretDir,'oauth-key'));
  if (key.length!==32) throw Error('Expected 32 raw bytes for the Cloister MCP key');
  process.umask(0o077);
  const db=database ?? new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON');
  const store=openOAuthStore(db,key,resource,{boardSessions:true,invalidGrant:invalid});
  store.sweep();
  const sweeper=setInterval(()=>store.sweep(),60000);
  sweeper.unref();

  async function revalidate(member,credential) {
    const current=await checkBoard(credential.session);
    if (current.member!==member || Math.min(current.until,credential.until)<=now()) throw new BoardStatus(401);
    return {session:credential.session,until:Math.min(current.until,credential.until)};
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
    async exchangeAuthorizationCode(client,code,verifier,redirect,target) {
      if ((target && target.href!==resource) || !randomPattern.test(code) || !verifierPattern.test(verifier) || !redirects.valid(redirect)) throw invalid();
      const entry=store.pending('code',code,client.client_id);
      if (!entry || entry.redirect!==redirect || entry.resource!==resource || entry.challenge!==hash(verifier)) throw invalid();
      const live=await revalidate(entry.member,entry.credential).catch(()=>{throw invalid();});
      return store.transaction(()=>{
        if (!store.pending('code',code,client.client_id,true)) throw invalid();
        return store.createGrant(client.client_id,entry.member,live);
      });
    },
    async exchangeRefreshToken(client,raw,scopes,target) {
      if ((target && target.href!==resource) || (scopes && !(scopes.length===1 && scopes[0]==='mcp'))) throw invalid();
      const {row,upstream}=store.readRefresh(raw,client.client_id);
      let live;
      try {
        live=await revalidate(row.uid,upstream);
      } catch (error) {
        if (boardDenied(error)) {
          store.revoke(row.id);
          throw invalid();
        }
        // Expiry, revocation or reuse during the outage still takes precedence.
        store.readRefresh(raw,client.client_id);
        throw unavailable();
      }
      return store.rotateRefresh(row,live);
    }

  };

  function metadata(url, data) {
    app.get(url,(req,res)=>res.set({'Cache-Control':'no-store','Access-Control-Allow-Origin':'*'}).json(data));
  }
  metadata('/.well-known/oauth-protected-resource/cloister-mcp',{
    resource,authorization_servers:[issuer],scopes_supported:['mcp'],bearer_methods_supported:['header']
  });
  metadata('/.well-known/oauth-authorization-server/cloister-mcp/oauth',{
    issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',
    authorization_response_iss_parameter_supported:true,token_endpoint_auth_methods_supported:['none'],response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
    scopes_supported:['mcp'],code_challenge_methods_supported:['S256'],client_id_metadata_document_supported:false
  });

  const routes = express.Router({strict:true,caseSensitive:true});
  app.use(path,routes);
  routes.use((req,res,next)=>{
    res.set({'Cache-Control':'no-store','Pragma':'no-cache','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
      'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
    if (req.method==='HEAD') return res.set('Allow','GET, POST').status(405).end();
    if (!['/authorize','/finish','/denied','/consent','/register','/token'].includes(req.path)) return jsonError(res,404,'invalid_request');
    if (req.originalUrl.includes('?') && req.path!=='/authorize') return jsonError(res,400,'invalid_request');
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
    // SDK 1.32 serializes TemporarilyUnavailableError as HTTP 400. Preserve its
    // OAuth body (used by the SDK client) and send the retryable HTTP status.
    const json=res.json.bind(res);
    res.json=body=>{
      if (body?.error===TemporarilyUnavailableError.errorCode) res.status(503);
      return json(body);
    };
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
    const previous=binding(req);
    if (previous) {
      for (const stage of ['consent','finish','confirm']) store.pending(stage,previous,previous,true);
    }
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
    if (!data || !redirects.valid(data.redirect)) return jsonError(res,400,'invalid_request');
    res.set('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' "+new URL(data.redirect).origin);
    res.type('html').send(consentPage(data));
  });
  routes.post('/consent',form,(req,res)=>{
    if (req.headers.origin!==origin || !req.is('application/x-www-form-urlencoded')) return jsonError(res,403,'access_denied');
    const session=binding(req);
    const data=session && store.pending('consent',session,session);
    if (!data || !redirects.valid(data.redirect) || data.csrf!==req.body?.csrf || !['allow','deny'].includes(req.body?.decision)) return jsonError(res,403,'access_denied');
    if (!store.pending('consent',session,session,true)) return jsonError(res,403,'access_denied');
    if (req.body.decision==='deny') return clientRedirect(res,data,{error:'access_denied'});

    const approved=freshBrowser(res);
    const {csrf,...flow}=data;
    store.put('finish',approved,approved,{...flow,loginAttempted:false},600);
    res.status(303).set('Location',finish).end();
  });
  function showMember(res,data) {
    res.set('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' "+new URL(data.redirect).origin);
    res.type('html').send(consentPage(data,true));
  }
  function finishError(res,error) {
    const status=error instanceof BoardStatus ? error.status : 503;
    return jsonError(res,status,status===503?'temporarily_unavailable':'access_denied');
  }
  routes.get('/denied',(req,res)=>{
    const browser=binding(req);
    const flow=browser && store.transaction(()=>{
      const pending=store.pending('finish',browser,browser);
      if (pending?.loginAttempted !== true || !redirects.valid(pending.redirect)) return null;
      return store.pending('finish',browser,browser,true);
    });
    if (!flow) return jsonError(res,400,'invalid_request');
    return clientRedirect(res,flow,{error:'access_denied'});
  });
  routes.get('/finish',async (req,res)=>{
    const browser=binding(req);
    const confirmed=browser && store.pending('confirm',browser,browser);
    const flow=confirmed || (browser && store.pending('finish',browser,browser));
    if (!flow || !redirects.valid(flow.redirect)) return jsonError(res,400,'invalid_request');
    const session=cookie(req,'cloister_board',boardSessionPattern);
    if (confirmed && (!session || confirmed.sessionHash!==hash(session))) {
      store.pending('confirm',browser,browser,true);
      return jsonError(res,403,'access_denied');
    }
    let actor;
    try { actor=await checkBoard(session); }
    catch (error) {
      if (error instanceof BoardStatus && error.status===401 && !confirmed && !flow.loginAttempted &&
          store.pending('finish',browser,browser,true)) {
        const returning=freshBrowser(res);
        store.put('finish',returning,returning,{...flow,loginAttempted:true},600);
        return res.status(303).set('Location',boardLogin).end();
      }
      return finishError(res,error);
    }
    if (confirmed) {
      if (actor.member!==confirmed.member) return jsonError(res,403,'access_denied');
      return showMember(res,confirmed);
    }
    if (!store.pending('finish',browser,browser,true)) return jsonError(res,400,'invalid_request');
    const next=freshBrowser(res);
    const data={...flow,csrf:opaque(),member:actor.member,display:actor.display,until:actor.until,sessionHash:hash(session)};
    store.put('confirm',next,next,data,Math.min(600,actor.until-now()));
    showMember(res,data);
  });
  routes.post('/finish',form,async (req,res)=>{
    if (req.headers.origin!==origin || !req.is('application/x-www-form-urlencoded')) return jsonError(res,403,'access_denied');
    const browser=binding(req);
    const data=browser && store.pending('confirm',browser,browser);
    if (!data || !redirects.valid(data.redirect) || data.csrf!==req.body?.csrf || !['allow','deny'].includes(req.body?.decision))
      return jsonError(res,403,'access_denied');
    if (!store.pending('confirm',browser,browser,true)) return jsonError(res,403,'access_denied');
    if (req.body.decision==='deny') return clientRedirect(res,data,{error:'access_denied'});
    const session=cookie(req,'cloister_board',boardSessionPattern);
    if (!session || hash(session)!==data.sessionHash) return jsonError(res,403,'access_denied');
    try {
      const credential=await revalidate(data.member,{session,until:data.until});
      const code=opaque();
      store.put('code',code,data.client,{redirect:data.redirect,challenge:data.challenge,resource,member:data.member,credential},
        Math.min(60,credential.until-now()));
      clientRedirect(res,data,{code});
    } catch(error) {finishError(res,error);}
  });
  // Prevent parser errors or upstream diagnostics from escaping to the host logger.
  routes.use((err,req,res,next)=>{
    if (!res.headersSent) jsonError(res,err.status===413?413:400,'invalid_request');
  });
  return {
    async resolveBearer(raw) {
      const entry=store.readAccess(raw);
      if (!entry) return null;
      let live;
      try {
        live=await revalidate(entry.principal,entry.credential);
      } catch (error) {
        if (boardDenied(error)) {
          store.revoke(entry.grantId);
          return null;
        }
        if (!store.readAccess(raw)) return null;
        throw error;
      }
      if (!store.readAccess(raw)) return null; // An in-flight check may overlap refresh or revocation.
      return {member:entry.principal,session:live.session};
    },
    close() { clearInterval(sweeper); if (!database) db.close(); }
  };
}
