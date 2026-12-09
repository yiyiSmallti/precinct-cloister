"""Sign the receiver archive recorded in the active, verified deployment."""
import base64
import binascii
import fcntl
import gzip
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import tarfile
import tempfile
from urllib.parse import urlsplit

import _runtime as rt

MAX_PACKAGE = 2 * 1024 * 1024
MAX_TAR = 16 * 1024 * 1024
MAX_PROFILE = 64 * 1024
BOOTSTRAP = "agent-inbox/receiver-instance.mjs"
RECEIPT_FIELD = "receiver_profile"
ED25519_SPKI_PREFIX = bytes.fromhex("302a300506032b6570032100")
PEM_HEADER = "-----BEGIN PUBLIC KEY-----"
PEM_FOOTER = "-----END PUBLIC KEY-----"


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


def signing_public_key(key):
    public = openssl(["pkey", "-passin", "pass:", "-pubout", "-outform", "DER"], key)
    if len(public) != len(ED25519_SPKI_PREFIX) + 32 or not public.startswith(ED25519_SPKI_PREFIX):
        raise ValueError("receiver release key must be Ed25519")
    return public


def public_key_der(pem):
    pattern = PEM_HEADER + r"\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n" + PEM_FOOTER + r"\s*"
    match = re.fullmatch(pattern, pem) if isinstance(pem, str) else None
    try:
        der = base64.b64decode("".join(match[1].splitlines()), validate=True) if match else b""
    except binascii.Error:
        der = b""
    if len(der) != len(ED25519_SPKI_PREFIX) + 32 or not der.startswith(ED25519_SPKI_PREFIX):
        raise ValueError("receiver profile public key must be Ed25519")
    return der


def release_repo(repo):
    part = r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}"
    if not isinstance(repo, str) or not re.fullmatch(part + "/" + part, repo) or repo.endswith(".git"):
        raise ValueError("invalid receiver release source")
    return repo


