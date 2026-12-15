import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '@precinct/cloister-access/db'
import { field, withIndexRead, member, obj, Problem, requireProjectsEnabled, sessionToken } from './access.ts'

type Args = Record<string, any>
type Operation = {
  label: string; method?: 'GET'|'POST'|'PATCH'|'DELETE'; args?: Record<string, string>
  route: (a: Args) => string; body?: (a: Args) => Args
  owner?: boolean
}
const enc = encodeURIComponent
const project = (a: Args) => '/v1/projects/' + enc(a.project_id)
const issue = (a: Args) => project(a) + '/issues/' + enc(a.issue_id)
const user = (a: Args) => project(a) + '/members/' + enc(a.user_id)
const delivery = (a: Args) => project(a) + '/deliveries/' + enc(a.delivery_id)
const release = (a: Args) => '/v1/project/release-sources/' + enc(a.upstream_id)
const build = (a: Args) => release(a) + '/ci/' + a.build_kind + '/' + a.sha
const page = (a: Args) => a.page ? '?page=' + a.page : ''
const projectPage = (a: Args) => '/board/#/p/' + enc(a.project_id)
const I = { project_id:'id', issue_id:'id' }
const P = { project_id:'id' }
const CI = { upstream_id:'number_id', build_kind:'main|pr', sha:'sha' }
const pick = (a: Args, ...keys: string[]) => Object.fromEntries(keys.filter(k => a[k] !== undefined).map(k => [k,a[k]]))
const operations: Record<string, Operation> = {
  projects: { label:'我的项目', method:'GET', route:()=>'/v1/projects' },
  board: { label:'项目看板及成员', method:'GET', args:{...P,page:'?int'}, route:a=>project(a)+'/board' },
  issue: { label:'需求及交付记录', method:'GET', args:I, route:issue },
  file_diff: { label:'文件交付差异', method:'GET', args:{...P,delivery_id:'id'}, route:a=>delivery(a)+'/diff' },
  release_sources: { label:'发布和构建仓库', method:'GET', route:()=>'/v1/project/release-sources' },
  releases: { label:'发布版本', method:'GET', args:{upstream_id:'number_id',page:'?int'}, route:a=>release(a)+'/versions'+page(a) },
  ci: { label:'构建检查与产物', method:'GET', args:{upstream_id:'number_id',page:'?int'}, route:a=>release(a)+'/ci'+page(a) },
  ci_log: { label:'构建日志尾部', method:'GET', args:CI, route:a=>build(a)+'/log' },
  sessions: { label:'我的会话', method:'GET', route:()=>'/v1/org/sessions?mine=1' },
  session: { label:'会话概况', method:'GET', args:{session_id:'id'}, route:a=>'/v1/org/sessions/'+enc(a.session_id) },
  session_events: { label:'按原权限读取少量会话事件', method:'GET', args:{session_id:'id',offset:'?offset'},
    route:a=>'/v1/org/sessions/'+enc(a.session_id)+'/events?limit=10&offset='+(a.offset ?? 0) },
  knowledge: { label:'知识修订', method:'GET', args:{state:'?proposed|approved|rejected|all'}, route:a=>'/v1/org/knowledge/revisions?state='+(a.state ?? 'proposed') },
  knowledge_revision: { label:'知识修订详情', method:'GET', args:{revision_id:'id'}, route:a=>'/v1/org/knowledge/revisions/'+enc(a.revision_id) },
  create_project: { label:'新建项目', method:'POST', args:{name:'short'}, route:()=>'/v1/projects', body:a=>pick(a,'name') },
  add_member: { label:'添加项目成员（普通成员）', method:'POST', args:{...P,user_id:'id'}, owner:true, route:a=>project(a)+'/members', body:a=>pick(a,'user_id') },
  remove_member: { label:'移除项目成员', method:'DELETE', args:{...P,user_id:'id'}, owner:true, route:user },
  member_role: { label:'更改项目成员角色', method:'PATCH', args:{...P,user_id:'id',role:'owner|member'}, owner:true, route:user, body:a=>pick(a,'role') },
  auto_merge: { label:'调整项目自动合并设置', method:'PATCH', args:{...P,auto_merge:'bool'}, owner:true, route:project, body:a=>pick(a,'auto_merge') },
  bind_repo: { label:'绑定已有私有仓库', method:'POST', args:{...P,owner:'id',repo:'id',reviewer:'?id'}, owner:true, route:a=>project(a)+'/repos', body:a=>pick(a,'owner','repo','reviewer') },
  comment: { label:'评论需求', method:'POST', args:{...I,text:'text'}, route:a=>issue(a)+'/comments', body:a=>pick(a,'text') },
  reassign: { label:'重新分派需求', method:'POST', args:{...I,assignee:'id'}, route:a=>issue(a)+'/assign', body:a=>pick(a,'assignee') },
  confirm_issue: { label:'确认提议并派发', method:'POST', args:I, route:a=>issue(a)+'/confirm' },
  start_issue: { label:'本人确认方案并开工', method:'POST', args:I, route:a=>issue(a)+'/start' },
  return_issue: { label:'退回待确认派单', method:'POST', args:{...I,reason:'?text'}, route:a=>issue(a)+'/return', body:a=>pick(a,'reason') },
  review_delivery: { label:'评审当前交付（代码 PR 仍在 Gitea）', method:'POST',
    args:{...I,delivery_id:'id',action:'approve|changes_requested|reject',text:'?text'},
    route:a=>issue(a)+'/reviews', body:a=>pick(a,'delivery_id','action','text') },
  close_issue: { label:'关闭需求', method:'POST', args:{...I,reason:'text'}, route:a=>issue(a)+'/close', body:a=>pick(a,'reason') },
  revise_plan: { label:'要求 Index 重拟方案', method:'POST', args:{...I,generation:'int',text:'note'}, route:a=>issue(a)+'/revise-plan', body:a=>pick(a,'generation','text') },
  ci_retry: { label:'重跑指定构建', method:'POST', args:CI, route:a=>build(a)+'/retry' },
  review_knowledge: { label:'评审知识修订', method:'POST', args:{revision_id:'id',decision:'approve|reject'}, route:a=>'/v1/org/knowledge/revisions/'+enc(a.revision_id)+'/'+a.decision },
  issue_draft: { label:'起草独立 Issue（用 project_issue_draft）', route:a=>projectPage(a), args:P },
  issue_decision: { label:'确认派发、通过方案开工、退回或评审交付', route:issueBoard, args:I },
  file_delivery: { label:'查看整份文件、提交或处理交付', route:issueBoard, args:I },
  suggest_knowledge: { label:'从会话片段提为知识', route:()=>'/board/#/sessions' },
  knowledge_ui: { label:'选择会话片段提为知识及完整知识权限', route:()=>'/board/#/knowledge' },
  invite_member: { label:'创建组织邀请（领取邀请码仍须本人）', method:'POST',
    args:{org_user_id:'id',display_name:'short',department:'?short'},
    route:()=>'/v1/project/web/directory/invites',body:a=>pick(a,'org_user_id','display_name','department') },
  approve_invite_device: { label:'批准邀请登记的待审设备', method:'POST', args:{invite_id:'id'},
    route:a=>'/v1/project/web/directory/invites/'+enc(a.invite_id)+'/approve' },
  revoke_invite: { label:'撤销组织邀请', method:'DELETE', args:{invite_id:'id'},
    route:a=>'/v1/project/web/directory/invites/'+enc(a.invite_id) },
  directory: { label:'组织成员、邀请、一次性邀请码和成员审核', route:()=>'/board/#/members' },
  devices_agents: { label:'设备与审批、接入 Agent、收件端和授权管理', route:()=>'/board/#/agents' },
  gitea: { label:'新建 Gitea 仓库、Git 写入、PR 及发布操作', route:projectPage, args:P },
  org_settings: { label:'组织策略、成员准入与服务管理：由站点管理员在管理端处理', route:()=>'/board/#/members' },
}
function issueBoard(a: Args) { return projectPage(a)+'/i/'+enc(a.issue_id) }
function parse(key: string, raw: unknown) {
  if (!Object.hasOwn(operations,key)) throw new Problem(400,'unknown Index capability')
  const op = operations[key]!
  const specs = op.args ?? {}
  const input = obj(raw ?? {})
  const args: Args = Object.create(null)
  if (Object.keys(input).some(k=>!Object.hasOwn(specs,k))) throw new Problem(400,'unexpected capability argument')
  for (const [k,rule] of Object.entries(specs)) {
    const v=input[k]
    if (rule.startsWith('?') && v == null) continue
    const t=rule.replace(/^\?/,'')
    if (t === 'bool' ? typeof v !== 'boolean'
      : t === 'int' || t === 'offset' ? !Number.isInteger(v) || v < (t==='offset'?0:1) || v > 1000000
      : t === 'id' ? typeof v !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:@-]{0,127}$/.test(v)
      : t === 'number_id' ? typeof v !== 'string' || !/^[1-9][0-9]{0,18}$/.test(v)
      : t === 'sha' ? typeof v !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)
      : t.includes('|') ? !t.split('|').includes(v)
      : false) throw new Problem(400,'invalid '+k)
    args[k] = ['short','text','note'].includes(t) ? field(v,k,t==='short'?200:t==='note'?2000:12000) : v
  }
  return { op,args,path:op.route(args) }
}
const pageLink = (base: string | undefined, path: string) => base ? new URL(path, base).href : path

