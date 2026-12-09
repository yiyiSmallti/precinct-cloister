// Exercise the packaged OAuth implementation with real HTTP and a shared SQLite file.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.mjs';
import { hash, now, opaque, openOAuthStore } from '../../gitea-mcp/oauth-store.mjs';

const callback='http://127.0.0.1:41357/oauth/callback';
const oauth='/cloister-mcp/oauth';
const boardSession='wbs_'+opaque();
const clientId='legacy-'+opaque();
const browser=opaque();
const code=opaque();
const verifier=opaque();

function seedLegacy(database,key,resource,member) {
  const db=new DatabaseSync(database);
  try {
    const store=openOAuthStore(db,key,resource,{boardSessions:true});
    store.addClient({client_id:clientId,client_name:'Historical xjr Agent',redirect_uris:[callback],
      token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code'],scope:'mcp'});
    const credential={session:boardSession,until:now()+600};
    store.put('consent',hash(browser),hash(browser),{client:clientId,name:'Historical xjr Agent',resource,
      redirect:callback,csrf:opaque(),challenge:hash(verifier)},300);
    store.put('code',code,clientId,{member,resource,credential,redirect:callback,challenge:hash(verifier)},300);
    return store.createGrant(clientId,member,credential);
  } finally {
    db.close();
  }
}

async function launch(profile,directory,dbPath,projectUrl) {
  const args=['--serve',directory,dbPath,...(projectUrl ? [projectUrl] : [])];
  const child=fork(fileURLToPath(import.meta.url),args,{
    env:{...process.env,CLOISTER_INSTANCE_FILE:profile},stdio:['ignore','ignore','ignore','ipc']
  });
  const exited=once(child,'exit');
  const close=async ()=>{
    if (child.connected) child.disconnect();
    await exited;
  };
  try {
    const [message]=await once(child,'message',{signal:AbortSignal.timeout(5000)});
    if (message.error) {
      await exited;
      return message;
    }
    return {base:'http://127.0.0.1:'+message.port,close};
  } catch (error) {
    child.kill();
    await close();
    throw error;
  }
}

async function serve(directory,dbPath,projectUrl) {
  try {
    const listener=createApp({secretDir:directory,dbPath,projectUrl}).listen(0,'127.0.0.1');
    await once(listener,'listening');
    process.once('disconnect',()=>{
      listener.close();
      listener.closeAllConnections();
    });
    process.send({port:listener.address().port});
  } catch (error) {
    process.send({error:error.message},()=>process.disconnect());
  }
}

function authorize(base,resource) {
  const query=new URLSearchParams({client_id:clientId,redirect_uri:callback,resource,response_type:'code',
    code_challenge:hash(verifier),code_challenge_method:'S256'});
  return fetch(base+oauth+'/authorize?'+query,{redirect:'manual'});
}

function consentPage(base) {
  return fetch(base+oauth+'/consent',{headers:{cookie:'cloister_mcp_oauth='+browser}});
}

function token(base,fields,resource) {
  return fetch(base+oauth+'/token',{method:'POST',body:new URLSearchParams({client_id:clientId,resource,...fields})});
}

function initialize(base,bearer) {
  return fetch(base+'/cloister-mcp',{method:'POST',headers:{authorization:'Bearer '+bearer,
    accept:'application/json, text/event-stream','content-type':'application/json'},body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'Isolation QA',version:'1'}}
  })});
}

async function status(response,expected) {
  assert.equal(response.status,expected);
  await response.body?.cancel();
}

