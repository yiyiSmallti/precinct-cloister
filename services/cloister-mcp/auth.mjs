import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { InvalidClientMetadataError, InvalidGrantError, TemporarilyUnavailableError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { DatabaseSync } from 'node:sqlite';
import { sendConsentPage } from './consent-page.mjs';
import { boardAuthorization, boardSessionPattern, BoardStatus } from './auth-board.mjs';
import { instance } from '../gitea-mcp/instance.mjs';
import { legacyFingerprint, siteFingerprint } from '../gitea-mcp/site-fingerprint.mjs';
import { hash, now, opaque, openOAuthStore } from '../gitea-mcp/oauth-store.mjs';

const path = '/cloister-mcp/oauth';
const finish = path+'/finish';
const boardLogin='/v1/project/web/login?return='+encodeURIComponent(finish);
const enrollmentLifetime = 24*60*60;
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
      !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\/[A-Za-z0-9._~/-]*$/.test(value)) return false;
  try {
    const uri = new URL(value);
    return !uri.pathname.includes('//') && !value.split('/').some(p=>p==='.' || p==='..');
  } catch { return false; }
}
// These files are controlled by the operator. Remote HTTPS and app callbacks
// are registered as complete URIs; only a loopback listener can vary its port.
function canonicalCallback(value) {
  if (typeof value!=='string' || value.length>2048 || /[#\\\s*\p{Cc}]/u.test(value)) return null;
  try {
    const uri=new URL(value);
    if (uri.href!==value || uri.username || uri.password ||
        ['code','state','iss','error'].some(k=>uri.searchParams.has(k))) return null;
    return uri;
  } catch { return null; }
}
function nativeCallback(value) {
  const uri=canonicalCallback(value);
  if (!uri || uri.origin!=='null' || !/^[a-z][a-z0-9+.-]*:\/(?!\/{2})/.test(value)) return false;
  // Opaque browser URLs and file handlers are not application callbacks.
  if (['about:','blob:','data:','file:','filesystem:','intent:','javascript:','vbscript:','view-source:'].includes(uri.protocol))
    return false;
  return !uri.port && !value.split(/[/?]/).some(part=>part==='.' || part==='..');
}
function pinnedCallbacks(dir, file, valid) {
  let entries;
  try { entries=JSON.parse(readFileSync(join(dir,file),'utf8')); }
  catch (err) {
    if (err.code==='ENOENT') return new Set();
    throw Error('Invalid OAuth redirect configuration: '+file);
  }
  if (!Array.isArray(entries) || !entries.every(valid)) throw Error('Invalid OAuth redirect configuration: '+file);
  return new Set(entries);
}
function loadRedirectPolicy(secretDir) {
  const https=new Set([
    'https://antigravity.google/oauth-callback',
    'https://antigravity.google.com/oauth/callback',
    ...pinnedCallbacks(secretDir,'oauth-https-redirects.json',value=>canonicalCallback(value)?.protocol==='https:')
  ]);
  const native=pinnedCallbacks(secretDir,'oauth-native-redirects.json',nativeCallback);
  const pinned=value=>https.has(value) || native.has(value);
  return {
    valid:value=>pinned(value) || loopbackRedirect(value),
    matches:(requested,registered)=>pinned(requested) || pinned(registered) ? requested===registered :
      loopbackRedirect(requested) && loopbackRedirect(registered) && redirectUriMatches(requested,registered)
  };
}
// RFC 7591 section 3.2.2 distinguishes a rejected callback from other
// registration metadata. Desktop clients use this code to retry on loopback.
class InvalidRedirectUriError extends InvalidClientMetadataError {
  static errorCode = 'invalid_redirect_uri';
}
function redirectMetadataError(uris,policy) {
  if (!Array.isArray(uris) || !uris.length || uris.length>8)
    return new InvalidClientMetadataError('redirect_uris must be an array containing 1 to 8 callback URIs');
  if (!uris.every(policy.valid))
    return new InvalidRedirectUriError('redirect_uris must use an HTTP or HTTPS loopback callback or an exact callback URI approved by the operator');
  return null;
}
function clientRedirect(res,flow,fields,issuer) {
  const query=new URLSearchParams(fields);
  if (flow.state) query.set('state',flow.state);
  query.set('iss',issuer);
  const separator=flow.redirect.includes('?')?'&':'?';
  res.clearCookie(cookieName,cookieOptions);
  res.status(303).set('Location',flow.redirect+separator+query.toString()).end();
}
function clientMetadata(input, redirects) {
  const redirectError=redirectMetadataError(input.redirect_uris,redirects);
  if (redirectError) throw redirectError;
  const name = input.client_name ?? 'Local MCP client';
  if (typeof name!=='string' || !name.trim() || name.length>100 || /[\p{Cc}\p{Cf}]/u.test(name))
    throw new InvalidClientMetadataError('client_name must contain 1 to 100 displayable characters');
  if (input.token_endpoint_auth_method!=='none') throw new InvalidClientMetadataError('token_endpoint_auth_method must be none');
  if (input.scope && input.scope!=='mcp') throw new InvalidClientMetadataError('scope must be mcp');
  if (input.grant_types?.some(t=>!['authorization_code','refresh_token'].includes(t)))
    throw new InvalidClientMetadataError('grant_types may contain only authorization_code and refresh_token');
  if (input.response_types?.some(t=>t!=='code')) throw new InvalidClientMetadataError('response_types may contain only code');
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
function freshBrowser(res,ttl=600) {
  const raw = opaque();
  res.cookie(cookieName,raw,{...cookieOptions,maxAge:ttl*1000});
  return hash(raw);
}
// This AS serves exactly one resource. Older clients can omit the RFC 8707 parameter;
// an explicit value must match literally at authorization, code exchange and refresh.
function validTarget(params, resource) {
  return params.audience===undefined && (params.resource===undefined || params.resource===resource);
}
function safeState(state) {
  return state===undefined || (typeof state==='string' && state.length<=1024 && /^[\x21-\x7e]+$/.test(state));
}
function jsonError(res, status, error) { return res.status(status).json({error}); }

function openCloisterOAuthStore(db,key,config,resource) {
  const identity=siteFingerprint(config);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS cloister_oauth_instance (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), identity TEXT NOT NULL
    )`);
    const owner=db.prepare('SELECT identity FROM cloister_oauth_instance WHERE singleton=1').get();
    if (owner && owner.identity!==identity) throw Error('Cloister OAuth database belongs to another instance');
    if (!owner) {
      // Older client and browser records lack a Forge scope. Only the historical
      // xjr deployment may adopt an existing store, and resource rows must agree.
      const tables=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row=>row.name));
      for (const table of ['oauth_clients','oauth_pending','oauth_grants','oauth_used_refresh']) {
        if (!tables.has(table) || !db.prepare('SELECT 1 FROM '+table+' LIMIT 1').get()) continue;
        if (identity!==legacyFingerprint) throw Error('Unbound Cloister OAuth database has no verified origin for this instance');
        if ((table==='oauth_grants' || table==='oauth_used_refresh') &&
            db.prepare('SELECT 1 FROM '+table+' WHERE resource IS NOT ? LIMIT 1').get(resource)) {
          throw Error('Unbound Cloister OAuth database contains another resource');
        }
      }
      db.prepare('INSERT INTO cloister_oauth_instance VALUES (1,?)').run(identity);
    }
    const store=openOAuthStore(db,key,resource,{boardSessions:true,invalidGrant:invalid});
    db.exec('COMMIT');
    return store;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function installAuth(app, {
  database, dbPath='/state/policy.db', secretDir='/secret',
  projectUrl=instance().projectUrl, fetchImpl=fetch
}={}) {
  const config=instance();
  const origin=config.publicOrigin;
  const resource=origin+'/cloister-mcp';
  const issuer=origin+path;
  const {checkBoard,attestEnrollment}=boardAuthorization(projectUrl,fetchImpl);
  const redirects=loadRedirectPolicy(secretDir);
  const key=readFileSync(join(secretDir,'oauth-key'));
  if (key.length!==32) throw Error('Expected 32 raw bytes for the Cloister MCP key');
  process.umask(0o077);
  const db=database ?? new DatabaseSync(dbPath);
  let store;
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON');
    store=openCloisterOAuthStore(db,key,config,resource);
    store.sweep();
  } catch (error) {
    if (!database) db.close();
    throw error;
  }
  const sweeper=setInterval(()=>store.sweep(),60000);
  sweeper.unref();

  function browserFlow(stage, binding, consume = false) {
    const flow=store.pending(stage,binding,binding);
    if (flow?.resource!==resource) return null;
    return consume ? store.pending(stage,binding,binding,true) : flow;
  }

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
  const protectedResourceMetadata = {
    resource,authorization_servers:[issuer],scopes_supported:['mcp'],bearer_methods_supported:['header']
  };
  const authorizationServerMetadata = {
    issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',
    authorization_response_iss_parameter_supported:true,token_endpoint_auth_methods_supported:['none'],response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
    scopes_supported:['mcp'],code_challenge_methods_supported:['S256'],client_id_metadata_document_supported:false
  };
  metadata('/.well-known/oauth-protected-resource/cloister-mcp', protectedResourceMetadata);
  metadata('/cloister-mcp/.well-known/oauth-protected-resource', protectedResourceMetadata);
  metadata('/.well-known/oauth-authorization-server/cloister-mcp/oauth', authorizationServerMetadata);
  metadata('/cloister-mcp/oauth/.well-known/oauth-authorization-server', authorizationServerMetadata);
  metadata('/.well-known/openid-configuration/cloister-mcp/oauth', authorizationServerMetadata);
  metadata('/cloister-mcp/oauth/.well-known/openid-configuration', authorizationServerMetadata);

  const routes = express.Router({strict:true,caseSensitive:true});
  app.use(path,routes);
  routes.use((req,res,next)=>{
    res.set({'Cache-Control':'no-store','Pragma':'no-cache','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
      'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
    if (req.method==='HEAD') return res.set('Allow','GET, POST').status(405).end();
    if (!['/authorize','/finish','/denied','/consent','/register','/token','/grants','/revoke-grant'].includes(req.path)) return jsonError(res,404,'invalid_request');
    if (req.originalUrl.includes('?') && req.path!=='/authorize') {
      if (req.method!=='GET' || !['/finish','/denied'].includes(req.path)) return jsonError(res,400,'invalid_request');
      if (!/^\?enrollment=[A-Za-z0-9_-]{43}$/.test(req.originalUrl.slice(req.originalUrl.indexOf('?'))) ||
          req.get('X-Cloister-Enrollment')!==undefined) return restart(res);
    }
    next();
  });
  const form = express.urlencoded({extended:false,limit:'8kb',parameterLimit:16});
  routes.post('/register',express.json({limit:'8kb'}),(req,res,next)=>{
    const error=req.is('application/json') ? redirectMetadataError(req.body?.redirect_uris,redirects) :
      new InvalidClientMetadataError('Client registration requires an application/json request body');
    if (error) return res.status(400).json(error.toResponseObject());
    req.body.token_endpoint_auth_method ??= 'none';
    next();
  });
  routes.use('/register',clientRegistrationHandler({clientsStore}));
  routes.post('/token',form,(req,res,next)=>{
    if (!req.is('application/x-www-form-urlencoded') || !req.body ||
        Object.values(req.body).some(v=>typeof v!=='string') || req.headers.authorization || req.body.client_secret!==undefined)
      return jsonError(res,400,'invalid_request');
    if (req.body.scope!==undefined && req.body.scope!=='mcp') return jsonError(res,400,'invalid_scope');
    if (!validTarget(req.body,resource)) return jsonError(res,400,'invalid_target');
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
    if (!validTarget(q,resource)) return jsonError(res,400,'invalid_target');
    if (q.scope!==undefined && q.scope!=='mcp') return jsonError(res,400,'invalid_scope');
    const client=store.client(q.client_id);
    if (!client || !redirects.valid(q.redirect_uri) || !client.redirect_uris.some(r=>redirects.matches(q.redirect_uri,r)))
      return jsonError(res,400,'invalid_request');
    const previous=binding(req);
    if (previous) {
      for (const stage of ['consent','finish','confirm']) browserFlow(stage,previous,true);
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
    const data=session && browserFlow('consent',session);
    if (!data || !redirects.valid(data.redirect)) return jsonError(res,400,'invalid_request');
    return sendConsentPage(res,data,{resource,action:path+'/consent'});
  });
  routes.post('/consent',form,(req,res)=>{
    if (req.headers.origin!==origin || !req.is('application/x-www-form-urlencoded')) return jsonError(res,403,'access_denied');
    const session=binding(req);
    const data=session && browserFlow('consent',session);
    if (!data || !redirects.valid(data.redirect) || data.csrf!==req.body?.csrf || !['allow','deny'].includes(req.body?.decision)) return jsonError(res,403,'access_denied');
    if (!browserFlow('consent',session,true)) return jsonError(res,403,'access_denied');
    if (req.body.decision==='deny') return clientRedirect(res,data,{error:'access_denied'},issuer);

    const approved=freshBrowser(res);
    const {csrf,...flow}=data;
    store.put('finish',approved,approved,{...flow,loginAttempted:false},600);
    res.status(303).set('Location',finish).end();
  });
  function showMember(res,data) {
    return sendConsentPage(res,data,{resource,action:finish,confirmedMember:true});
  }
  function finishError(res,error) {
    const status=error instanceof BoardStatus ? error.status : 503;
    return jsonError(res,status,status===503?'temporarily_unavailable':'access_denied');
  }
  function restart(res,status=400) {
    const message='本次授权已失效或与当前登录不匹配，请从原 Agent 重新发起授权。';
    if (res.req.accepts(['json','html'])==='html') return res.status(status).type('html').send(
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>重新发起授权</title><main><p>'+message+'</p></main></html>');
    return res.status(status).json({error:'invalid_request',error_description:message});
  }
  function issueCode(data,credential) {
    const code=opaque();
    store.put('code',code,data.client,{redirect:data.redirect,challenge:data.challenge,resource,member:data.member,credential},
      Math.min(60,credential.until-now()));
    return code;
  }
  routes.get('/denied',(req,res)=>{
    const browser=binding(req);
    const enrollment=req.query.enrollment;
    const flow=browser && store.transaction(()=>{
      const pending=browserFlow('finish',browser);
      if (pending?.loginAttempted!==true || !redirects.valid(pending.redirect) ||
          (enrollment!==undefined && pending.attempt!==enrollment)) return null;
      return browserFlow('finish',browser,true);
    });
    if (!flow) return enrollment===undefined ? jsonError(res,400,'invalid_request') : restart(res);
    return clientRedirect(res,flow,{error:'access_denied'},issuer);
  });
  routes.get('/finish',async (req,res)=>{
    const browser=binding(req);
    const lookup=req.get('X-Cloister-Enrollment');
    const enrollment=req.query.enrollment;
    const pending=browser && browserFlow('finish',browser);
    if (lookup!==undefined) {
      if (!randomPattern.test(lookup) || pending?.attempt!==lookup || !redirects.valid(pending.redirect)) return restart(res);
      if (!pending.enrollmentOpened) {
        const opened=store.transaction(()=>{
          const live=browserFlow('finish',browser,true);
          if (!live) return false;
          store.put('finish',browser,browser,{...live,enrollmentOpened:true},live.deadline-now());
          return true;
        });
        if (!opened) return restart(res);
      }
      // Older pending records contain a self-reported enrollmentMember. Only restore Project-attested consent.
      return res.json({clientId:pending.client,clientName:pending.name,redirectUri:pending.redirect,csrf:pending.csrf,
        preapprovedMember:pending.attestedMember ?? null});
    }

    const confirmed=browser && browserFlow('confirm',browser);
    const flow=confirmed || pending;
    if (!flow || !redirects.valid(flow.redirect) || (enrollment!==undefined && flow.attempt!==enrollment)) return restart(res);
    const session=cookie(req,'cloister_board',boardSessionPattern);
    if (confirmed && (!session || confirmed.sessionHash!==hash(session))) {
      browserFlow('confirm',browser,true);
      return restart(res,403);
    }
    let actor;
    try { actor=await checkBoard(session); }
    catch (error) {
      if (error instanceof BoardStatus && error.status===401 && !confirmed && !flow.loginAttempted &&
          browserFlow('finish',browser,true)) {
        const attempt=opaque();
        const returning=freshBrowser(res,enrollmentLifetime);
        store.put('finish',returning,returning,{...flow,loginAttempted:true,attempt,csrf:opaque(),
          deadline:now()+enrollmentLifetime},enrollmentLifetime);
        return res.status(303).set('Location',boardLogin+'&mcp_attempt='+attempt).end();
      }
      if (enrollment!==undefined && boardDenied(error)) return restart(res,error.status);
      return finishError(res,error);
    }
    if ((enrollment!==undefined || flow.enrollmentOpened || flow.attestedMember!==undefined) &&
        actor.enrollmentAttempt!==flow.attempt) return restart(res,403);
    if (confirmed) {
      if (actor.member!==confirmed.member || !browserFlow('confirm',browser)) return restart(res,403);
      return showMember(res,confirmed);
    }
    // Re-read under the write lock after Project I/O. Another tab may have
    // approved enrollment, replaced this flow, or already taken the code.
    const result=store.transaction(()=>{
      const live=browserFlow('finish',browser);
      if (!live || actor.until<=now() || (live.attestedMember!==undefined && live.attestedMember!==actor.member) ||
          ((live.enrollmentOpened || live.attestedMember!==undefined) && actor.enrollmentAttempt!==live.attempt)) return null;
      if (!browserFlow('finish',browser,true)) return null;
      if (enrollment!==undefined && live.attempt===enrollment && live.attestedMember===actor.member) {
        return {code:issueCode({...live,member:actor.member},{session,until:actor.until})};
      }
      const next=freshBrowser(res);
      const data={...live,csrf:opaque(),member:actor.member,display:actor.display,until:actor.until,sessionHash:hash(session)};
      store.put('confirm',next,next,data,Math.min(600,actor.until-now()));
      return {data};
    });
    if (!result) return restart(res);
    if (result.code) return clientRedirect(res,flow,{code:result.code},issuer);
    showMember(res,result.data);
  });
  routes.post('/finish',form,async (req,res)=>{
    if (req.headers.origin!==origin || !req.is('application/x-www-form-urlencoded')) return jsonError(res,403,'access_denied');
    const browser=binding(req);
    if (req.body?.decision==='approve_enrollment') {
      const {enrollment_attempt:attempt,csrf,member,applicant_proof:proof}=req.body;
      if (typeof attempt!=='string' || !randomPattern.test(attempt) || typeof member!=='string' ||
          !member.trim() || member.length>128 || member!==member.trim() || /[\p{Cc}]/u.test(member) ||
          typeof proof!=='string' || !/^[a-f0-9]{64}$/.test(proof)) return jsonError(res,400,'invalid_request');
      if (!browser) return restart(res,403);
      function preapprovalStatus(flow) {
        if (!flow || flow.deadline<=now()) return 410;
        if (flow.attempt!==attempt || flow.csrf!==csrf || !redirects.valid(flow.redirect) ||
            (flow.attestedMember!==undefined && flow.attestedMember!==member)) return 403;
        return 204;
      }
      const status=preapprovalStatus(browserFlow('finish',browser));
      if (status!==204) return restart(res,status);
      try {
        await attestEnrollment(attempt,member,proof);
      } catch (error) {
        if (error instanceof BoardStatus && error.status===410) return restart(res,410);
        return finishError(res,error);
      }
      // Project's answer is only valid for the original live flow, including on a retry.
      const saved=store.transaction(()=>{
        const flow=browserFlow('finish',browser);
        const current=preapprovalStatus(flow);
        if (current!==204 || flow.attestedMember===member) return current;
        if (!browserFlow('finish',browser,true)) return 410;
        store.put('finish',browser,browser,{...flow,attestedMember:member},flow.deadline-now());
        return 204;
      });
      return saved===204 ? res.status(204).end() : restart(res,saved);
    }
    const data=browser && browserFlow('confirm',browser);
    if (!data) return restart(res,403);
    if (!redirects.valid(data.redirect) || data.csrf!==req.body?.csrf || !['allow','deny'].includes(req.body?.decision))
      return jsonError(res,403,'access_denied');
    if (!browserFlow('confirm',browser,true)) return jsonError(res,403,'access_denied');
    if (req.body.decision==='deny') return clientRedirect(res,data,{error:'access_denied'},issuer);
    const session=cookie(req,'cloister_board',boardSessionPattern);
    if (!session || hash(session)!==data.sessionHash) return jsonError(res,403,'access_denied');
    try {
      const credential=await revalidate(data.member,{session,until:data.until});
      clientRedirect(res,data,{code:issueCode(data,credential)},issuer);
    } catch(error) {finishError(res,error);}
  });
  routes.use(['/grants', '/revoke-grant'], (req, res, next) => {
    const view = req.headers['x-cloister-view'];
    if (view === undefined) return next();
    const session = cookie(req, 'cloister_board', boardSessionPattern);
    if (!session || view !== createHash('sha256').update('cloister-view:' + session).digest('hex'))
      return jsonError(res, 412, 'board_session_changed');
    next();
  });
  routes.get('/grants', async (req, res) => {
    const session = cookie(req, 'cloister_board', boardSessionPattern);
    if (!session) return jsonError(res, 401, 'unauthorized');
    try {
      const { member } = await checkBoard(session);
      const candidates = store.listBoardGrantSessions(member);
      if (!candidates.length) return res.json({ grants: [] });
      const hashes = [...new Set(candidates.map(grant => grant.sessionHash))];
      const valid = new Set();
      const signal = AbortSignal.timeout(10000);
      const url = new URL('/internal/v1/project/web/sessions/validate', projectUrl);
      for (let offset = 0; offset < hashes.length; offset += 1000) {
        const batch = hashes.slice(offset, offset + 1000);
        const response = await fetchImpl(url.href, {
          method: 'POST', redirect: 'error', signal,
          headers: { Cookie: 'cloister_board=' + session, 'Content-Type': 'application/json', 'X-Cloister-Web': '1' },
          body: JSON.stringify({ session_hashes: batch })
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new BoardStatus([401, 403].includes(response.status) ? response.status : 503);
        }
        const result = (await response.json())?.valid_session_hashes;
        const requested = new Set(batch);
        if (!Array.isArray(result) || !result.every(hash => requested.has(hash))) throw new BoardStatus(503);
        for (const hash of result) valid.add(hash);
      }
      const ids = new Set(candidates.filter(grant => valid.has(grant.sessionHash)).map(grant => grant.id));
      // Explicit revocation or expiry may have removed a grant during the Project check.
      return res.json({ grants: store.listGrants(member).filter(grant => ids.has(grant.id)) });
    } catch (error) {
      return boardDenied(error) ? jsonError(res, 401, 'unauthorized') : jsonError(res, 503, 'unavailable');
    }
  });
  routes.post('/revoke-grant', express.json({ limit: '4kb' }), async (req, res) => {
    if (req.headers['x-cloister-web'] !== '1') return jsonError(res, 403, 'forbidden');
    const session = cookie(req, 'cloister_board', boardSessionPattern);
    if (!session) return jsonError(res, 401, 'unauthorized');
    let actor;
    try { actor = await checkBoard(session); }
    catch (error) { return res.status(boardDenied(error) ? 401 : 503).json({ error: boardDenied(error) ? 'unauthorized' : 'unavailable' }); }
    const grantId = typeof req.body?.grant_id === 'string' ? req.body.grant_id : '';
    if (!grantId) return jsonError(res, 400, 'invalid_request');
    if (!store.revokeForUid(grantId, actor.member)) return jsonError(res, 404, 'not_found');
    res.status(204).end();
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
