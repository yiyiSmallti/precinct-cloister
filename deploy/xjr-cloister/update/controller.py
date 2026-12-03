#!/usr/bin/python3
"""Reconcile the xjr Cloister deployment with a human-published stable release."""
import argparse
import fcntl
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from source import ReleaseSource
from receiver_feed import publish
import _runtime as rt

STATE = Path("/srv/cloister/update/state")
CONFIG = Path("/srv/cloister/update/config.json")
SEMVER = re.compile(r"v(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})")
SHA = re.compile(r"[a-f0-9]{40}")


def version(tag):
    match = SEMVER.fullmatch(tag)
    if not match:
        raise ValueError("invalid stable release version")
    return tuple(map(int, match.groups()))


def now():
    return datetime.now(timezone.utc).isoformat()


def store(path, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            json.dump(value, out, ensure_ascii=False, indent=2)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def load(path):
    return json.loads(path.read_text()) if path.is_file() else None


def identity(release):
    version(release.tag)
    if not SHA.fullmatch(release.commit) or type(release.release_id) is not int or release.release_id < 1:
        raise ValueError("invalid release identity")
    if not SHA.fullmatch(release.tag_object):
        raise ValueError("invalid tagged Git object")
    return {"tag": release.tag, "commit": release.commit, "release_id": release.release_id,
            "tag_object": release.tag_object}


def refresh_mirror(source, state):
    snapshot = source.store.current()
    if not snapshot["releases"]:
        return
    # An owner-published snapshot pins main and all release tag objects. One network fetch
    # per distinct set of refs is sufficient, even when an identical feed is sent again.
    refs = {"main": snapshot["main"], "tags": sorted(
        (row["release"]["tag_name"], row["tag_object"]) for row in snapshot["releases"])}
    refs["tags"] = [list(item) for item in refs["tags"]]
    marker = state / "fetched-refs.json"
    if load(marker) == refs:
        return
    mirror = source.git
    url = mirror.run("config", "--get", "remote.origin.url").stdout.decode().strip()
    if url != "git@github.com:" + source.identity.repo + ".git":
        raise ValueError("unexpected private repository origin")
    subprocess.run(["git", "--git-dir=" + str(mirror.git_dir), "fetch", "--atomic", "--prune",
                    "--no-tags", "origin", "+refs/heads/main:refs/heads/main", "+refs/tags/*:refs/tags/*"],
                   env={**os.environ, "GIT_TERMINAL_PROMPT":"0", "GIT_CONFIG_GLOBAL":"/dev/null",
                        "GIT_CONFIG_NOSYSTEM":"1"}, check=True, timeout=120)
    source.list_releases()
    store(marker, refs)

def reconcile(source, state, activate, retry=None, preview=False):
    current_path = state / "current.json"
    latest = load(current_path)
    candidates = sorted(source.list_releases(), key=lambda r: version(r.tag))
    known = {}
    for release in candidates:
        entry = identity(release)
        if release.tag in known and known[release.tag] != entry:
            raise ValueError("conflicting published version identity")
        known[release.tag] = entry
    if latest:
        unchanged = known.get(latest["tag"])
        if unchanged is None or any(unchanged[key] != latest[key] for key in unchanged):
            raise ValueError("active release was removed, replaced or retagged")
    newer = [r for r in candidates if not latest or version(r.tag) > version(latest["tag"])]
    if not newer:
        if retry:
            raise ValueError("specified retry version is not newer than the active version")
        return "up-to-date" if latest else "no-stable-release"
    # The archive is a complete tree. Migrations are cumulative and verified by the activator.
    release = newer[-1]
    if retry and retry != release.tag:
        raise ValueError("retry must name the newest eligible version")
    entry = known[release.tag]
    previous = latest["tag"] if latest else None
    record_path = state / (release.tag + ".json")
    prior = load(record_path)
    if prior and any(prior[key] != entry[key] for key in entry):
        raise ValueError("previously observed version identity changed")
    if preview:
        return f"eligible {release.tag} {release.commit}"
    if prior and prior["phase"] == "failed" and prior.get("failed_phase") == "deploy" and not retry:
        return f"blocked {release.tag}; fix the failed stage and retry, or publish a corrected version"
    record = dict(entry, previous=previous, started_at=now(), phase="fetch")
    store(record_path, record)
    try:
        with tempfile.TemporaryDirectory(dir=state, prefix='candidate-') as work:
            tree = Path(work) / "source"
            source.materialize(release, tree)
            source.verify(release)
            record["phase"] = "deploy"
            store(record_path, record)
            activate(tree, release)
        record.update(phase="healthy", finished_at=now())
        store(record_path, record)
        store(current_path, record)
        return f"deployed {release.tag} {release.commit}"
    except Exception as exc:
        record.update(failed_phase=record["phase"], phase="failed", failed_at=now(), error=type(exc).__name__)
        store(record_path, record)
        raise


def deploy(tree, release):
    subprocess.run([sys.executable, "-IB", str(HERE / "activate.py"), "--source", str(tree),
                    "--tag", release.tag, "--commit", release.commit, "--release-id", str(release.release_id),
                    "--tag-object", release.tag_object], check=True)


def activate_member_admission(current, root):
    """Cut over only after the first member-aware image is itself the durable rollback target."""
    if not current or current.get("phase") != "healthy":
        return
    with (root / "release.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        journal = load(root / "update/activation.json") or {}
        active = journal.get("current", {})
        if ("pending" in journal or active.get("commit") != current["commit"]
                or active.get("tag") != current["tag"]
                or "access/010_member_admission.sql" not in active.get("migrations", {})):
            return
        # A failed candidate may have applied its additive schema before recovery.
        # The running image must actually implement member admission.
        project = "xjr-cloister-project-1"
        fields = ('{{.Image}}|{{index .Config.Labels "io.precinct.cloister.member-admission"}}|'
                  '{{range .Config.Env}}{{if eq . "CLOISTER_WEB_LOGIN_PROVIDER=gitea"}}gitea{{end}}{{end}}')
        image, feature, provider = rt.run("docker", "inspect", "-f", fields, project).split("|")
        if image != active["images"]["project"]["id"] or feature != "1" or provider != "gitea":
            return
        baseline = rt.run("docker", "exec", "--user", "postgres", "xjr-cloister-postgres-1",
                          "psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "cloister_bootstrap",
                          "-d", "cloister", "-c", "SELECT count(*) FROM member_admission_baseline")
        if baseline == "0":
            rt.run("docker", "exec", "--user", "1000", project, "node",
                   "services/project/src/activate-member-admission.ts")
            logging.info("Activated organization member admission")
        elif baseline != "1":
            raise ValueError("unexpected member admission baseline")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--status", action="store_true")
    modes.add_argument("--check", action="store_true", help="read release metadata without deploying")
    modes.add_argument("--retry", metavar="vX.Y.Z", help="retry the failed stable version")
    args = parser.parse_args()
    if args.retry:
        version(args.retry)
    os.umask(0o077)
    if args.status:
        for path in sorted(STATE.glob('*.json')):
            print(path.name, path.read_text().strip())
        return
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (STATE / "update.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not args.check:
            subprocess.run([sys.executable, "-IB", str(HERE / "activate.py"), "--recover-only"], check=True)
        config = json.loads(CONFIG.read_text())
        current = load(STATE / "current.json")
        if current:
            # A higher SemVer attached to an older commit must not undo production.
            config.update(minimum_commit=current["commit"], minimum_tag=current["tag"])
        source = ReleaseSource(config)
        refresh_mirror(source, STATE)
        result = reconcile(source, STATE, deploy, args.retry, args.check)
        # Only sign the release that passed source reconciliation and activation.
        # A signing failure is retried on the next tick without restarting the apps.
        if not args.check and (result == "up-to-date" or result.startswith("deployed ")):
            activate_member_admission(load(STATE / "current.json"), STATE.parent.parent)
            if publish(STATE / "current.json"):
                logging.info("Published signed receiver release")
        print(result)
        if result.startswith("blocked "):
            sys.exit(1)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    try:
        main()
    except Exception as error:
        logging.error("%s", error)
        sys.exit(1)
