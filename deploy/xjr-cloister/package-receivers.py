#!/usr/bin/env python3
"""Build the downloadable member-side clients from each adapter's explicit release manifest."""
import argparse
import gzip
import hashlib
import os
import re
import tarfile
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALLOWED = re.compile(r'(?:README\.md|[a-z][a-z0-9-]*\.(?:sh|mjs|swift)|npm/package(?:-lock)?\.json)')


def build(output, source_root=ROOT):
    source_root = source_root.resolve()
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as tmp:
        path = Path(tmp.name)
        try:
            with gzip.GzipFile(filename='', fileobj=tmp, mode='wb', mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.USTAR_FORMAT) as tar:
                    for name in ('agent-inbox', 'agent-channels'):
                        base = source_root / 'services' / name
                        files = (base / 'RELEASE_FILES').read_text().splitlines()
                        if len(files) != len(set(files)) or 'README.md' not in files:
                            raise ValueError('invalid release manifest: ' + name)
                        for entry in sorted(files):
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
    args = parser.parse_args()
    build(args.output, args.source_root)
