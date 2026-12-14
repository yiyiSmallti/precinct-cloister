#!/usr/bin/env python3
"""Serve one repository's local Workbench CI/CD state to Cloister Project."""

import argparse
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import fcntl
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import threading
import time
from uuid import UUID


SHA = r"(?:[0-9a-f]{40}|[0-9a-f]{64})"
ROUTE = re.compile(rf"/v1/repos/([0-9]{{1,19}})/(status|builds/({SHA})/(log|retry))")
UUID_TEXT = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
TOKEN = re.compile(rb"[A-Za-z0-9._~+/=-]{32,512}")
LIST_LIMIT = 50
BODY_LIMIT = 4096
RECEIPT_LIMIT = 128 * 1024
LOG_CHUNK = 64 * 1024
KINDS = ("main", "pr")

ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
PEM_LABEL = r"(?:[A-Z0-9 ]{1,48} )?PRIVATE KEY"
PEM = re.compile(rf"(?is)-----BEGIN {PEM_LABEL}-----.*?(?:-----END {PEM_LABEL}-----|\Z)")
PEM_MARKER = re.compile(rf"-----(BEGIN|END) {PEM_LABEL}-----".encode("ascii"), re.IGNORECASE)
CONTINUATION = re.compile(r"\A(?:[ \t][^\n]*(?:\n|\Z))+")
HEADER = re.compile(
    r"(?im)\b(?:proxy[-_]authorization|authorization|set[-_]cookie|cookie)(?:[\"']?[ \t]*[:=]).*(?:\n[ \t]+[^\n]*)*"
)
SECRET = re.compile(
    r"""(?im)(?<![\w.-])(?:[\w.-]*[-_.])?(?:password|passwd|pwd|passphrase|(?:access[-_]?|refresh[-_]?|private[-_]?|auth[-_]?|session[-_]?)token|(?:api|access|private|signing)[-_]?key|(?:client[-_]?)secret|credential)s?["']?[ \t]*[:=].*(?:\n[ \t]+[^\n]*)*"""
)
URL_AUTH = re.compile(r"(?i)(\b[a-z][a-z0-9+.-]*://)[^\s/@]+@")
URL_QUERY = re.compile(r"""(?i)(\b[a-z][a-z0-9+.-]*://[^\s<>"'?#]+)\?[^\s<>"']*""")
TOKEN_VALUE = re.compile(
    r"(?i)\b(?:Bearer[ \t]+[A-Za-z0-9._~+/=-]+|(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-)[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b"
)
COMMAND = re.compile(r"(?i)\b(?:curl|wget|docker|mysql|psql|sshpass)\b")
COMMAND_SECRET = re.compile(r"(?i)[ \t](?:(?:-u|-p|-H|--user|--password|--header)(?=[= \t])|-p\S)")


