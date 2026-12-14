#!/usr/bin/env python3
"""Prepare Workbench-backed fixtures and verify the agent over loopback HTTP."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

from agent import SHA, build_kinds, open_builds, regular_file, tail


HERE = Path(__file__).resolve().parent


def prepare(directory, ci_root, sha):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(directory.iterdir()) or directory.stat().st_mode & 0o077:
        raise ValueError("fixture directory must be empty and private")
    shutil.copytree(HERE / "fixtures/workbench-cd", directory / "cd")
    for kind in ("ci", "cd"):
        descriptor = os.open(directory / (kind + ".token"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as file:
            file.write(secrets.token_hex(32) + "\n")
    if ci_root is None:
        return
    destination = directory / "ci"
    (destination / "state").mkdir(parents=True)
    (destination / "logs").mkdir()
    source = ci_root.resolve()
    with closing(open_builds(source / "state/results.sqlite")) as original, closing(
        sqlite3.connect(destination / "state/results.sqlite"),
    ) as snapshot:
        original.backup(snapshot)
        candidates = snapshot.execute(
            """SELECT kind, sha FROM builds WHERE kind IN ('main', 'pr')
               AND (? IS NULL OR sha = ?) ORDER BY completed_at DESC, kind""",
            (sha, sha),
        )
        for kind, commit in candidates:
            if not isinstance(commit, str) or not re.fullmatch(SHA, commit):
                continue
            name = f"{kind}-{commit}.log"
            try:
                with regular_file(source / "logs", name) as file:
                    log = tail(file, 262144, (directory / "ci.token").read_text().strip())
            except (OSError, ValueError):
                continue
            (destination / "logs" / name).write_text(log["text"], encoding="utf-8")
            (directory / "ci-build.json").write_text(json.dumps({"kind": kind, "sha": commit}) + "\n")
            return
    raise ValueError("no matching existing main/pr build with a readable log")


@contextmanager
def node(directory, kind, repo_id, repo, extra=()):
    token_file = directory / (kind + ".token")
    source = ["--ci-root", str(directory / "ci")] if kind == "ci" else [
        "--cd-state-dir", str(directory / "cd"), "--environment", "production",
    ]
    with subprocess.Popen(
        [sys.executable, "-B", str(HERE / "agent.py"), "--port", "0", "--repo-id", repo_id,
         "--repo", repo, "--token-file", str(token_file), *source, *extra],
        stdout=subprocess.PIPE, text=True,
    ) as process:
        try:
            ready = re.match(r"listening on 127\.0\.0\.1:(\d+) ", process.stdout.readline())
            if ready is None:
                raise RuntimeError(f"{kind} agent did not bind to loopback")
            port = int(ready[1])
            token = token_file.read_text().strip()

            def request(path, payload=None, authenticate=True):
                headers = {"Content-Type": "application/json"}
                if authenticate:
                    headers["Authorization"] = "Bearer " + token
                with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as connection:
                    connection.request(
                        "POST" if payload is not None else "GET", path,
                        json.dumps(payload) if payload is not None else None, headers,
                    )
                    response = connection.getresponse()
                    assert response.getheader("Cache-Control") == "no-store"
                    return response.status, json.loads(response.read())

            yield request
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()


def verify(directory, repo_id, repo, runner_unit):
    base = "/v1/repos/" + repo_id
    identity = {"repo": repo, "id": repo_id}
    checks = []
    receipt = json.loads((directory / "cd/v2.0.0.json").read_text())
    with node(directory, "cd", repo_id, repo) as cd:
        assert cd(base + "/status", authenticate=False)[0] == 401
        assert cd("/v1/repos/0/status")[0] == 404
        assert cd(base + "/status") == (200, {
            **identity, "can_retry": False, "logs": False, "runners": [], "queue": [], "artifacts": [],
            "deployments": [{"environment": "production", "version": receipt["tag"],
                             "status": receipt["phase"], "updated_at": receipt["finished_at"]}],
        })
        assert cd(base + "/builds/" + receipt["sha"] + "/log")[0] == 404
    checks.extend(["agent bearer required", "repository identity enforced", "Workbench CD v2.0.0 status"])

    manifest = directory / "ci-build.json"
    if not manifest.is_file():
        return {"result": "passed", "coverage": "cd-only", "checks": checks}

    build = json.loads(manifest.read_text())
    kind, sha = build["kind"], build["sha"]
    retry_kind = build_kinds(directory / "ci/state/results.sqlite", sha)[0]
    commit = base + "/builds/" + sha
    unknown = "0" * len(sha)
    fixture_log = f"{kind}-{sha}.log"
    runner_args = ["--runner-unit", runner_unit] if runner_unit else []
    with node(directory, "ci", repo_id, repo, runner_args) as ci:
        code, status = ci(base + "/status")
        assert code == 200 and status["logs"] is True and not status["can_retry"]
        assert {key: status[key] for key in identity} == identity
        with closing(open_builds(directory / "ci/state/results.sqlite")) as db:
            if status["artifacts"]:
                item = status["artifacts"][0]
                assert db.execute(
                    "SELECT 1 FROM builds WHERE sha = ? AND lower(war_sha256) = ? AND war_size = ?",
                    (item["sha"], item["sha256"], item["size"]),
                ).fetchone()
        if runner_unit:
            runner, = status["runners"]
            assert runner["name"] == runner_unit
            assert runner["status"] not in ("unavailable", "not-found") and runner["updated_at"]
            checks.append("live systemd runner status")
        code, log = ci(commit + "/log")
        assert code == 200 and isinstance(log["text"], str) and isinstance(log["truncated"], bool)
        assert ci(commit + "/retry", {"request_id": str(uuid4()), "actor": "acceptance"})[0] == 403
    checks.extend(["CI build log over HTTP", "retry disabled by default"])
    if status["artifacts"]:
        checks.append("artifact metadata backed by SQLite")

    with tempfile.TemporaryDirectory(prefix="cloister-ci-agent-e2e-") as scratch:
        runtime = Path(scratch)
        shutil.copytree(directory / "ci", runtime / "ci")
        shutil.copy2(directory / "ci.token", runtime / "ci.token")
        probe = runtime / "ci/logs" / fixture_log
        with probe.open("ab") as log:
            log.write(
                b"\n-----BEGIN PRIVATE KEY-----\n" + b"private-e2e-probe\n" * 5200
                + b"-----END PRIVATE KEY-----\nAuthorization: Bearer header-e2e-probe\n"
                + b"  header-continuation-e2e-probe\nDB_PASSWORD=password-e2e-probe\n"
                + b"https://user:url-e2e-probe@internal.invalid/path?key=query-e2e-probe\n"
                + b"verified-end-of-log\n"
            )
        ledger = runtime / "calls"
        args = [
            "--log-bytes", "256", "--retry-state-dir", str(runtime / "journal"),
            "--retry-command", sys.executable, "--retry-arg=-B", "--retry-arg=" + str(HERE / "e2e.py"),
            "--retry-arg=record", "--retry-arg=" + str(ledger),
        ]
        request = {"request_id": str(uuid4()), "actor": "acceptance"}
        with node(runtime, "ci", repo_id, repo, args) as ci:
            code, log = ci(commit + "/log")
            assert code == 200 and log["truncated"] is True and log["text"].endswith("verified-end-of-log\n")
            assert len(log["text"].encode()) <= 256 and "e2e-probe" not in log["text"]
            assert ci(base + "/builds/" + unknown + "/retry", request)[0] == 404
            assert ci(base + "/builds/" + sha + "%3Btrue/retry", request)[0] == 404
            assert ci(commit + "/retry", {**request, "request_id": "invalid"})[0] == 400
            with ThreadPoolExecutor(max_workers=6) as pool:
                responses = list(pool.map(lambda _: ci(commit + "/retry", request), range(6)))
            assert all(code in (200, 202) and value["status"] in ("queued", "running", "succeeded")
                       for code, value in responses)
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                if ci(commit + "/retry", request) == (200, {**identity, "status": "succeeded"}):
                    break
                time.sleep(0.05)
            else:
                raise AssertionError("retry did not succeed")
            assert ci(commit + "/retry", {**request, "actor": "another-member"})[0] == 409

            # Even when a single credential line is larger than the read window, its suffix is omitted.
            with probe.open("ab") as log:
                log.write(b"DB_PASSWORD=" + b"x" * 90000 + b"cross-window-e2e-probe\nlast-public-line\n")
            assert ci(commit + "/log") == (200, {
                **identity, "text": "last-public-line\n", "truncated": True,
            })
        with node(runtime, "ci", repo_id, repo, args) as ci:
            assert ci(commit + "/retry", request) == (200, {**identity, "status": "succeeded"})
            assert ci(base + "/status")[1]["queue"] == []
        assert ledger.read_text().splitlines() == [f"{retry_kind} {sha}"]
        shutil.rmtree(runtime / "ci/logs")
        with node(runtime, "ci", repo_id, repo) as ci:
            assert ci(base + "/status")[1]["logs"] is False
            assert ci(commit + "/log")[0] == 404
    checks.extend(["bounded tail with cross-window PEM and credential redaction", "unknown SHA and unsafe paths rejected",
                   "concurrent retry idempotency", "retry UUID remains idempotent after restart",
                   "CI database without a log directory returns 404"])
    return {"result": "passed", "coverage": "ci-and-cd", "sha": sha, "checks": checks}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    make = commands.add_parser("prepare")
    make.add_argument("directory", type=Path)
    make.add_argument("--ci-root", type=Path)
    make.add_argument("--sha")
    check = commands.add_parser("verify")
    check.add_argument("directory", type=Path)
    check.add_argument("--repo-id", default="2")
    check.add_argument("--repo", default="rc001/gxqt-fdyworkbench")
    check.add_argument("--runner-unit")
    record = commands.add_parser("record", help="isolated acceptance callback")
    record.add_argument("ledger", type=Path)
    record.add_argument("kind", choices=("main", "pr"))
    record.add_argument("sha")
    args = parser.parse_args()
    if args.action == "prepare":
        prepare(args.directory.resolve(), args.ci_root, args.sha)
    elif args.action == "verify":
        print(json.dumps(verify(args.directory.resolve(), args.repo_id, args.repo, args.runner_unit), indent=2))
    else:
        with args.ledger.open("a") as ledger:
            ledger.write(f"{args.kind} {args.sha}\n")


if __name__ == "__main__":
    main()
