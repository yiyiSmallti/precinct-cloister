#!/usr/bin/env python3
"""Probe Cloister's public routing and optional SSH-local administrative access."""

import argparse
import concurrent.futures
import json
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(base, path, method="GET", headers=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    req = urllib.request.Request(base + path, method=method, headers=headers or {})
    try:
        with opener.open(req, timeout=12) as response:
            return response.status, response.headers, response.read(512_000)
    except urllib.error.HTTPError as exc:
        with exc:
            return exc.code, exc.headers, exc.read(512_000)


def public(base):
    checks = [
        ("/board", 308),
        ("/board/", 200),
        ("/board/board.js", 200),
        ("/board/releases.js", 200),
        ("/v1/health", 200),
        ("/v1/projects", 401),
        ("/v1/project/release-sources", 401),
        ("/v1/access/devices/self", 401),
        ("/v1/sync/workspaces", 401),
        ("/v1/sessions", 401),
        ("/v1/bot/instances", 401),
        ("/v1/admin/devices", 404),
        ("/v1/admin/invites", 404),
        ("/v1/%61dmin/devices", 404),
        ("/internal/v1/health", 404),
        ("/v1/gateway/resolve", 404),
        ("/cloister/git/example/owner/repo.git/info/refs", 404),
        ("/v1/projects/example/repos/owner/repo/branch", 404),
        ("/gitea/", 200),
        ("/gitea-mcp", 401),
    ]
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
        results = [executor.submit(request, base, path) for path, _ in checks]
        for (path, expected), pending in zip(checks, results):
            status, headers, body = pending.result()
            if status != expected:
                raise RuntimeError(f"{path}: HTTP {status}, expected {expected}")
            if path == "/board/":
                assert headers.get_content_type() == "text/html"
                assert "content-security-policy" in headers
            if path == "/v1/health":
                assert json.loads(body)["status"] == "ok"
            print("public", path, status)

    status, headers, body = request(base, "/v1/project/web/me")
    assert status == 401 and json.loads(body)["provider"] == "gitea"
    print("public web session requires sign-in, configured provider gitea")

    status, headers, _ = request(base, "/v1/project/web/login")
    assert status == 302
    loc = urllib.parse.urlsplit(headers["location"])
    query = urllib.parse.parse_qs(loc.query)
    assert f"{loc.scheme}://{loc.netloc}" == base
    assert loc.path == "/gitea/login/oauth/authorize"
    assert query["scope"] == ["read:user"]
    assert query["redirect_uri"] == [base + "/v1/project/web/gitea/callback"]
    assert query["code_challenge_method"] == ["S256"] and query["state"][0]
    assert "no-store" in headers.get("cache-control", "") and "Secure" in headers.get("Set-Cookie", "")
    print("public web login issues read:user, PKCE and the registered HTTPS callback")

    status, headers, _ = request(base, "/v1/project/web/gitea/callback?state=cloister-routing-smoke")
    assert status == 302 and headers["location"] == "/board/?login_error=expired"
    print("public web callback rejects unmatched state")
    assert request(base, "/v1/project/gitea/oauth/start", method="POST")[0] == 401
    status, _, body = request(base, "/v1/project/gitea/oauth/callback")
    assert status == 403 and json.loads(body)["error"] == "forbidden"
    print("public code OAuth start requires authentication and the retired callback denies access")


def loopback():
    for name, port in (("project", 18085), ("access", 18086), ("sync", 18087), ("bothost", 18088)):
        status, _, body = request(f"http://127.0.0.1:{port}", "/v1/health")
        assert status == 200 and json.loads(body)["status"] == "ok", name
        print("loopback", name, port, status)
    access = "http://127.0.0.1:18086"
    assert request(access, "/v1/admin/devices")[0] == 401
    token = Path("/srv/cloister/secrets/access-admin-token").read_text().strip()
    headers = {"Authorization": "Bearer " + token}
    for endpoint in ("/v1/admin/devices", "/v1/admin/invites", "/v1/admin/projects"):
        status, _, _ = request(access, endpoint, headers=headers)
        assert status == 200
        print("loopback authenticated", endpoint, status)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public", default="https://xjrckj.com:18081")
    parser.add_argument("--loopback", action="store_true")
    opts = parser.parse_args()
    if opts.loopback:
        loopback()
    else:
        public(opts.public.rstrip("/"))
