// Run from the repository root with the workspace and Cloister MCP npm dependencies installed.
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connectMcp, setInstanceFile, withProjectFixture } from '../../../e2e/dispatch-approval-fixture.ts';
import { createApp } from '../server.mjs';
import { openOAuthStore } from '../../gitea-mcp/oauth-store.mjs';

const publicOrigin='https://cloister.instance-qa.invalid:18443';
const resource=publicOrigin+'/cloister-mcp';
const webUrl='https://forge.instance-qa.invalid:19443/scm';
const humans=[{member:'owner-member',login:'keeper',id:151},{member:'builder-member',login:'shipper',id:152}];
const reviewer={login:'review-bot',id:181};
const ci={login:'ci-bot',id:182};
const readers=humans.map((human,index)=>({login:'reader-'+index,id:191+index,token:randomBytes(20).toString('hex')}));
const personal={id:281,ownerId:humans[0].id,fullName:'keeper/fixture'};
const shared={id:282,ownerId:253,fullName:'team-qa/fixture',ciContext:'instance/check',review:true};
const missing={...personal,id:283,fullName:'keeper/outside-catalog'};
const wrongId={...personal,id:284,fullName:'keeper/stale-id'};
const wrongOwner={...personal,id:285,fullName:'keeper/stale-owner'};
const readOnlyForOwner={...personal,id:286,fullName:'keeper/read-only'};
const wrongName={...personal,id:287,fullName:'keeper/exact-case'};
const personalRepos=[personal,missing,wrongId,wrongOwner,readOnlyForOwner,wrongName];
const repositories=[
  {...personal,writers:[humans[0].member]},
  {id:shared.id,ownerId:shared.ownerId,fullName:shared.fullName,writers:[humans[1].member]},
  {...wrongId,id:984,writers:[humans[0].member]},
  {...wrongOwner,ownerId:953,writers:[humans[0].member]},
  {...wrongName,fullName:'keeper/Exact-case',writers:[humans[0].member]},
  {...readOnlyForOwner,writers:[humans[1].member]}
];
const headSha='d'.repeat(40);
let stage='fixture startup';

async function loopback(fixture, handler) {
  const listener=createServer(handler).listen(0,'127.0.0.1');
  fixture.onClose(async () => {
    listener.closeAllConnections();
    await new Promise(done=>listener.close(done));
  });
  await once(listener,'listening');
  return 'http://127.0.0.1:'+listener.address().port;
}

function forgeFixture() {
  const state={requests:[],permission:humans[1],liveOrgOwner:humans[1],liveReviewer:reviewer,ownerLogin:humans[0].login};
  function handler(req,res) {
    const reader=readers.find(row=>req.headers.authorization==='token '+row.token);
    const path=new URL(req.url,'http://127.0.0.1').pathname;
    state.requests.push([req.method,path,reader?.id]);
    const prefix='/forge-internal/api/v1/';
    const send=(status,data)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));
    if (!reader || req.method!=='GET' || !path.startsWith(prefix)) return send(403,{});
    const route=path.slice(prefix.length);
    if (route==='user') return send(200,{id:reader.id,login:reader.login,is_admin:false});
    if (reader===readers[0]) {
      const repo=personalRepos.find(row=>route==='repos/'+row.fullName);
      if (repo) return send(200,{id:repo.id,full_name:repo.fullName,owner:{id:repo.ownerId,login:state.ownerLogin},
        private:true,default_branch:'main',permissions:{pull:true,push:false}});
    }
    if (reader!==readers[1]) return send(404,{});
    const repoPath='repos/'+shared.fullName;
    if (route===repoPath) return send(200,{id:shared.id,full_name:shared.fullName,owner:{id:shared.ownerId,login:'team-qa'},
      private:true,default_branch:'main',permissions:{pull:true,push:false}});
    if (route===repoPath+'/collaborators/'+humans[1].login+'/permission')
      return send(200,{permission:'write',user:state.permission});
    if (route===repoPath+'/pulls/7') return send(200,{number:7,title:'Deliver task',state:'open',merged:false,
      user:{login:humans[1].login},base:{ref:'main'},head:{ref:'work',sha:headSha},
      html_url:'http://not-the-configured-forge.invalid/backend/'+shared.fullName+'/pulls/7'});
    if (route==='orgs/team-qa') return send(200,{id:shared.ownerId,username:'team-qa'});
    if (route==='users/'+humans[1].login) return send(200,state.liveOrgOwner);
    if (route==='users/'+humans[1].login+'/orgs/team-qa/permissions') return send(200,{is_owner:true});
    if (route==='users/'+reviewer.login) return send(200,state.liveReviewer);
    return send(404,{});
  }
  return {handler,state};
}