class Problem(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


def redact(text, token, at_tail_boundary=False):
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = CONTROL.sub("", ANSI.sub("", text))
    if at_tail_boundary:
        # A folded header or indented credential may start before the retained lines.
        text = CONTINUATION.sub("", text)
    text = text.replace(token, "[REDACTED]")
    for pattern in (PEM, HEADER, SECRET, TOKEN_VALUE):
        text = pattern.sub("[REDACTED]", text)
    text = "\n".join(
        "[REDACTED]" if COMMAND.search(line) and COMMAND_SECRET.search(line) else line
        for line in text.split("\n")
    )
    text = URL_AUTH.sub(r"\1[REDACTED]@", text)
    return URL_QUERY.sub(r"\1?[REDACTED]", text)


def inside_private_key(file, length):
    """Recover PEM state before a tail window without retaining its discarded prefix."""
    file.seek(0)
    carry = b""
    opened = False
    while length:
        chunk = file.read(min(LOG_CHUNK, length))
        if not chunk:
            raise OSError("log changed while reading")
        length -= len(chunk)
        data = carry + chunk
        # A PEM boundary can straddle two reads.
        end = max(0, len(data) - 128) if length else len(data)
        for marker in PEM_MARKER.finditer(data):
            if marker.start() >= end:
                break
            opened = marker[1].upper() == b"BEGIN"
        carry = data[end:]
    return opened


def tail(file, limit, token):
    size = os.fstat(file.fileno()).st_size
    offset = max(0, size - limit - LOG_CHUNK)
    file.seek(max(0, offset - 1))
    preceding = file.read(1) if offset else b"\n"
    data = file.read(size - offset)
    if len(data) != size - offset:
        raise OSError("log changed while reading")
    if preceding != b"\n":
        newline = data.find(b"\n")
        if newline < 0:
            return {"text": "", "truncated": True}
        offset += newline + 1
        data = data[newline + 1:]
    if offset and inside_private_key(file, offset):
        end = next((marker.end() for marker in PEM_MARKER.finditer(data) if marker[1].upper() == b"END"), None)
        data = b"[REDACTED]" + (data[end:] if end is not None else b"")
    text = data.decode("utf-8", errors="replace")
    encoded = redact(text, token, at_tail_boundary=offset > 0).encode("utf-8")
    truncated = offset > 0 or size > limit or len(encoded) > limit
    if len(encoded) > limit:
        start = len(encoded) - limit
        if encoded[start - 1:start] != b"\n":
            newline = encoded.find(b"\n", start)
            start = newline + 1 if newline >= 0 else len(encoded)
        encoded = encoded[start:]
    return {"text": encoded.decode("utf-8"), "truncated": truncated}


@contextmanager
def regular_file(directory, name):
    """Open a regular child file without following a file symlink or blocking on a FIFO."""
    dir_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
        with os.fdopen(fd, "rb") as file:
            if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                raise ValueError("expected a regular file")
            yield file
    finally:
        os.close(dir_fd)


def read_token(path):
    with regular_file(path.parent, path.name) as file:
        if stat.S_IMODE(os.fstat(file.fileno()).st_mode) & 0o077:
            raise ValueError("token file must be private (0400 or 0600)")
        token = file.read(515).removesuffix(b"\n").removesuffix(b"\r")
    if not TOKEN.fullmatch(token):
        raise ValueError("token file must contain one bearer token of 32–512 characters")
    return token.decode("ascii")


def open_builds(path):
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)
    db.execute("PRAGMA query_only=ON")
    return db


def build_kinds(path, sha):
    if path is None:
        return []
    with closing(open_builds(path)) as db:
        rows = db.execute(
            """SELECT kind FROM builds WHERE sha = ? AND kind IN ('main', 'pr')
               GROUP BY kind ORDER BY MAX(completed_at) DESC, kind""",
            (sha,),
        )
        return [row[0] for row in rows]


def artifacts(path, name):
    if path is None:
        return []
    with closing(open_builds(path)) as db:
        rows = db.execute(
            """SELECT sha, war_sha256, war_size FROM builds
               WHERE kind IN ('main', 'pr') AND typeof(war_size) = 'integer'
                   AND war_size > 0 AND length(war_sha256) = 64 AND length(sha) IN (40, 64)
               GROUP BY sha, war_sha256, war_size
               ORDER BY MAX(completed_at) DESC, sha, war_sha256, war_size LIMIT ?""",
            (LIST_LIMIT,),
        )
        return [
            {"name": name, "sha": sha, "sha256": digest.lower(), "size": size}
            for sha, digest, size in rows
            if isinstance(sha, str) and re.fullmatch(SHA, sha)
            and isinstance(digest, str) and re.fullmatch(r"[0-9a-fA-F]{64}", digest)
        ]


def deployments(directory, environment):
    if directory is None:
        return []
    receipts = {}
    for path in directory.iterdir():
        if path.suffix != ".json":
            continue
        try:
            with regular_file(directory, path.name) as file:
                data = file.read(RECEIPT_LIMIT + 1)
            if len(data) > RECEIPT_LIMIT:
                continue
            receipt = json.loads(data)
            tag, sha, phase, finished = (receipt[key] for key in ("tag", "sha", "phase", "finished_at"))
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if not all(isinstance(value, str) and value.strip() for value in (tag, sha, phase, finished)):
            continue
        if not re.fullmatch(SHA, sha) or path.name not in ("current.json", tag + ".json"):
            continue
        if len(tag) > 128 or len(phase) > 64 or len(finished) > 64:
            continue
        try:
            timestamp = datetime.fromisoformat(finished[:-1] + "+00:00" if finished.endswith("Z") else finished)
        except ValueError:
            continue
        order = (timestamp.replace(tzinfo=timezone.utc) if timestamp.tzinfo is None else timestamp,
                 path.name == "current.json")
        if tag not in receipts or order > receipts[tag][0]:
            receipts[tag] = (order, {
                "environment": environment, "version": tag, "status": phase, "updated_at": finished,
            })
    ordered = sorted(receipts.values(), key=lambda row: (row[0], row[1]["version"]), reverse=True)
    return [row[1] for row in ordered[:LIST_LIMIT]]


