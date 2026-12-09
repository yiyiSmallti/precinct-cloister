// Run the MCP SDK against the service's real tools, identity lookup and SQLite ACLs.
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {instance} from './instance.mjs';
import {endpoint} from './client.mjs';
import {keychainService} from './keychain-profile.mjs';

process.env.MCP_DB=':memory:';
const {db}=await import('./store.mjs');
const {serverFor}=await import('./tools.mjs');
const {canLogin,context,identityOf}=await import('./gitea.mjs');
const {publicOrigin,gitea}=instance();
const [human]=gitea.humans;
const {ci,reviewer}=gitea;
const target=gitea.botRepositories.find(r=>r.review && r.ciContext);
const xjr=publicOrigin==='https://xjrckj.com:18081';
if (xjr) assert.deepEqual(gitea.humans.filter(h=>h.allowAdminOAuth).map(h=>[h.login,h.id]),[['rc001',1]]);
assert.equal(endpoint,publicOrigin+'/gitea-mcp');
assert.equal(keychainService('Precinct Gitea MCP PAT')==='Precinct Gitea MCP PAT',xjr);

for (const account of gitea.humans) {
  const actor = {id:account.id,login:account.login,is_admin:true};
  assert.equal(canLogin(actor,{accessToken:'fixture'}), account.allowAdminOAuth === true);
  assert.equal(canLogin(actor,'fixture'),false,'admin PAT');
  assert.equal(canLogin(actor,{writeUid:account.id}),false,'missing OAuth credential');
  assert.equal(canLogin({...actor,id:99999},{accessToken:'fixture'}),false,'wrong UID');
  assert.equal(canLogin({...actor,login:'wrong-login'},{accessToken:'fixture'}),false,'wrong login');
}
const sha='1'.repeat(40);
const api=gitea.apiUrl+'/api/v1';
const writes=[];
const repoArgs=({fullName})=>{
  const [owner,repo]=fullName.split('/');
  return {owner,repo};
};
const repos=new Map();
for(const repo of gitea.repositories ?? gitea.botRepositories) {
  if (gitea.repositories === undefined) db.prepare('INSERT INTO personal VALUES (?,?)').run(repo.id,repo.ownerId);
  repos.set(repo.fullName,{id:repo.id,owner:{id:repo.ownerId},full_name:repo.fullName,private:true,permissions:{pull:true,push:true}});
}
const ordinary=gitea.readerIds.filter(id=>![ci.id,reviewer.id].includes(id)).map(id=>({id,login:'reader-'+id}));
const unknown={id:9999,login:reviewer.login};
const cases=[
  [human,'human',true,false,false], [human,'readonly',false,false,false],
  ...(human.allowAdminOAuth?[]:[[human,'pat',false,false,false]]),
  [ci,'pat',false,true,false], [reviewer,'pat',false,false,true],
  [ci,'oauth',false,false,false], [reviewer,'oauth',false,false,false],
  [{...reviewer,login:'renamed'},'pat',false,false,false],
  [{...ci,login:'renamed'},'pat',false,false,false],
  ...[...ordinary,unknown].map(actor=>[actor,'pat',false,false,false])
];
const tokens=new Map();
let denyRead=false, denyWrite=false;
globalThis.fetch=async(url,init)=>{
  assert(url.startsWith(api+'/'));
  assert.equal(init.redirect,'error');
  const key=init.headers.Authorization;
  const actor=tokens.get(key);
  const path=url.slice(api.length);
  if(!actor) return Response.json({}, {status:401});
  if(path==='/user') return Response.json(actor);
  if(path==='/orgs/test-org') return Response.json({id:501});
  if(path==='/users/'+actor.login+'/orgs/test-org/permissions') return Response.json({is_owner:true});
  if(path==='/orgs/test-org/members?page=1') return Response.json([actor]);
  const [,slug,suffix]=/^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path) ?? [];
  const repo=repos.get(slug);
  if(!repo || denyRead) return Response.json({}, {status:404});
  if(init.method!=='GET') {
    if(denyWrite) return Response.json({}, {status:403});
    writes.push([init.method,suffix,JSON.parse(init.body),key]);
    if(suffix.endsWith('/contents/demo.txt')) return Response.json({content:{path:'demo.txt',sha},commit:{sha}});
    return Response.json({id:32,number:5,state:'open',name:'test',commit:{id:sha},user:{login:actor.login},
      html_url:gitea.webUrl+'/'+slug+'/pulls/5'});
  }
  if(!suffix) return Response.json(repo);
  if(suffix==='/git/commits/'+sha)return Response.json({sha});
  if(suffix==='/pulls/5')return Response.json({number:5,state:'open',base:{repo:{id:target.id}},
    html_url:gitea.apiUrl+'/'+slug+'/pulls/5',merged:writes.some(w=>w[1].endsWith('/merge'))});
  if(suffix.startsWith('/issues/5/comments?'))return Response.json(new URL(url).searchParams.get('page')==='1'?
    [{id:31,user:{id:human.id}},{id:32,user:{id:reviewer.id}}]:[]);
  return Response.json({}, {status:404});
};
await assert.rejects(identityOf('unrecognized-pat'),error=>error.status===401);
await assert.rejects(identityOf({accessToken:'unrecognized-oauth'}),error=>error.status===401);
for(const [account,kind,writer,isCi,isReviewer] of cases) {
  const isAdmin=account.allowAdminOAuth===true;
  const id=account.id;
  const raw='fixture-'+tokens.size;
  const token=kind==='pat'?raw:{accessToken:raw,...(kind==='readonly'?{}:{writeUid:id})};
  const header=(kind==='pat'?'token ':'Bearer ')+raw;
  tokens.set(header,{id,login:account.login,is_admin:isAdmin});
  const actor=await identityOf(token);
  assert(canLogin(actor,token));
  assert(!canLogin({...actor,is_admin:true},raw));
  assert.equal(canLogin({...actor,is_admin:true},{accessToken:raw}),isAdmin);
  const server=serverFor(context(token,actor));
  const [left,right]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'permission-check',version:'1'});
  await Promise.all([server.connect(left),client.connect(right)]);
  try {
    const names=(await client.listTools()).tools.map(t=>t.name);
    assert.equal(names.includes('issue_open'),writer);
    assert.equal(names.includes('ci_status'),isCi);
    assert.equal(names.includes('pr_review_comment'),isReviewer);
    assert(!names.includes('member_create') && !names.includes('cloister_publish_task'));
    const call=(name,args,repo=target)=>client.callTool({name,arguments:{...repoArgs(repo),...args}});
    const repo=repos.get(target.fullName);
    if(writer) {
      for(const [name,args] of [
        ['issue_open',{title:'Test',body:''}],['comment',{number:5,body:'fixture'}],
        ['branch_create',{source:'main',branch:'test'}],['file_commit',{branch:'test',message:'test',path:'demo.txt',text:'a'}],
        ['file_commit',{branch:'test',message:'test',path:'demo.txt',text:'b',previous_sha:sha}],
        ['pr_open',{title:'Test',head:'test',base:'main',body:''}],['pr_merge',{number:5,head_sha:sha}]
      ]) {
        const result=await call(name,args);
        assert(!result.isError,name);
        assert.equal(writes.at(-1)[3],header);
        if(name.startsWith('pr_')) assert.equal(JSON.parse(result.content[0].text).url,gitea.webUrl+'/'+target.fullName+'/pulls/5');
      }
      assert.deepEqual(writes.map(w=>w[0]),['POST','POST','POST','POST','PUT','POST','POST']);
      assert.equal(writes.at(-1)[2].force_merge,false);
      const newPr={title:'Denied',head:'test',base:'main',body:''};
      if (gitea.repositories !== undefined) {
        for (const row of gitea.repositories.filter(r=>!r.writers.includes(human.member))) {
          assert(!(await call('repo_info',{},row)).isError);
          assert((await call('pr_open',newPr,row)).isError,'push without member writer grant');
        }
        const outside={...repo,id:9001,full_name:'test-org/outside-catalog',owner:{id:501}};
        repos.set(outside.full_name,outside);
        db.prepare('INSERT INTO personal VALUES (?,?)').run(outside.id,outside.owner.id);
        assert((await call('org_members',{org:'test-org',page:1})).isError,'catalog does not grant organization ownership');
        db.prepare('INSERT INTO delegate VALUES (?,?)').run(outside.owner.id,human.id);
        assert(!(await call('org_members',{org:'test-org',page:1})).isError,'delegated owner keeps organization tools');
        const excluded={fullName:outside.full_name};
        assert((await call('repo_info',{},excluded)).isError,'excluded despite personal and delegate rows');
        assert((await call('pr_open',newPr,excluded)).isError);
        for (const patch of [{id:repo.id+1000},{owner:{id:repo.owner.id+1}},{permissions:{pull:false,push:true}}]) {
          repos.set(target.fullName,{...repo,...patch});
          assert((await call('repo_info',{})).isError,'recreated, transferred or unreadable repository');
          assert((await call('pr_open',newPr)).isError);
        }
        repos.set(target.fullName,repo);
      }
      denyRead=true;
      const hidden=await call('repo_info',{});
      assert(hidden.isError && hidden.content[0].text.includes('HTTP 404'));
      assert((await call('pr_open',newPr)).isError);
      denyRead=false;
      denyWrite=true;
      const rejected=await call('pr_open',newPr);
      assert(rejected.isError && rejected.content[0].text.includes('HTTP 403'));
      denyWrite=false;
      repo.permissions.push=false;
      assert((await call('pr_open',{title:'Test',head:'test',base:'main',body:''})).isError);
      repo.permissions.push=true;
      assert(!context({accessToken:raw,writeUid:ci.id},actor).canWrite);
    }
    if(isCi || isReviewer) {
      const name=isCi?'ci_status':'pr_review_comment';
      const args=isCi?{sha,state:'pending',description:'fixture'}:{number:5,body:'fixture'};
      for(const other of gitea.botRepositories.filter(r=>isCi?!r.ciContext:!r.review))
        assert((await call(name,args,other)).isError);
      for(const change of [{private:false},{archived:true},{mirror:true},{id:target.id+99},
        {owner:{id:target.ownerId+1}},{full_name:'other/repo'},{permissions:{pull:false,push:true}}]) {
        repos.set(target.fullName,{...repo,...change});
        assert((await call(name,args)).isError);
      }
      repos.set(target.fullName,repo);
      if (gitea.repositories === undefined) {
        db.prepare('DELETE FROM personal WHERE repo=?').run(target.id);
        assert((await call(name,args)).isError,'missing SQLite grant');
        db.prepare('INSERT INTO personal VALUES (?,?)').run(target.id,target.ownerId);
      }
      if(isReviewer) {
        for(const bad of [{number:1},{number:5,comment_id:31},{number:5,comment_id:888}])
          assert((await call(name,{...args,...bad})).isError);
        assert(!(await call(name,args)).isError && !(await call(name,{...args,comment_id:32})).isError);
        assert.deepEqual(writes.slice(-2).map(w=>w.slice(0,2)),[
          ['POST','/issues/5/comments'],['PATCH','/issues/comments/32']]);
      } else {
        repo.permissions.push=false;
        const accepted=await call(name,args);
        assert(!accepted.isError,'CI status accepted with pull and without code push');
        assert.equal(writes.at(-1)[1],'/statuses/'+sha);
        assert.equal(writes.at(-1)[2].context,target.ciContext);
        const missing=await call(name,{...args,sha:'f'.repeat(40)});
        assert(missing.isError && missing.content[0].text.includes('HTTP 404'),'unknown commit rejected');
        denyWrite=true;
        const rejected=await call(name,args);
        assert(rejected.isError && rejected.content[0].text.includes('HTTP 403'),'Gitea status-post denial propagated');
        denyWrite=false;
        repo.permissions.push=true;
      }
      assert.equal(writes.at(-1)[3],header);
    }
  } finally {await client.close();await server.close();}
}
assert.equal(writes.length,10);
console.log('PASS',publicOrigin,'human OAuth PR writes, actor-bound bot capabilities, repository identity, Gitea 401/403/404 and live permissions;',
  gitea.repositories === undefined ? 'SQLite repository grants' : 'authoritative catalog and member writers');