async function call(client,tool,args) {
  const outcome=await client.call(tool,args);
  assert.ok(!outcome.error,tool+' accepted');
  return outcome.value;
}
async function deny(client,tool,args) {
  assert.ok((await client.call(tool,args)).error,tool+' rejected');
}

try {
  await withProjectFixture(async fixture=>{
    const {folder,project,access,db}=fixture;
    const forge=forgeFixture();
    const apiUrl=await loopback(fixture,forge.handler)+'/forge-internal';
    const path=join(folder,'instance.json');
    await writeFile(path,JSON.stringify({version:1,publicOrigin,projectUrl:project,accessUrl:access,
      gitea:{webUrl,apiUrl,humans,reviewer,ci,readerIds:readers.map(row=>row.id),botRepositories:[shared],repositories}}),{mode:0o600});
    setInstanceFile(fixture,path);
    const grantFile=join(folder,'forge-grants.json');
    const savedGrants=process.env.CLOISTER_MCP_FORGE_GRANTS_FILE;
    process.env.CLOISTER_MCP_FORGE_GRANTS_FILE=grantFile;
    fixture.onClose(()=>{
      if (savedGrants===undefined) delete process.env.CLOISTER_MCP_FORGE_GRANTS_FILE;
      else process.env.CLOISTER_MCP_FORGE_GRANTS_FILE=savedGrants;
    });
    const key=randomBytes(32);
    await writeFile(join(folder,'oauth-key'),key,{mode:0o600});
    const database=new DatabaseSync(':memory:');
    fixture.onClose(()=>database.close());
    const local=await loopback(fixture,createApp({database,secretDir:folder}));
    const store=openOAuthStore(database,key,resource,{boardSessions:true});
    const actors=[];
    for (const human of humans) {
      await fixture.enroll(human.member);
      const session=await fixture.boardSession(human.member);
      const grant=store.createGrant('instance-forge-qa',human.member,{session,until:Math.floor(Date.now()/1000)+120});
      const client=await connectMcp(local+'/cloister-mcp',grant.access_token);
      fixture.onClose(()=>client.close());
      assert.equal((await call(client,'whoami')).member,human.member);
      actors.push({client,projectId:(await call(client,'cloister_project_create',{name:human.member+' project'})).id});
    }
    const [owner,builder]=actors;

    stage='configured Gitea readers, owner and collaborator permissions, local PR handoff';
    const delegatedRepos=[personalRepos,[shared]];
    for (const [index,repos] of delegatedRepos.entries()) {
      for (const repo of repos) {
        await db.query('INSERT INTO project_repos(project_id,repo,upstream_id) VALUES($1,$2,$3)',
          [actors[index].projectId,repo.fullName,repo.id]);
      }
    }
    const grants=humans.map((human,index)=>{
      const reader=readers[index];
      return {member:human.member,projectId:actors[index].projectId,actor:reader.login,actorId:reader.id,token:reader.token,
        repositories:delegatedRepos[index].map(repo=>({id:repo.id,ownerId:repo.ownerId,name:repo.fullName})),
        ...(index===1 ? {provisionOrg:'team-qa'} : {})};
    });
    const save=()=>writeFile(grantFile,JSON.stringify({version:1,grants}),{mode:0o600});
    await save();
    for (const [index,repo] of [personal,shared].entries()) {
      const {client,projectId}=actors[index];
      const human=humans[index];
      const opened=await call(client,'cloister_git_pr_open',{project_id:projectId,repo:repo.fullName,head:'work',title:'Deliver task'});
      assert.deepEqual(opened.required_identity,{origin:webUrl,login:human.login,id:human.id,tea_login:human.login});
      assert.equal(opened.url,webUrl+'/'+repo.fullName+'/compare/main...work');
      assert.equal(opened.status,'pending_user_write');
      assert.equal(opened.submitted,false);
      assert.deepEqual(opened.argv.slice(0,5),['tea','pulls','create','--login',human.login]);
    }

    const target={project_id:builder.projectId,repo:shared.fullName};
    const read=await call(builder.client,'cloister_git_pr_get',{...target,number:7});
    assert.equal(read.url,webUrl+'/'+shared.fullName+'/pulls/7');
    const merge=await call(builder.client,'cloister_git_pr_merge',{...target,number:7,head_sha:headSha});
    assert.equal(merge.submitted,false);
    const mergeBody=JSON.parse(merge.argv[merge.argv.indexOf('--data')+1]);
    assert.equal(mergeBody.head_commit_id,headSha);
    assert.equal(mergeBody.force_merge,false);

    stage='repository catalog identity and writer intersection';
    const ownerTarget=repo=>({project_id:owner.projectId,repo:repo.fullName});
    const readOnly=await call(owner.client,'cloister_git_repo_info',ownerTarget(readOnlyForOwner));
    assert.equal(readOnly.id,readOnlyForOwner.id);
    await deny(owner.client,'cloister_git_pr_open',{...ownerTarget(readOnlyForOwner),head:'work',title:'Denied'});
    for (const repo of [missing,wrongName,wrongId,wrongOwner]) {
      await deny(owner.client,'cloister_git_repo_info',ownerTarget(repo));
    }
    console.log('PASS catalog exact repository and owner IDs, excluded repositories, writer allowlist and read access');

    stage='reviewer preparation and live permission checks with catalog enabled';
    const newRepo={project_id:builder.projectId,org:'team-qa',repo:'new-private',grant_reviewer_read:true};
    const prepared=await call(builder.client,'cloister_git_repo_create',newRepo);
    assert.deepEqual(prepared.after_creation.required_reviewer,reviewer);
    const argv=prepared.after_creation.argv;
    assert.deepEqual(JSON.parse(argv[argv.indexOf('--data')+1]),{permission:'read'});
    assert.equal(argv.at(-1),'repos/team-qa/new-private/collaborators/'+reviewer.login);
    forge.state.liveOrgOwner={...humans[1],id:humans[1].id+1};
    await deny(builder.client,'cloister_git_repo_create',newRepo);
    forge.state.liveOrgOwner=humans[1];
    forge.state.liveReviewer={...reviewer,id:reviewer.id+1};
    await deny(builder.client,'cloister_git_repo_create',newRepo);
    forge.state.permission={...humans[1],login:'unexpected-account'};
    await deny(builder.client,'cloister_git_pr_merge',{...target,number:7,head_sha:headSha});
    forge.state.ownerLogin='unexpected-owner';
    await deny(owner.client,'cloister_git_pr_open',{project_id:owner.projectId,repo:personal.fullName,head:'work',title:'Denied'});
    grants[1].actorId=humans[1].id;
    await save();
    await deny(builder.client,'cloister_git_pr_get',{...target,number:7});
    assert.ok(forge.state.requests.length && forge.state.requests.every(([method,path,id])=>
      method==='GET' && path.startsWith('/forge-internal/api/v1/') && readers.some(reader=>reader.id===id)),
    'MCP sent only authenticated reads to the configured Gitea API subpath');
    console.log('PASS configured Gitea subpath, both human mappings, PR read/open/merge, read-only reviewer grant and identity mismatch denial');
  },{publicOrigin});
} catch (error) {
  const location=error.stack?.match(/instance-forge\.mjs:(\d+):\d+/)?.[1];
  console.error('FAIL '+stage+' ('+error.name+(location ? ', line '+location : '')+')');
  process.exitCode=1;
}
