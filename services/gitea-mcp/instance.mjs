// This is operator-selected public policy. Tokens and client secrets stay in their existing stores.
import { existsSync, readFileSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';

const defaultFile = '/etc/cloister/instance.json';
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
function valid(condition, field) {
  if (!condition) throw new Error('Invalid Cloister instance configuration: ' + field);
}
function object(value, field, keys) {
  valid(value !== null && typeof value === 'object' && !Array.isArray(value), field);
  valid(Object.keys(value).every(k => keys.includes(k)), field + ' fields');
  return value;
}
function array(value, field) {
  valid(Array.isArray(value), field);
  return value;
}
function uid(value, field) {
  valid(Number.isSafeInteger(value) && value > 0, field);
  return value;
}
function login(value, field) {
  valid(typeof value === 'string' && namePattern.test(value), field);
  return value;
}
function fullName(value, field) {
  valid(typeof value === 'string' && value.split('/').length === 2 &&
    value.split('/').every(part => namePattern.test(part)) && !value.endsWith('.git'), field);
  return value;
}
function endpoint(value, field, external, originOnly = false) {
  valid(typeof value === 'string' && value.trim() === value && /^https?:\/\//i.test(value) && !/[\\\s?#]/.test(value), field);
  let url;
  try { url = new URL(value); } catch { valid(false, field); }
  valid(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, field);
  if (external) valid(url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), field + ' requires HTTPS');
  if (originOnly) valid(url.pathname === '/', field + ' must be an origin');
  return originOnly ? url.origin : url.href.replace(/\/$/, '');
}
function unique(values, field) { valid(new Set(values).size === values.length, field + ' must be unique'); }
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function bot(row, field) {
  object(row, field, ['id','login']);
  return { id: uid(row.id, field+'.id'), login: login(row.login, field+'.login') };
}
export function loadInstance(file = process.env.CLOISTER_INSTANCE_FILE ?? defaultFile) {
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('Cannot load Cloister instance configuration; set CLOISTER_INSTANCE_FILE to an operator-provided JSON file'); }
  object(raw, 'instance', ['version','publicOrigin','accessUrl','projectUrl','gitea','receiver','boardMembers','trustedHttpOrigins','preview']);
  valid(raw.version === 1, 'version');
  const trustedHttp = array(raw.trustedHttpOrigins === undefined ? [] : raw.trustedHttpOrigins, 'trustedHttpOrigins').map(value => {
    const origin = endpoint(value, 'trustedHttpOrigins', false, true);
    valid(origin.startsWith('http://'), 'trustedHttpOrigins must list HTTP origins');
    return origin;
  });
  unique(trustedHttp, 'trusted HTTP origins');
  function upstream(value, field) {
    const normalized = endpoint(value, field, false);
    const url = new URL(normalized);
    valid(url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      trustedHttp.includes(url.origin), field + ' requires HTTPS or a configured trusted HTTP origin');
    return normalized;
  }
  const g = object(raw.gitea,'gitea',['webUrl','apiUrl','humans','reviewer','ci','projectReader','keychainLogin','readerIds','repositories','botRepositories']);
  const humans = array(g.humans,'gitea.humans').map(row => {
    object(row,'human',['member','login','id','allowAdminOAuth']);
    if (row.allowAdminOAuth !== undefined) valid(typeof row.allowAdminOAuth === 'boolean','human.allowAdminOAuth');
    valid(typeof row.member === 'string' && row.member.length > 0 && row.member.length <= 128 && row.member.trim() === row.member && !/[\x00-\x1f\x7f]/.test(row.member),'human.member');
    return {member:row.member, login:login(row.login,'human.login'), id:uid(row.id,'human.id'), allowAdminOAuth:row.allowAdminOAuth===true};
  });
  const reviewer = bot(g.reviewer,'gitea.reviewer'), ci = bot(g.ci,'gitea.ci');
  const keychainLogin = g.keychainLogin === undefined ? undefined : login(g.keychainLogin,'gitea.keychainLogin');
  const projectReader = g.projectReader === undefined ? undefined : bot(g.projectReader,'gitea.projectReader');
  const serviceAccounts = projectReader ? [reviewer,ci,projectReader] : [reviewer,ci];
  const readerIds = array(g.readerIds,'gitea.readerIds').map(id => uid(id,'reader UID'));
  unique(readerIds,'reader UIDs'); unique(humans.map(h => h.member.toLowerCase()),'members');
  unique([...humans,...serviceAccounts].map(a => a.id),'human and bot UIDs');
  unique([...humans,...serviceAccounts].map(a => a.login.toLowerCase()),'human and bot logins');
  valid(humans.every(h => !readerIds.includes(h.id)),'human UID also configured as reader');
  const botRepositories = array(g.botRepositories,'gitea.botRepositories').map(row => {
    object(row,'bot repository',['fullName','id','ownerId','ciContext','review']);
    if (row.ciContext !== undefined) valid(typeof row.ciContext === 'string' && row.ciContext.trim() === row.ciContext &&
      row.ciContext.length > 0 && row.ciContext.length <= 255 && !/[\x00-\x1f\x7f]/.test(row.ciContext),'CI context');
    if (row.review !== undefined) valid(typeof row.review === 'boolean','review');
    return {fullName:fullName(row.fullName,'repository name'), id:uid(row.id,'repository ID'), ownerId:uid(row.ownerId,'owner ID'),
      ...(row.ciContext !== undefined ? {ciContext:row.ciContext} : {}), review:row.review === true};
  });
  unique(botRepositories.map(r => r.id),'repository IDs');
  unique(botRepositories.map(r => r.fullName.toLowerCase()),'repository names');
  let repositories;
  if (g.repositories !== undefined) {
    repositories = array(g.repositories,'gitea.repositories').map(row => {
      object(row,'repository',['fullName','id','ownerId','writers']);
      const writers = array(row.writers,'repository.writers');
      valid(writers.every(member => humans.some(human => human.member === member)), 'unknown repository writer');
      unique(writers,'repository writers');
      return {fullName:fullName(row.fullName,'repository name'), id:uid(row.id,'repository ID'),
        ownerId:uid(row.ownerId,'owner ID'), writers};
    });
    unique(repositories.map(r => r.id),'catalog repository IDs');
    unique(repositories.map(r => r.fullName.toLowerCase()),'catalog repository names');
    for (const b of botRepositories) valid(repositories.some(r => r.id===b.id && r.ownerId===b.ownerId &&
      r.fullName===b.fullName),'bot repository outside catalog');
  }
  let boardMembers;
  if (raw.boardMembers !== undefined) {
    const map = raw.boardMembers;
    valid(map && typeof map === 'object' && !Array.isArray(map), 'boardMembers');
    for (const [id, member] of Object.entries(map)) {
      valid(/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) && typeof member === 'string' &&
        member.length > 0 && member.length <= 128 && member.trim() === member && !/[\x00-\x1f\x7f]/.test(member), 'boardMembers entry');
    }
    unique(Object.values(map).map(member => member.toLowerCase()), 'board member mappings');
    for (const actor of humans) valid(map[actor.id] === actor.member,'Git human and board member mapping disagree');
    boardMembers = map;
  }
  let receiver;
  if (raw.receiver !== undefined) {
    object(raw.receiver,'receiver',['repo','publicKey']);
    const repo = fullName(raw.receiver.repo,'receiver.repo');
    valid(typeof raw.receiver.publicKey === 'string' && /^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(raw.receiver.publicKey),'receiver.publicKey');
    let key;
    try { key=createPublicKey(raw.receiver.publicKey); } catch { valid(false,'receiver.publicKey'); }
    valid(key.asymmetricKeyType==='ed25519','receiver.publicKey must be Ed25519');
    receiver={repo,publicKey:raw.receiver.publicKey};
  }
  let preview;
  if (raw.preview !== undefined) {
    const p = object(raw.preview, 'preview', ['mode', 'controllerUrl', 'publicOrigin', 'enterPath', 'defaultAppPath']);
    valid(p.mode === 'cookie-switch' || p.mode === 'subdomain', 'preview.mode');
    const controllerUrl = upstream(p.controllerUrl, 'preview.controllerUrl');
    const previewOrigin = p.publicOrigin === undefined
      ? endpoint(raw.publicOrigin, 'publicOrigin', true, true)
      : endpoint(p.publicOrigin, 'preview.publicOrigin', true, true);
    const enterPath = p.enterPath === undefined ? '/__preview/enter' : p.enterPath;
    valid(typeof enterPath === 'string' && enterPath.startsWith('/') && !/[\s?#\\]/.test(enterPath), 'preview.enterPath');
    const defaultAppPath = p.defaultAppPath === undefined ? '/' : p.defaultAppPath;
    valid(typeof defaultAppPath === 'string' && defaultAppPath.startsWith('/') && !/[\s?#\\]/.test(defaultAppPath), 'preview.defaultAppPath');
    preview = { mode: p.mode, controllerUrl, publicOrigin: previewOrigin, enterPath, defaultAppPath };
  }
  return freeze({version:1,publicOrigin:endpoint(raw.publicOrigin,'publicOrigin',true,true),
    projectUrl:upstream(raw.projectUrl,'projectUrl'),accessUrl:upstream(raw.accessUrl,'accessUrl'),
    gitea:{webUrl:endpoint(g.webUrl,'gitea.webUrl',true),apiUrl:upstream(g.apiUrl,'gitea.apiUrl'),humans,reviewer,ci,projectReader,keychainLogin,readerIds,botRepositories,...(repositories ? {repositories} : {})},
    ...(boardMembers ? {boardMembers} : {}), ...(receiver ? {receiver} : {}), ...(preview ? {preview} : {})});
}
let configured;
export function instance() { return configured ??= loadInstance(); }

// Project also supports deployments without MCP or a receiver. An explicitly selected file is always required.
export function optionalInstance(env = process.env) {
  if (env.CLOISTER_INSTANCE_FILE !== undefined) return loadInstance(env.CLOISTER_INSTANCE_FILE);
  return existsSync(defaultFile) ? loadInstance(defaultFile) : undefined;
}
