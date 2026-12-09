// Run with node update-qa.mjs. All release keys, npm homes, install roots and
// MCP replies in this exercise are disposable. The publisher is the real one.
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {gzipSync, gunzipSync} from 'node:zlib';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const base64 = bytes => bytes.toString('base64');
const load = root => import(pathToFileURL(join(root, 'agent-inbox/update.mjs')).href);
const script = import.meta.filename;
const repo = resolve(dirname(script), '../..');

async function worker(root, fixture) {
  const {checkForUpdate} = await load(root);
  const {envelope, data} = JSON.parse(fs.readFileSync(fixture));
  const active = await checkForUpdate({installRoot: root, call: async name => {
    if (name === 'cloister_receiver_release') return envelope;
    assert.equal(name, 'cloister_receiver_package');
    console.log('downloading');
    for await (const _ of process.stdin) { /* Parent controls the download boundary. */ }
    return {data};
  }});
  console.log(JSON.stringify(active));
}

async function run(tmp) {
  const root = join(tmp, 'installation');
  const source = join(tmp, 'source');
  const archive = join(tmp, 'receiver.tar.gz');
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const repoName = 'fixture/cloister-receivers';
  const profile = {version:1, publicOrigin:'https://receiver.fixture.invalid:8443',
    receiver:{repo:repoName, publicKey:publicKey.export({type:'spki',format:'pem'})}};
  const instanceFile = join(tmp, 'instance.json');
  const foreignFile = join(tmp, 'foreign.json');
  const disabledFile = join(tmp, 'disabled.json');
  fs.writeFileSync(instanceFile, JSON.stringify(profile));
  fs.writeFileSync(foreignFile, JSON.stringify({...profile, publicOrigin:'https://other.fixture.invalid'}));
  fs.writeFileSync(disabledFile, JSON.stringify({version:1, publicOrigin:profile.publicOrigin}));
  for (const adapter of ['agent-inbox', 'agent-channels']) {
    const input = join(repo, 'services', adapter);
    const dir = join(source, 'services', adapter);
    fs.mkdirSync(join(dir, 'npm'), {recursive: true});
    const entries = fs.readFileSync(join(input, 'RELEASE_FILES'), 'utf8').trim().split('\n');
    for (const name of [...entries, 'RELEASE_FILES']) {
      if (name !== 'receiver-instance.mjs') fs.copyFileSync(join(input, name), join(dir, name));
    }
  }
  const inbox = join(source, 'services/agent-inbox');
  // Exercise both real lockfiles and prove lifecycle hooks are suppressed.
  const npmPackage = join(inbox, 'npm/package.json');
  const pkg = JSON.parse(fs.readFileSync(npmPackage));
  fs.writeFileSync(npmPackage, JSON.stringify({...pkg, scripts: {...pkg.scripts, postinstall: 'exit 1'}}));
  fs.cpSync(join(source, 'services'), root, {recursive: true});
  fs.writeFileSync(join(root, 'agent-inbox/receiver-instance.mjs'), 'export default ' + JSON.stringify(profile) + ';\n');
  const helper = join(root, 'agent-inbox/bin/keychain');
  fs.mkdirSync(dirname(helper));
  fs.writeFileSync(helper, 'original helper', {mode: 0o500});
  const helperStat = fs.statSync(helper);
  const {checkForUpdate, activeInstall} = await load(root);
  assert.equal(activeInstall(root), null);
  assert.ok(!fs.existsSync(join(root, '.cloister-updates')));
  const pack = (file = instanceFile) => {
    execFileSync('python3', [join(repo, 'deploy/xjr-cloister/package-receivers.py'), archive,
      '--source-root', source, '--instance-file', file]);
    return fs.readFileSync(archive);
  };
  const first = pack();
  const manifest = (bytes, tag, id) => ({
    schema: 1, repo: repoName, tag, commit: 'a'.repeat(40),
    release_id: id, sha256: hash(bytes), size: bytes.length
  });
  const envelope = (raw, key = privateKey) => ({
    payload: base64(raw), signature: base64(sign(null, raw, key))
  });
  const signed = row => envelope(Buffer.from(JSON.stringify(row)));
  let downloads = 0;
  function check(env, response, expectedSha) {
    return checkForUpdate({installRoot: root, call: async (name, args) => {
      if (name === 'cloister_receiver_release') {
        assert.deepEqual(args, {});
        return env;
      }
      assert.equal(name, 'cloister_receiver_package');
      assert.deepEqual(args, {sha256: expectedSha});
      downloads++;
      return response;
    }});
  }
  function apply(row, bytes) {
    return check(signed(row), {data: base64(bytes)}, row.sha256);
  }
  const v1 = manifest(first, 'v0.1.2', 12);
  const initial = await apply(v1, first);
  assert.deepEqual(initial, {root: join(fs.realpathSync(root), '.cloister-updates/versions', v1.sha256),
    tag: v1.tag, commit: v1.commit, sha256: v1.sha256});
  assert.deepEqual(activeInstall(root), initial);
  assert.ok(fs.statSync(join(initial.root, 'agent-inbox/adopt.mjs')).isFile());
  assert.ok(!fs.existsSync(join(initial.root, 'agent-inbox/bin/keychain')));
  // An already registered digest must not invoke the installation probe again.
  const probe = join(root, 'agent-inbox/update-probe.mjs');
  fs.renameSync(probe, probe + '.held');
  assert.deepEqual(await apply(v1, first), initial);
  const v2 = {...v1, tag: 'v0.1.10', release_id: 20, commit: 'b'.repeat(40)};
  const active = await apply(v2, first);
  fs.renameSync(probe + '.held', probe);
  assert.equal(downloads, 1);
  assert.deepEqual(active, {...initial, tag: v2.tag, commit: v2.commit});
  assert.deepEqual(activeInstall(root), active);
  console.log('PASS initial install, published layout, same digest, numeric version ordering');

  let rejected = 0;
  async function reject(promise, reason) {
    await assert.rejects(promise, reason);
    assert.deepEqual(activeInstall(root), active);
    rejected++;
  }
  const next = {...v2, tag: 'v0.2.0', release_id: 21};
  for (const file of [foreignFile, disabledFile]) {
    const bytes = pack(file);
    await reject(apply(manifest(bytes, next.tag, next.release_id), bytes), /different instance or release issuer/);
  }
  assert.equal(downloads, 3);
  const disabledRoot = join(tmp, 'no-updates');
  fs.mkdirSync(disabledRoot);
  const disabledArchive = join(tmp, 'disabled.tar.gz');
  fs.writeFileSync(disabledArchive, pack(disabledFile));
  execFileSync('tar', ['-xzf', disabledArchive, '-C', disabledRoot]);
  assert.equal(await checkForUpdate({installRoot:disabledRoot, call(){
    assert.fail('an installation with no release issuer must not ask the remote for one');
  }}), null);
  assert.equal(activeInstall(disabledRoot), null);
  assert.ok(!fs.existsSync(join(disabledRoot, '.cloister-updates')));
  const bootstrapFile = join(disabledRoot, 'agent-inbox/receiver-instance.mjs');
  const loader = pathToFileURL(join(disabledRoot, 'agent-inbox/instance.mjs')).href;
  const readProfile = [process.execPath, '--input-type=module', '-e',
    'const {loadInstance}=await import(process.argv[1]);console.log(JSON.stringify(loadInstance()));', loader];
  const loaderOptions = {encoding:'utf8', env:{...process.env,CLOISTER_INSTANCE_FILE:foreignFile}};
  assert.equal(JSON.parse(execFileSync(readProfile[0], readProfile.slice(1), loaderOptions)).publicOrigin,
    profile.publicOrigin, 'installed receivers use their packaged profile');
  fs.unlinkSync(bootstrapFile);
  assert.throws(() => execFileSync(readProfile[0], readProfile.slice(1), {...loaderOptions, stdio:'pipe'}),
    /Receiver instance bootstrap is missing/);
  const good = signed(next);
  for (const env of [
    {...good, payload: good.payload + '\n'}, {...good, signature: good.signature.slice(0, -2)},
    {...good, signature: base64(Buffer.alloc(63))}, {...good, payload: signed({...next, size: 1}).payload},
    {...good, payload: 'A'.repeat(6000)}, {...good, extra: 1},
    envelope(Buffer.from(JSON.stringify(next)), generateKeyPairSync('ed25519').privateKey),
    envelope(Buffer.from([0xff])), envelope(Buffer.from('{"schema":1,' + JSON.stringify(next).slice(1))),
    ...[{schema: 2}, {repo: 'wrong'}, {tag: 'v0.02.0'}, {release_id: 2 ** 53},
      {size: 2 ** 21 + 1}, {commit: 'x'}, {sha256: 'z'.repeat(64)}, {extra: true}].map(p => signed({...next, ...p}))
  ]) await reject(check(env), /receiver/i);
  for (const change of [{tag: 'v0.1.9'}, {tag: 'v0.1.10', release_id: 21},
    {tag: 'v0.1.10', commit: 'e'.repeat(40)}, {tag: 'v0.1.10', sha256: 'f'.repeat(64)},
    {tag: 'v0.3.0', release_id: 20}, {size: next.size + 1}]) {
    await reject(check(signed({...next, ...change})), /rollback|identity changed|size changed/);
  }
  assert.equal(downloads, 3);
  await reject(checkForUpdate({installRoot: root, call: () => {throw Error('private remote detail');}}),
    /^Error: Cannot check receiver release$/);
  console.log('PASS signature, strict encoding/schema, replay, tag replacement, safe remote error');

  // Produce another valid signed archive with a new internal module and a
  // retired optional file, using the same publishing grammar as production.
  const list = join(inbox, 'RELEASE_FILES');
  fs.writeFileSync(join(inbox, 'future-module.mjs'), 'export const revision = 2;\n');
  fs.writeFileSync(list, fs.readFileSync(list, 'utf8').replace('keychain.swift\n', '') + 'future-module.mjs\n');
  // Long legal module names use USTAR's prefix field.
  const longName = 'future-' + 'a'.repeat(80) + '-internal.mjs';
  fs.writeFileSync(join(inbox, longName), 'export {};\n');
  fs.appendFileSync(list, longName + '\n');
  const second = pack();
  const v3 = manifest(second, next.tag, next.release_id);
  for (const data of [base64(first), base64(second) + '!', base64(Buffer.alloc(second.length))]) {
    await reject(check(signed(v3), {data}, v3.sha256), /integrity|base64/);
  }

  const tar = gunzipSync(second);
  const block = 512;
  const firstSize = parseInt(tar.toString('ascii', 124, 136), 8);
  const end = block * (1 + Math.ceil(firstSize / block));
  function header(change) {
    const copy = Buffer.from(tar);
    const h = copy.subarray(0, block);
    change(h);
    h.fill(32, 148, 156);
    const sum = h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0');
    h.write(sum + '\0 ', 148, 'latin1');
    return copy;
  }
  function named(name) {
    return header(h => { h.fill(0, 0, 100); h.write(name); });
  }
  const extraMembers = Array.from({length: 257}, (_, i) => {
    const h = header(h => {
      h.fill(0, 0, 100);
      h.write('agent-inbox/extra-' + i + '.mjs');
      h.write('00000000000\0', 124);
    });
    return h.subarray(0, block);
  });
  for (const malformed of [Buffer.concat([...extraMembers, tar]), named('../outside'), named('/outside'), named('agent-inbox/bin/keychain'),
    named('other/new.mjs'), named('agent-inbox/nested/new.mjs'), named('agent-inbox/README.sh'),
    ...['1', '2', '5', 'x', 'L'].map(type => header(h => h.write(type, 156))),
    header(h => h.write('prefix', 345)), header(h => h.write('00100000001\0', 124)),
    Buffer.concat([tar.subarray(0, end), tar]), tar.subarray(end), tar.subarray(0, end),
    Buffer.concat([tar, Buffer.from('trailing')]), Buffer.alloc(16 * 1024 * 1024 + 1)]) {
    const bytes = gzipSync(malformed);
    await reject(apply(manifest(bytes, next.tag, next.release_id), bytes), /archive/);
  }
  const packagePath = join(source, 'services/agent-channels/npm/package.json');
  const saved = fs.readFileSync(packagePath);
  fs.writeFileSync(packagePath, '{invalid');
  const broken = pack();
  fs.writeFileSync(packagePath, saved);
  await reject(apply(manifest(broken, next.tag, next.release_id), broken), /dependency installation failed/);
  for (const [name, change] of [
    ['agent-inbox/inbox.mjs', text => text.replace('export const pollingCore=', 'const pollingCore=')],
    ['agent-channels/pi-extension.mjs', text => text + '\nexport default {\n'],
    ['agent-channels/claude.mjs', text => "import './absent-module.mjs';\n" + text]
  ]) {
    const path = join(source, 'services', name);
    const original = fs.readFileSync(path, 'utf8');
    const modified = change(original);
    assert.notEqual(modified, original);
    fs.writeFileSync(path, modified);
    const invalid = pack();
    fs.writeFileSync(path, original);
    await reject(apply(manifest(invalid, next.tag, next.release_id), invalid), /startup probe failed/);
  }
  assert.equal(fs.readdirSync(join(root, '.cloister-updates')).filter(n => n.startsWith('candidate-')).length, 0);
  console.log('PASS archive boundaries, dependency and startup probe failures, old pointer preserved (' + rejected + ' rejected updates)');

  const fixture = join(tmp, 'reply.json');
  fs.writeFileSync(fixture, JSON.stringify({envelope: signed(v3), data: base64(second)}));
  async function downloading() {
    const child = spawn(process.execPath, [script, '--worker', root, fixture], {stdio: ['pipe', 'pipe', 'inherit']});
    const output = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    const exited = once(child, 'exit');
    assert.deepEqual(await output.next(), {value: 'downloading', done: false});
    assert.deepEqual(activeInstall(root), active);
    return {child, output, exited};
  }
  let writer = await downloading();
  writer.child.kill('SIGKILL');
  assert.deepEqual(await writer.exited, [null, 'SIGKILL']);
  writer = await downloading();
  const before = downloads;
  const concurrent = apply(v3, second);
  writer.child.stdin.end();
  const updated = await concurrent;
  assert.deepEqual(JSON.parse((await writer.output.next()).value), updated);
  assert.deepEqual(await writer.exited, [0, null]);
  assert.equal(downloads, before);
  assert.deepEqual(activeInstall(root), updated);
  assert.ok(fs.existsSync(join(updated.root, 'agent-inbox/future-module.mjs')));
  assert.ok(fs.existsSync(join(updated.root, 'agent-inbox', longName)));
  assert.ok(!fs.existsSync(join(updated.root, 'agent-inbox/keychain.swift')));
  assert.equal(hash(fs.readFileSync(join(initial.root, 'agent-inbox/inbox.mjs'))),
    hash(fs.readFileSync(join(root, 'agent-inbox/inbox.mjs'))));
  assert.equal(fs.statSync(helper).ino, helperStat.ino);
  assert.equal(fs.readFileSync(helper, 'utf8'), 'original helper');
  assert.deepEqual(fs.readdirSync(join(root, '.cloister-updates/versions')).sort(), [v1.sha256, v3.sha256].sort());
  console.log('PASS cross-process contention, writer death/retry, retained bootstrap tree and original helper');
}

if (process.argv[2] === '--worker') {
  await worker(process.argv[3], process.argv[4]);
} else {
  const tmp = fs.mkdtempSync(join(tmpdir(), 'cloister-update-qa-'));
  try { await run(tmp); }
  finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}
