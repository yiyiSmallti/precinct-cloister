import {readFile} from 'node:fs/promises';
import {z} from 'zod';
import {ProjectError} from './project.mjs';

const component = '[A-Za-z0-9][A-Za-z0-9_.-]{0,79}';
export const fullName = z.string().regex(new RegExp('^' + component + '/' + component + '$'));
export const orgName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,35}$/);
export const repoName = z.string().regex(new RegExp('^' + component + '$'));
const numberId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const manifest = z.object({
  version:z.literal(1),
  grants:z.array(z.object({
    member:z.string().min(1),
    projectId:z.string().uuid(),
    actor:repoName,
    actorId:numberId,
    token:z.string().regex(/^[A-Fa-f0-9]{40}$/),
    repositories:z.array(z.object({id:numberId,ownerId:numberId,name:fullName}).strict()),
    provisionOrg:orgName.optional()
  }).strict())
}).strict();

export function requireForge(ok, message) {
  if (!ok) throw new ProjectError(message);
}

export async function grantFor(member, projectId, gitea) {
  let config;
  try {
    const file = process.env.CLOISTER_MCP_FORGE_GRANTS_FILE || '/run/cloister-mcp/forge/grants.json';
    config = manifest.parse(JSON.parse(await readFile(file,'utf8')));
  } catch {
    throw new ProjectError('Git 专属委派配置不可用');
  }
  // Re-read on every call so withdrawing a grant also affects existing MCP sessions.
  // Reject ambiguous credentials globally, including two member names pointing at one service account.
  for (const key of ['member','actorId','token']) {
    const values = config.grants.map(g => g[key]);
    requireForge(new Set(values).size === values.length,'Git 专属委派配置冲突');
  }
  const grant = config.grants.find(g => g.member === member && g.projectId === projectId);
  requireForge(grant,'当前成员在该项目没有 Git 自动化委派');
  requireForge(gitea.readerIds.includes(grant.actorId) &&
    !gitea.humans.some(human => human.id === grant.actorId || human.login.toLowerCase() === grant.actor.toLowerCase()),'Git 读取必须使用指定服务身份');
  return grant;
}

export async function forgeRead(gitea,grant,path) {
  const api = gitea.apiUrl.replace(/\/$/, '') + '/api/v1';
  const result = await fetch(api+path,{
    headers:{Authorization:'token '+grant.token}, redirect:'error', signal:AbortSignal.timeout(15000)
  });
  if (!result.ok) {
    await result.body?.cancel();
    throw new ProjectError('Git 身份无权读取目标，或目标不可用（HTTP '+result.status+'）');
  }
  return result.json();
}
