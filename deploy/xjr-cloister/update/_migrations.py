"""The service migration runner identifies a migration by basename, across all services."""
import hashlib
import json
import re
from _compat import REVIEWED_TRANSITION, compatible

APPS = ("access", "sync", "project", "bothost")
SQL_NAME = re.compile(r"[0-9]+_[A-Za-z0-9_]+\.sql")
# Run the same reader against existing containers and the actual built images.
IMAGE_SQL = """
const fs = require('fs'), crypto = require('crypto'), result = {};
for (const service of ['access','sync','project','bothost']) {
  const dir = '/app/services/'+service+'/migrations';
  if (!fs.existsSync(dir)) continue;
  for (const file of fs.readdirSync(dir).filter(x => x.endsWith('.sql'))) {
    result[service+'/'+file] = crypto.createHash('sha256').update(fs.readFileSync(dir+'/'+file)).digest('hex');
  }
}
console.log(JSON.stringify(result));
"""


def check_names(files):
    seen = set()
    for path in files:
        owner, name = path.split("/")
        if owner not in APPS or not SQL_NAME.fullmatch(name) or name in seen:
            raise ValueError("ambiguous or invalid migration: " + path)
        seen.add(name)


def read_images(run, ids, running):
    all_files = {}
    owned = set()
    for owner in APPS:
        command = (["docker", "exec", ids[owner], "node"] if running else
                   ["docker", "run", "--rm", "--network", "none", "--read-only",
                    "--entrypoint", "node", ids[owner]])
        files = json.loads(run(*command, "-e", IMAGE_SQL))
        if not any(key.startswith(owner + "/") for key in files):
            raise ValueError("missing migration directory in " + owner)
        owned.update(path for path in files if path.startswith(owner + "/"))
        for path, digest in files.items():
            if all_files.setdefault(path, digest) != digest:
                raise ValueError("migration copies disagree in deployed images: " + path)
    if owned != set(all_files):
        raise ValueError("migration present only in a dependent image, missing from its owner")
    check_names(all_files)
    return all_files


def applied(run):
    rows = run("docker", "exec", "--user", "postgres", "xjr-cloister-postgres-1",
               "psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "cloister_bootstrap",
               "-d", "cloister", "-c", "SELECT name FROM schema_migrations ORDER BY name")
    return set(rows.splitlines())


def applied_ledger(run, known):
    names = applied(run)
    ledger = {p: h for p, h in known.items() if p.split("/")[1] in names}
    if {p.split("/")[1] for p in ledger} != names:
        raise ValueError("database contains a migration absent from the verified baseline")
    return ledger


def check_release(source, baseline, approvals):
    files = {}
    for owner in APPS:
        for path in (source / "services" / owner / "migrations").glob("*.sql"):
            key = owner + "/" + path.name
            content = path.read_bytes()
            files[key] = hashlib.sha256(content).hexdigest()
            if key not in baseline:
                record = approvals.get(key, {})
                reviewed = (record.get("sha256") == files[key]
                            and isinstance(record.get("old_writers_compatible"), str)
                            and bool(record["old_writers_compatible"].strip()))
                pinned = reviewed and REVIEWED_TRANSITION.get(key) == files[key]
                if not pinned and not compatible(content, reviewed):
                    raise ValueError("migration needs a separate compatibility decision: " + key
                                     + " sha256=" + files[key])
    check_names(files)
    for path, digest in baseline.items():
        if files.get(path) != digest:
            raise ValueError("applied migration changed or was deleted: " + path)
    return files