def runners(units):
    result = []
    for unit in units:
        fields = {}
        try:
            report = subprocess.run(
                ["/usr/bin/systemctl", "--system", "--no-pager", "show",
                 "--property=LoadState,ActiveState,StateChangeTimestamp", "--", unit],
                env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                text=True, timeout=0.8, check=False,
            )
            fields = dict(line.split("=", 1) for line in report.stdout.splitlines() if "=" in line)
        except (OSError, subprocess.TimeoutExpired, UnicodeError):
            pass
        status = fields.get("ActiveState") or "unavailable"
        if fields.get("LoadState") == "not-found":
            status = "not-found"
        updated_at = ""
        try:
            timestamp = datetime.strptime(fields.get("StateChangeTimestamp", ""), "%a %Y-%m-%d %H:%M:%S %Z")
            updated_at = timestamp.replace(tzinfo=timezone.utc).isoformat()
        except ValueError:
            pass
        result.append({"name": unit, "status": status, "updated_at": updated_at})
    return result


class RetryQueue:
    def __init__(self, args):
        self.args = args
        directory = args.retry_state_dir
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if stat.S_IMODE(directory.stat().st_mode) & 0o077:
            raise ValueError("retry state directory must be private (0700)")
        self.lock = (directory / "worker.lock").open("ab")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.path = directory / "requests.sqlite"
            with closing(self.connect()) as db, db:
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS binding (
                        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                        repo_id TEXT NOT NULL, repo TEXT NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS requests (
                        request_id TEXT PRIMARY KEY, sha TEXT NOT NULL, actor TEXT NOT NULL,
                        kind TEXT NOT NULL, status TEXT NOT NULL,
                        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                    );
                    CREATE INDEX IF NOT EXISTS pending ON requests(status, created_at, request_id);
                    CREATE UNIQUE INDEX IF NOT EXISTS active_sha ON requests(sha)
                    WHERE status IN ('queued', 'running');
                """)
                db.execute("INSERT OR IGNORE INTO binding VALUES (1, ?, ?)", (args.repo_id, args.repo))
                if db.execute("SELECT repo_id, repo FROM binding").fetchone() != (args.repo_id, args.repo):
                    raise ValueError("retry state directory belongs to another repository")
                # A command may have started before the previous process stopped. Never replay it.
                db.execute("UPDATE requests SET status = 'interrupted' WHERE status = 'running'")
        except BaseException:
            self.lock.close()
            raise
        self.stop = threading.Event()
        self.ready = threading.Event()
        self.worker = threading.Thread(target=self.run, name="retry-worker", daemon=True)

    def connect(self):
        return sqlite3.connect(self.path, timeout=3)

    def enqueue(self, sha, request_id, actor):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute(
                "SELECT sha, actor, status FROM requests WHERE request_id = ?", (request_id,),
            ).fetchone()
            if previous is not None:
                if previous[:2] != (sha, actor):
                    raise Problem(409, "request_id already bound to a different build or actor")
                return previous[2]
            kinds = build_kinds(self.args.builds, sha)
            if not kinds:
                raise Problem(404, "build not found")
            if db.execute(
                "SELECT 1 FROM requests WHERE sha = ? AND status IN ('queued', 'running')", (sha,),
            ).fetchone():
                raise Problem(409, "build retry already active")
            db.execute(
                "INSERT INTO requests(request_id, sha, actor, kind, status) VALUES (?, ?, ?, ?, 'queued')",
                (request_id, sha, actor, kinds[0]),
            )
        self.ready.set()
        return "queued"

    def active(self):
        with closing(self.connect()) as db:
            rows = db.execute(
                """SELECT kind, sha, status FROM requests WHERE status IN ('queued', 'running')
                   ORDER BY created_at, request_id LIMIT ?""", (LIST_LIMIT,),
            )
            return [{"ref": kind, "sha": sha, "status": status} for kind, sha, status in rows]

    def claim(self):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            job = db.execute(
                """SELECT request_id, kind, sha FROM requests WHERE status = 'queued'
                   ORDER BY created_at, request_id LIMIT 1"""
            ).fetchone()
            if job is not None:
                db.execute("UPDATE requests SET status = 'running' WHERE request_id = ?", (job[0],))
            return job

    def run(self):
        while True:
            self.ready.clear()
            if self.stop.is_set():
                return
            try:
                job = self.claim()
                if job is None:
                    self.ready.wait()
                    continue
                request_id, kind, sha = job
                result = self.execute(kind, sha)
                with closing(self.connect()) as db, db:
                    db.execute("UPDATE requests SET status = ? WHERE request_id = ?", (result, request_id))
            except sqlite3.Error:
                print("retry state temporarily unavailable", file=sys.stderr, flush=True)
                self.stop.wait(1)

    def execute(self, kind, sha):
        if self.stop.is_set():
            return "interrupted"
        try:
            if kind not in KINDS or not re.fullmatch(SHA, sha) or kind not in build_kinds(self.args.builds, sha):
                return "failed"
            with subprocess.Popen(
                [str(self.args.retry_command), *self.args.retry_arg, kind, sha],
                cwd=self.args.retry_state_dir,
                env={"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"},
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True,
            ) as command:
                deadline = time.monotonic() + self.args.retry_timeout
                while not self.stop.is_set() and time.monotonic() < deadline:
                    try:
                        return "succeeded" if command.wait(timeout=0.25) == 0 else "failed"
                    except subprocess.TimeoutExpired:
                        pass
                try:
                    os.killpg(command.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                return "interrupted" if self.stop.is_set() else "failed"
        except (OSError, sqlite3.Error):
            return "failed"

    def close(self):
        self.stop.set()
        self.ready.set()
        if self.worker.ident is not None:
            self.worker.join()
        self.lock.close()


class Agent:
    def __init__(self, args, token, retries):
        self.args = args
        self.token = token
        self.authorization = ("Bearer " + token).encode("ascii")
        self.retries = retries
        self.identity = {"repo": args.repo, "id": args.repo_id}

    def status(self):
        args = self.args
        return {
            "can_retry": self.retries is not None,
            "runners": runners(args.runner_unit),
            "queue": self.retries.active() if self.retries else [],
            "artifacts": artifacts(args.builds, args.artifact_name),
            "deployments": deployments(args.cd_state_dir, args.environment),
            "logs": args.logs is not None and args.logs.is_dir(),
        }

    def log(self, sha):
        if self.args.logs is None or not self.args.logs.is_dir():
            raise Problem(404, "build log not found")
        kinds = build_kinds(self.args.builds, sha)
        if not kinds:
            raise Problem(404, "build not found")
        for kind in kinds:
            try:
                with regular_file(self.args.logs, f"{kind}-{sha}.log") as file:
                    return tail(file, self.args.log_bytes, self.token)
            except FileNotFoundError:
                continue
            except (OSError, ValueError):
                raise Problem(503, "build log unavailable") from None
        raise Problem(404, "build log not found")


class Handler(BaseHTTPRequestHandler):
    server_version = "CloisterCIAgent"

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, format, *args):
        # Request targets, headers, and bodies can contain credentials.
        pass

    def send_json(self, status, body):
        payload = json.dumps(body, ensure_ascii=True).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        if status == 401:
            self.send_header("WWW-Authenticate", "Bearer")
        self.end_headers()
        self.wfile.write(payload)

    def retry_body(self):
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,9}", lengths[0]):
            raise Problem(400, "invalid content length")
        length = int(lengths[0])
        if not 0 < length <= BODY_LIMIT:
            raise Problem(413, "retry body size out of bounds")
        if self.headers.get_content_type() != "application/json":
            raise Problem(415, "expected application/json")
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeError, RecursionError):
            raise Problem(400, "invalid JSON") from None
        if not isinstance(data, dict) or data.keys() != {"request_id", "actor"}:
            raise Problem(400, "expected request_id and actor")
        request_id, actor = data["request_id"], data["actor"]
        if not isinstance(request_id, str) or not UUID_TEXT.fullmatch(request_id):
            raise Problem(400, "invalid request_id")
        if not isinstance(actor, str) or not actor.strip() or len(actor) > 200 or not actor.isprintable():
            raise Problem(400, "invalid actor")
        return str(UUID(request_id)), actor

    def dispatch(self):
        agent = self.server.agent
        credentials = self.headers.get_all("Authorization", [])
        if len(credentials) != 1 or not hmac.compare_digest(
            credentials[0].encode("utf-8"), agent.authorization,
        ):
            raise Problem(401, "authentication required")
        route = ROUTE.fullmatch(self.path)
        if route is None or route[1] != agent.args.repo_id:
            raise Problem(404, "route or repository not found")
        method = "POST" if route[4] == "retry" else "GET"
        if self.command != method:
            raise Problem(405, "method not allowed")
        if route[2] == "status":
            return 200, agent.status()
        if route[4] == "log":
            return 200, agent.log(route[3])
        if agent.retries is None:
            raise Problem(403, "retry disabled")
        request_id, actor = self.retry_body()
        status = agent.retries.enqueue(route[3], request_id, actor)
        return (202 if status in ("queued", "running") else 200), {"status": status}

    def handle_request(self):
        try:
            try:
                status, body = self.dispatch()
                body = {**self.server.agent.identity, **body}
            except Problem as problem:
                status, body = problem.status, {"error": problem.message}
            except (OSError, sqlite3.Error):
                status, body = 503, {"error": "local data unavailable"}
            self.send_json(status, body)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    do_GET = handle_request
    do_POST = handle_request


class Server(ThreadingHTTPServer):
    daemon_threads = False

    def __init__(self, address, agent):
        self.agent = agent
        self.slots = threading.BoundedSemaphore(16)
        super().__init__(address, Handler)

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-id", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--ci-root", type=Path, help="contains state/results.sqlite and logs/")
    parser.add_argument("--cd-state-dir", type=Path, help="contains current.json and version receipts")
    parser.add_argument("--environment", help="displayed environment for CD receipts")
    parser.add_argument("--artifact-name", default="WAR")
    parser.add_argument("--runner-unit", action="append", default=[], help="allowlisted systemd service unit")
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18110)
    parser.add_argument("--log-bytes", type=int, default=65536)
    parser.add_argument("--retry-state-dir", type=Path)
    parser.add_argument("--retry-command", type=Path)
    parser.add_argument("--retry-arg", action="append", default=[])
    parser.add_argument("--retry-timeout", type=int, default=1800)
    args = parser.parse_args()
    if not re.fullmatch(r"[1-9][0-9]{0,18}", args.repo_id) or not re.fullmatch(
        r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", args.repo,
    ):
        parser.error("expected a positive numeric upstream ID and owner/repo")
    if args.ci_root is None and args.cd_state_dir is None:
        parser.error("configure at least one local data source")
    if (args.environment is None) != (args.cd_state_dir is None) or (
        args.environment is not None and (
            not args.environment.strip() or not args.environment.isprintable() or len(args.environment) > 128
        )
    ):
        parser.error("--cd-state-dir and a nonempty --environment must be used together")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", args.artifact_name):
        parser.error("--artifact-name must be a file name")
    if len(args.runner_unit) > 4 or len(set(args.runner_unit)) != len(args.runner_unit) or any(
        not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@:-]{0,119}\.service", unit) for unit in args.runner_unit
    ):
        parser.error("configure up to four distinct systemd service names")
    if not 1 <= args.log_bytes <= 262144 or not 0 <= args.port <= 65535:
        parser.error("log byte limit or port out of range")
    if not 1 <= args.retry_timeout <= 86400:
        parser.error("retry timeout out of range")
    if (args.retry_state_dir is None) != (args.retry_command is None) or (
        args.retry_command is None and args.retry_arg
    ):
        parser.error("--retry-command and --retry-state-dir must be used together")
    if args.retry_command is not None:
        if args.ci_root is None:
            parser.error("retry requires a CI source")
        if not args.retry_command.is_absolute() or not args.retry_command.is_file() or not os.access(
            args.retry_command, os.X_OK,
        ):
            parser.error("retry command must be an absolute path to an executable")
        args.retry_state_dir = args.retry_state_dir.resolve()
    args.builds = args.ci_root.resolve() / "state/results.sqlite" if args.ci_root else None
    args.logs = args.ci_root.resolve() / "logs" if args.ci_root else None
    if args.builds is not None:
        try:
            with closing(open_builds(args.builds)) as db:
                db.execute("SELECT kind, sha, completed_at, war_sha256, war_size FROM builds LIMIT 0")
        except sqlite3.Error:
            parser.error("cannot read the CI results database or builds schema")
    if args.cd_state_dir is not None:
        args.cd_state_dir = args.cd_state_dir.resolve()
        if not args.cd_state_dir.is_dir():
            parser.error("CD state directory is unavailable")
    return args


def main():
    args = parse_args()
    retries = None
    try:
        token = read_token(args.token_file)
        if args.retry_command is not None:
            retries = RetryQueue(args)
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        with Server((args.bind, args.port), Agent(args, token, retries)) as server:
            if retries is not None:
                retries.worker.start()
            print(f"listening on {args.bind}:{server.server_port} for {args.repo} ({args.repo_id})", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"ci-agent startup failed: {error}", file=sys.stderr)
        return 1
    finally:
        if retries is not None:
            retries.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
