import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readTrustedFile} from './storage.mjs';

// Fingerprints of the origin and release identity built into official pre-instance xjr clients.
// Used only to identify those older profiles, installations, and update interfaces.
const originHash = 'b8f83d55d976b39279f04e3a2ce43fe1ca845df1a7396cd7fd268f886d9d92e4';
const releaseHash = '1d2297d1167ccfe28daaa7a045cd11ef6e205fb6d243a59f6a1e759c8b73d31b';
const sha256 = text => createHash('sha256').update(text).digest('hex');

export const isLegacyOrigin = origin => sha256(origin) === originHash;
export const legacyInstance = ({publicOrigin, receiver}) => Boolean(receiver) &&
  sha256(JSON.stringify([publicOrigin, receiver.repo, receiver.publicKey])) === releaseHash;

export function readLegacyOrigin(inboxDir) {
  const source = readTrustedFile(join(inboxDir, 'state.mjs'), true);
  const origin = /^export const origin='([^']+)';$/m.exec(source ?? '')?.[1];
  if (!origin || !isLegacyOrigin(origin)) throw Error('Unrecognized legacy receiver installation');
  return origin;
}

export function readLegacyRelease(inboxDir, publicOrigin) {
  const updater = readTrustedFile(join(inboxDir, 'update.mjs'), true);
  const pin = readTrustedFile(join(inboxDir, 'release-key.mjs'), true);
  if (updater === null && pin === null) return null;
  const repo = /row\.repo === '([^']+)'/.exec(updater ?? '')?.[1];
  const publicKey = /^export const releasePublicKey = `([^`]+)`;$/m.exec(pin ?? '')?.[1];
  const profile = {version: 1, publicOrigin, receiver: {repo, publicKey}};
  if (!legacyInstance(profile)) throw Error('Unrecognized legacy receiver release identity');
  return profile;
}
