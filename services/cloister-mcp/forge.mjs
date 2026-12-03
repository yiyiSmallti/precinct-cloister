import {z} from 'zod';
import {forgeRead,fullName,grantFor,orgName,repoName,requireForge} from './forge-connector.mjs';

const project_id=z.string().uuid();
const repoFields={project_id,repo:fullName};
const number=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const title=z.string().trim().min(1).max(240);
const body=z.string().max(16000).default('');
const page=z.number().int().min(1).max(10000).default(1);
const sha=z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const branch=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,149}$/)
  .refine(ref=>!ref.includes('..') && ref.split('/').every(s=>s && !s.startsWith('.') && !s.endsWith('.') && !s.endsWith('.lock')));

async function delegatedOwner(ctx,projectId) {
  const grant=await grantFor(ctx.member,projectId);
  const [me,visible]=await Promise.all([
    ctx.project('GET','/v1/project/web/me'),ctx.project('GET','/v1/projects')
  ]);
  requireForge(me.user_id===ctx.member && visible.projects.some(p=>p.id===projectId && p.role==='owner'),
    '需要当前连廊成员的有效看板会话和项目负责人权限');
  const actor=await forgeRead(grant,'/user');
  requireForge(actor.id===grant.actorId && actor.login===grant.actor && actor.is_admin===false && !actor.prohibit_login,
    'Git 专属身份已变化或不可用');
  return grant;
}

const web='https://xjrckj.com:18081/gitea';
const teaLogin=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/).optional()
  .describe('已登录 xjr Gitea 的本地 tea profile 名称。与用户名不同时请指定。');
function prepared(ctx,args,repo,path,instruction,argv) {
  requireForge(ctx.member==='rc001','当前连廊成员没有已确认的真人 Git 映射');
  const login=args.tea_login ?? 'rc001';
  const flags=['--login',login,'--repo',repo];
  return {status:'pending_user_write',prepared:true,submitted:false,url:web+path,
    required_identity:{origin:web,login:'rc001',id:1,tea_login:login},
    instruction:instruction+'。在用户设备上使用已有 tea 登录，核对 profile 的站点、用户名及 UID 后，通过进程 argv 直接执行；无匹配登录则停止。',
    check_profile_argv:['tea','logins','list','--output','json'],
    check_identity_argv:['tea','api',...flags,'user'],
    argv:['tea',...argv.command,...flags,...argv.args]};
}
const post=(endpoint,payload,method='POST')=>({command:['api'],args:['--method',method,'--data',JSON.stringify(payload),endpoint]});

async function boundRepository(ctx,grant,projectId,repo,write) {
  const {sources}=await ctx.project('GET','/v1/project/release-sources');
  const binding=sources.find(row=>row.project_id===projectId && row.repo===repo);
  requireForge(binding,'目标 Git 仓库没有绑定到当前连廊项目');
  const pinned=grant.repositories.find(r=>r.name===repo);
  requireForge(pinned,'目标仓库不在成员的 Git 委派内');
  const info=await forgeRead(grant,'/repos/'+repo);
  requireForge(info.full_name===repo && String(info.id)===String(binding.upstream_id) && info.private &&
    info.permissions?.pull===true,'仓库绑定、可见性或 Git 读权限已变化');
  requireForge(info.id===pinned.id && info.owner?.id===pinned.ownerId,'委派仓库或所有者 ID 已变化');
  if (write) {
    requireForge(ctx.member==='rc001' && !info.archived && !info.mirror,'成员未映射到已确认真人，或仓库不允许写入');
    if (info.owner?.id!==1) {
      const perm=await forgeRead(grant,'/repos/'+repo+'/collaborators/rc001/permission');
      requireForge(perm.user?.id===1 && ['write','admin','owner'].includes(perm.permission),'无法确认本人对该仓库的写权限');
    }
  }
  return info;
}

