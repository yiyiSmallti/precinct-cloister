// installRoot is always the original unpack directory, shared by all profiles.
// SQLite serializes writers across processes and releases the lock on exit.
// Only COMMIT changes the pointer. Published trees remain usable indefinitely.
import {createHash, createPublicKey, verify} from 'node:crypto';
import {closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as pause} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {verifyFile} from './storage.mjs';
import {loadInstance, packagedInstance, sameInstance} from './instance.mjs';
import {legacyInstance} from './legacy-instance.mjs';
import {unpack} from './update-archive.mjs';

const execute = promisify(execFile);
const maxPackage = 2 * 1024 * 1024;
const fields = ['schema', 'repo', 'tag', 'commit', 'release_id', 'sha256', 'size'];
const adapters = ['agent-inbox', 'agent-channels'];
const tagPattern = /^v(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})$/;
const stat = path => lstatSync(path, {throwIfNoEntry: false});

class UpdateError extends Error {}
function requireUpdate(condition, message) {
  if (!condition) throw new UpdateError(message);
}
function exactKeys(obj, keys) {
  return obj && typeof obj === 'object' && Object.keys(obj).length === keys.length &&
    keys.every(key => Object.hasOwn(obj, key));
}
function decode(text, max) {
  requireUpdate(typeof text === 'string' && text.length > 0 && text.length <= 4 * Math.ceil(max / 3),
    'Invalid receiver base64 length');
  const bytes = Buffer.from(text, 'base64');
  requireUpdate(bytes.length <= max && bytes.toString('base64') === text, 'Invalid receiver base64');
  return bytes;
}

function release(envelope, issuer) {
  requireUpdate(exactKeys(envelope, ['payload', 'signature']), 'Invalid receiver release envelope');
  const payload = decode(envelope.payload, 4096);
  const signature = decode(envelope.signature, 64);
  const key = createPublicKey(issuer.publicKey);
  requireUpdate(signature.length === 64 && key.asymmetricKeyType === 'ed25519' &&
    verify(null, payload, key, signature), 'Receiver release signature rejected');
  const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(payload);
  const row = JSON.parse(text);
  // The signed schema is flat. Count member separators outside string literals
  // as well as parsed keys so a repeated key cannot select a different value.
  const separators = text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  requireUpdate(exactKeys(row, fields) && separators === fields.length &&
    row.schema === 1 && row.repo === issuer.repo &&
    typeof row.tag === 'string' && tagPattern.test(row.tag) &&
    typeof row.commit === 'string' && /^[0-9a-f]{40}$/.test(row.commit) &&
    typeof row.sha256 === 'string' && /^[0-9a-f]{64}$/.test(row.sha256) &&
    Number.isSafeInteger(row.release_id) && row.release_id > 0 &&
    Number.isSafeInteger(row.size) && row.size > 0 && row.size <= maxPackage, 'Invalid receiver release fields');
  return row;
}

function compareTags(a, b) {
  const parts = b.slice(1).split('.').map(Number);
  for (const [i, n] of a.slice(1).split('.').map(Number).entries()) {
    if (n !== parts[i]) return n - parts[i];
  }
  return 0;
}

function location(installRoot) {
  requireUpdate(isAbsolute(installRoot), 'Expected an absolute receiver install root');
  const root = realpathSync(installRoot);
  const owner = stat(root);
  requireUpdate([0, process.getuid()].includes(owner.uid) && !(owner.mode & 0o022) &&
    adapters.every(adapter => stat(join(root, adapter))?.isDirectory()), 'Invalid receiver install root');
  return join(root, '.cloister-updates');
}

