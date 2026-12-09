"""Send a signed, complete GitHub release inventory from the Actions runner."""

import hashlib
import hmac
import http.client
import json
import os
import re
import signal
import ssl
import sys
import time
from contextlib import closing
from datetime import datetime, timezone

REPO = "yiyiSmallti/precinct-cloister"
OWNER = "yiyiSmallti"
REPO_ID = 1441862803
OWNER_UID = 75829890
API = "/repos/" + REPO
DESTINATION = "xjrckj.com"
RECONCILE_PATH = "/cloister-update/reconcile"
SEMVER = re.compile(r"v(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})")
OID = re.compile(r"[0-9a-f]{40}")
PAGE_SIZE = 100
MAX_PAGES = 100
MAX_API_BYTES = 8 * 1024 * 1024
MAX_FEED_BYTES = 512 * 1024
MAX_ACK_BYTES = 64 * 1024
SCAN_TIMEOUT = 240


class FeedError(Exception):
    pass


class StaleSnapshot(FeedError):
    pass


def require(condition, message):
    if not condition:
        raise FeedError(message)


def integer(value):
    return type(value) is int and value > 0


def request(method, host, port, path, headers, *, body=None, limit, missing=False):
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    label = "GitHub API" if method == "GET" else "Cloister reconcile endpoint"
    try:
        # Direct connections keep both credentials out of redirects and proxy configuration.
        with closing(http.client.HTTPSConnection(host, port, timeout=10, context=context)) as client:
            client.request(method, path, body=body, headers=headers)
            with client.getresponse() as response:
                if missing and response.status == 404:
                    return None
                if method == "POST" and response.status == 409:
                    raise StaleSnapshot(f"{label} returned HTTP 409 (stale or out-of-order snapshot)")
                expected = 200 if method == "GET" else 204
                if response.status != expected:
                    raise FeedError(f"{label} returned HTTP {response.status}")
                data = response.read(limit + 1)
                require(len(data) <= limit, f"{label} response exceeded the size limit")
                return data
    except (OSError, http.client.HTTPException, ValueError):
        raise FeedError(f"{label} request failed (network, TLS, timeout or malformed response)") from None


