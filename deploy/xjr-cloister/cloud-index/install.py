"""Install the Issue handler beside the site's existing daily engine on the orchestrator host."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

root = Path('/var/lib/cloister/rootfs')
base = root / 'opt/cloister'
entry = base / 'daily-engine.js'
module = base / 'issue-review.cjs'
source = entry.read_bytes()
if hashlib.sha256(source).hexdigest() != '3377d63396b5741ee43e9684ef2aabdbd28853abb3509ee6e6473c4d45706433' or module.exists():
    raise SystemExit('Unexpected runner revision, refusing to replace')
backup = Path(tempfile.mkdtemp(dir='/srv/cloister/rollback', prefix='index-review-'))
shutil.copy2(entry, backup / entry.name)
print('Backup', backup)
marker = b'async function handle(f) {\n  const p = f.params || {}'
assert source.count(marker) == 1
body = source.replace(marker, b"""const projectReview = require('./issue-review.cjs')({ request, gwRequest, model: MODEL })
async function handle(f) {
  const p = f.params || {}
  const project = projectReview(f.method, p)
  if (project) {
    try { return reply(f.id, await project) }
    catch {
      return send({ jsonrpc: '2.0', id: f.id, error: { code: -32020, message: 'Index project operation needs retry: ' + f.method } })
    }
  }""")
with tempfile.TemporaryDirectory(dir=base) as d:
    for path, content in [(module, Path(__file__).with_name(module.name).read_bytes()), (entry, body)]:
        staged = Path(d) / path.name
        staged.write_bytes(content)
        staged.chmod(0o644)
        subprocess.run(['chroot', root, '/usr/local/bin/node', '--check', '/' + str(staged.relative_to(root))], check=True)
    os.replace(Path(d) / module.name, module)
    os.replace(Path(d) / entry.name, entry)
print('Installed', hashlib.sha256(entry.read_bytes()).hexdigest())
