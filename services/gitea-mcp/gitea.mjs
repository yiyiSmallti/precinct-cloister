import {one} from './store.mjs';

const api='http://127.0.0.1:13000/api/v1';
export class Failure extends Error {
  constructor(message,status=403) { super(message);this.status=status; }
}
export function need(ok,message='Outside delegation or insufficient Gitea permission') {
  if (!ok) throw new Failure(message);
}
export const human=actor=>actor?.id===1 && actor.login==='rc001';
export function canLogin(actor,token) {
  return Number.isSafeInteger(actor?.id) && actor.id>0 && !actor.prohibit_login && actor.active!==false &&
    (actor.is_admin===false || (actor.is_admin===true && human(actor) && typeof token?.accessToken==='string'));
}
async function apiCall(token,method,path,data) {
  const authorization=typeof token==='string'?'token '+token:'Bearer '+token.accessToken;
  const res=await fetch(api+path,{method,headers:{Authorization:authorization,'Content-Type':'application/json'},
    body:data===undefined?undefined:JSON.stringify(data),redirect:'error',signal:AbortSignal.timeout(20000)});
  if (!res.ok) {await res.body?.cancel();throw new Failure('Gitea rejected the operation (HTTP '+res.status+')',res.status);}
  const body=await res.text();
  return body?JSON.parse(body):null;
}
export const identityOf=token=>apiCall(token,'GET','/user');

export function context(token,actor) {
  // /user is rechecked for every MCP request. Gitea keeps the numeric ID across account renames.
  const isReviewer=typeof token==='string' && actor.id===3 && actor.is_admin===false;
  const isCi=typeof token==='string' && actor.id===2 && actor.login==='workbench-ci' && actor.is_admin===false;
  const get=path=>apiCall(token,'GET',path);
  const interactiveHuman=human(actor) && typeof token?.accessToken==='string';
  async function manager(org) {
    const info=await get('/orgs/'+org);
    need(one('SELECT 1 FROM delegate WHERE org=? AND actor=?',info.id,actor.id));
    need((await get('/users/'+actor.login+'/orgs/'+org+'/permissions')).is_owner===true);
    return info;
  }
  async function repository(owner,repo,write=false) {
    const path='/repos/'+owner+'/'+repo;
    const info=await get(path);
    need(info.private && info.full_name===owner+'/'+repo && info.permissions?.pull===true);
    if (!one('SELECT 1 FROM personal WHERE repo=? AND owner=?',info.id,info.owner.id)) {
      need(one('SELECT 1 FROM delegate WHERE org=?',info.owner.id));
      if (!(actor.id===3 && one('SELECT 1 FROM managed_repo WHERE id=? AND org=?',info.id,info.owner.id)))
        await get('/orgs/'+owner+'/members/'+actor.login);
    }
    if (write) need(interactiveHuman && info.permissions.push===true && !info.archived && !info.mirror);
    return {path,info};
  }
  // These are the only Gitea mutations exported by this service. A PAT session must belong
  // to the individual bot itself. Neither route borrows a credential from the host.
  function botGrant(r,allowed) {
    need(allowed &&
      r.info.id===2 && r.info.owner.id===1 && r.info.full_name==='rc001/gxqt-fdyworkbench' &&
      r.path==='/repos/rc001/gxqt-fdyworkbench' && !r.info.archived && !r.info.mirror);
  }
  async function ciStatus(r,sha,state,description) {
    botGrant(r,isCi);
    need(/^[a-f0-9]{40}$/.test(sha) && ['pending','success','failure','error'].includes(state));
    need((await get(r.path+'/git/commits/'+sha)).sha===sha);
    const result=await apiCall(token,'POST',r.path+'/statuses/'+sha,{context:'workbench/ci',state,description});
    return {id:result.id,context:result.context,state:result.status ?? result.state};
  }
  async function reviewComment(r,number,body,commentId) {
    botGrant(r,isReviewer);
    need(Number.isSafeInteger(number) && number>0 && body.trim());
    const pr=await get(r.path+'/pulls/'+number);
    need(pr.number===number && pr.state==='open' && pr.base?.repo?.id===r.info.id,'Expected an open PR in the authorized repository');
    let result;
    if (commentId!==undefined) {
      need(Number.isSafeInteger(commentId) && commentId>0);
      // Gitea edits by global comment ID. Bind that ID to this PR and author using its scoped list.
      let owned=false;
      for (let page=1;!owned;page++) {
        const comments=await get(r.path+'/issues/'+number+'/comments?limit=50&page='+page);
        if (!comments.length) break;
        owned=comments.some(c=>c.id===commentId && c.user?.id===actor.id);
      }
      need(owned,'Comment is not a review comment owned by this bot on this PR');
      result=await apiCall(token,'PATCH',r.path+'/issues/comments/'+commentId,{body});
    } else result=await apiCall(token,'POST',r.path+'/issues/'+number+'/comments',{body});
    return {id:result.id,author:result.user?.login,number};
  }
  const canWrite=interactiveHuman && token.writeUid===actor.id;
  function writeRepository(r,method,suffix,body) {
    need(canWrite && r.info.permissions?.push===true && !r.info.archived && !r.info.mirror,
      'This operation requires explicit human OAuth write consent and repository write permission');
    need(r.path==='/repos/'+r.info.full_name && suffix.startsWith('/') && !suffix.startsWith('//'));
    return apiCall(token,method,r.path+suffix,body);
  }
  return {actor,get,manager,repository,interactiveHuman,canWrite,writeRepository,ciStatus,reviewComment,isCi,isReviewer};
}