function issueView(row) {
  return {number:row.number,title:row.title,body:row.body,state:row.state,author:row.user?.login,
    labels:(row.labels??[]).map(l=>l.name),assignees:(row.assignees??[]).map(u=>u.login),milestone:row.milestone?.title,
    url:row.html_url ? web+new URL(row.html_url).pathname.replace(/^\/gitea/,'') : undefined};
}
function pullView(row) {
  return {...issueView(row),head:row.head?.ref,head_sha:row.head?.sha,base:row.base?.ref,merged:row.merged,
    mergeable:row.mergeable,merge_sha:row.merge_commit_sha};
}

// The private reviewer is visible to the reader via its user endpoint, but absent from user search.
export async function reviewerReadGrant(grant,target,teaLogin) {
  const reviewer=await forgeRead(grant,'/users/codex');
  requireForge(reviewer.id===3 && repoName.safeParse(reviewer.login).success,'无法核实审查服务 UID 3 的当前用户名');
  const login=encodeURIComponent(reviewer.login);
  const flags=['--login',teaLogin,'--repo',target];
  return {condition:'建库成功后核对审查账号 UID 为 3，再授予 @'+reviewer.login+' 读取权限',
    required_reviewer:{id:3,login:reviewer.login},
    check_reviewer_argv:['tea','api',...flags,'users/'+login],
    argv:['tea','api',...flags,'--method','PUT','--data',JSON.stringify({permission:'read'}),'repos/'+target+'/collaborators/'+login]};
}