class GitHub:
    def __init__(self, token, repo_id, owner_uid):
        self.repo_id = repo_id
        self.owner_uid = owner_uid
        self.headers = {
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "cloister-release-reconcile",
        }

    def get(self, route, *, missing=False):
        data = request("GET", "api.github.com", 443, API + route, self.headers,
                       limit=MAX_API_BYTES, missing=missing)
        if data is None:
            return None
        try:
            result = json.loads(data)
            require(result is not None, "GitHub API returned null instead of metadata")
            return result
        except (ValueError, RecursionError):
            raise FeedError("GitHub API returned invalid JSON") from None

    def pages(self, route):
        for page in range(1, MAX_PAGES + 1):
            rows = self.get(f"{route}?per_page={PAGE_SIZE}&page={page}")
            require(isinstance(rows, list) and len(rows) <= PAGE_SIZE, "Invalid GitHub page")
            for row in rows:
                require(isinstance(row, dict), "Invalid GitHub page entry")
                yield row
            if not rows:
                return
        raise FeedError("GitHub pagination did not finish within the page limit")

    def check_repo(self):
        row = self.get("")
        require(isinstance(row, dict) and isinstance(row.get("owner"), dict),
                "Invalid GitHub repository metadata")
        owner = row["owner"]
        require(integer(row.get("id")) and row["id"] == self.repo_id
                and integer(owner.get("id")) and owner["id"] == self.owner_uid
                and row.get("full_name") == REPO and owner.get("login") == OWNER
                and owner.get("type") == "User" and isinstance(row.get("private"), bool)
                and row.get("default_branch") == "main", "GitHub repository identity changed")

    def ref(self, name, *, missing=False):
        row = self.get("/git/ref/" + name, missing=missing)
        if row is None and missing:
            return None
        require(isinstance(row, dict) and row.get("ref") == "refs/" + name,
                "Invalid GitHub ref")
        return git_object(row.get("object"))

    def tag_objects(self, tag, listed):
        ref = self.ref("tags/" + tag, missing=True)
        require((ref is None) == (listed is None), "GitHub tag list and ref disagree")
        if ref is None:
            # Keep the publication visible if only its Git tag was removed.
            return None, None
        kind, raw = ref
        commit = raw
        for _ in range(8):
            if kind == "commit":
                require(listed in (raw, commit), "GitHub tag list and commit disagree")
                return raw, commit
            require(kind == "tag", "GitHub release tag does not point to a commit")
            row = self.get("/git/tags/" + commit)
            require(isinstance(row, dict) and row.get("sha") == commit,
                    "Invalid GitHub annotated tag")
            kind, commit = git_object(row.get("object"))
        raise FeedError("GitHub annotated tag chain is too deep")

    def inventory(self):
        self.check_repo()
        kind, main = self.ref("heads/main")
        require(kind == "commit", "GitHub main does not point to a commit")

        listed = {}
        for row in self.pages("/tags"):
            name = row.get("name")
            require(isinstance(name, str) and name not in listed, "Invalid or duplicate GitHub tag")
            target = row.get("commit")
            require(isinstance(target, dict) and isinstance(target.get("sha"), str)
                    and OID.fullmatch(target["sha"]), "Invalid GitHub tag list object")
            listed[name] = target["sha"]

        releases = []
        seen_ids, seen_tags = set(), set()
        for row in self.pages("/releases"):
            release_id = row.get("id")
            require(integer(release_id) and release_id not in seen_ids,
                    "Invalid or duplicate GitHub release ID")
            seen_ids.add(release_id)
            tag = row.get("tag_name")
            require(isinstance(tag, str) and type(row.get("draft")) is bool
                    and type(row.get("prerelease")) is bool, "Invalid GitHub release metadata")
            if row["draft"] or row["prerelease"] or not SEMVER.fullmatch(tag):
                continue
            author = row.get("author")
            require(isinstance(author, dict) and integer(author.get("id")),
                    "Invalid GitHub release author")
            if author["id"] != self.owner_uid:
                continue
            require(author.get("login") == OWNER and author.get("type") == "User",
                    "GitHub release owner identity changed")
            require(tag not in seen_tags, "Duplicate published GitHub release tag")
            seen_tags.add(tag)
            check_timestamp(row.get("published_at"))
            raw, commit = self.tag_objects(tag, listed.get(tag))
            if raw is not None:
                releases.append({
                    "release": {
                        "id": release_id, "tag_name": tag, "draft": False, "prerelease": False,
                        "published_at": row["published_at"],
                        "author": {"id": self.owner_uid, "login": OWNER, "type": "User"},
                    },
                    "tag_object": raw, "commit": commit,
                })

        require(self.ref("heads/main") == ("commit", main), "GitHub main changed during the scan")
        return main, sorted(releases, key=lambda item: item["release"]["id"])

    def merge_pr(self, commit):
        numbers = set()
        for row in self.pages(f"/commits/{commit}/pulls"):
            number = row.get("number")
            require(integer(number) and number not in numbers, "Invalid or duplicate GitHub pull request")
            numbers.add(number)
        for number in sorted(numbers):
            row = self.get(f"/pulls/{number}")
            require(isinstance(row, dict) and integer(row.get("number")) and row["number"] == number
                    and type(row.get("merged")) is bool, "Invalid GitHub pull request metadata")
            if not row["merged"] or row.get("merge_commit_sha") != commit:
                continue
            base = row.get("base")
            require(isinstance(base, dict) and isinstance(base.get("repo"), dict)
                    and isinstance(base.get("ref"), str) and integer(base["repo"].get("id")),
                    "Invalid GitHub pull request base")
            if base["ref"] != "main" or base["repo"]["id"] != self.repo_id:
                continue
            check_timestamp(row.get("merged_at"))
            return {
                "number": number, "merged": True, "merged_at": row["merged_at"],
                "merge_commit_sha": commit, "base": {"ref": "main", "repo": {"id": self.repo_id}},
            }
        return None


