import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {gunzipSync} from 'node:zlib';

// Match package-receivers.py. The signature authorizes new flat modules, but
// never additional directories, private data, helpers or dependency trees.
const releasePath = /^(agent-inbox|agent-channels)\/(?:README\.md|[a-z][a-z0-9-]*\.(?:sh|mjs|swift)|npm\/package(?:-lock)?\.json)$/;
const bootstrap = 'agent-inbox/receiver-instance.mjs';
const required = [
  'agent-inbox/inbox.mjs', 'agent-inbox/update.mjs', 'agent-inbox/release-key.mjs',
  'agent-inbox/install.mjs', 'agent-inbox/service.mjs',
  'agent-channels/claude.mjs', 'agent-channels/pi-extension.mjs', 'agent-channels/agy.mjs',
  'agent-channels/install.mjs',
  'agent-channels/run-pi.sh', 'agent-channels/run-claude.sh', 'agent-channels/run-agy.sh',
  ...['agent-inbox', 'agent-channels'].flatMap(adapter =>
    ['README.md', 'npm/package.json', 'npm/package-lock.json'].map(name => adapter + '/' + name))
];

const block = 512;
const maxFile = 4 * 1024 * 1024;
const maxTar = 16 * 1024 * 1024;
const invalid = () => Error('Invalid receiver archive');

function octal(bytes) {
  const text = bytes.toString('latin1');
  if (!/^[0-7]+[\0 ]*$/.test(text)) throw invalid();
  return parseInt(text, 8);
}

export function unpack(bytes, root) {
  const tar = gunzipSync(bytes, {maxOutputLength: maxTar});
  const seen = new Set();
  let offset = 0;
  while (offset + block <= tar.length) {
    const header = tar.subarray(offset, offset + block);
    if (header.every(byte => byte === 0)) break;
    const sum = header.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0);
    // No links, directory entries, PAX/GNU overrides or device files.
    if (octal(header.subarray(148, 156)) !== sum || header[156] !== 48 ||
        !header.subarray(157, 257).every(byte => byte === 0) ||
        header.toString('latin1', 257, 263) !== 'ustar\0' || header.toString('latin1', 263, 265) !== '00' ||
        !header.subarray(500).every(byte => byte === 0)) throw invalid();
    const prefix = header.toString('latin1', 345, 500).replace(/\0+$/, '');
    const leaf = header.toString('latin1', 0, 100).replace(/\0+$/, '');
    const name = prefix ? prefix + '/' + leaf : leaf;
    const mode = octal(header.subarray(100, 108));
    const size = octal(header.subarray(124, 136));
    offset += block;
    const end = offset + size;
    const next = offset + Math.ceil(size / block) * block;
    if (!releasePath.test(name) || name === 'agent-channels/receiver-instance.mjs' ||
        (name === bootstrap && mode !== 0o644) || seen.has(name) || seen.size >= 256 || size > maxFile || next > tar.length ||
        ![0o644, 0o755].includes(mode) || !tar.subarray(end, next).every(byte => byte === 0)) throw invalid();
    seen.add(name);
    const target = join(root, name);
    mkdirSync(dirname(target), {recursive: true, mode: 0o700});
    writeFileSync(target, tar.subarray(offset, end), {flag: 'wx', mode: mode & 0o700});
    offset = next;
  }
  if (!required.every(name => seen.has(name)) || seen.has(bootstrap) !== seen.has('agent-inbox/instance.mjs') ||
      tar.length % block || tar.length - offset < 2 * block ||
      !tar.subarray(offset).every(byte => byte === 0)) throw invalid();
}
