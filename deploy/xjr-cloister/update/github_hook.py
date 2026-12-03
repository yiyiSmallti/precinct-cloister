"""Loopback receiver for GitHub release deliveries and signed Actions reconciliations."""

import argparse
import fcntl
import hashlib
import hmac
import json
import os
import re
import stat
import sys
import tempfile
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from source_verify import (
    RepositoryIdentity, SourceError, config_path, github_time, is_oid,
    object_fields, positive_integer, version,
)


NATIVE_ROUTE = "/cloister-update/github"
RECONCILE_ROUTE = "/cloister-update/reconcile"
BIND_ADDRESS = ("127.0.0.1", 18149)
MAX_BODY = 8 * 1024 * 1024
MAX_STATE = 16 * 1024 * 1024
MAX_REMEMBERED_DELIVERIES = 1024
MAX_FUTURE_MS = 5000
DEFAULT_SNAPSHOT_MAX_AGE = 7 * 60 * 60
SIGNATURE = re.compile(r"sha256=[0-9a-f]{64}")
DELIVERY = re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")
ACTIONS = {"created", "edited", "deleted", "published", "unpublished", "prereleased", "released"}


class StaleEvidence(SourceError):
    """The delivery cannot supersede the receiver's current evidence."""


def now_ms():
    return time.time_ns() // 1_000_000


def read_private(path, maximum, *, owner_uid=None):
    owners = (0, os.geteuid()) if owner_uid is None else (owner_uid,)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077
                or info.st_uid not in owners):
            raise SourceError("GitHub receiver file must be an owner-only regular file")
        data = stream.read(maximum + 1)
    if len(data) > maximum:
        raise SourceError("GitHub receiver file exceeds its size limit")
    return data


def secret_file(path):
    try:
        value = read_private(path, 1024).removesuffix(b"\n")
    except OSError:
        raise SourceError("could not read GitHub webhook secret file") from None
    if len(value) < 32 or any(byte < 33 or byte > 126 for byte in value):
        raise SourceError("GitHub webhook secret must be at least 32 printable non-space bytes")
    return value


def receiver_secret(config, config_key, credential_name):
    directory = os.environ.get("CREDENTIALS_DIRECTORY")
    if config_key in config or not directory:
        return secret_file(config_path(config, config_key))
    path = Path(directory)
    if not path.is_absolute():
        raise SourceError("systemd credential directory must be an absolute path")
    return secret_file(path / credential_name)


def account_valid(account):
    account = object_fields(account)
    return (positive_integer(account.get("id"))
            and isinstance(account.get("login"), str) and bool(account["login"])
            and account.get("type") in ("User", "Bot"))


def validate_snapshot(snapshot, identity):
    if (not isinstance(snapshot, dict)
            or set(snapshot) != {"schema", "observed_at_ms", "repository", "main", "releases"}
            or type(snapshot["schema"]) is not int or snapshot["schema"] != 1
            or not positive_integer(snapshot["observed_at_ms"])
            or not identity.matches(snapshot["repository"]) or not is_oid(snapshot["main"])
            or not isinstance(snapshot["releases"], list)):
        raise SourceError("invalid signed GitHub reconciliation snapshot")
    tags, ids = set(), set()
    for row in snapshot["releases"]:
        row = object_fields(row)
        release = object_fields(row.get("release"))
        tag, release_id = release.get("tag_name"), release.get("id")
        if (version(tag) is None or not positive_integer(release_id) or tag in tags or release_id in ids
                or release.get("draft") is not False or release.get("prerelease") is not False
                or not github_time(release.get("published_at")) or not account_valid(release.get("author"))
                or not is_oid(row.get("tag_object")) or not is_oid(row.get("commit"))
                or "merge_pr" not in row
                or (row["merge_pr"] is not None and not isinstance(row["merge_pr"], dict))):
            raise SourceError("invalid or duplicate release in signed GitHub snapshot")
        tags.add(tag)
        ids.add(release_id)


def native_event(payload, identity, event, delivery):
    if (not isinstance(delivery, str) or DELIVERY.fullmatch(delivery) is None
            or not identity.matches(payload.get("repository"))
            or not account_valid(payload.get("sender"))):
        raise SourceError("invalid GitHub webhook repository, sender or delivery")
    if event == "ping":
        if not positive_integer(payload.get("hook_id")) or not isinstance(payload.get("zen"), str):
            raise SourceError("invalid GitHub webhook ping")
        return None
    release = object_fields(payload.get("release"))
    action = payload.get("action")
    if (event != "release" or not isinstance(action, str) or action not in ACTIONS
            or not positive_integer(release.get("id")) or not account_valid(release.get("author"))
            or not isinstance(release.get("tag_name"), str)
            or type(release.get("draft")) is not bool or type(release.get("prerelease")) is not bool):
        raise SourceError("invalid GitHub release webhook")
    # GitHub can deliver the same action more than once or out of order. A
    # native event can remove eligibility, but cannot grant or restore it.
    stable = not release["draft"] and not release["prerelease"]
    allowed = identity.is_owner(release["author"]) and identity.is_owner(payload["sender"])
    publication = action in ("created", "published", "released") and stable
    return {
        "delivery": delivery, "release_id": release["id"], "action": action,
        "sender_uid": payload["sender"]["id"], "author_uid": release["author"]["id"],
        "published": publication and allowed,
        "demoted": action in ("edited", "prereleased") and not stable,
        "revoked": action in ("deleted", "unpublished") or (publication and not allowed),
    }


