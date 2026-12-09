import {createPublicKey} from 'node:crypto';
import {existsSync, lstatSync, realpathSync} from 'node:fs';
import {basename, dirname, isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isLegacyOrigin, legacyInstance, readLegacyOrigin, readLegacyRelease} from './legacy-instance.mjs';
import {readTrustedFile} from './storage.mjs';

export const bootstrapName = 'receiver-instance.mjs';
const installations = new Map();

export function stableInstallRoot(fileURL = import.meta.url) {
  const root = dirname(dirname(fileURLToPath(fileURL)));
  const parent = dirname(root);
  const store = basename(root) === 'bootstrap' ? parent :
    /^[a-f0-9]{64}$/.test(basename(root)) && basename(parent) === 'versions' ? dirname(parent) : null;
  return store && basename(store) === '.cloister-updates' ? dirname(store) : root;
}

function instance(value) {
  const {version, publicOrigin, receiver} = value ?? {};
  if (version !== 1) throw Error('Unsupported receiver instance profile version');
  if (typeof publicOrigin !== 'string' || !/^https?:\/\/[^/\\?#@\s]+\/?$/i.test(publicOrigin))
    throw Error('Invalid receiver public origin');
  const url = new URL(publicOrigin);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw Error('Receiver public origin requires HTTPS');
  if (receiver === undefined) return Object.freeze({publicOrigin: url.origin, receiver: null});
  if (!receiver || typeof receiver.repo !== 'string' ||
      !receiver.repo.split('/').every(part => /^[a-z\d][a-z\d_.-]{0,79}$/i.test(part)) ||
      receiver.repo.split('/').length !== 2 || receiver.repo.endsWith('.git') ||
      typeof receiver.publicKey !== 'string' ||
      !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\s*$/.test(receiver.publicKey))
    throw Error('Invalid receiver release issuer');
  const key = createPublicKey(receiver.publicKey);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Receiver release key must be Ed25519');
  return Object.freeze({publicOrigin: url.origin, receiver: Object.freeze({
    repo: receiver.repo, publicKey: key.export({type: 'spki', format: 'pem'})
  })});
}

export function packagedInstance(inboxDir) {
  const text = readTrustedFile(join(inboxDir, bootstrapName), true);
  if (text === null) return null;
  // Old update readers allow flat .mjs files. Here the payload is parsed as data.
  const match = /^export default ([^\r\n]+);\n$/.exec(text);
  if (!match) throw Error('Invalid receiver bootstrap file');
  return instance(JSON.parse(match[1]));
}

export function sameInstance(a, b) {
  return a.publicOrigin === b.publicOrigin && a.receiver?.repo === b.receiver?.repo &&
    a.receiver?.publicKey === b.receiver?.publicKey;
}

export function loadInstance(root = stableInstallRoot()) {
  if (!installations.has(root)) installations.set(root, readInstallInstance(root));
  return installations.get(root);
}

function readInstallInstance(root) {
  const inbox = join(root, 'agent-inbox');
  const packaged = packagedInstance(inbox);
  if (packaged) return packaged;
  if (existsSync(join(inbox, 'instance.mjs'))) {
    if (basename(root) !== 'services' || !existsSync(join(inbox, 'RELEASE_FILES')))
      throw Error('Receiver instance bootstrap is missing');
    const path = process.env.CLOISTER_INSTANCE_FILE;
    if (!path || !isAbsolute(path)) throw Error('Set CLOISTER_INSTANCE_FILE to an absolute receiver instance profile path');
    return instance(JSON.parse(readTrustedFile(path)));
  }
  const publicOrigin = readLegacyOrigin(inbox);
  const original = readLegacyRelease(inbox, publicOrigin);
  if (original) return instance(original);

  // Earlier adopt versions kept the signer in the pinned first update tree.
  const store = join(realpathSync(root), '.cloister-updates');
  const bootstrap = join(store, 'bootstrap');
  if (!lstatSync(bootstrap, {throwIfNoEntry: false})?.isSymbolicLink())
    throw Error('Receiver instance bootstrap is missing');
  const pinned = realpathSync(bootstrap);
  if (dirname(pinned) !== join(store, 'versions') || !/^[a-f0-9]{64}$/.test(basename(pinned)))
    throw Error('Invalid legacy receiver bootstrap');
  const pinnedInbox = join(pinned, 'agent-inbox');
  const config = packagedInstance(pinnedInbox) ?? instance(readLegacyRelease(pinnedInbox, publicOrigin));
  if (!legacyInstance(config)) throw Error('Unrecognized legacy receiver release identity');
  return config;
}

export function assertProfileOrigin(state, publicOrigin) {
  // An older xjr launcher can hand its already-open state to a new polling core.
  const bound = state.get('publicOrigin');
  if (bound === publicOrigin || (bound == null && isLegacyOrigin(publicOrigin))) return;
  throw Error('Receiver profile belongs to a different Cloister instance. Use a new profile.');
}

export const decisionURL = (origin, id, receiver) => `${origin}/board/dispatch/${id}/${receiver}`;
