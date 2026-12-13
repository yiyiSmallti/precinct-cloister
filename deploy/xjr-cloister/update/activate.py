#!/usr/bin/env python3
"""Activate an already verified xjr Cloister release tree. Run as root on the site.

--recover-only checks the activation journal without needing the release source.
If a switch was interrupted it restores the last verified runtime and returns.
Normal invocations recover first. Databases are never restored automatically.
"""
import argparse
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import _migrations as migrations
import _runtime as rt
import receiver_feed
from _compat import approvals
from source import Release, ReleaseSource
from source_verify import GitTree

ROOT = rt.ROOT
STATE = ROOT / "update/activation.json"


def save(path, value):
    payload = json.dumps(value, sort_keys=True, indent=2).encode() + b"\n"
    rt.atomic(path, lambda out: out.write(payload), 0o600)


def log(message):
    print(message, flush=True)


def snapshot(src, dst):
    """Normalize exported directory modes for Docker COPY, hash Git bytes and modes."""
    dst.mkdir(mode=0o700)
    parts = []
    for item in src.iterdir():
        mode = item.lstat().st_mode
        target = dst / item.name
        name = os.fsencode(item.name)
        if name.lower() == b".git":
            raise ValueError("source must be the verified export, without checkout metadata")
        if stat.S_ISDIR(mode):
            oid = snapshot(item, target)
            entry = b"40000"
            sort_key = name + b"/"
        elif stat.S_ISREG(mode):
            content = item.read_bytes()
            oid = hashlib.sha1(f"blob {len(content)}\0".encode() + content).digest()
            target.write_bytes(content)
            executable = bool(mode & stat.S_IXUSR)
            target.chmod(0o755 if executable else 0o644)
            entry = b"100755" if executable else b"100644"
            sort_key = name
        else:
            raise ValueError("unexpected file type in release tree")
        parts.append((sort_key, entry + b" " + name + b"\0" + oid))
    dst.chmod(0o755)
    blob = b"".join(data for _, data in sorted(parts))
    return hashlib.sha1(f"tree {len(blob)}\0".encode() + blob).digest()


def build(source, stage, suffix, commit, tag, schema, release_site_files, receiver_profile):
    dist = source / "deploy/xjr-cloister"
    (stage / "mcp").mkdir(parents=True)
    (stage / "receivers").mkdir()
    sources = {"compose.yaml": dist / "compose.yaml", "launch.sh": dist / "launch.sh",
               "cloister.conf": dist / "cloister.conf",
               "mcp/compose.yaml": (dist / "mcp/compose.yaml" if (dist / "mcp/compose.yaml").is_file()
                                    else source / "services/cloister-mcp/compose.yaml")}
    # A site may keep any of these four files entirely outside the published tree.
    # Selection is explicit in root-owned config, never inferred from a missing file.
    if release_site_files is None:
        release_site_files = list(sources)
    if not isinstance(release_site_files, list) or not all(k in sources for k in release_site_files):
        raise ValueError("invalid release_site_files in installed updater configuration")
    for key, file in sources.items():
        shutil.copyfile(file if key in release_site_files else rt.live(key), stage / key)
    rt.env_tags(ROOT / "images.env", stage / "images.env",
                {"CLOISTER_" + s.upper() + "_IMAGE": suffix for s in rt.APPS})
    rt.env_tags(ROOT / "mcp/image.env", stage / "mcp/image.env", {"MCP_IMAGE": suffix})
    refs = {s: f"xjr-cloister/{s}:{suffix}" for s in rt.SERVICES}
    # Check source text before Compose can dereference include/extends/env_file.
    if "compose.yaml" not in release_site_files:
        rt.stage_gateway(stage)
    rt.check_site_files(stage)
    for mcp in (False, True):
        rt.validate_config(rt.config(ROOT, mcp), rt.config(stage, mcp), mcp, refs)
    rt.run(sys.executable, "-IB", ROOT / "update/package-receivers.py",
           "--source-root", source, stage / rt.PACKAGE)
    receiver_digest = receiver_feed.check_package(stage / rt.PACKAGE, receiver_profile)
    images = {}
    for svc, ref in refs.items():
        log("Building " + svc)
        directory = "cloister-mcp" if svc == "mcp" else svc
        mode = ["--build-arg", "CLOISTER_MEMBER_ADMISSION_ACTIVATION=verified-release"] if svc == "project" else []
        if svc in ("project", "mcp") and (dist / "instance.json").is_file():
            mode += ["--target", "configured", "--build-arg", "CLOISTER_INSTANCE_CONFIG=deploy/xjr-cloister/instance.json"]
        rt.run("docker", "build", "--quiet", *mode, "--label", "org.opencontainers.image.revision=" + commit,
               "--label", "org.opencontainers.image.version=" + tag, "--file",
               source / "services" / directory / "Dockerfile", "--tag", ref, source)
        images[svc] = {"ref": ref, "id": rt.image_id(ref)}
    ids = {s: image["id"] for s, image in images.items()}
    if migrations.read_images(rt.run, ids, running=False) != schema:
        raise ValueError("built migration bytes differ from the release tree")
    return images, receiver_digest


