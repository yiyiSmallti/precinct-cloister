"""Exercise the GitHub receiver, source, mirror and controller on loopback."""

import copy
import hashlib
import hmac
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import github_hook
import reconcile_feed
from controller import load, reconcile
from github_hook import NATIVE_ROUTE, RECONCILE_ROUTE, Receiver
from source import ReleaseSource, SourceError


REPO = "yiyiSmallti/precinct-cloister"
OWNER = {"id": 75829890, "login": "yiyiSmallti", "type": "User"}
REPOSITORY = {"id": 1441862803, "full_name": REPO, "owner": OWNER}
TIME = "2026-12-01T09:00:00Z"
NATIVE_KEY = b"fixture-native-key-for-release-hooks"
RECONCILE_HEX = "a3" * 32
RECONCILE_KEY = bytes.fromhex(RECONCILE_HEX)


def git(directory, *args):
    return subprocess.check_output(
        ["/usr/bin/git", "-C", str(directory), *args], stderr=subprocess.DEVNULL
    ).decode().strip()


def expect_error(fn, contains):
    try:
        fn()
    except SourceError as exc:
        assert contains in str(exc), str(exc)
    else:
        raise AssertionError("expected release evidence to be blocked: " + contains)


def record(tag, release_id, commit, tag_object=None):
    return {
        "release": {"id": release_id, "tag_name": tag, "draft": False, "prerelease": False,
                    "published_at": TIME, "author": OWNER},
        "commit": commit, "tag_object": tag_object or commit,
        "merge_pr": {"number": release_id, "merged": True, "merged_at": TIME,
                     "merge_commit_sha": commit, "base": {"ref": "main", "repo": {"id": REPOSITORY["id"]}}},
    }


def snapshot(clock, main, *releases):
    return {"schema": 1, "observed_at_ms": clock, "repository": REPOSITORY,
            "main": main, "releases": list(releases)}


def native(action, release, sender=OWNER):
    return {"action": action, "repository": REPOSITORY, "sender": sender,
            "release": release["release"]}


def send(port, path, body, headers):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as connection:
        connection.request("POST", path, body=body, headers=headers)
        with connection.getresponse() as response:
            response.read()
            return response.status


def post(port, route, payload, key, *, event="release", delivery=None):
    body = json.dumps(payload, sort_keys=True).encode("utf-8")
    headers = {"Content-Type": "application/json",
               "X-Hub-Signature-256": "sha256=" + hmac.new(key, body, hashlib.sha256).hexdigest()}
    if route == NATIVE_ROUTE:
        headers.update({"X-GitHub-Event": event, "X-GitHub-Delivery": delivery or str(uuid.uuid4())})
    return send(port, route, body, headers)