class SnapshotStore:
    def __init__(self, config, identity):
        self.path = config_path(config, "github_state")
        self.identity = identity
        self.owner_uid = config.get("github_state_uid")
        if not positive_integer(self.owner_uid):
            raise SourceError("github_state_uid must identify the non-root GitHub receiver account")
        max_age = config.get("snapshot_max_age_seconds", DEFAULT_SNAPSHOT_MAX_AGE)
        if not positive_integer(max_age) or max_age > 86400:
            raise SourceError("invalid GitHub snapshot maximum age")
        self.max_age_ms = max_age * 1000

    def check_directory(self):
        try:
            info = self.path.parent.lstat()
        except OSError:
            raise SourceError("could not inspect GitHub release evidence directory") from None
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != self.owner_uid
                or stat.S_IMODE(info.st_mode) != 0o700):
            raise SourceError("GitHub evidence directory must be mode 0700 and owned by github_state_uid")

    def load(self):
        self.check_directory()
        try:
            state = json.loads(read_private(self.path, MAX_STATE, owner_uid=self.owner_uid))
        except FileNotFoundError:
            return {"snapshot": None, "snapshot_digest": None, "last_event_at_ms": 0,
                    "deliveries": [], "revoked": [], "published": []}
        except (OSError, ValueError, RecursionError):
            raise SourceError("could not read GitHub release evidence state") from None
        if (not isinstance(state, dict) or "snapshot" not in state or "snapshot_digest" not in state
                or type(state.get("last_event_at_ms")) is not int or state["last_event_at_ms"] < 0
                or not isinstance(state.get("deliveries"), list)
                or not isinstance(state.get("revoked"), list)
                or not isinstance(state.get("published"), list)
                or any(not positive_integer(item) for item in state["revoked"] + state["published"])):
            raise SourceError("invalid GitHub release evidence state")
        if state["snapshot"] is not None:
            validate_snapshot(state["snapshot"], self.identity)
        return state

    @contextmanager
    def locked(self):
        self.check_directory()
        if os.geteuid() != self.owner_uid:
            raise SourceError("only github_state_uid may write GitHub release evidence")
        fd = os.open(self.path.with_name(self.path.name + ".lock"),
                     os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(fd, "r+b") as lock:
            info = os.fstat(lock.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != self.owner_uid
                    or info.st_mode & 0o077):
                raise SourceError("invalid GitHub release evidence lock")
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield self.load()

    def save(self, state):
        encoded = json.dumps(state, separators=(",", ":"), ensure_ascii=True).encode("ascii")
        if len(encoded) > MAX_STATE:
            raise SourceError("GitHub release evidence state exceeds its size limit")
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as output:
            temp = Path(output.name)
            try:
                output.write(encoded)
                output.flush()
                os.fsync(output.fileno())
                os.replace(temp, self.path)
                fd = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            finally:
                temp.unlink(missing_ok=True)

    def record_event(self, event, digest):
        with self.locked() as state:
            deliveries = state["deliveries"]
            if any(item["digest"] == digest for item in deliveries):
                return
            if any(item["delivery"] == event["delivery"] for item in deliveries):
                raise StaleEvidence("conflicting GitHub delivery ID")
            release_id = event["release_id"]
            if event["published"] and release_id not in state["published"]:
                state["published"].append(release_id)
            if (event["revoked"] or (event["demoted"] and release_id in state["published"])):
                if release_id not in state["revoked"]:
                    state["revoked"].append(release_id)
            received_at_ms = now_ms()
            deliveries.append(dict(event, digest=digest, received_at_ms=received_at_ms))
            state["deliveries"] = deliveries[-MAX_REMEMBERED_DELIVERIES:]
            # A runner may be slightly ahead of the host. Wait past the
            # allowed skew before accepting an observation made after this event.
            state["last_event_at_ms"] = max(state["last_event_at_ms"], received_at_ms + MAX_FUTURE_MS)
            self.save(state)

    def record_snapshot(self, snapshot, digest):
        validate_snapshot(snapshot, self.identity)
        with self.locked() as state:
            observed = snapshot["observed_at_ms"]
            previous = state["snapshot"]
            if previous is not None:
                if observed == previous["observed_at_ms"] and digest == state["snapshot_digest"]:
                    return
                if observed <= previous["observed_at_ms"]:
                    raise StaleEvidence("GitHub snapshot arrived out of order")
            now = now_ms()
            if (observed <= state["last_event_at_ms"] or observed < now - self.max_age_ms
                    or observed > now + MAX_FUTURE_MS):
                raise StaleEvidence("GitHub snapshot is stale, ahead of the clock or predates a release event")
            state["snapshot"], state["snapshot_digest"] = snapshot, digest
            published = {row["release"]["id"] for row in snapshot["releases"]}
            state["published"] = sorted(published.union(state["published"]))
            self.save(state)

    def current(self):
        state = self.load()
        snapshot = state["snapshot"]
        if snapshot is None:
            raise SourceError("no signed GitHub reconciliation snapshot has been received")
        observed = snapshot["observed_at_ms"]
        now = now_ms()
        if observed <= state["last_event_at_ms"]:
            raise SourceError("GitHub release changed after the last signed snapshot; awaiting reconciliation")
        if observed < now - self.max_age_ms or observed > now + MAX_FUTURE_MS:
            raise SourceError("signed GitHub reconciliation snapshot is stale")
        revoked = set(state["revoked"])
        return dict(snapshot, releases=[row for row in snapshot["releases"]
                                        if row["release"]["id"] not in revoked])


def json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


class Receiver(ThreadingHTTPServer):
    def __init__(self, config, address=BIND_ADDRESS):
        self.identity = RepositoryIdentity.from_config(config)
        self.store = SnapshotStore(config, self.identity)
        if os.geteuid() != self.store.owner_uid:
            raise SourceError("receiver must run as github_state_uid")
        self.store.check_directory()
        self.native_key = receiver_secret(config, "github_webhook_secret_file", "github-webhook-key")
        reconcile_secret = receiver_secret(config, "github_reconcile_secret_file", "github-reconcile-key")
        if hmac.compare_digest(self.native_key, reconcile_secret):
            raise SourceError("GitHub webhook and reconcile secrets must be distinct")
        if re.fullmatch(rb"[0-9a-f]{64}", reconcile_secret) is None:
            raise SourceError("GitHub reconcile secret must contain 64 lowercase hexadecimal characters")
        self.reconcile_key = bytes.fromhex(reconcile_secret.decode("ascii"))
        super().__init__(address, Handler)

    def handle_error(self, request, client_address):
        # Avoid writing request data or exception locals containing secrets.
        return


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def log_message(self, *_args):
        return

    def respond(self, status):
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def one_header(self, name):
        values = self.headers.get_all(name, [])
        return values[0] if len(values) == 1 else ""

    def do_POST(self):
        if self.path not in (NATIVE_ROUTE, RECONCILE_ROUTE):
            self.respond(404)
            return
        length = self.one_header("Content-Length")
        if (not re.fullmatch(r"[1-9][0-9]{0,7}", length)
                or self.headers.get("Transfer-Encoding") is not None
                or self.one_header("Content-Type").split(";", 1)[0].strip().lower() != "application/json"):
            self.respond(400)
            return
        size = int(length)
        if size > MAX_BODY:
            self.respond(413)
            return
        signature = self.one_header("X-Hub-Signature-256")
        if SIGNATURE.fullmatch(signature) is None:
            self.respond(403)
            return
        try:
            body = self.rfile.read(size)
        except OSError:
            self.respond(400)
            return
        key = self.server.native_key if self.path == NATIVE_ROUTE else self.server.reconcile_key
        expected = "sha256=" + hmac.new(key, body, "sha256").hexdigest()
        if len(body) != size or not hmac.compare_digest(signature, expected):
            self.respond(403)
            return
        try:
            payload = json.loads(body.decode("utf-8"), object_pairs_hook=json_object)
            if not isinstance(payload, dict):
                raise ValueError("expected JSON object")
        except (ValueError, RecursionError):
            self.respond(400)
            return
        digest = hashlib.sha256(body).hexdigest()
        try:
            if self.path == RECONCILE_ROUTE:
                self.server.store.record_snapshot(payload, digest)
            else:
                event = native_event(payload, self.server.identity,
                                     self.one_header("X-GitHub-Event"), self.one_header("X-GitHub-Delivery"))
                if event is not None:
                    self.server.store.record_event(event, digest)
        except StaleEvidence:
            self.respond(409)
        except SourceError:
            self.respond(422)
        except OSError:
            self.respond(503)
        else:
            self.respond(204)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=Path("/srv/cloister/update/config.json"))
    config = parser.parse_args().config
    try:
        with Receiver(json.loads(config.read_text())) as receiver:
            receiver.serve_forever()
    except SourceError as exc:
        parser.exit(1, f"GitHub receiver unavailable: {exc}\n")
    except (OSError, ValueError) as exc:
        parser.exit(1, f"GitHub receiver unavailable ({type(exc).__name__})\n")


if __name__ == "__main__":
    main()