function privateDir(path, create = false) {
  if (create) {
    try { mkdirSync(path, {mode: 0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = stat(path);
  requireUpdate(info?.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
    'Invalid private receiver update directory');
}

function verifyPackageInstance(root, instance) {
  const candidate = packagedInstance(join(root, 'agent-inbox'));
  requireUpdate(candidate ? sameInstance(instance, candidate) : legacyInstance(instance),
    'Receiver package targets a different instance or release issuer');
}

function publicState(store, row, instance) {
  const versions = join(store, 'versions');
  const root = join(versions, row.sha256);
  privateDir(versions);
  privateDir(root);
  requireUpdate(adapters.every(adapter => stat(join(root, adapter))?.isDirectory()), 'Incomplete receiver version');
  verifyPackageInstance(root, instance);
  return {root, tag: row.tag, commit: row.commit, sha256: row.sha256};
}

function current(db, issuer) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='active'").get()) return null;
  const envelope = db.prepare('SELECT payload, signature FROM active WHERE id=1').get();
  requireUpdate(envelope, 'Invalid receiver update pointer');
  return release(envelope, issuer);
}

export function activeInstall(installRoot) {
  try {
    const store = location(installRoot);
    if (!stat(store)) return null;
    const instance = loadInstance(installRoot);
    if (!instance.receiver) return null;
    privateDir(store);
    const path = join(store, 'pointer.sqlite');
    if (!verifyFile(path)) return null;
    const db = new DatabaseSync(path, {readOnly: true, timeout: 1000});
    try {
      const row = current(db, instance.receiver);
      return row && publicState(store, row, instance);
    } finally {
      db.close();
    }
  } catch {
    throw new UpdateError('Cannot read active receiver installation');
  }
}

function writablePointer(store) {
  privateDir(store, true);
  const path = join(store, 'pointer.sqlite');
  if (!verifyFile(path)) {
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      verifyFile(path);
    }
  }
  return new DatabaseSync(path);
}

async function lock(db) {
  const deadline = Date.now() + 300_000;
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (error.errcode !== 5) throw error;
      requireUpdate(Date.now() < deadline, 'Receiver update already in progress');
      await pause(100);
    }
  }
}

function checkLock(dir) {
  const lock = JSON.parse(readFileSync(join(dir, 'npm/package-lock.json'), 'utf8'));
  if (lock.lockfileVersion !== 3 || !lock.packages?.['']) throw Error();
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!/^(?:node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*)(?:\/node_modules\/(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*)*$/.test(path) ||
        path.split('/').some(part => part === '..' || part === '.') ||
        pkg.link || typeof pkg.resolved !== 'string' || new URL(pkg.resolved).protocol !== 'https:' ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity)) throw Error();
  }
}

async function probeCandidate(root, home, instance) {
  const probe = fileURLToPath(new URL('./update-probe.mjs', import.meta.url));
  const flags = ['--permission', '--no-global-search-paths', '--allow-fs-read=' + root, '--allow-fs-read=' + probe];
  const options = {cwd: root, env: {HOME: home, TMPDIR: home}, timeout: 15_000,
    killSignal: 'SIGKILL', maxBuffer: 64 * 1024};
  try {
    const args = legacyInstance(instance) ?
      [createPublicKey(instance.receiver.publicKey).export({type: 'spki', format: 'der'}).toString('base64')] : [];
    const {stdout} = await execute(process.execPath, [...flags, probe, ...args], options);
    requireUpdate(stdout === 'receiver-probe-ok\n', 'Receiver candidate probe failed');
    // Exercise the actual Claude stdio entry and SDK, without sending the
    // initialized notification that starts the profile-bound receiver.
    const hello = {jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'receiver-probe', version: '1'}
    }};
    const proc = execute(process.execPath, [...flags, 'agent-channels/claude.mjs'], options);
    proc.child.stdin.on('error', () => {}); // A broken entry may exit before it reads stdin.
    proc.child.stdin.end(JSON.stringify(hello) + '\n');
    const reply = JSON.parse((await proc).stdout);
    requireUpdate(reply.id === 1 && reply.jsonrpc === '2.0' &&
      reply.result?.capabilities?.experimental?.['claude/channel'], 'Incompatible Claude channel');
    for (const name of ['run-claude.sh', 'run-pi.sh', 'run-agy.sh']) {
      const path = join(root, 'agent-channels', name);
      requireUpdate(stat(path)?.mode & 0o100, 'Receiver launcher is not executable');
      await execute('bash', ['-n', path], options);
    }
  } catch {
    throw new UpdateError('Receiver candidate startup probe failed');
  }
}

