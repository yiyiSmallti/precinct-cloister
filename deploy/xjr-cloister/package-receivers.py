#!/usr/bin/env python3
"""Build the downloadable member-side clients from each adapter's explicit release manifest."""
import argparse
import base64
import gzip
import hashlib
import io
import json
import os
import re
import tarfile
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
ALLOWED = re.compile(r'(?:README\.md|[a-z][a-z0-9-]*\.(?:sh|mjs|swift)|npm/package(?:-lock)?\.json)')
BOOTSTRAP = 'receiver-instance.mjs'
REPO_PART = r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}'


def bootstrap(profile_path):
    profile = json.loads(profile_path.read_text(encoding='utf-8'))
    if type(profile.get('version')) is not int or profile['version'] != 1:
        raise ValueError('unsupported receiver instance profile version')
    origin = profile.get('publicOrigin')
    if not isinstance(origin, str) or not re.fullmatch(r'https?://[^/\\?#@\s]+/?', origin, re.IGNORECASE):
        raise ValueError('invalid receiver public origin')
    url = urlsplit(origin)
    if (not url.hostname or url.port == 0 or
            (url.scheme != 'https' and url.hostname not in ('localhost', '127.0.0.1', '::1'))):
        raise ValueError('invalid receiver public origin')
    selected = {'version': 1, 'publicOrigin': origin}
    if 'receiver' in profile:
        issuer = profile['receiver']
        if not isinstance(issuer, dict) or set(issuer) != {'repo', 'publicKey'}:
            raise ValueError('invalid receiver release issuer')
        repo, key = issuer['repo'], issuer['publicKey']
        if not isinstance(repo, str) or not re.fullmatch(REPO_PART + '/' + REPO_PART, repo) or repo.endswith('.git'):
            raise ValueError('invalid receiver release repository')
        pem = re.fullmatch(r'-----BEGIN PUBLIC KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PUBLIC KEY-----\s*',
                           key) if isinstance(key, str) else None
        der = base64.b64decode(''.join(pem[1].splitlines()), validate=True) if pem else b''
        if len(der) != 44 or not der.startswith(bytes.fromhex('302a300506032b6570032100')):
            raise ValueError('receiver release key must be Ed25519')
        selected['receiver'] = {'repo': repo, 'publicKey': key}
    return ('export default ' + json.dumps(selected, ensure_ascii=True, separators=(',', ':')) + ';\n').encode()


def build(output, source_root=ROOT, instance_file=None):
    source_root = source_root.resolve()
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as tmp:
        path = Path(tmp.name)
        try:
            with gzip.GzipFile(filename='', fileobj=tmp, mode='wb', mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.USTAR_FORMAT) as tar:
                    for name in ('agent-inbox', 'agent-channels'):
                        base = source_root / 'services' / name
                        files = (base / 'RELEASE_FILES').read_text().splitlines()
                        configurable = name == 'agent-inbox' and 'instance.mjs' in files
                        if (len(files) != len(set(files)) or 'README.md' not in files or
                                (BOOTSTRAP in files) != configurable):
                            raise ValueError('invalid release manifest: ' + name)
                        if name == 'agent-inbox' and not configurable and instance_file is not None:
                            raise ValueError('this receiver source predates configurable instances')
                        for entry in sorted(files):
                            if entry == BOOTSTRAP:
                                data = bootstrap(instance_file or source_root / 'deploy/xjr-cloister/instance.json')
                                info = tarfile.TarInfo(name + '/' + entry)
                                info.size = len(data)
                                info.mode = 0o644
                                tar.addfile(info, io.BytesIO(data))
                                continue
                            src = base / entry
                            if not ALLOWED.fullmatch(entry) or not src.is_file() or src.is_symlink() or src.resolve() != src:
                                raise ValueError('invalid client file: ' + entry)
                            info = tarfile.TarInfo(name + '/' + entry)
                            info.size = src.stat().st_size
                            info.mode = 0o755 if os.access(src, os.X_OK) else 0o644
                            with src.open('rb') as f:
                                tar.addfile(info, f)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(path, output)
        finally:
            path.unlink(missing_ok=True)
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--source-root', type=Path, default=ROOT)
    parser.add_argument('--instance-file', type=Path, help='operator-selected site profile for this distribution')
    args = parser.parse_args()
    build(args.output, args.source_root, args.instance_file)
