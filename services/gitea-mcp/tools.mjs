import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Failure, need } from './gitea.mjs';
import { one } from './store.mjs';
import { instance } from './instance.mjs';

const { webUrl: web, apiUrl } = instance().gitea;
const publicBase = new URL(web + '/');
const apiBase = new URL(apiUrl + '/');
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/);
const org = z.string().regex(/^[a-z0-9][a-z0-9-]{0,35}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const title = z.string().trim().min(1).max(240);
const body = z.string().max(16000);
const branch = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,149}$/).refine(s => s.split('/').every(p => p && p !== '.' && !p.includes('..')));
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const file = z.string().max(1024).refine(s => s.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git' && !/[\\\x00-\x1f]/.test(p)));
const repository = {owner:name, repo:name};
const page = z.number().int().min(1).max(10000).default(1);
function publicUrl(raw) {
  if (!raw) return undefined;
  const url=new URL(raw);
  if (url.origin === publicBase.origin && url.pathname.startsWith(publicBase.pathname))
    return web + '/' + url.pathname.slice(publicBase.pathname.length) + url.hash;
  if (url.origin === apiBase.origin) {
    // A reverse-proxied forge can use the public path or its own base path.
    const paths = [apiBase.pathname, publicBase.pathname].sort((a,b)=>b.length-a.length);
    const prefix = paths.find(path=>url.pathname.startsWith(path));
    if (prefix) return web + '/' + url.pathname.slice(prefix.length) + url.hash;
  }
  return undefined;
}
function issue(i) {
  return {number:i.number, title:i.title, body:i.body, state:i.state, author:i.user?.login,
    assignees:(i.assignees || []).map(u => u.login), labels:(i.labels || []).map(l => l.name),
    milestone:i.milestone?.title, url:publicUrl(i.html_url)};
}
function pull(p) {
  return {...issue(p), head:p.head?.ref, head_sha:p.head?.sha, base:p.base?.ref, merged:p.merged,
    mergeable:p.mergeable, merge_sha:p.merge_commit_sha};
}
function handoff(path,instruction) {
  return {status:'requires_user_action',submitted:false,url:web+path,instruction};
}
export function serverFor(c) {
  const server = new McpServer({name:'xjr-gitea',version:'1.0.0'});
  function tool(name, description, inputSchema, execute) {
    server.registerTool(name, {description,inputSchema}, async args => {
      try {
        const result = await execute(args);
        return {content:[{type:'text',text:JSON.stringify(result)}]};
      } catch (error) {
        return {isError:true,content:[{type:'text',text:error instanceof Failure ? error.message : 'Operation incomplete. Check Gitea state before retrying.'}]};
      }
    });
  }
  function repoTool(name, description, fields, write, execute) {
    tool(name, description, {...repository,...fields}, async a => {
      const r = await c.repository(a.owner, a.repo, write);
      return execute(a, r.path, r.info);
    });
  }
  tool('whoami','Current authenticated Gitea identity.',{}, () => ({id:c.actor.id,login:c.actor.login}));
  tool('org_members','List organization members; delegated owners only.',{org,page},async a=>{
    await c.manager(a.org);
    return (await c.get('/orgs/'+a.org+'/members?page='+a.page)).map(u=>({id:u.id,login:u.login}));
  });
  repoTool('repo_info','Read repository identity and effective permissions.',{},false,(a,p,r) =>
    ({id:r.id,name:r.full_name,private:r.private,permissions:r.permissions,default_branch:r.default_branch}));
  repoTool('issue_get','Read one issue.',{number:id},false,async (a,p) => issue(await c.get(p+'/issues/'+a.number)));
  repoTool('issue_list','List general issues and tasks.',{page},false,async (a,p) => (await c.get(p+'/issues?type=issues&state=all&page='+a.page)).map(issue));
  repoTool('file_read','Read a file and its blob SHA for a subsequent update.',{branch,path:file},false, async (a,p) => {
    const r=await c.get(p+'/contents/'+a.path.split('/').map(encodeURIComponent).join('/')+'?ref='+encodeURIComponent(a.branch));
    need(r.type==='file' && r.size<=64000,'Expected a file up to 64 KB');return {sha:r.sha,encoding:r.encoding,content:r.content};
  });
  repoTool('pr_get','Read a pull request and its current head SHA.',{number:id},false,async (a,p) => pull(await c.get(p+'/pulls/'+a.number)));
  repoTool('pr_list','List pull requests.',{page},false,async (a,p) => (await c.get(p+'/pulls?state=all&page='+a.page)).map(pull));
  if (c.isCi) tool('ci_status','Post the actual CI result under this repository’s configured status context.',{
    ...repository,sha,state:z.enum(['pending','success','failure','error']),description:z.string().max(255)
  },async a=>c.ciStatus(await c.repository(a.owner,a.repo),a.sha,a.state,a.description));
  if (c.isReviewer) tool('pr_review_comment','Post a review comment on an open PR or edit this bot’s own comment on it.',{
    ...repository,number:id,body:body.min(1),comment_id:id.optional()
  },async a=>c.reviewComment(await c.repository(a.owner,a.repo),a.number,a.body,a.comment_id));
  if (c.interactiveHuman) {
    tool('org_create','Open Gitea to create an organization reserved for the signed-in person.',{org},a=>{
      need(one('SELECT 1 FROM reservation WHERE name=? AND actor=?',a.org,c.actor.id));
      return handoff('/org/create','以本人身份填写并创建预留组织 '+a.org);
    });
    tool('repo_create','Open the Gitea repository form for a delegated organization.',{org,repo:name},async a=>{
      const o=await c.manager(a.org);
      return handoff('/repo/create?org='+o.id,'选择已授权组织 '+a.org+'，核对仓库名和私有可见性后提交。');
    });
  }
  if (c.canWrite) {
    function writeTool(name,description,fields,execute) {
      tool(name,description,{...repository,...fields},async a=>{
        const r=await c.repository(a.owner,a.repo,true);
        return execute(a,suffix=>c.get(r.path+suffix),(method,suffix,body)=>c.writeRepository(r,method,suffix,body));
      });
    }
    writeTool('milestone_create','Create a milestone as the signed-in user.',{title},async(a,_get,write)=>{
      const m=await write('POST','/milestones',{title:a.title});return {id:m.id,title:m.title};
    });
    writeTool('issue_open','Create an Issue as the signed-in user.',{title,body},async(a,_get,write)=>
      issue(await write('POST','/issues',{title:a.title,body:a.body})));
    writeTool('task_assign','Create an assigned task Issue in an open milestone.',{title,body,assignee:name,milestone_id:id},async(a,get,write)=>{
      await get('/assignees/'+a.assignee);
      need((await get('/milestones/'+a.milestone_id)).state==='open','Expected an open milestone');
      let label;
      for(let n=1;!label;n++){
        const rows=await get('/labels?limit=50&page='+n);
        if (!rows.length) break;
        label=rows.find(l=>l.name==='task' && !l.is_archived);
      }
      label??=await write('POST','/labels',{name:'task',color:'#3366cc'});
      const created=await write('POST','/issues',{title:a.title,body:a.body,labels:[label.id],milestone:a.milestone_id,assignees:[a.assignee]});
      need(created.milestone?.id===a.milestone_id && created.labels?.some(l=>l.id===label.id) &&
        created.assignees?.some(u=>u.login.toLowerCase()===a.assignee.toLowerCase()),'Issue created; inspect its assignment before retrying');
      return issue(created);
    });
    writeTool('comment','Post an Issue or PR discussion comment as the signed-in user.',{number:id,body:body.min(1)},async(a,_get,write)=>{
      const r=await write('POST','/issues/'+a.number+'/comments',{body:a.body});return {id:r.id,author:r.user.login,url:publicUrl(r.html_url)};
    });
    writeTool('branch_create','Create a working branch as the signed-in user.',{source:branch,branch},async(a,_get,write)=>{
      const r=await write('POST','/branches',{old_branch_name:a.source,new_branch_name:a.branch});return {name:r.name,sha:r.commit.id};
    });
    writeTool('file_commit','Commit a UTF-8 file; updates require the expected blob SHA.',{branch,path:file,text:z.string().max(64000),message:title,previous_sha:sha.optional()},async(a,_get,write)=>{
      const r=await write(a.previous_sha?'PUT':'POST','/contents/'+a.path.split('/').map(encodeURIComponent).join('/'),
        {branch:a.branch,message:a.message,content:Buffer.from(a.text).toString('base64'),sha:a.previous_sha});
      return {commit:r.commit.sha,path:r.content.path,blob:r.content.sha};
    });
    writeTool('pr_open','Open a pull request as the signed-in user.',{head:branch,base:branch,title,body},async(a,_get,write)=>
      pull(await write('POST','/pulls',{head:a.head,base:a.base,title:a.title,body:a.body})));
    writeTool('pr_merge','Merge the expected head subject to Gitea protection and review rules.',{number:id,head_sha:sha},async(a,get,write)=>{
      await write('POST','/pulls/'+a.number+'/merge',{do:'merge',head_commit_id:a.head_sha,force_merge:false});
      return pull(await get('/pulls/'+a.number));
    });
  }
  return server;
}