def profile_json(raw):
    def object_pairs(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("duplicate receiver profile field")
        return result

    try:
        return json.loads(raw.decode("utf-8"), object_pairs_hook=object_pairs)
    except (UnicodeError, json.JSONDecodeError) as error:
        raise ValueError("invalid receiver profile JSON") from error


def profile_fields(value, projected=False):
    if not isinstance(value, dict) or type(value.get("version")) is not int or value["version"] != 1:
        raise ValueError("invalid receiver profile version")
    if projected and value.keys() - {"version", "publicOrigin", "receiver"}:
        raise ValueError("unexpected receiver bootstrap fields")
    origin = value.get("publicOrigin")
    if not isinstance(origin, str) or not re.fullmatch(r"https?://[^/\\?#@\s]+/?", origin, re.IGNORECASE):
        raise ValueError("invalid receiver profile public origin")
    url = urlsplit(origin)
    if not url.hostname or url.port == 0 or (
            url.scheme != "https" and url.hostname not in ("localhost", "127.0.0.1", "::1")):
        raise ValueError("invalid receiver profile public origin")
    fields = {"version": 1, "publicOrigin": origin}
    if "receiver" in value:
        issuer = value["receiver"]
        if not isinstance(issuer, dict) or issuer.keys() != {"repo", "publicKey"}:
            raise ValueError("invalid receiver release issuer")
        der = public_key_der(issuer["publicKey"])
        key = "\n".join((PEM_HEADER, base64.b64encode(der).decode("ascii"), PEM_FOOTER, ""))
        fields["receiver"] = {"repo": release_repo(issuer["repo"]), "publicKey": key}
    return fields


def read_profile(path):
    try:
        with path.open("rb") as stream:
            raw = stream.read(MAX_PROFILE + 1)
    except FileNotFoundError:
        return None
    if len(raw) > MAX_PROFILE:
        raise ValueError("receiver instance profile is too large")
    return profile_fields(profile_json(raw))


def read_archive(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_PACKAGE:
            raise ValueError("invalid receiver archive size or file type")
        data = stream.read(MAX_PACKAGE + 1)
        if len(data) != info.st_size:
            raise ValueError("receiver archive size changed while reading")
    return data


def check_archive(data, profile):
    bootstrap = None
    configurable = False
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as compressed:
            contents = compressed.read(MAX_TAR + 1)
        if len(contents) > MAX_TAR:
            raise ValueError("unpacked receiver archive is too large")
        with tarfile.open(fileobj=io.BytesIO(contents), mode="r:") as archive:
            for member in archive:
                if member.name == "agent-inbox/instance.mjs":
                    configurable = True
                if member.name != BOOTSTRAP:
                    continue
                if (bootstrap is not None or not member.isfile() or member.mode != 0o644
                        or not 0 < member.size <= MAX_PROFILE):
                    raise ValueError("invalid receiver archive bootstrap")
                with archive.extractfile(member) as stream:
                    bootstrap = stream.read()
    except (OSError, EOFError, tarfile.TarError) as error:
        raise ValueError("invalid receiver archive") from error
    if profile is None:
        if configurable or bootstrap is not None:
            raise ValueError("instance receiver archive has no verified profile")
        return
    if not configurable or bootstrap is None:
        raise ValueError("receiver archive is missing the instance bootstrap")
    match = re.fullmatch(rb"export default ([^\r\n]+);\n", bootstrap)
    if not match or profile_fields(profile_json(match[1]), projected=True) != profile:
        raise ValueError("receiver archive bootstrap differs from verified profile")


def check_package(path, profile, expected_digest=None):
    data = read_archive(path)
    digest = hashlib.sha256(data).hexdigest()
    if expected_digest is not None and digest != expected_digest:
        raise ValueError("receiver archive differs from verified activation")
    check_archive(data, profile)
    return digest


def signing_identity(root, profile, expected_repo=None):
    issuer = profile.get("receiver") if profile is not None else None
    if profile is not None and issuer is None:
        return None
    key_path = root / "update/secret/receiver-release-ed25519.pem"
    try:
        fd = os.open(key_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if issuer is None:
            return None
        raise ValueError("configured receiver signing key is missing") from None
    with os.fdopen(fd, "rb") as private:
        info = os.fstat(private.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_mode & 0o077 or not 0 < info.st_size <= 4096):
            raise ValueError("insecure receiver signing key")
        key = private.read(4097)
        if len(key) != info.st_size:
            raise ValueError("receiver signing key size changed while reading")
    repo = release_repo(read_json(root / "update/config.json").get("repo"))
    if expected_repo is not None and repo != expected_repo:
        raise ValueError("receiver release source changed during activation")
    if issuer is not None and repo != issuer["repo"]:
        raise ValueError("receiver publisher repository differs from verified profile")
    public = signing_public_key(key)
    if issuer is not None and public != public_key_der(issuer["publicKey"]):
        raise ValueError("receiver signing public key differs from verified profile")
    return repo, key


def sign(payload, key):
    # Ed25519 is a one-shot operation. OpenSSL needs the length of the raw message.
    with tempfile.NamedTemporaryFile() as message:
        message.write(payload)
        message.flush()
        return openssl(["pkeyutl", "-sign", "-rawin", "-passin", "pass:",
                        "-inkey", "/dev/stdin", "-in", message.name], key)


def publish(current_path, root=rt.ROOT):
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
        profile = profile_fields(active[RECEIPT_FIELD], projected=True) if RECEIPT_FIELD in active else None
        signer = signing_identity(root, profile)
        if profile is None and signer is None:
            return False
        archive = root / rt.PACKAGE
        data = read_archive(archive)
        sha256 = hashlib.sha256(data).hexdigest()
        if sha256 != active.get("files", {}).get(rt.PACKAGE):
            raise ValueError("receiver archive differs from verified activation")
        check_archive(data, profile)
        if signer is None:
            return False
        repo, key = signer
        payload = json.dumps(dict(schema=1, repo=repo, tag=tag, commit=commit,
                                  release_id=release_id, sha256=sha256, size=len(data)),
                             separators=(",", ":")).encode("utf-8")
        signature = sign(payload, key)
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
        if profile is not None:
            check_package(archive, profile, sha256)
            signing_identity(root, profile, repo)
        rt.atomic(path, lambda out: out.write(envelope), 0o644)
        return True
