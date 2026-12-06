// Exercise the real SDK and authorization code; intercept Gitea transport in memory.
// No production credentials, statuses, comments or review approvals are used or created.
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
process.env.MCP_DB=':memory:';
const {db}=await import('./store.mjs');
const {serverFor}=await import('./tools.mjs');
const {canLogin,context}=await import('./gitea.mjs');
db.prepare('INSERT INTO personal VALUES (2,1)').run();
const repo={owner:'rc001',repo:'gxqt-fdyworkbench'};
const slug=repo.owner+'/'+repo.repo;
const sha='1'.repeat(40);
const actors=[[1,'rc001'],[2,'workbench-ci'],[3,'codex'],[4,'workbench-release'],[13,'cloister-agent'],[20,'mcp-org-provisioner'],[24,'other-bot'],[999,'codex']];
const writes=[];
globalThis.fetch=async(url,init)=>{
  assert.equal(new URL(url).origin,'http://127.0.0.1:13000');
  const p=new URL(url).pathname;
  if(init.method!=='GET') {
    writes.push([init.method,p,JSON.parse(init.body),init.headers.Authorization]);
    if(init.headers.Authorization==='Bearer fixture'){
      if(p.endsWith('/contents/demo.txt'))return Response.json({content:{path:'demo.txt',sha},commit:{sha}});
      return Response.json({id:17,number:5,title:'Test',state:'open',name:'test',commit:{id:sha},user:{login:'rc001'}});
    }
    return Response.json({id:32,user:{login:'codex'}});
  }
  if(p.endsWith('/'+slug))return Response.json({id:2,owner:{id:1},full_name:slug,private:true,permissions:{pull:true,push:true}});
  if(p.endsWith('/git/commits/'+sha))return Response.json({sha});
  if(p.endsWith('/pulls/5'))return Response.json({number:5,state:'open',base:{repo:{id:2}},merged:writes.some(w=>w[1].endsWith('/merge'))});
  if(p.endsWith('/issues/5/comments'))return Response.json(new URL(url).searchParams.get('page')==='1'?
    [{id:31,user:{id:1}},{id:32,user:{id:3}}]:[]);
  return Response.json({}, {status:404});
};
for(const [id,login] of actors) {
  const actor={id,login,is_admin:id===1};
  const token=id===1?{accessToken:'fixture',writeUid:1}:'fixture';
  const c=context(token,actor);
  assert(canLogin(actor,token));
  assert.equal(canLogin(actor,'fixture'),id!==1);
  const server=serverFor(c);
  const [left,right]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'permission-check',version:'1'});
  await Promise.all([server.connect(left),client.connect(right)]);
  try {
    const names=(await client.listTools()).tools.map(t=>t.name);
    assert.equal(names.includes('issue_open'),id===1);
    assert.equal(names.includes('ci_status'),id===2);
    assert.equal(names.includes('pr_review_comment'),id===3);
    assert(!names.includes('member_create') && !names.includes('cloister_publish_task'));
    const call=(name,args)=>client.callTool({name,arguments:args});
    if(id===1){
      for(const [name,args] of [
        ['issue_open',{title:'Test',body:''}],['comment',{number:5,body:'fixture'}],
        ['branch_create',{source:'main',branch:'test'}],['file_commit',{branch:'test',message:'test',path:'demo.txt',text:'a'}],
        ['file_commit',{branch:'test',message:'test',path:'demo.txt',text:'b',previous_sha:sha}],
        ['pr_open',{title:'Test',head:'test',base:'main',body:''}],['pr_merge',{number:5,head_sha:sha}]
      ]) {
        const result=await call(name,{...repo,...args});
        assert(!result.isError,name);
        assert.equal(writes.at(-1)[3],'Bearer fixture');
      }
      assert.deepEqual(writes.map(w=>w[0]),['POST','POST','POST','POST','PUT','POST','POST']);
      assert.equal(writes.at(-1)[2].force_merge,false);
      assert(!context({accessToken:'fixture'},actor).canWrite);
      assert(!context({accessToken:'fixture',writeUid:13},actor).canWrite);
    }
    if(id===2) {
      assert(!(await call('ci_status',{...repo,sha,state:'pending',description:'fixture'})).isError);
      assert.deepEqual(writes.at(-1).slice(0,2),['POST','/api/v1/repos/'+slug+'/statuses/'+sha]);
      assert.equal(writes.at(-1)[2].context,'workbench/ci');
    }
    if(id===3) {
      for(const args of [{number:1},{number:5,comment_id:31},{number:5,comment_id:888}])
        assert((await call('pr_review_comment',{...repo,...args,body:'fixture'})).isError);
      for(const args of [{number:5},{number:5,comment_id:32}])
        assert(!(await call('pr_review_comment',{...repo,...args,body:'fixture'})).isError);
      assert.deepEqual(writes.slice(-2).map(a=>a.slice(0,2)),[
        ['POST','/api/v1/repos/'+slug+'/issues/5/comments'],['PATCH','/api/v1/repos/'+slug+'/issues/comments/32']]);
    }
  }finally{await client.close();await server.close();}
}
assert.equal(writes.length,10);
console.log('PASS MCP tool access for six bots, human OAuth, unknown identity, seven direct writes with human OAuth, CI SHA/context, PR type and comment ownership');