async function installTree(store, row, bytes, instance) {
  const versions = join(store, 'versions');
  const root = join(versions, row.sha256);
  const stage = mkdtempSync(join(store, 'candidate-'));
  const home = join(stage, '.npm-home');
  try {
    try {
      unpack(bytes, stage);
    } catch {
      throw new UpdateError('Invalid receiver package archive');
    }
    verifyPackageInstance(stage, instance);
    mkdirSync(home, {mode: 0o700});
    for (const adapter of adapters) {
      const dir = join(stage, adapter);
      try {
        // Never invoke the packaged install.sh (inbox rebuilds the macOS
        // keychain helper). npm uses an isolated home, config and cache.
        checkLock(dir);
        await execute('npm', ['ci', '--prefix', 'npm', '--ignore-scripts', '--workspaces=false',
          '--no-audit', '--no-fund', '--no-update-notifier'], {cwd: dir, timeout: 120_000,
          env: {PATH: process.env.PATH, HOME: home, TMPDIR: home,
            NPM_CONFIG_USERCONFIG: join(home, 'user.npmrc'), NPM_CONFIG_GLOBALCONFIG: join(home, 'global.npmrc'),
            NPM_CONFIG_CACHE: join(home, 'cache')}});
      } catch {
        throw new UpdateError('Receiver dependency installation failed');
      }
      mkdirSync(join(dir, 'npm/node_modules'), {recursive: true, mode: 0o700});
      symlinkSync('npm/node_modules', join(dir, 'node_modules'));
    }
    await probeCandidate(stage, home, instance);
    rmSync(home, {recursive: true});
    // Only unregistered trees reach here (e.g. process death after rename).
    // Finish the replacement in private staging before moving the orphan.
    if (stat(root)) {
      const orphan = mkdtempSync(join(store, 'orphan-'));
      renameSync(root, join(orphan, 'tree'));
      try { renameSync(stage, root); }
      catch (error) { renameSync(join(orphan, 'tree'), root); throw error; }
      rmSync(orphan, {recursive: true});
    } else {
      renameSync(stage, root);
    }
    const directory = openSync(versions, 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally {
    rmSync(stage, {recursive: true, force: true});
  }
}

async function fetchPackage(call, row) {
  const result = await call('cloister_receiver_package', {sha256: row.sha256});
  requireUpdate(exactKeys(result, ['data']), 'Invalid receiver package response');
  const bytes = decode(result.data, row.size);
  requireUpdate(bytes.length === row.size && createHash('sha256').update(bytes).digest('hex') === row.sha256,
    'Receiver package integrity check failed');
  return bytes;
}

export async function checkForUpdate({installRoot, call}) {
  let stage = 'Cannot check receiver release';
  try {
    const instance = loadInstance(installRoot);
    if (!instance.receiver) return null;
    const store = location(installRoot);
    const reply = await call('cloister_receiver_release', {});
    const row = release(reply, instance.receiver);
    const {payload, signature} = reply;
    stage = 'Cannot prepare receiver update';
    const db = writablePointer(store);
    try {
      await lock(db);
      const old = current(db, instance.receiver);
      if (old) {
        const active = publicState(store, old, instance);
        const order = compareTags(row.tag, old.tag);
        requireUpdate(order >= 0, 'Receiver release rollback rejected');
        if (order === 0) {
          requireUpdate(fields.every(field => row[field] === old[field]), 'Receiver release identity changed');
          return active;
        }
        requireUpdate(row.release_id > old.release_id, 'Receiver release ID rollback rejected');
        requireUpdate(row.sha256 !== old.sha256 || row.size === old.size, 'Receiver release size changed');
      } else if (legacyInstance(instance)) {
        requireUpdate(compareTags(row.tag, 'v0.1.1') >= 0, 'Receiver release predates installation baseline');
      }

      // Only reuse a digest whose installation committed under this lock.
      // Never move a registered tree: legacy launchers may pin it forever.
      privateDir(join(store, 'versions'), true);
      db.exec('CREATE TABLE IF NOT EXISTS installed (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL)');
      const known = db.prepare('SELECT size FROM installed WHERE sha256=?').get(row.sha256);
      if (known) {
        requireUpdate(known.size === row.size, 'Receiver release size changed');
      } else {
        stage = 'Cannot download receiver package';
        const bytes = await fetchPackage(call, row);
        stage = 'Cannot install receiver package';
        await installTree(store, row, bytes, instance);
        db.prepare('INSERT INTO installed VALUES (?, ?)').run(row.sha256, row.size);
      }
      const active = publicState(store, row, instance);
      stage = 'Cannot activate receiver installation';
      db.exec('CREATE TABLE IF NOT EXISTS active (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, signature TEXT NOT NULL)');
      db.prepare('INSERT OR REPLACE INTO active VALUES (1, ?, ?)').run(payload, signature);
      db.exec('PRAGMA busy_timeout=1000; COMMIT');
      return active;
    } finally {
      // Closing also rolls back an early return, failed update or lock attempt.
      db.close();
    }
  } catch (error) {
    if (error instanceof UpdateError) throw error;
    throw new UpdateError(stage);
  }
}
