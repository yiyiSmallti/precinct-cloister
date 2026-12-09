import {one} from './store.mjs';
import { instance } from './instance.mjs';

const { gitea } = instance();
const api = gitea.apiUrl + '/api/v1';
const catalog = gitea.repositories === undefined ? undefined : new Map(gitea.repositories.map(r => [r.fullName, r]));
export class Failure extends Error {
  constructor(message,status=403) { super(message);this.status=status; }
}
export function need(ok,message='Outside delegation or insufficient Gitea permission') {
  if (!ok) throw new Failure(message);
}
const matches = (actor, account) => actor?.id === account.id && actor.login === account.login;
const mappedHuman = actor => gitea.humans.find(account => matches(actor, account));
export const human = actor => Boolean(mappedHuman(actor));
export function canLogin(actor,token) {
  if (!Number.isSafeInteger(actor?.id) || actor.id < 1 || typeof actor.login !== 'string' ||
      !actor.login || actor.prohibit_login || actor.active === false) return false;
  if (actor.is_admin === false) return true;
  return actor.is_admin === true && typeof token?.accessToken === 'string' && token.accessToken.length > 0 &&
    mappedHuman(actor)?.allowAdminOAuth === true;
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
  need(canLogin(actor,token));
  const botPat = typeof token === 'string' && actor.is_admin === false;
  const isReviewer = botPat && matches(actor, gitea.reviewer);
  const isCi = botPat && matches(actor, gitea.ci);
  const get=path=>apiCall(token,'GET',path);
  const account = mappedHuman(actor);
  const interactiveHuman = Boolean(account) && typeof token?.accessToken === 'string';
  const canWrite = interactiveHuman && token.writeUid === actor.id;
  async function manager(org) {
    const info=await get('/orgs/'+org);
    need(one('SELECT 1 FROM delegate WHERE org=? AND actor=?',info.id,actor.id));
    need((await get('/users/'+actor.login+'/orgs/'+org+'/permissions')).is_owner===true);
    return info;
  }
  function checkCatalog(info,write) {
    const entry = catalog.get(info.full_name);
    need(entry && entry.id === info.id && entry.ownerId === info.owner?.id);
    if (write) need(canWrite && entry.writers.includes(account.member));
  }
  async function repository(owner,repo,write=false) {
    const path='/repos/'+owner+'/'+repo;
    const info=await get(path);
    need(info.private === true && info.full_name === owner+'/'+repo && info.permissions?.pull === true &&
      Number.isSafeInteger(info.id) && info.id > 0 && Number.isSafeInteger(info.owner?.id) && info.owner.id > 0);
    if (catalog !== undefined) {
      checkCatalog(info,write);
    } else if (!one('SELECT 1 FROM personal WHERE repo=? AND owner=?',info.id,info.owner.id)) {
      need(one('SELECT 1 FROM delegate WHERE org=?',info.owner.id));
      if (!(matches(actor,gitea.reviewer) && one('SELECT 1 FROM managed_repo WHERE id=? AND org=?',info.id,info.owner.id)))
        await get('/orgs/'+owner+'/members/'+actor.login);
    }
    if (write) need(interactiveHuman && info.permissions.push===true && !info.archived && !info.mirror);
    return {path,info};
  }
  // The caller's PAT must satisfy both the service identity and the repository capability.
  function botGrant(r) {
    const grant = gitea.botRepositories.find(repo => repo.fullName === r.info.full_name &&
      repo.id === r.info.id && repo.ownerId === r.info.owner?.id);
    need(grant && r.path === '/repos/' + grant.fullName && r.info.private === true &&
      r.info.permissions?.pull === true && !r.info.archived && !r.info.mirror);
    return grant;
  }
  async function ciStatus(r,sha,state,description) {
    const { ciContext } = botGrant(r);
    need(isCi && ciContext);
    need(/^[a-f0-9]{40}$/.test(sha) && ['pending','success','failure','error'].includes(state));
    need((await get(r.path+'/git/commits/'+sha)).sha===sha);
    const result=await apiCall(token,'POST',r.path+'/statuses/'+sha,{context:ciContext,state,description});
    return {id:result.id,context:result.context,state:result.status ?? result.state};
  }
  async function reviewComment(r,number,body,commentId) {
    need(isReviewer && botGrant(r).review === true);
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
  function writeRepository(r,method,suffix,body) {
    if (catalog !== undefined) checkCatalog(r.info,true);
    need(canWrite && r.info.permissions?.push===true && !r.info.archived && !r.info.mirror,
      'This operation requires explicit human OAuth write consent and repository write permission');
    need(r.path==='/repos/'+r.info.full_name && suffix.startsWith('/') && !suffix.startsWith('//'));
    return apiCall(token,method,r.path+suffix,body);
  }
  return {actor,get,manager,repository,interactiveHuman,canWrite,writeRepository,ciStatus,reviewComment,isCi,isReviewer};
}