def fixture(root):
    work, bare = root / "work", root / "mirror.git"
    work.mkdir()
    git(work, "init", "-b", "main")
    git(work, "config", "user.name", "Fixture")
    git(work, "config", "user.email", "fixture@example.invalid")
    (work / "data").write_bytes(b"old")
    git(work, "add", ".")
    git(work, "commit", "-m", "base")
    base = git(work, "rev-parse", "HEAD")
    git(work, "tag", "v1.7.0")
    git(work, "tag", "v99.0.0")

    (work / ".gitattributes").write_text("ignored export-ignore\nscript export-subst\n")
    (work / "ignored").write_text("tracked")
    (work / "data").write_bytes(b"\x00test\xff")
    (work / "script").write_text("#!/bin/sh\n# $Format:%H$\n")
    (work / "script").chmod(0o755)
    (work / "nested").mkdir()
    (work / "nested" / "empty").touch()
    git(work, "add", ".")
    git(work, "commit", "-m", "merge")
    approved = git(work, "rev-parse", "HEAD")
    git(work, "tag", "v1.8.0")
    git(work, "tag", "-a", "v1.10.0", "-m", "release")
    annotated = git(work, "rev-parse", "refs/tags/v1.10.0")

    divergent = git(work, "commit-tree", "HEAD^{tree}", "-p", base, "-m", "divergent")
    git(work, "tag", "v3.0.0", divergent)
    (work / "link").symlink_to("/etc/passwd")
    git(work, "add", "link")
    git(work, "commit", "-m", "symlink")
    link = git(work, "rev-parse", "HEAD")
    git(work, "tag", "v4.0.0")
    git(work, "rm", "link")
    (work / "bad\\path").touch()
    git(work, "add", ".")
    git(work, "commit", "-m", "unsafe path")
    unsafe = git(work, "rev-parse", "HEAD")
    git(work, "tag", "v4.1.0")
    git(work, "rm", "bad\\path")
    git(work, "update-index", "--add", "--cacheinfo", "160000," + approved + ",subproject")
    git(work, "commit", "-m", "gitlink")
    gitlink = git(work, "rev-parse", "HEAD")
    git(work, "tag", "v4.2.0")
    main = git(work, "commit-tree", "HEAD^{tree}", "-p", gitlink, "-p", divergent, "-m", "merged side")
    advanced = git(work, "commit-tree", "HEAD^{tree}", "-p", main, "-m", "subsequent main merge")
    rewritten = git(work, "commit-tree", "HEAD^{tree}", "-p", approved, "-m", "rewritten main")
    git(work, "branch", "test-advanced", advanced)
    git(work, "branch", "test-rewritten", rewritten)
    git(work, "reset", "--hard", main)
    git(root, "clone", "--bare", str(work), str(bare))
    git(bare, "remote", "set-url", "origin", f"git@github.com:{REPO}.git")
    return bare, main, {
        "low": record("v1.7.0", 1, base),
        "active": record("v1.8.0", 2, approved),
        "new": record("v1.10.0", 3, approved, annotated),
        "base": record("v99.0.0", 4, base),
        "side": record("v3.0.0", 5, divergent),
        "link": record("v4.0.0", 6, link),
        "unsafe": record("v4.1.0", 7, unsafe),
        "gitlink": record("v4.2.0", 8, gitlink),
    }