export function registerForgeTools(_server,ctx) {
  function repoTool(localName,description,shape,write,perform) {
    ctx.tool('cloister_git_'+localName,description,{...repoFields,...shape},async args=>{
      const grant=await delegatedOwner(ctx,args.project_id);
      const info=await boundRepository(ctx,grant,args.project_id,args.repo,write);
      return perform({args,info,get:suffix=>forgeRead(grant,'/repos/'+args.repo+suffix)});
    });
  }

  ctx.tool('cloister_git_org_create','准备以真人身份创建预留私有组织的 tea 命令和网页。',{project_id,org:orgName,tea_login:teaLogin},async args=>{
    const grant=await delegatedOwner(ctx,args.project_id);
    requireForge(grant.provisionOrg===args.org && grant.repositories[0],'组织不在委派范围');
    const anchor=grant.repositories[0].name;
    await boundRepository(ctx,grant,args.project_id,anchor,false);
    return prepared(ctx,args,anchor,'/org/create','核对组织 '+args.org,
      post('orgs',{username:args.org,visibility:'private',repo_admin_change_team_access:false}));
  });
  ctx.tool('cloister_git_repo_create','准备以真人身份创建私库的 tea 命令和网页。',{
    project_id,org:orgName,repo:repoName,grant_reviewer_read:z.literal(true),tea_login:teaLogin
  },async args=>{
    const grant=await delegatedOwner(ctx,args.project_id);
    requireForge(grant.provisionOrg===args.org && grant.repositories[0],'组织不在委派范围');
    const anchor=grant.repositories[0].name;
    await boundRepository(ctx,grant,args.project_id,anchor,false);
    const info=await forgeRead(grant,'/orgs/'+args.org);
    requireForge(info.username===args.org && Number.isSafeInteger(info.id),'组织不可见或身份已变化');
    const perm=await forgeRead(grant,'/users/rc001/orgs/'+args.org+'/permissions');
    requireForge(perm.is_owner===true,'当前真人未获得该组织的所有者权限');
    const result=prepared(ctx,args,anchor,'/repo/create?org='+info.id,'用本人账号创建私库',
      post('orgs/'+args.org+'/repos',{name:args.repo,private:true,auto_init:true,default_branch:'main'}));
    const target=args.org+'/'+args.repo;
    result.after_creation=await reviewerReadGrant(grant,target,result.required_identity.tea_login);
    return result;
  });
  repoTool('repo_info','查看已绑定仓库及读取身份的权限。',{},false,async({info})=>
    ({id:info.id,name:info.full_name,default_branch:info.default_branch,permissions:info.permissions}));
  repoTool('issue_open','准备真人新建 Issue 的 tea 命令。',{title,body,tea_login:teaLogin},true,({args,info})=>
    prepared(ctx,args,info.full_name,'/'+info.full_name+'/issues/new','发布 Issue',
      {command:['issues','create'],args:['--title',args.title,'--description',args.body]}));
  repoTool('issue_get','读取绑定仓库的 Issue。',{number},false,async({args,get})=>issueView(await get('/issues/'+args.number)));
  repoTool('issue_list','列出绑定仓库的 Issue。',{page},false,async({args,get})=>(await get('/issues?state=all&type=issues&page='+args.page)).map(issueView));
  repoTool('comment','准备真人对 Issue 或 PR 发表评论的 tea 命令。',{number,body:z.string().trim().min(1).max(16000),tea_login:teaLogin},true,async({args,info,get})=>{
    const item=await get('/issues/'+args.number);
    return prepared(ctx,args,info.full_name,'/'+info.full_name+(item.pull_request?'/pulls/':'/issues/')+args.number,
      '发表评论',post('repos/'+info.full_name+'/issues/'+args.number+'/comments',{body:args.body}));
  });
  repoTool('branch_create','准备真人创建分支的 tea 命令。',{branch,tea_login:teaLogin},true,({args,info})=>{
    requireForge(args.branch!==info.default_branch,'请选择新的工作分支');
    return prepared(ctx,args,info.full_name,'/'+info.full_name+'/branches','创建新分支',
      post('repos/'+info.full_name+'/branches',{old_branch_name:info.default_branch,new_branch_name:args.branch}));
  });
  repoTool('file_commit','准备以真人身份写入 UTF-8 文件的 tea 命令。修改已有文件时传入其 blob SHA。',{
    branch,path:z.string().min(1).max(1024).refine(s=>s.split('/').every(p=>p && p!=='.' && p!=='..' && p.toLowerCase()!=='.git' && !/[\\\x00-\x1f]/.test(p))),
    message:title,text:z.string().max(48000),previous_sha:sha.optional(),tea_login:teaLogin
  },true,({args,info})=>{
    const content=Buffer.from(args.text,'utf8');
    requireForge(content.length<=64000,'文件超出单次提交大小限制');
    return prepared(ctx,args,info.full_name,'/'+info.full_name+'/src/branch/'+args.branch,'核对文件、分支和提交说明',
      post('repos/'+info.full_name+'/contents/'+args.path.split('/').map(encodeURIComponent).join('/'),
        {branch:args.branch,message:args.message,content:content.toString('base64'),sha:args.previous_sha},args.previous_sha?'PUT':'POST'));
  });
  repoTool('pr_open','准备真人创建 PR 的 tea 命令。',{head:branch,base:branch.optional(),title,body,tea_login:teaLogin},true,({args,info})=>{
    const base=args.base??info.default_branch;
    requireForge(base===info.default_branch && args.head!==base,'请选择工作分支并以仓库默认分支为目标');
    const ref=s=>s.split('/').map(encodeURIComponent).join('/');
    return prepared(ctx,args,info.full_name,'/'+info.full_name+'/compare/'+ref(base)+'...'+ref(args.head),'创建 PR',
      {command:['pulls','create'],args:['--head',args.head,'--base',base,'--title',args.title,'--description',args.body]});
  });
  repoTool('pr_get','读取绑定仓库的 PR。',{number},false,async({args,get})=>pullView(await get('/pulls/'+args.number)));
  repoTool('pr_list','列出绑定仓库的 PR。',{page},false,async({args,get})=>(await get('/pulls?state=all&page='+args.page)).map(pullView));
  repoTool('pr_merge','准备由真人按预期 head SHA 合并 PR 的 tea 命令。',{number,head_sha:sha,tea_login:teaLogin},true,async({args,info,get})=>{
    const pr=await get('/pulls/'+args.number);
    requireForge(pr.base?.ref===info.default_branch && pr.head?.sha===args.head_sha && pr.state==='open' && !pr.merged,'PR 已变化');
    return prepared(ctx,args,info.full_name,'/'+info.full_name+'/pulls/'+args.number,'核对 PR head 和真实审核结果',
      post('repos/'+info.full_name+'/pulls/'+args.number+'/merge',{do:'merge',head_commit_id:args.head_sha,force_merge:false}));
  });
}
