"""Exercise the v0.1.5 transition in a disposable PostgreSQL cluster (no TCP)."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch

UPDATE = Path(__file__).resolve().parents[1]
ROOT = UPDATE.parents[2]
sys.path.insert(0, str(UPDATE))
from _compat import approvals
from _migrations import APPS, check_release
import _runtime as rt

BASE = "55fb8f47b27f1257ff9336439b49d2cced71f88f"
REVIEW = {"access/011_directory_permissions.sql", "project/517_three_tier.sql",
          "project/518_human_prs.sql", "sync/106_knowledge.sql", "sync/107_device_revisions.sql"}
STATES = "proposed pending assigned running waiting blocked review completed closed".split()


def git(*args):
    return subprocess.check_output(["git", "-C", ROOT, *args])


def rejected(fn, message):
    try:
        fn()
    except ValueError as exc:
        assert message in str(exc), exc
    else:
        raise AssertionError("accepted unexpected change: " + message)


def migrations(work):
    baseline, records, delta = {}, {}, {}
    old_sql = []
    for owner in APPS:
        prefix = "services/" + owner + "/migrations/"
        for name in git("ls-tree", "-r", "--name-only", BASE, "--", prefix).decode().splitlines():
            data = git("show", BASE + ":" + name)
            old_sql.append((Path(name).name, data))
            baseline[owner + "/" + Path(name).name] = hashlib.sha256(data).hexdigest()
        for source in sorted((ROOT / prefix).glob("*.sql")):
            key = owner + "/" + source.name
            if key not in baseline:
                data = source.read_bytes()
                delta[key] = data
                digest = hashlib.sha256(data).hexdigest()
                if key in REVIEW:
                    records[key] = {"sha256": digest, "old_writers_compatible": "isolated transition exercise"}
                print(key, digest, "review" if key in REVIEW else "automatic")

    target = work / "candidate"
    for owner in APPS:
        directory = Path("services") / owner / "migrations"
        shutil.copytree(ROOT / directory, target / directory)
    assert set(records) == REVIEW
    result = check_release(target, baseline, records)
    for key in REVIEW:
        rejected(lambda: check_release(target, baseline, {k:v for k,v in records.items() if k != key}), key)
        rejected(lambda: check_release(target, baseline, dict(records, **{key:dict(records[key], sha256="0"*64)})), key)
    (work / ("1" * 40 + ".json")).write_text(json.dumps(records))
    rejected(lambda: check_release(target, baseline, approvals(work, "2" * 40)),
             "separate compatibility decision")
    blank = {key: dict(row, old_writers_compatible=" ") for key, row in records.items()}
    rejected(lambda: check_release(target, baseline, blank), "separate compatibility decision")
    for key in ("project/517_three_tier.sql", "sync/107_device_revisions.sql"):
        owner, name = key.split("/")
        path = target / "services" / owner / "migrations" / name
        data = path.read_bytes()
        path.write_bytes(data + b"\n")
        changed = dict(records)
        changed[key] = dict(records[key], sha256=hashlib.sha256(path.read_bytes()).hexdigest())
        rejected(lambda: check_release(target, baseline, changed), key)
        path.write_bytes(data)
        copy = target / "services/access/migrations" / name
        path.rename(copy)
        wrong = "access/" + name
        rejected(lambda: check_release(target, baseline, dict(records, **{wrong:records[key]})), wrong)
        copy.rename(path)
    print("active migration files", len(baseline), "->", len(result))
    return old_sql, delta


def routes(work):
    dist = Path("deploy/xjr-cloister")
    original = git("show", BASE + ":" + str(dist / "cloister.conf"))
    candidate = (ROOT / dist / "cloister.conf").read_bytes()
    live = work / "live.conf"
    live.write_bytes(original)
    stage = work / "site"
    (stage / "mcp").mkdir(parents=True)
    for name in ("compose.yaml", "mcp/compose.yaml"):
        (stage / name).write_text("services: {}\n")
    path = stage / "cloister.conf"
    with patch.object(rt, "ROUTE", live), patch.object(rt, "live", lambda key: stage / key):
        path.write_bytes(candidate)
        rt.check_site_files(stage)
        for old, new in [(b"org/knowledge", b"org"), (b"18085;", b"18086;"),
                         (b"return 404;", b"return 200;"), (b"access_log off;", b"auth_basic off;")]:
            assert old in candidate
            path.write_bytes(candidate.replace(old, new))
            rejected(lambda: rt.check_site_files(stage), "site review")
    print("nginx: exact extension accepted, wider selector/upstream/deny/auth changes rejected")


def database(work, old_sql, delta):
    data, sock = work / "db", work / "socket"
    sock.mkdir()
    env = {k:v for k,v in os.environ.items() if not k.startswith("PG")}
    def run(*args, **kwargs):
        return subprocess.run(args, env=env, check=True, **kwargs)
    run("initdb", "-D", data, "-U", "operator", "-A", "trust", "--no-locale", stdout=subprocess.DEVNULL)
    run("pg_ctl", "-D", data, "-l", work / "postgres.log", "-o",
        f"-c listen_addresses='' -k '{sock}'", "-w", "start", stdout=subprocess.DEVNULL)
    def sql(statement):
        return run("psql", "-XqAt", "-h", sock, "-p", "5432", "-U", "operator", "-d", "postgres",
                   "-v", "ON_ERROR_STOP=1", input=statement, text=True, stdout=subprocess.PIPE).stdout.strip()
    def apply(files):
        for name, content in files:
            sql("BEGIN;\n" + content.decode() + "\nINSERT INTO schema_migrations(name) VALUES ('" + name + "'); COMMIT;")

    def promotion(label):
        # Old cloud path: a pending proposal without its matching task is stale.
        sql(f"""INSERT INTO project_revision_proposals
           (proposal_id,project_id,workspace_id,issue_id,task_id,assignment_id,run,round,generation,
            ticket_id,org_user_id,parent,entries) VALUES ('{label}','{label}','{label}','i','cloud','a',1,1,1,'t','u',0,'[]')""")
        call = f"SELECT * FROM sync_promote_project_revision('{label}','{label}','i','cloud','a',1,1,'{label}')"
        assert sql(call) == "stale||0"
        sql(f"""INSERT INTO tasks(task_id,org_user_id,workspace_id,spec,state,session_id,base_revision,run)
            VALUES ('cloud','u','{label}','{{"ticket_id":"t","project":{{"project_id":"{label}","issue_id":"i",
              "assignment_id":"a","generation":1,"kind":"file"}}}}','running','s',0,1)""")
        assert sql(call) == sql(call) == "promoted|1|1"
        sql("DELETE FROM tasks WHERE task_id='cloud'")
        print(label, "cloud promotion: stale||0 -> promoted|1|1 -> promoted|1|1")

    try:
        apply(old_sql)
        # The SQL function reads the cloud runner's table, outside the four CD-owned services.
        name = "services/orchestrator/migrations/200_orchestrator.sql"
        sql(git("show", BASE + ":" + name).decode())
        sql("""INSERT INTO users(org_user_id,display_name) VALUES ('u','member');
               INSERT INTO projects(id,name,owner_id) VALUES ('p','project','u')""")
        for state in STATES:
            sql(f"""INSERT INTO issues(id,project_id,creator,assignee,title,body,kind,review,state)
                  VALUES ('{state}','p','u','u','original','body','answer',false,'{state}')""")
        rows = "SELECT id,state,title,body FROM issues ORDER BY id"
        before = sql(rows)
        promotion("before")
        old_count = sql("SELECT count(*) FROM schema_migrations")
        constraint = """SELECT pg_get_constraintdef(oid) FROM pg_constraint
                        WHERE conrelid='issues'::regclass AND conname='issues_state_check'"""
        old_constraint = sql(constraint)
        sql("BEGIN;\n" + delta["project/517_three_tier.sql"].decode() + "\nROLLBACK;")
        assert sql(constraint) == old_constraint and before == sql(rows)
        apply([(key.split("/")[1], data) for key,data in delta.items()])
        assert before == sql(rows)
        for state in STATES:
            assert sql(f"UPDATE issues SET state='{state}' WHERE id='assigned' RETURNING state") == state
        sql("UPDATE issues SET state='assigned' WHERE id='assigned'")
        assert before == sql(rows)
        assert sql("BEGIN; UPDATE issues SET state='awaiting' WHERE id='assigned' RETURNING state; ROLLBACK") == "awaiting"
        sql("""DO $$ BEGIN
                 UPDATE issues SET state='invalid' WHERE id='assigned';
                 RAISE EXCEPTION 'unexpected state allowed';
               EXCEPTION WHEN check_violation THEN NULL; END $$""")
        promotion("after")
        assert sql("SELECT count(*) FROM revisions WHERE org_user_id='project:before' AND revision=1") == "1"
        new_count = sql("SELECT count(*) FROM schema_migrations")
        assert int(new_count) == int(old_count) + len(delta)
        print("schema_migrations:", old_count, "->", new_count,
              "| 9 original issues intact; 9 old states writable; awaiting accepted; invalid rejected; pre-upgrade revision preserved")
    finally:
        run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop", stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="cloister-transition-") as tmp:
        work = Path(tmp)
        old_sql, delta = migrations(work)
        routes(work)
        database(work, old_sql, delta)
