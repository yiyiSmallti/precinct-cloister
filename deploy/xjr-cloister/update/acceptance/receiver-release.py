"""Run the receiver publisher, Project and member MCP against isolated local fixtures."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
sys.path.insert(0, str(HERE.parent))
import receiver_feed

FIXTURE_IMAGES = {"project": {"ref": "fixture/project", "id": "sha256:fixture"}}


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def publish(root, live):
    # The receipts and deployed file are real files. Only the Docker observation
    # is substituted so this driver needs neither a deployed site nor a daemon.
    receiver_feed.rt.containers = lambda: {"project": "fixture"}
    receiver_feed.rt.inspect_running = lambda _: FIXTURE_IMAGES if live else {}
    result = receiver_feed.publish(root / "update/state/current.json", root)
    print(json.dumps(result))


def acceptance(stage):
    socket = stage / "socket"
    socket.mkdir()
    db = stage / "pg"
    env = {**os.environ, "PGHOST": str(socket), "PGPORT": "54861", "PGUSER": "receiver_acceptance",
           "PGDATABASE": "postgres", "PGCONNECT_TIMEOUT": "5", "PGPASSFILE": str(stage / "unused")}
    with (stage / "init.log").open("w+") as log:
        try:
            run("initdb", "-D", db, "-U", env["PGUSER"], "--auth=trust", "--no-sync",
                stdout=log, stderr=log, env=env)
        except subprocess.CalledProcessError:
            log.seek(0)
            print(log.read(), file=sys.stderr)
            raise
    run("pg_ctl", "-D", db, "-l", stage / "pg.log", "-o",
        f"-c listen_addresses='' -k {socket} -p {env['PGPORT']}", "-w", "start",
        stdout=subprocess.DEVNULL, env=env)
    try:
        app = stage / "app"
        dependencies = REPO / "services/cloister-mcp/npm/node_modules"
        (app / "services/cloister-mcp").mkdir(parents=True)
        (app / "node_modules").symlink_to(dependencies, target_is_directory=True)
        for module in (REPO / "services/cloister-mcp").glob("*.mjs"):
            shutil.copy(module, app / "services/cloister-mcp")
        shared = app / "services/gitea-mcp"
        shared.mkdir()
        shutil.copy(REPO / "services/gitea-mcp/oauth-store.mjs", shared)
        run("node", HERE / "receiver-release.mjs", stage, sys.executable, env=env)
    finally:
        run("pg_ctl", "-D", db, "-w", "-m", "fast", "stop", stdout=subprocess.DEVNULL, env=env)


if __name__ == "__main__":
    if len(sys.argv) == 3:
        publish(Path(sys.argv[1]), sys.argv[2] == "healthy")
    else:
        with tempfile.TemporaryDirectory(prefix="cloister-receiver-", dir="/tmp") as work:
            acceptance(Path(work))