def git_object(obj):
    require(isinstance(obj, dict) and isinstance(obj.get("type"), str)
            and isinstance(obj.get("sha"), str) and OID.fullmatch(obj["sha"]),
            "Invalid GitHub Git object")
    return obj["type"], obj["sha"]


def check_timestamp(value):
    require(isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", value),
            "GitHub metadata is missing a UTC timestamp")
    try:
        published = int(datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp())
    except ValueError:
        raise FeedError("Invalid GitHub UTC timestamp") from None
    require(0 < published <= time.time(), "Invalid GitHub UTC timestamp")


def scan_expired(_signal, _frame):
    raise FeedError("Reconciliation exceeded the network deadline")


def snapshot(github):
    observed_at_ms = time.time_ns() // 1_000_000
    signal.signal(signal.SIGALRM, scan_expired)
    signal.alarm(SCAN_TIMEOUT)
    try:
        main, releases = github.inventory()
        # Fetch once per distinct commit, then recheck the complete release and ref state.
        evidence = {commit: github.merge_pr(commit) for commit in sorted({r["commit"] for r in releases})}
        require((main, releases) == github.inventory(),
                "GitHub changed during reconciliation; retry with a new scan")
    finally:
        signal.alarm(0)
    return {
        "schema": 1, "observed_at_ms": observed_at_ms,
        "repository": {
            "id": github.repo_id, "full_name": REPO,
            "owner": {"id": github.owner_uid, "login": OWNER, "type": "User"},
        },
        "main": main,
        "releases": [{**item, "merge_pr": evidence[item["commit"]]} for item in releases],
    }


def deliver(feed, key):
    body = json.dumps(feed, separators=(",", ":"), sort_keys=True).encode("ascii")
    require(len(body) <= MAX_FEED_BYTES, "Reconciliation snapshot exceeded the size limit")
    age = time.time_ns() // 1_000_000 - feed["observed_at_ms"]
    require(0 <= age <= SCAN_TIMEOUT * 1000, "Reconciliation snapshot expired")
    signature = hmac.new(key, body, hashlib.sha256).hexdigest()
    headers = {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": "sha256=" + signature,
        # An authenticated request ID derived from the signed bytes. Replays retain this ID.
        "X-Cloister-Nonce": signature[:32],
    }
    signal.alarm(20)
    try:
        request("POST", DESTINATION, 18081, RECONCILE_PATH, headers, body=body, limit=MAX_ACK_BYTES)
    finally:
        signal.alarm(0)


def main():
    token = os.environ.get("GITHUB_TOKEN", "")
    key = os.environ.get("XJR_CLOISTER_RECONCILE_KEY", "")
    repo_id = os.environ.get("CLOISTER_GITHUB_REPO_ID", "")
    owner_uid = os.environ.get("CLOISTER_GITHUB_OWNER_UID", "")
    require(os.environ.get("GITHUB_REPOSITORY") == REPO, "Unexpected Actions repository")
    require(len(token) <= 4096 and re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token),
            "Missing or invalid GITHUB_TOKEN")
    require(re.fullmatch(r"[0-9a-f]{64}", key), "Reconcile key must be 64 lowercase hexadecimal characters")
    require(repo_id == str(REPO_ID) and owner_uid == str(OWNER_UID),
            "Unexpected Actions repository or owner ID")
    github = GitHub(token, REPO_ID, OWNER_UID)
    signing_key = bytes.fromhex(key)
    feed = snapshot(github)
    try:
        deliver(feed, signing_key)
    except StaleSnapshot:
        # The receiver leaves five seconds for clock skew after a webhook.
        time.sleep(6)
        feed = snapshot(github)
        deliver(feed, signing_key)
    print(f"Cloister reconciliation accepted ({len(feed['releases'])} published releases)")


if __name__ == "__main__":
    try:
        main()
    except FeedError as error:
        sys.exit(str(error))
