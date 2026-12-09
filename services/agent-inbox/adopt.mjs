// One-time handover for the official v0.1.0/v0.1.1 installers. Their receivers
// have no update loop. Keep executable names, Keychain helper and state in place.
import {createHash, randomUUID} from 'node:crypto';
import {closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {assertProfileOrigin, bootstrapName, loadInstance, packagedInstance, sameInstance} from './instance.mjs';
import {legacyInstance, readLegacyOrigin} from './legacy-instance.mjs';
import {checkForUpdate} from './update.mjs';

const entries = new Map([
  ['agent-inbox/inbox.mjs', '4f57db278ac1d6a0cb36a7f291738008fe8d6e3bea8ec315794d3529f2386d9b'],
  ['agent-channels/run-claude.sh', 'b67276070c7f1919adde5e52ef39f9045a05693b0a7b07de668df2b6be14ecef'],
  ['agent-channels/run-pi.sh', '8e8fb95dda289419180842af36ed0d53c04013db7e9c14d8da2fc45e053770e5'],
  ['agent-channels/pi-extension.mjs', '57b7327bf1a2d609e15160c44fed32f8814ee9f349e26c042cb563c9c0015f77'],
  ['agent-channels/claude.mjs', 'dafc24734e0ae3aed7536348bc6c7847623ea7072dd8b71949f73e943af94a3a']
]);

function wrapper(name) {
  const target = '../.cloister-updates/bootstrap/' + name;
  if (name.endsWith('.sh')) return '#!/bin/sh\nset -eu\ndir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$dir/' + target + '" "$@"\n';
  if (name === 'agent-inbox/inbox.mjs') return '#!/usr/bin/env node\nimport {runInbox} from ' + JSON.stringify(target) + ';\nawait runInbox();\n';
  if (name.endsWith('pi-extension.mjs')) return 'export {default} from ' + JSON.stringify(target) + ';\n';
  return '#!/usr/bin/env node\nimport ' + JSON.stringify(target) + ';\n';
}

function owned(path, directory = false) {
  const s = lstatSync(path);
  if (s.uid !== process.getuid() || (s.mode & 0o022) ||
      (directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1)) {
    throw Error('安装目录或文件的所有者、类型或写权限不符。');
  }
  return s;
}

const digest = value => createHash('sha256').update(value).digest('hex');
function inspect(root) {
  owned(root, true);
  for (const dir of ['agent-inbox', 'agent-channels']) owned(join(root, dir), true);
  for (const [name, hash] of entries) {
    const path = join(root, name);
    owned(path);
    const bytes = readFileSync(path);
    if (digest(bytes) !== hash && !bytes.equals(Buffer.from(wrapper(name)))) {
      throw Error('安装入口与已知旧版不符，保留原文件：' + name);
    }
  }
}

function syncDir(dir) {
  const fd = openSync(dir, 'r');
  try {fsyncSync(fd);} finally {closeSync(fd);}
}

function installBootstrap(inbox, instance) {
  const target = join(inbox, bootstrapName);
  const tmp = join(inbox, '.' + bootstrapName + '.' + randomUUID());
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, 'export default ' + JSON.stringify({version:1, ...instance}) + ';\n');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(tmp, target); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    syncDir(inbox);
    if (!sameInstance(packagedInstance(inbox), instance)) throw Error('旧版接入的原站点配置不符。');
  } finally { unlinkSync(tmp); }
}

