"""Validate GitHub release evidence and export a fixed Git tree from the mirror."""

import hashlib
import re
import subprocess
import tempfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path


VERSION_COMPONENT = r"(0|[1-9][0-9]{0,9})"
VERSION = re.compile(rf"v{VERSION_COMPONENT}\.{VERSION_COMPONENT}\.{VERSION_COMPONENT}")
OID = re.compile(r"[0-9a-f]{40}")
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*")
MAIN = "refs/heads/main"
MAX_TREE_SIZE = 512 * 1024 * 1024
MAX_FILES = 25_000
GIT_ENV = {
    "PATH": "/usr/bin:/bin",
    "LC_ALL": "C",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": "/dev/null",
    "GIT_NO_REPLACE_OBJECTS": "1",
    "GIT_GRAFT_FILE": "/dev/null",
    "GIT_NO_LAZY_FETCH": "1",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_OPTIONAL_LOCKS": "0",
}


class SourceError(RuntimeError):
    """Release evidence is unavailable, invalid, or has changed."""


def version(tag):
    if isinstance(tag, str):
        match = VERSION.fullmatch(tag)
        if match:
            return tuple(map(int, match.groups()))
    return None


def is_oid(value):
    return isinstance(value, str) and OID.fullmatch(value) is not None


def positive_integer(value):
    return type(value) is int and 0 < value < 2**63


def config_path(config, key):
    try:
        path = Path(config[key])
    except (KeyError, TypeError):
        raise SourceError(f"missing or invalid {key} path") from None
    if not path.is_absolute():
        raise SourceError(f"{key} must be an absolute path")
    return path


def object_fields(value):
    return value if isinstance(value, dict) else {}


def same_name(value, name):
    return isinstance(value, str) and value.casefold() == name.casefold()


@dataclass(frozen=True)
class RepositoryIdentity:
    repo: str
    repo_id: int
    owner_uid: int

    @classmethod
    def from_config(cls, config):
        repo = config.get("repo")
        repo_id, owner_uid = config.get("repo_id"), config.get("owner_uid")
        if (not isinstance(repo, str) or REPO.fullmatch(repo) is None
                or not positive_integer(repo_id) or not positive_integer(owner_uid)):
            raise SourceError("invalid configured GitHub repository or owner identity")
        return cls(repo, repo_id, owner_uid)

    def is_owner(self, account):
        account = object_fields(account)
        return (positive_integer(account.get("id")) and account["id"] == self.owner_uid
                and account.get("type") == "User"
                and same_name(account.get("login"), self.repo.split("/", 1)[0]))

    def matches(self, repository):
        repo = object_fields(repository)
        return (positive_integer(repo.get("id")) and repo["id"] == self.repo_id
                and same_name(repo.get("full_name"), self.repo) and self.is_owner(repo.get("owner")))


