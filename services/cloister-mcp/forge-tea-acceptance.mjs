// Verify real tea argv execution entirely on loopback with a disposable account and repository fixture.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerForgeTools} from './forge.mjs';

const tea=process.argv[2]??'tea';
const dir=await mkdtemp(join(tmpdir(),'cloister-tea-'));
const profile='acceptance-profile', project_id='11111111-1111-4111-8111-111111111111';
const who={id:1,login:'rc001',username:'rc001',full_name:'Test user'};
const owner='rc001',repo='rc001/gxqt-fdyworkbench',sha='a'.repeat(40);
const info={id:2,name:'gxqt-fdyworkbench',full_name:repo,owner:who,private:true,default_branch:'main',permissions:{pull:true,push:false}};
const mutations=[];
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const path=url.pathname.replace(/^.*\/api\/v1\//,'');
  let data='';
  for await(const chunk of req)data+=chunk;
  const body=data?JSON.parse(data):{};
  const stamp=new Date().toISOString();
  let result;
  if (req.method==='GET' && path==='version')result={version:'1.24.0'};
  else if (req.method==='GET' && path==='user')result=who;
  else if (req.method==='GET' && path==='users/codex')result={id:3,login:'codex'};
  else if (req.method==='GET' && path==='repos/'+repo)result=info;
  else if (req.method==='GET' && path.startsWith('repos/'+repo+'/branches/'))result={name:path.split('/').pop(),commit:{id:sha}};
  else if(req.method==='POST'||req.method==='PUT'){
    mutations.push({path,body});
    result={id:7,number:7,title:body.title??'test',body:body.body??'',state:'open',user:who,base:{ref:'main',repo:info},head:{ref:'work',repo:info},created_at:stamp,updated_at:stamp};
  }else result=[];
  res.writeHead(req.method==='POST'?201:200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const address='http://127.0.0.1:'+server.address().port;
const gitea={webUrl:address,apiUrl:address,humans:[{member:owner,login:who.login,id:who.id}],
  readerIds:[13],reviewer:{id:3,login:'codex'}};
const env={...process.env,HOME:dir,XDG_CONFIG_HOME:dir,GITEA_SERVER_TOKEN:'a'.repeat(40),NO_COLOR:'1'};
const exec=promisify(execFile);
let stage='setup';
try {
  await exec(tea,['logins','add','--name',profile,'--url',address,'--no-version-check'],{env,cwd:dir});
  delete env.GITEA_SERVER_TOKEN;
  const profiles=await exec(tea,['logins','list','--output','json'],{env,cwd:dir});
  assert(!profiles.stdout.includes('a'.repeat(40)));

  process.env.CLOISTER_MCP_FORGE_GRANTS_FILE=join(dir,'grants.json');
  await writeFile(process.env.CLOISTER_MCP_FORGE_GRANTS_FILE,JSON.stringify({version:1,grants:[{member:owner,projectId:project_id,actor:'cloister-agent',actorId:13,token:'a'.repeat(40),
    provisionOrg:'test-org',repositories:[{id:2,name:repo,ownerId:1}]}]}),{mode:0o600});
  globalThis.fetch=async(url,options)=>{
    assert.equal(options.method??'GET','GET');
    const path=new URL(url).pathname;
    const result=path.endsWith('/users/codex')?{id:3,login:'codex'}:path.endsWith('/users/'+who.login)?who:path.endsWith('/user')?{id:13,login:'cloister-agent',is_admin:false}:path.endsWith('/pulls/7')?
      {head:{sha},base:{ref:'main'},state:'open',merged:false}:path.endsWith('/orgs/test-org')?{id:15,username:'test-org'}:path.endsWith('/permissions')?{is_owner:true}:info;
    return Response.json(result);
  };
  const tools=new Map();
  registerForgeTools(null,{member:owner,tool:(n,_d,_s,fn)=>tools.set(n,fn),
    project:async(_method,p)=>p.endsWith('/me')?{user_id:owner}:p.endsWith('/projects')?{projects:[{id:project_id,role:'owner'}]}:
      {sources:[{project_id,repo,upstream_id:2}]}},gitea);
  const title='Test "quoted" $HOME',body='line 1\nline 2 & --flag';
  for(const [tool,args,suffix,verify] of [
    ['issue_open',{title,body},'issues',b=>b.title===title && b.body===body],
    ['comment',{number:7,body},'issues/7/comments',b=>b.body===body],
    ['branch_create',{branch:'work'},'branches',b=>b.new_branch_name==='work' && b.old_branch_name==='main'],
    ['file_commit',{branch:'work',path:'file.txt',message:title,text:body},'contents/file.txt',b=>b.content===Buffer.from(body).toString('base64')],
    ['pr_open',{head:'work',base:'main',title,body},'pulls',b=>b.title===title && b.body===body && b.base==='main' && b.head==='work'],
    ['pr_merge',{number:7,head_sha:sha},'pulls/7/merge',b=>b.head_commit_id===sha && !b.force_merge]
  ]){
    stage=tool;
    const size=mutations.length;
    const prepared=await tools.get('cloister_git_'+tool)({project_id,repo,tea_login:profile,...args});
    assert.equal(mutations.length,size);assert.equal(prepared.status,'pending_user_write');assert.equal(prepared.submitted,false);
    assert.equal(prepared.argv[0],'tea');
    assert.equal(prepared.required_identity.origin,address);
    const check=await exec(tea,prepared.check_identity_argv.slice(1),{env,cwd:dir});
    assert.equal(JSON.parse(check.stdout).id,1);
    await exec(tea,prepared.argv.slice(1),{env,cwd:dir});
    assert.equal(mutations.length,size+1);assert.equal(mutations.at(-1).path,'repos/'+repo+'/'+suffix);
    assert(verify(mutations.at(-1).body));console.log('PASS tea argv '+tool);
  }
  for (const [tool,args,path] of [
    ['org_create',{org:'test-org'},'orgs'],
    ['repo_create',{org:'test-org',repo:'new-repo',grant_reviewer_read:true},'orgs/test-org/repos']
  ]) {
    stage=tool;
    const prepared=await tools.get('cloister_git_'+tool)({project_id,tea_login:profile,...args});
    const size=mutations.length;
    await exec(tea,prepared.argv.slice(1),{env,cwd:dir});
    assert.equal(mutations.length,size+1);
    assert.equal(mutations.at(-1).path,path);
    if (tool==='repo_create') {
      assert.equal(mutations.at(-1).body.private,true);
      assert.deepEqual(prepared.after_creation.required_reviewer,{id:3,login:'codex'});
      const checked=await exec(tea,prepared.after_creation.check_reviewer_argv.slice(1),{env,cwd:dir});
      assert.equal(JSON.parse(checked.stdout).id,3);
      await exec(tea,prepared.after_creation.argv.slice(1),{env,cwd:dir});
      assert.equal(mutations.at(-1).path,'repos/test-org/new-repo/collaborators/codex');
      assert.equal(mutations.at(-1).body.permission,'read');
    } else assert.equal(mutations.at(-1).body.visibility,'private');
    console.log('PASS tea argv '+tool);
  }

} catch { console.error('FAIL tea argv stage '+stage);process.exitCode=1; }
finally {server.closeAllConnections();await new Promise(done=>server.close(done));await rm(dir,{recursive:true,force:true});}