async function run() {
  const directory=await mkdtemp(join(tmpdir(),'cloister-oauth-instance-'));
  const key=randomBytes(32);
  const legacyProfile=new URL('../../../deploy/xjr-cloister/instance.json',import.meta.url);
  const xjr=JSON.parse(await readFile(legacyProfile,'utf8'));
  const resource=xjr.publicOrigin+'/cloister-mcp';
  const changes=[
    {...xjr,publicOrigin:'https://other-cloister.invalid:18443'},
    {...xjr,gitea:{...xjr.gitea,webUrl:'https://other-forge.invalid/scm'}}
  ];
  const member=xjr.gitea.humans[0].member;
  let boardRequests=0;
  const board=createServer((req,res)=>{
    boardRequests++;
    if (req.headers.cookie!=='cloister_board='+boardSession) return res.writeHead(401).end();
    if (req.url==='/v1/project/web/me') {
      return res.setHeader('content-type','application/json').end(JSON.stringify({
        user_id:member,display_name:member,session_expires_at:new Date(Date.now()+600000).toISOString()
      }));
    }
    if (req.url==='/v1/projects') return res.setHeader('content-type','application/json').end('{"projects":[]}');
    res.writeHead(404).end();
  }).listen(0,'127.0.0.1');
  const closeApps=[];
  try {
    await once(board,'listening');
    const projectUrl='http://127.0.0.1:'+board.address().port;
    const profiles=changes.map((_,index)=>join(directory,'site-'+index+'.json'));
    await Promise.all(changes.map((config,index)=>writeFile(profiles[index],JSON.stringify(config),{mode:0o600})));
    await writeFile(join(directory,'oauth-key'),key,{mode:0o600});
    const dbPath=join(directory,'legacy.db');
    const grant=seedLegacy(dbPath,key,resource,member);

    for (const profile of profiles) {
      const rejected=await launch(profile,directory,dbPath,projectUrl);
      assert.match(rejected.error,/Unbound Cloister OAuth database has no verified origin/);
    }
    assert.equal(boardRequests,0);

    let home=await launch(fileURLToPath(legacyProfile),directory,dbPath,projectUrl);
    assert.ok(home.base,home.error);
    closeApps.push(home.close);
    await status(await initialize(home.base,grant.access_token),200);
    await status(await consentPage(home.base),200);
    await home.close();

    const beforeCrossSite=boardRequests;
    for (const profile of profiles) {
      const rejected=await launch(profile,directory,dbPath,projectUrl);
      assert.match(rejected.error,/Cloister OAuth database belongs to another instance/);
    }
    assert.equal(boardRequests,beforeCrossSite);

    const isolated=await launch(profiles[1],directory,join(directory,'isolated.db'),projectUrl);
    assert.ok(isolated.base,isolated.error);
    closeApps.push(isolated.close);
    await status(await authorize(isolated.base,resource),400);
    await status(await consentPage(isolated.base),400);
    await status(await initialize(isolated.base,grant.access_token),401);
    await status(await token(isolated.base,{grant_type:'refresh_token',refresh_token:grant.refresh_token},resource),400);
    await status(await token(isolated.base,{grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:callback},resource),400);
    assert.equal(boardRequests,beforeCrossSite);

    const rerouted=join(directory,'xjr-new-upstreams.json');
    await writeFile(rerouted,JSON.stringify({...xjr,projectUrl,gitea:{...xjr.gitea,apiUrl:'http://127.0.0.1:13001/scm'}}),{mode:0o600});
    home=await launch(rerouted,directory,dbPath);
    assert.ok(home.base,home.error);
    closeApps.push(home.close);
    await status(await authorize(home.base,resource),303);
    await status(await consentPage(home.base),200);
    await status(await initialize(home.base,grant.access_token),200);
    const refreshed=await token(home.base,{grant_type:'refresh_token',refresh_token:grant.refresh_token},resource);
    assert.equal(refreshed.status,200);
    await status(await initialize(home.base,(await refreshed.json()).access_token),200);
    await status(await initialize(home.base,grant.access_token),401);
    const exchanged=await token(home.base,{grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:callback},resource);
    assert.equal(exchanged.status,200);
    await status(await initialize(home.base,(await exchanged.json()).access_token),200);

    const foreignPath=join(directory,'foreign.db');
    seedLegacy(foreignPath,key,changes[0].publicOrigin+'/cloister-mcp',member);
    const foreign=await launch(fileURLToPath(legacyProfile),directory,foreignPath,projectUrl);
    assert.match(foreign.error,/Unbound Cloister OAuth database contains another resource/);
    console.log('PASS historical xjr OAuth state survives restart and internal rerouting; changed public or Forge web origins cannot reuse credentials');
  } finally {
    await Promise.all(closeApps.map(close=>close()));
    board.closeAllConnections();
    await new Promise(done=>board.close(done));
    await rm(directory,{recursive:true,force:true});
  }
}

if (process.argv[2]==='--serve') await serve(...process.argv.slice(3));
else await run();