export function registerIndexCapabilities(app: FastifyInstance, db: Db, auth: (req:FastifyRequest)=>Promise<string>,
  serviceAuth: (req:FastifyRequest)=>void, board: string|undefined) {
  const catalog = () => Object.entries(operations).map(([id,o])=>({
    id,label:o.label,mode:!o.method?'board':o.method==='GET'?'read':'confirm',inputs:o.args ?? {},
  }))
  async function call(actor: string, input: unknown) {
    const b = obj(input)
    if (actor==='org:bot' || !(await db.query('SELECT 1 FROM users WHERE org_user_id=$1 AND left_at IS NULL',[actor])).rowCount)
      throw new Problem(403,'active member required')
    await requireProjectsEnabled(db)
    if (b.operation === 'catalog') return { capabilities:catalog() }
    const operation=field(b.operation,'operation',60)
    const {op,args,path}=parse(operation,b.arguments)
    if (args.project_id) await member(db,args.project_id,actor,op.owner)
    if (!op.method) return { mode:'board',label:op.label,url:pageLink(board,path) }
    if (op.method === 'GET') {
      const r=await withIndexRead(actor,path,token=>app.inject({method:'GET',url:path,headers:{'x-cloister-index-read':token}}))
      if (r.statusCode>=400) throw new Problem(r.statusCode,'当前账号无法读取此资源或服务暂不可用')
      // A project board can contain years of bodies and event records. Give the model a page of summaries, not the entire dump.
      if (operation==='board') {
        const full=r.json(), offset=((args.page ?? 1)-1)*30
        const data={...pick(full,'members','repos','viewer_id','assignable'),
          total:full.issues.length, next_page: offset+30<full.issues.length?(args.page ?? 1)+1:null,
          issues:full.issues.slice().reverse().slice(offset,offset+30)
            .map((i:Args)=>pick(i,'id','title','state','creator','assignee','kind','generation','updated_at','dispatch_status'))}
        if (Buffer.byteLength(JSON.stringify(data))>128*1024) throw new Problem(413,'结果过大，请在看板查看')
        return {mode:'read',data}
      }
      if (Buffer.byteLength(r.payload)>128*1024) throw new Problem(413,'结果过大，请在看板查看')
      return { mode:'read', data:r.json() }
    }
    const trigger=field(b.trigger_id,'trigger_id',128)
    const snapshot=args.issue_id ? (await db.query(
      'SELECT generation,state,assignee FROM issues WHERE id=$1 AND project_id=$2',[args.issue_id,args.project_id])).rows[0] : null
    if (args.issue_id && !snapshot) throw new Problem(404,'需求不存在')
    const row=(await db.query(
      `INSERT INTO index_actions(id,actor,trigger_id,operation,args,issue_snapshot) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT(actor,trigger_id,operation) DO NOTHING RETURNING id,args,state,expires_at`,
      [randomUUID(),actor,trigger,operation,JSON.stringify(args),snapshot?JSON.stringify(snapshot):null])).rows[0] ??
      (await db.query('SELECT id,args,state,expires_at FROM index_actions WHERE actor=$1 AND trigger_id=$2 AND operation=$3',[actor,trigger,operation])).rows[0]
    if (!row || !isDeepStrictEqual(row.args,{...args})) throw new Problem(409,'本条消息已有不同内容的提议，请重新发送指令')
    return { mode:'confirm',label:op.label,state:row.state,expires_at:row.expires_at,url:pageLink(board,'/board/#/index-action/'+row.id) }
  }
  app.post('/v1/project/index-capabilities',async req=>call(await auth(req),req.body))
  app.post('/internal/v1/project/index-capabilities',async req=>{
    serviceAuth(req)
    return call(field(obj(req.body).org_user_id,'org_user_id',128),req.body)
  })
  const route='/v1/project/index-actions/:action'
  async function owned(req:FastifyRequest) {
    // Only a signed-in browser may review or execute a proposal. Never accept an engine/device bearer.
    if (!board || req.headers.authorization || !sessionToken(req)) throw new Problem(401,'请本人登录连廊看板')
    const actor=await auth(req)
    const id=(req.params as Record<string,string>).action ?? ''
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Problem(404,'提议不存在')
    const row=(await db.query(
      'SELECT *,expires_at>now() AS valid FROM index_actions WHERE id::text=$1 AND actor=$2',[id,actor])).rows[0]
    if (!row) throw new Problem(404,'提议不存在')
    return {actor,id,row}
  }
  app.get(route,async(req,reply)=>{
    const {row}=await owned(req)
    const {op}=parse(row.operation,row.args)
    reply.header('cache-control','private, no-store')
    const target:Args={}
    if (row.args.project_id) {
      const visible=(await db.query(
        'SELECT p.name FROM projects p JOIN project_members m ON m.project_id=p.id WHERE p.id=$1 AND m.user_id=$2',
        [row.args.project_id,row.actor])).rows[0]
      if (visible) target.project=visible.name
      if (visible && row.args.issue_id) {
        const issue=(await db.query('SELECT title FROM issues WHERE project_id=$1 AND id=$2',[row.args.project_id,row.args.issue_id])).rows[0]
        if (issue) target.issue=issue.title
      }
    }
    return {label:op.label, parameters:row.args, target, before:row.issue_snapshot,
      state:row.valid?row.state:'expired',expires_at:row.expires_at}
  })
  app.post(route+'/confirm',async(req,reply)=>{
    const {actor,id,row}=await owned(req) // auth() enforces same-origin mutation header.
    const {op,args,path}=parse(row.operation,row.args)
    if (!op.method || op.method==='GET') throw new Problem(409,'此提议不可执行')
    const locked=await db.query(`UPDATE index_actions SET state='executing'
      WHERE id=$1 AND actor=$2 AND state='pending' AND expires_at>now()`,[id,actor])
    if (!locked.rowCount) throw new Problem(409,'提议已处理、正在执行或已过期')
    let status:'applied'|'failed'|'unknown'='unknown'
    try {
      // Reuse the browser session and original handler: permissions, state guards and audit all run again.
      const payload=row.operation==='ci_retry'?{request_id:id}
        : row.issue_snapshot ? {...op.body?.(args),index_snapshot:row.issue_snapshot} : op.body?.(args)
      const r=await app.inject({method:op.method,url:path,headers:{
        cookie:req.headers.cookie!, 'x-cloister-web':'1',
        ...(payload ? {'content-type':'application/json'} : {}),
      },...(payload?{payload}:{})})
      status=r.statusCode<300?'applied':r.statusCode<500?'failed':'unknown'
      if (status!=='applied') throw new Problem(r.statusCode, status==='unknown'?'结果不确定，请检查原页面，不要重复提交':'原操作未通过现有权限、参数或状态检查')
      const result = r.payload ? r.json() : null
      const target = row.operation==='create_project' && typeof result?.id==='string'
        ? pageLink(board,projectPage({project_id:result.id})) : undefined
      return reply.header('cache-control','private, no-store').send({state:status,...(target?{url:target}:{})})
    } finally {
      await db.query('UPDATE index_actions SET state=$2,finished_at=now() WHERE id=$1 AND state=\'executing\'',[id,status])
    }
  })
}