def baseline():
    files = rt.hashes()
    ids = rt.containers()
    images = rt.inspect_running(ids)
    rt.verify(files, images)
    known = migrations.read_images(rt.run, ids, running=True)
    if migrations.applied_ledger(rt.run, known) != known:
        raise ValueError("running image migrations disagree with the applied database baseline")
    return {"tag": None, "commit": None, "images": images, "files": files, "migrations": known}


def verify_current(current):
    rt.verify(current["files"], current["images"])
    if migrations.applied_ledger(rt.run, current["migrations"]) != current["migrations"]:
        raise ValueError("database migration history differs from the validated receipt")


def recover(state):
    pending = state["pending"]
    directory = Path(pending["directory"])
    log("Restoring verified runtime from " + str(directory))
    before = directory / "before"
    previous = dict(state["current"])
    if any(rt.digest(before / key) != val for key, val in previous["files"].items()):
        raise ValueError("rollback files disagree with the verified baseline")
    # Reload saved tags if removed or moved. No pull or build during recovery.
    for image in previous["images"].values():
        try:
            if rt.image_id(image["ref"]) == image["id"]:
                continue
        except RuntimeError:
            pass
        rt.run("docker", "image", "load", "--input", before / "images.tar")
        break
    if any(rt.image_id(v["ref"]) != v["id"] for v in previous["images"].values()):
        raise ValueError("could not recover verified images")
    rt.switch(before)
    # Old binaries can serve against additive SQL already committed. Preserve those
    # bytes forever, including migrations from a release that failed a later probe.
    ledger = migrations.applied_ledger(rt.run, pending["migrations"])
    if any(ledger.get(k) != v for k, v in previous["migrations"].items()):
        raise ValueError("previous migration history disappeared during recovery")
    previous["migrations"] = ledger
    verify_current(previous)
    save(directory / "restored.json", previous)
    save(STATE, {"current": previous})
    log("Verified previous runtime; retained business data. Recovery files: " + str(before))