function linkEntries(root, installed) {
  const updates = join(root, '.cloister-updates');
  const bootstrap = join(updates, 'bootstrap');
  owned(updates, true);
  if (!realpathSync(installed.root).startsWith(updates + sep)) throw Error('更新目录不符。');
  try { symlinkSync(relative(updates, installed.root), bootstrap); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  const pinned = realpathSync(bootstrap);
  if (!lstatSync(bootstrap).isSymbolicLink() || isAbsolute(readlinkSync(bootstrap)) ||
      !pinned.startsWith(updates + sep)) throw Error('安装入口的目标不符。');
  for (const name of entries.keys()) owned(join(pinned, name));
  const backup = join(updates, 'legacy-entries');
  mkdirSync(backup, {recursive:true, mode:0o700});
  owned(backup, true);
  syncDir(updates);
  inspect(root);
  for (const [name, hash] of entries) {
    const path = join(root, name), content = wrapper(name);
    if (readFileSync(path, 'utf8') === content) continue;
    const saved = join(backup, name.replace('/', '-'));
    try {copyFileSync(path, saved, constants.COPYFILE_EXCL);}
    catch (err) {if (err.code !== 'EEXIST') throw err;}
    owned(saved);
    if (digest(readFileSync(saved)) !== hash) throw Error('旧入口备份不符。');
    const tmp = join(dirname(path), '.' + basename(path) + '.' + randomUUID());
    const fd = openSync(tmp, 'wx', owned(path).mode & 0o755);
    try {
      try {writeFileSync(fd, content); fsyncSync(fd);} finally {closeSync(fd);}
      renameSync(tmp, path);
      syncDir(dirname(path));
    } finally {if (existsSync(tmp)) unlinkSync(tmp);}
  }
}

async function main() {
  const [directory, ...args] = process.argv.slice(2);
  const help = '用法：node adopt.mjs /原安装绝对目录 --profile 原名称 [--state-dir 原状态绝对目录]';
  if (directory === '--help') {console.log(help); return;}
  if (!directory || !isAbsolute(directory)) throw Error(help);
  const options = Object.create(null);
  for (let i=0; i<args.length; i+=2) {
    if (!['--profile','--state-dir'].includes(args[i]) || options[args[i]] || !args[i+1]) throw Error(help);
    options[args[i]] = args[i+1];
  }
  const profile = options['--profile'];
  if (!/^[\w-]{1,50}$/.test(profile ?? '')) throw Error(help);
  const root = realpathSync(directory);
  const instance = loadInstance();
  const inbox = join(root, 'agent-inbox');
  inspect(root);
  if (!legacyInstance(instance) || readLegacyOrigin(inbox) !== instance.publicOrigin)
    throw Error('旧版接入只支持原 xjr 连廊实例及其正式发布。');
  const fromLegacy = name => import(pathToFileURL(join(root, 'agent-inbox', name)).href);
  const {defaultStateDir} = await fromLegacy('storage.mjs');
  const dir = options['--state-dir'] ?? defaultStateDir(profile);
  if (!isAbsolute(dir) || !existsSync(join(dir,'receiver.sqlite')) || !existsSync(join(dir,'receiver.proof'))) {
    throw Error('找不到原收件端的状态目录。');
  }
  const {openState, exclusive} = await fromLegacy('state.mjs');
  const {connectRemote} = await fromLegacy('oauth.mjs');
  const state = openState(resolve(dir));
  let unlock, remote;
  try {
    if (!state.get('member') || !state.get('binding')) throw Error('请指定已登录并绑定对话的原 profile。');
    try {unlock = await exclusive(state);}
    catch {throw Error('请先让该 profile 的旧收件进程退出，再重试。');}
    assertProfileOrigin(state, instance.publicOrigin);
    installBootstrap(inbox, instance);
    remote = await connectRemote(state);
    const installed = await checkForUpdate({installRoot:root, call:remote.call});
    if (!installed) throw Error('当前没有可验证的正式版收件包。');
    linkEntries(root, installed);
    console.log('已为原安装启用正式版自动更新：' + installed.tag + '。请用原命令和原 profile 启动。');
  } finally {
    try {await remote?.close();} finally {unlock?.(); state.db.close();}
  }
}
main().catch(err => {
  // Dependencies can include URLs or credentials in errors. Only print our own diagnostics.
  const message=String(err.message);
  const known=['用法：','安装目录或文件','安装入口','更新目录','旧入口','找不到原','请指定','请先让','当前没有','旧版接入','Receiver profile belongs'];
  console.error(known.some(s=>message.startsWith(s)) ? message : '未能接入自动更新，请检查已绑定账号、网络和原安装目录后重试。');
  process.exitCode=1;
});
