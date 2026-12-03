"""Sign the receiver archive recorded in the active, verified deployment."""
import base64
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile

import _runtime as rt

REPO = "yiyiSmallti/precinct-cloister"
MAX_PACKAGE = 2 * 1024 * 1024
ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")


def read_json(path):
    try:
        value = json.loads(path.read_bytes())
    except FileNotFoundError:
        return {}
    if not isinstance(value, dict):
        raise ValueError("invalid receiver activation state")
    return value


def openssl(args, key):
    return subprocess.run(["openssl", *args], input=key, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=True, timeout=10).stdout


def sign(payload, key):
    public = openssl(["pkey", "-passin", "pass:", "-pubout", "-outform", "DER"], key)
    if len(public) != len(ED25519_SPKI_PREFIX) + 32 or not public.startswith(ED25519_SPKI_PREFIX):
        raise ValueError("receiver release key must be Ed25519")
    # Ed25519 is a one-shot operation. OpenSSL needs the length of the raw message.
    with tempfile.NamedTemporaryFile() as message:
        message.write(payload)
        message.flush()
        return openssl(["pkeyutl", "-sign", "-rawin", "-passin", "pass:",
                        "-inkey", "/dev/stdin", "-in", message.name], key)


def publish(current_path, root=rt.ROOT):
    key_path = root / "update/secret" / "receiver-release-ed25519.pem"
    if not key_path.exists():
        return False
    # Share the activator's lock so the verified receipt and installed archive
    # cannot change while signing. The controller already holds update.lock.
    with (root / "release.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = read_json(current_path)
        activation = read_json(root / "update/activation.json")
        if current.get("phase") != "healthy" or "pending" in activation:
            return False
        active = activation.get("current") or {}
        if not isinstance(active, dict) or not isinstance(active.get("files", {}), dict):
            raise ValueError("invalid verified receiver activation")
        tag, commit, release_id = (current.get(k) for k in ("tag", "commit", "release_id"))
        if (not isinstance(tag, str) or not re.fullmatch(r"v(0|[1-9][0-9]{0,9})(\.(0|[1-9][0-9]{0,9})){2}", tag)
                or not isinstance(commit, str) or not re.fullmatch(r"[a-f0-9]{40}", commit)
                or type(release_id) is not int or not 0 < release_id < 2**53):
            raise ValueError("invalid healthy receiver release identity")
        if (active.get("tag"), active.get("commit")) != (tag, commit):
            return False
        archive = root / rt.PACKAGE
        fd = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            st = os.fstat(stream.fileno())
            if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= MAX_PACKAGE:
                raise ValueError("invalid receiver archive size or file type")
            data = stream.read(MAX_PACKAGE + 1)
        sha256 = hashlib.sha256(data).hexdigest()
        if len(data) != st.st_size or sha256 != active.get("files", {}).get(rt.PACKAGE):
            raise ValueError("receiver archive differs from verified activation")
        payload = json.dumps(dict(schema=1, repo=REPO, tag=tag, commit=commit,
                                  release_id=release_id, sha256=sha256, size=len(data)),
                             separators=(",", ":")).encode("utf-8")
        fd = os.open(key_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as private:
            info = os.fstat(private.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or info.st_mode & 0o077 or not 0 < info.st_size <= 4096):
                raise ValueError("insecure receiver signing key")
            signature = sign(payload, private.read(4096))
        envelope = json.dumps({"payload": base64.b64encode(payload).decode("ascii"),
                               "signature": base64.b64encode(signature).decode("ascii")},
                              separators=(",", ":")).encode("utf-8") + b"\n"
        path = archive.with_name("release.json")
        try:
            st = path.lstat()
            if stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o644 and st.st_size == len(envelope):
                with path.open("rb") as stream:
                    if stream.read(len(envelope) + 1) == envelope:
                        return False
        except FileNotFoundError:
            pass
        if rt.inspect_running(rt.containers()) != active.get("images"):
            raise ValueError("running images differ from verified receiver activation")
        rt.atomic(path, lambda out: out.write(envelope), 0o644)
        return True