def github_time(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.utcoffset() is not None:
            timestamp = parsed.timestamp()
            if timestamp > 0:
                return timestamp
    except (OSError, OverflowError, ValueError):
        pass
    return None


def release_identity(record, identity):
    release = object_fields(record)
    tag = release.get("tag_name")
    release_id = release.get("id")
    if (release.get("draft") is not False or release.get("prerelease") is not False
            or version(tag) is None or not positive_integer(release_id)
            or not identity.is_owner(release.get("author"))
            or not github_time(release.get("published_at"))):
        raise SourceError("release is not a stable GitHub publication by the configured owner")
    return tag, release_id


def check_merge_pr(pr, identity, tag, commit, published_at):
    pr = object_fields(pr)
    base = object_fields(pr.get("base"))
    repo_id = object_fields(base.get("repo")).get("id")
    merged = github_time(pr.get("merged_at"))
    published = github_time(published_at)
    if (not positive_integer(pr.get("number")) or pr.get("merged") is not True
            or merged is None or published is None or merged > published
            or pr.get("merge_commit_sha") != commit
            or base.get("ref") != "main" or not positive_integer(repo_id) or repo_id != identity.repo_id):
        raise SourceError(f"{tag}: no verified GitHub PR merged that exact commit into main before publication")


class GitTree:
    def __init__(self, git_dir):
        self.git_dir = git_dir

    def run(self, command, *args, expected=(0,), inputs=None, output=subprocess.PIPE):
        try:
            result = subprocess.run(
                ["/usr/bin/git", "--git-dir", str(self.git_dir), "-c", "protocol.allow=never",
                 command, *args],
                stdin=inputs if inputs is not None else subprocess.DEVNULL,
                stdout=output, stderr=subprocess.DEVNULL, env=GIT_ENV, timeout=120,
            )
        except (OSError, subprocess.SubprocessError):
            raise SourceError(f"could not read local Git data with {command}") from None
        if result.returncode not in expected:
            raise SourceError(f"local Git {command} failed")
        return result

    def resolve(self, ref):
        oid = self.run("rev-parse", "--verify", "--end-of-options", ref).stdout.strip().decode(
            "ascii", errors="replace"
        )
        if not is_oid(oid):
            raise SourceError("unexpected Git object ID")
        return oid

    def check_main(self, commit, repo):
        origins = {
            prefix + repo.lower() + suffix
            for prefix in ("git@github.com:", "ssh://git@github.com/", "https://github.com/")
            for suffix in ("", ".git")
        }
        origin = self.run("config", "--local", "--get-all", "remote.origin.url").stdout
        if origin.decode("ascii", errors="replace").strip().lower() not in origins:
            raise SourceError("Git mirror origin is not the configured GitHub repository")
        if (self.run("rev-parse", "--is-bare-repository", "--is-shallow-repository").stdout
                != b"true\nfalse\n"):
            raise SourceError("source GitHub mirror must be a complete bare repository")
        self.require_main(commit)

    def require_main(self, commit):
        mirror_main = self.resolve(f"{MAIN}^{{commit}}")
        ancestry = self.run("merge-base", "--is-ancestor", commit, mirror_main, expected=(0, 1, 128))
        if ancestry.returncode != 0:
            raise SourceError("GitHub mirror main does not contain the signed snapshot main; fetch or reconcile")

    def tag_objects(self, tag):
        ref = f"refs/tags/{tag}"
        raw = self.resolve(ref)
        commit = self.resolve(f"{raw}^{{commit}}")
        if self.resolve(ref) != raw:
            raise SourceError("local Git tag changed during verification")
        return raw, commit

    def contains(self, ancestor, descendant):
        return self.run("merge-base", "--is-ancestor", ancestor, descendant,
                        expected=(0, 1)).returncode == 0

    def export(self, commit, directory):
        # Read the tree and blobs directly so Git attributes cannot change the
        # release contents and no archive extractor handles repository paths.
        entries = self.run("ls-tree", "-r", "-l", "-z", "--full-tree", commit).stdout
        files = []
        paths = set()
        total_size = 0
        for entry in entries.split(b"\0")[:-1]:
            try:
                metadata, raw_path = entry.split(b"\t", 1)
                mode, object_type, oid, raw_size = metadata.decode("ascii").split()
                path = raw_path.decode("utf-8")
            except (UnicodeError, ValueError):
                raise SourceError("invalid Git tree entry") from None
            if mode not in ("100644", "100755") or object_type != "blob":
                raise SourceError("Git tree contains a link, submodule, or unsupported file type")
            if not is_oid(oid) or not raw_size.isdecimal():
                raise SourceError("invalid Git blob metadata")
            parts = path.split("/")
            if ("\\" in path or any(ord(char) < 32 or ord(char) == 127 for char in path)
                    or any(part.lower() in ("", ".", "..", ".git") for part in parts)
                    or path in paths):
                raise SourceError("unsafe or duplicate Git tree path")
            paths.add(path)
            size = int(raw_size)
            total_size += size
            files.append((parts, mode, oid, size))
            if total_size > MAX_TREE_SIZE or len(files) > MAX_FILES:
                raise SourceError("Git tree exceeds the source export size limit")
        if not files:
            raise SourceError("Git tree is empty")
        with tempfile.TemporaryFile(dir=directory) as requests, tempfile.TemporaryFile(dir=directory) as blobs:
            for _, _, oid, _ in files:
                requests.write(f"{oid}\n".encode("ascii"))
            requests.seek(0)
            self.run("cat-file", "--batch", inputs=requests, output=blobs)
            blobs.seek(0)
            for parts, mode, oid, size in files:
                if blobs.readline(128) != f"{oid} blob {size}\n".encode("ascii"):
                    raise SourceError("Git blob response disagrees with the committed tree")
                target = directory.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                digest = hashlib.sha1(f"blob {size}\0".encode("ascii"))
                remaining = size
                with target.open("xb") as out:
                    while remaining:
                        block = blobs.read(min(remaining, 1024 * 1024))
                        if not block:
                            raise SourceError("truncated Git blob")
                        out.write(block)
                        digest.update(block)
                        remaining -= len(block)
                if blobs.read(1) != b"\n" or digest.hexdigest() != oid:
                    raise SourceError("Git blob does not match its object ID")
                target.chmod(0o755 if mode == "100755" else 0o644)
            if blobs.read(1):
                raise SourceError("unexpected trailing Git blob data")