def activate(args):
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    if "pending" in state:
        recover(state)
        state = json.loads(STATE.read_text())
    if args.recover_only:
        return
    if "current" in state:
        current = state["current"]
        verify_current(current)
        if current["tag"] == args.tag and current["commit"] != args.commit:
            raise ValueError("active version tag already belongs to another commit")
    else:
        log("Checking installed files, running image IDs, routes and database migration history")
        current = baseline()
        save(STATE, {"current": current})
    cfg = json.loads((ROOT / "update/config.json").read_text())
    expected = GitTree(Path(cfg["git_dir"])).resolve(args.commit + "^{tree}")
    with tempfile.TemporaryDirectory(dir=ROOT / "releases", prefix=".activation-") as work:
        source = Path(work) / "source"
        if snapshot(args.source, source).hex() != expected:
            raise ValueError("exported file contents or executable bits differ from pinned Git tree")
        if current["commit"] == args.commit and current["tag"] == args.tag:
            log("Already verified " + args.tag + " " + args.commit)
            return
        schema = migrations.check_release(source, current["migrations"],
                    approvals(ROOT / "update/migration-approvals", args.commit))
        receiver_profile = receiver_feed.read_profile(source / "deploy/xjr-cloister/instance.json")
        if receiver_profile is not None:
            receiver_feed.signing_identity(ROOT, receiver_profile, cfg.get("repo"))
        stage = Path(work) / "candidate"
        # Unique per build; never replace a tag referenced by an existing receipt.
        suffix = args.commit + "-" + os.urandom(6).hex()
        images, receiver_digest = build(source, stage, suffix, args.commit, args.tag, schema,
                                        cfg.get("release_site_files"), receiver_profile)
        next_state = {"tag": args.tag, "commit": args.commit, "tree": expected, "images": images,
                      "files": {key: rt.digest(stage / key) for key in rt.FILES}, "migrations": schema}
        if next_state["files"][rt.PACKAGE] != receiver_digest:
            raise ValueError("receiver archive changed after the build")
        if receiver_profile is not None:
            next_state[receiver_feed.RECEIPT_FIELD] = receiver_profile
        directory = Path(tempfile.mkdtemp(prefix="activation.", dir=ROOT / "rollback"))
        before = directory / "before"
        log("Saving pre-switch runtime and databases in " + str(before))
        rt.backups(before, current["images"])
        verify_current(current)
        if any(rt.digest(before / k) != v for k, v in current["files"].items()):
            raise ValueError("configuration changed during backup")
        next_state["recovery"] = str(before)
        save(directory / "previous.json", current)
        pending = {"current": current, "pending": {"directory": str(directory), "migrations": schema}}
        # Builds and backups can outlast a withdrawal or tag edit. Recheck the exact
        # published identity before marking the runtime as pending and touching it.
        ReleaseSource(cfg).verify(Release(args.tag, args.commit, args.release_id, args.tag_object))
        receiver_feed.check_package(stage / rt.PACKAGE, receiver_profile, receiver_digest)
        if receiver_profile is not None:
            receiver_feed.signing_identity(ROOT, receiver_profile, cfg.get("repo"))
        save(directory / "candidate.json", next_state)
        save(STATE, pending)
        try:
            log("Switching both Compose projects, receiver package and Cloister site fragment")
            rt.switch(stage)
            verify_current(next_state)
            receiver_feed.check_package(rt.live(rt.PACKAGE), receiver_profile, receiver_digest)
            if receiver_profile is not None:
                receiver_feed.signing_identity(ROOT, receiver_profile, cfg.get("repo"))
            save(directory / "verified.json", next_state)
            save(STATE, {"current": next_state})
        except BaseException:
            recover(pending)
            raise
        log("Verified " + args.tag + " " + args.commit + "; recovery files: " + str(before))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--source", type=Path)
    p.add_argument("--tag")
    p.add_argument("--commit")
    p.add_argument("--release-id", type=int)
    p.add_argument("--tag-object")
    p.add_argument("--recover-only", action="store_true")
    args = p.parse_args()
    if not args.recover_only and (not args.source or
            not re.fullmatch(r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", args.tag or "")
            or not re.fullmatch(r"[0-9a-f]{40}", args.commit or "")
            or not args.release_id or args.release_id < 1
            or not re.fullmatch(r"[0-9a-f]{40}", args.tag_object or "")):
        p.error("expected verified source, tag, commit, release ID and tag object")
    os.umask(0o077)
    def interrupted(signum, frame):
        raise InterruptedError("activation interrupted")
    signal.signal(signal.SIGTERM, interrupted)
    with ExitStack() as stack:
        for path in ("release.lock", "mcp/release.lock", "nginx.lock"):
            lock = stack.enter_context((ROOT / path).open("a"))
            fcntl.flock(lock, fcntl.LOCK_EX)
            rt.LOCK_FDS.append(lock.fileno())
        try:
            activate(args)
        finally:
            rt.LOCK_FDS.clear()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit("Cloister activation failed: " + str(error))
