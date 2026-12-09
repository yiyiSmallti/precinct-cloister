// Run each site in a separate process, as instance() is immutable for the process lifetime.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

const service = 'Precinct Gitea MCP PAT';
async function probe(legacy) {
  const {instance} = await import('./instance.mjs');
  const {publicOrigin,gitea} = instance();
  const {profileLogin,keychainService} = await import('./keychain-profile.mjs');
  delete process.env.GITEA_MCP_LOGIN;
  if (gitea.keychainLogin) assert.equal(profileLogin(),gitea.keychainLogin);
  else assert.throws(()=>profileLogin(),/Specify the Gitea Keychain login/);
  process.env.GITEA_MCP_LOGIN='environment-user';
  assert.equal(profileLogin(),'environment-user');
  assert.equal(profileLogin('explicit-user'),'explicit-user');

  const suffix=legacy?'':' ['+publicOrigin+' '+gitea.webUrl+']';
  assert.equal(keychainService('Precinct Gitea account'),'Precinct Gitea account'+suffix);
  // This keychain contains just one item, under the historical service name.
  const lookups=[];
  childProcess.execFileSync=(binary,args)=>{
    assert.equal(binary,'/usr/bin/security');
    const queried=args[4];
    assert.deepEqual(args,['find-generic-password','-a','same-login','-s',queried,'-w']);
    lookups.push(queried);
    if (queried===service) return 'test-only';
    throw Error('Keychain item not found');
  };
  syncBuiltinESMExports();
  const {keychainPat,exchange} = await import('./client.mjs');
  if (legacy) assert.equal(keychainPat('same-login'),'test-only');
  else {
    let requests=0;
    globalThis.fetch=()=>{requests++;throw Error('Unexpected HTTP request');};
    await assert.rejects(exchange(()=>keychainPat('same-login'),'same-login'),/Keychain item not found/);
    assert.equal(requests,0);
  }
  assert.deepEqual(lookups,[service+suffix]);
}

if (process.argv[2]==='--probe') {
  await probe(process.argv[3]==='legacy');
} else {
  const read = async relative=>JSON.parse(await readFile(new URL(relative,import.meta.url),'utf8'));
  const original=await read('../../deploy/xjr-cloister/instance.json');
  const alternate=await read('./test/second-instance.json');
  assert.equal(original.gitea.keychainLogin,'cloister-agent');
  assert.equal(alternate.gitea.keychainLogin,'instance-reader');
  const alternateForgeOrigin=new URL(alternate.gitea.webUrl).origin;
  const originalForgePath=new URL(original.gitea.webUrl).pathname;
  const unset=structuredClone(alternate);
  delete unset.gitea.keychainLogin;
  const dir=await mkdtemp(join(tmpdir(),'gitea-keychain-'));
  try {
    const cases=[
      ['legacy site',original,true],
      ['alternate site',alternate,false],
      ['changed MCP origin',{...original,publicOrigin:alternate.publicOrigin},false],
      ['changed Gitea origin',{...original,gitea:{...original.gitea,webUrl:alternateForgeOrigin+originalForgePath}},false],
      ['changed Gitea path',{...original,gitea:{...original.gitea,webUrl:original.gitea.webUrl+'-other'}},false],
      ['no configured login',unset,false]
    ];
    for (const [name,profile,legacy] of cases) {
      const file=join(dir,'instance.json');
      await writeFile(file,JSON.stringify(profile));
      childProcess.execFileSync(process.execPath,[fileURLToPath(import.meta.url),'--probe',legacy?'legacy':'scoped'],
        {env:{...process.env,CLOISTER_INSTANCE_FILE:file},stdio:'inherit'});
      console.log('PASS Keychain',name);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
}
