// Separate processes exercise the production startup, operator and OAuth entry points.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {copyFile,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import express from 'express';
import {openOAuthStore,now} from './oauth-store.mjs';
import {legacyFingerprint,siteFingerprint} from './site-fingerprint.mjs';

const readJson=async path=>JSON.parse(await readFile(path,'utf8'));
const run=promisify(execFile);
const self=fileURLToPath(import.meta.url);
const mismatch=/Gitea MCP state belongs to another instance/;
const unbound=/Unbound Gitea MCP state cannot be adopted/;

async function probe(mode,dir,path) {
  if(mode==='start') {
    const {createApp}=await import('./server.mjs');
    const server=createApp({secretDir:dir}).listen(0,'127.0.0.1');
    await once(server,'listening');
    await new Promise(done=>server.close(done));
    return;
  }
  const {installOAuth}=await import('./oauth.mjs');
  const {db,oauthStorageKey}=await import('./store.mjs');
  const {instance}=await import('./instance.mjs');
  const database=path?new DatabaseSync(path):db;
  const service=installOAuth(express(),{database,secretDir:dir});
  try {
    const resource=instance().publicOrigin+'/gitea-mcp';
    if(mode==='verify') {
      const {access_token,refresh_token}=await readJson(join(dir,'test-grant.json'));
      const resolved=service.resolveBearer(access_token);
      assert.equal(resolved?.id,17);
      assert.equal(resolved.token.accessToken,'upstream-fixture');
      const key=oauthStorageKey(database,await readFile(join(dir,'oauth-key')));
      const store=openOAuthStore(database,key,resource);
      assert.equal(store.readRefresh(refresh_token,'fixture').upstream.access,'upstream-fixture');
      assert.equal(store.pending('login','state','browser')?.resource,resource);
      assert(db.prepare('SELECT 1 FROM delegate WHERE org=23 AND actor=17').get());
      assert(db.prepare('SELECT 1 FROM personal WHERE repo=31 AND owner=17').get());
    } else if(mode==='missing-delegate') {
      const {context}=await import('./gitea.mjs');
      const actor={login:'fixture-owner',id:17,is_admin:false};
      globalThis.fetch=async url=>Response.json(url.endsWith('/permissions')?{is_owner:true}:{id:23});
      await assert.rejects(context('test-only',actor).manager('fixture-org'),error=>error.status===403);
    } else if(mode==='new-grant') {
      const key=oauthStorageKey(database,await readFile(join(dir,'oauth-key')));
      const store=openOAuthStore(database,key,resource);
      const grant=store.transaction(()=>store.createGrant('fixture',17,{access:'upstream-fixture',until:now()+3600}));
      await writeFile(join(dir,'new-grant.json'),JSON.stringify(grant),{mode:0o600});
      assert.equal(service.resolveBearer(grant.access_token)?.id,17);
    } else if(mode==='copied-ciphertext') {
      const {access_token}=await readJson(join(dir,'new-grant.json'));
      assert.throws(()=>service.resolveBearer(access_token),/authenticate/i);
    }
  } finally {service.close();if (database!==db) database.close();db.close();}
}