def exercise(root):
    bare, main, cases = fixture(root)
    active, new = cases["active"], cases["new"]
    evidence = root / "feed"
    evidence.mkdir(mode=0o700)
    native_file, reconcile_file = root / "native", root / "reconcile"
    native_file.write_bytes(NATIVE_KEY + b"\n")
    reconcile_file.write_text(RECONCILE_HEX + "\n")
    for key in (native_file, reconcile_file):
        key.chmod(0o400)
    config = {
        "repo": REPO, "repo_id": REPOSITORY["id"], "owner_uid": OWNER["id"], "git_dir": bare,
        "github_state": evidence / "evidence.json", "github_state_uid": os.geteuid(),
        "github_webhook_secret_file": native_file, "github_reconcile_secret_file": reconcile_file,
        "snapshot_max_age_seconds": 900,
        "minimum_tag": active["release"]["tag_name"], "minimum_commit": active["commit"],
    }
    source = ReleaseSource(config)
    credentials = root / "credentials"
    credentials.mkdir(mode=0o700)
    native_file.rename(credentials / "github-webhook-key")
    reconcile_file.rename(credentials / "github-reconcile-key")
    del config["github_webhook_secret_file"], config["github_reconcile_secret_file"]
    with patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": str(credentials)}):
        receiver = Receiver(config, ("127.0.0.1", 0))
    with receiver:
        port = receiver.server_port
        worker = threading.Thread(target=receiver.serve_forever, daemon=True)
        worker.start()
        clock = time.time_ns() // 1_000_000
        github_hook.now_ms = lambda: clock
        def observe(*rows):
            nonlocal clock
            clock += github_hook.MAX_FUTURE_MS + 1
            payload = snapshot(clock, main, *rows)
            assert post(port, RECONCILE_ROUTE, payload, RECONCILE_KEY) == 204
            return payload

        try:
            expect_error(source.list_releases, "no signed")
            ping = {"repository": REPOSITORY, "sender": OWNER, "hook_id": 1, "zen": "Test ping"}
            assert post(port, NATIVE_ROUTE, ping, NATIVE_KEY, event="ping") == 204
            draft = dict(new, release=dict(new["release"], draft=True, published_at=None))
            assert post(port, NATIVE_ROUTE, native("edited", draft), NATIVE_KEY) == 204
            first_event = native("published", new)
            assert post(port, NATIVE_ROUTE, first_event, NATIVE_KEY) == 204
            expect_error(source.list_releases, "no signed")
            assert post(port, NATIVE_ROUTE, first_event, RECONCILE_KEY) == 403
            bad_repo = dict(first_event, repository=dict(REPOSITORY, id=1))
            assert post(port, NATIVE_ROUTE, bad_repo, NATIVE_KEY) == 422
            unsigned = snapshot(clock, main, active, new)
            assert post(port, RECONCILE_ROUTE, unsigned, NATIVE_KEY) == 403
            assert post(port, RECONCILE_ROUTE, unsigned, RECONCILE_KEY) == 409
            observe()
            assert source.list_releases() == []

            # Exercise the independently authored sender's wire encoding and HMAC
            # against the actual receiver. Only its transport is redirected locally.
            feed = snapshot(clock + 1, main, new, cases["low"], active)
            original_request, original_clock = reconcile_feed.request, reconcile_feed.time.time_ns
            def local_transport(method, host, wire_port, path, headers, *, body, limit):
                assert (method, host, wire_port, path) == ("POST", "xjrckj.com", 18081, RECONCILE_ROUTE)
                assert send(port, path, body, headers) == 204
            clock += 1
            try:
                reconcile_feed.request = local_transport
                reconcile_feed.time.time_ns = lambda: clock * 1_000_000
                reconcile_feed.deliver(feed, RECONCILE_KEY)
                reconcile_feed.deliver(feed, RECONCILE_KEY)
            finally:
                reconcile_feed.request = original_request
                reconcile_feed.time.time_ns = original_clock

            releases = source.list_releases()
            assert [r.tag for r in releases] == ["v1.10.0", "v1.8.0"]
            release = releases[0]
            assert release.tag_object != release.commit
            source.verify(releases[1])
            dest = root / "out"
            source.materialize(release, dest)
            assert (dest / "data").read_bytes() == b"\x00test\xff"
            assert (dest / "ignored").read_text() == "tracked"
            assert "$Format:%H$" in (dest / "script").read_text()
            assert (dest / "script").stat().st_mode & 0o111 == 0o111
            assert (dest / "nested" / "empty").stat().st_size == 0
            expect_error(lambda: source.materialize(release, dest), "already exists")

            state = root / "controller"
            state.mkdir()
            calls = []
            def activate(tree, candidate):
                assert (tree / "data").read_bytes() == b"\x00test\xff"
                calls.append(candidate)
            assert reconcile(source, state, activate, preview=True).startswith("eligible v1.10.0")
            assert reconcile(source, state, activate).startswith("deployed v1.10.0")
            current_path = state / "current.json"
            durable = load(current_path)
            assert (durable["tag"], durable["commit"], durable["release_id"], durable["tag_object"]) == (
                release.tag, release.commit, release.release_id, release.tag_object
            )
            stored = current_path.read_bytes()
            assert reconcile(source, state, activate) == "up-to-date"
            assert reconcile(source, state, activate) == "up-to-date"
            assert calls == [release] and current_path.read_bytes() == stored
            print("PASS independent sender wire protocol, fresh GitHub snapshot, materialization and controller flow")

            for name, message in (("base", "roll back"), ("side", "diverge")):
                observe(active, cases[name])
                expect_error(source.list_releases, message)
            missing_pr = dict(new, merge_pr=None)
            observe(active, missing_pr)
            expect_error(source.list_releases, "no verified GitHub PR")
            wrong_pr = copy.deepcopy(new)
            wrong_pr["merge_pr"]["base"]["repo"]["id"] = 42
            observe(active, wrong_pr)
            expect_error(source.list_releases, "no verified GitHub PR")
            late_pr = copy.deepcopy(new)
            late_pr["merge_pr"]["merged_at"] = "2026-12-01T09:00:01Z"
            observe(active, late_pr)
            expect_error(source.list_releases, "before publication")
            observe(active, new)
            git(bare, "update-ref", "refs/tags/v1.10.0", release.commit)
            expect_error(lambda: source.verify(release), "signed tag object")
            git(bare, "update-ref", "refs/tags/v1.10.0", release.tag_object)
            git(bare, "update-ref", "refs/heads/main", git(bare, "rev-parse", "refs/heads/test-advanced"))
            source.verify(release)
            assert source.list_releases()[0] == release
            git(bare, "update-ref", "refs/heads/main", release.commit)
            expect_error(lambda: source.verify(release), "does not contain the signed snapshot main")
            git(bare, "update-ref", "refs/heads/main", git(bare, "rev-parse", "refs/heads/test-rewritten"))
            expect_error(lambda: source.verify(release), "does not contain the signed snapshot main")
            git(bare, "update-ref", "refs/heads/main", main)
            git(bare, "remote", "set-url", "origin", f"https://example.invalid/{REPO}.git")
            expect_error(lambda: source.verify(release), "mirror origin")
            git(bare, "remote", "set-url", "origin", f"git@github.com:{REPO}.git")

            for name, message in (("link", "unsupported file type"), ("unsafe", "unsafe or duplicate"),
                                  ("gitlink", "unsupported file type")):
                observe(active, cases[name])
                candidate = source.list_releases()[0]
                expect_error(lambda: source.materialize(candidate, root / name), message)
                assert not (root / name).exists()
            print("PASS PR evidence, immutable tags, mirror fast-forward/lag/divergence and unsafe trees")

            before_change = observe(active, new)
            real_export = source.git.export
            def export_during_edit(commit, directory):
                real_export(commit, directory)
                assert post(port, NATIVE_ROUTE, native("edited", new), NATIVE_KEY) == 204
            source.git.export = export_during_edit
            expect_error(lambda: source.materialize(release, root / "during-edit"), "awaiting reconciliation")
            assert not (root / "during-edit").exists()
            source.git.export = real_export
            assert post(port, RECONCILE_ROUTE, before_change, RECONCILE_KEY) == 204  # exact no-op
            expect_error(source.list_releases, "awaiting reconciliation")
            assert post(port, RECONCILE_ROUTE, dict(before_change, releases=[]), RECONCILE_KEY) == 409

            observe(active, new)
            cv = (state / "current.json").read_bytes()
            withdrawal = native("unpublished", new)
            assert post(port, NATIVE_ROUTE, withdrawal, NATIVE_KEY) == 204
            expect_error(lambda: reconcile(source, state, activate), "awaiting reconciliation")
            assert (state / "current.json").read_bytes() == cv and calls == [release]
            observe(active, new)
            assert [r.tag for r in source.list_releases()] == ["v1.8.0"]
            assert post(port, NATIVE_ROUTE, first_event, NATIVE_KEY) == 204
            expect_error(lambda: source.verify(release), "withdrawn")
            assert post(port, NATIVE_ROUTE, native("edited", dict(
                active, release=dict(active["release"], prerelease=True)
            )), NATIVE_KEY) == 204
            observe(active, new)
            assert source.list_releases() == []
            assert post(port, RECONCILE_ROUTE, before_change, RECONCILE_KEY) == 409
            clock += 901_000
            expect_error(source.list_releases, "snapshot is stale")
            print("PASS last-minute edit, immediate revocation, reordered and replayed deliveries, stale feed")

            wrong_uid = ReleaseSource(dict(config, github_state_uid=os.geteuid() + 1))
            expect_error(wrong_uid.list_releases, "owned by github_state_uid")
            evidence.chmod(0o755)
            expect_error(source.list_releases, "directory must be mode 0700")
            evidence.chmod(0o700)
            config["github_state"].chmod(0o644)
            expect_error(source.list_releases, "owner-only")
            config["github_state"].chmod(0o600)
            print("PASS strict receiver UID and evidence directory/file permissions")
        finally:
            receiver.shutdown()
            worker.join()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="cloister-github-fixture-") as temp:
        exercise(Path(temp))