async function acceptance(dir) {
  const original=await readJson(new URL('../../deploy/xjr-cloister/instance.json',import.meta.url));
  const alternate=await readJson(new URL('./test/second-instance.json',import.meta.url));
  assert.equal(siteFingerprint(original),legacyFingerprint);
  const resource=original.publicOrigin+'/gitea-mcp';
  const profiles={
    original, alternate,
    otherOrigin:{...original,publicOrigin:alternate.publicOrigin},
    otherForge:{...original,gitea:{...original.gitea,webUrl:alternate.gitea.webUrl}},
    catalog:{...original,publicOrigin:alternate.publicOrigin,gitea:{...original.gitea,botRepositories:[],repositories:[]}},
    otherPath:{...alternate,gitea:{...alternate.gitea,webUrl:alternate.gitea.webUrl+'/other'}}
  };
  for(const [name,profile] of Object.entries(profiles))
    await writeFile(join(dir,name+'.json'),JSON.stringify(profile));
  const key=randomBytes(32);
  await writeFile(join(dir,'oauth-key'),key,{mode:0o600});
  for(const name of ['oauth-client-id','oauth-client-secret']) await writeFile(join(dir,name),'fixture',{mode:0o600});

  const launch=(site,file,args)=>run(process.execPath,args,{timeout:10000,
    env:{...process.env,CLOISTER_INSTANCE_FILE:join(dir,site+'.json'),MCP_DB:file}});
  const cli=fileURLToPath(new URL('./operator.mjs',import.meta.url));
  const op=(site,file,actor=17)=>launch(site,file,[cli,'delegate','23',String(actor)]);
  // Check only the diagnostic category; never forward a child process's raw stderr.
  const denied=(task,reason)=>assert.rejects(task,error=>reason.test(error.stderr));
  const check=(site,file,mode='start',path)=>launch(site,file,[self,mode,dir,...(path?[path]:[])]);

  const old=join(dir,'policy.db');
  const db=new DatabaseSync(old);
  db.exec(`
    CREATE TABLE reservation(name TEXT PRIMARY KEY, actor INTEGER NOT NULL);
    CREATE TABLE delegate(org INTEGER, actor INTEGER, PRIMARY KEY(org,actor));
    CREATE TABLE personal(repo INTEGER PRIMARY KEY, owner INTEGER NOT NULL);
    CREATE TABLE team(id INTEGER PRIMARY KEY, org INTEGER NOT NULL);
    CREATE TABLE managed_repo(id INTEGER PRIMARY KEY, org INTEGER NOT NULL);
    INSERT INTO delegate VALUES(23,17);
    INSERT INTO personal VALUES(31,17);
  `);
  const legacy=openOAuthStore(db,key,resource);
  legacy.put('login','state','browser',{resource},600);
  const oldGrant=legacy.transaction(()=>legacy.createGrant('fixture',17,{access:'upstream-fixture',until:now()+3600}));
  await writeFile(join(dir,'test-grant.json'),JSON.stringify(oldGrant),{mode:0o600});
  db.close();
  const conflicting=join(dir,'foreign-resource.db');
  await copyFile(old,conflicting);
  const foreign=new DatabaseSync(conflicting);
  foreign.prepare('UPDATE oauth_grants SET resource=?').run(alternate.publicOrigin+'/gitea-mcp');
  foreign.close();
  await denied(check('original',conflicting),unbound);
  const unchanged=new DatabaseSync(conflicting);
  assert(!unchanged.prepare("SELECT 1 FROM sqlite_schema WHERE name='gitea_mcp_instance'").get());
  unchanged.close();
  await denied(op('otherOrigin',old),unbound);
  await denied(op('otherForge',old),unbound);
  await denied(check('catalog',old),unbound);
  await check('original',old,'verify');
  await check('original',old,'start');
  await check('original',old,'verify');
  console.log('PASS verified original profile adopts historical ACLs, encrypted access, refresh and pending login with original key');

  for(const site of ['otherOrigin','otherForge','catalog']) {
    await denied(op(site,old,99),mismatch);
    await denied(check(site,old),mismatch);
    await denied(check(site,':memory:','injected',old),mismatch);
  }
  await check('catalog',join(dir,'catalog.db'),'missing-delegate');
  const observed=new DatabaseSync(old);
  assert.equal(observed.prepare('SELECT count(*) AS n FROM delegate').get().n,1);
  observed.close();
  console.log('PASS changed public origin or forge blocked at startup, operator and injected OAuth database, including catalog mode');

  const a=join(dir,'a.db'), b=join(dir,'b.db');
  await check('alternate',a,'new-grant');
  await denied(check('otherPath',a),mismatch);
  await check('otherPath',b);
  const other=new DatabaseSync(b);
  other.prepare('ATTACH DATABASE ? AS original').run(a);
  other.exec('INSERT INTO oauth_grants SELECT * FROM original.oauth_grants');
  other.close();
  await check('otherPath',b,'copied-ciphertext');
  console.log('PASS new databases bind on first use; shared raw key and MCP origin cannot decrypt a grant from another forge path');

  const race=join(dir,'race.db');
  const attempts=await Promise.allSettled([op('original',race,1),op('alternate',race,2)]);
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  const loser=attempts.find(r=>r.status==='rejected');
  assert(mismatch.test(loser.reason.stderr));
  const winner=new DatabaseSync(race);
  assert.deepEqual(winner.prepare('SELECT actor FROM delegate').all().map(r=>r.actor),[attempts[0].status==='fulfilled'?1:2]);
  assert.equal(winner.prepare('SELECT fingerprint FROM gitea_mcp_instance').get().fingerprint,
    siteFingerprint(attempts[0].status==='fulfilled'?original:alternate));
  winner.close();
  console.log('PASS concurrent first-use operators bind exactly one site and insert only its grant');
}

if(process.argv[2]) {
  try {await probe(process.argv[2],process.argv[3],process.argv[4]);}
  catch(error) {
    console.error(mismatch.test(error.message)||unbound.test(error.message)?error.message:'State acceptance probe failed');
    process.exitCode=1;
  }
} else {
  const dir=await mkdtemp(join(tmpdir(),'gitea-state-'));
  try {await acceptance(dir);} finally {await rm(dir,{recursive:true,force:true});}
}
