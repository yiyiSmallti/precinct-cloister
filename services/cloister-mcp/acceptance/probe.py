#!/usr/bin/env python3
"""Check the public authorization paths with inert markers and no credentials."""
import argparse
import subprocess
import urllib.error
import urllib.parse
import urllib.request
import uuid

ORIGIN = "https://xjrckj.com:18081"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class ProbeError(Exception):
    pass


REMOTE_CHECK = r"""
import pathlib, re, subprocess, sys
markers = tuple(x.encode() for x in sys.argv[1:])
def run(*args):
    return subprocess.check_output(args, stderr=subprocess.STDOUT)
config = run("nginx", "-T")
logs = set(re.findall(rb"(?m)^\s*access_log\s+(/[^\s;]+)", config))
logs.add(b"/var/log/nginx/access.log")
checked = 0
for name in sorted(logs):
    path = pathlib.Path(name.decode())
    if not path.is_file():
        continue
    checked += 1
    with path.open("rb") as log:
        for line in log:
            if any(marker in line for marker in markers):
                raise SystemExit("Nginx retained a synthetic query or Referer")
if not checked:
    raise SystemExit("No Nginx access log was available for verification")
names = run("docker", "ps", "--format", "{{.Names}}").decode().splitlines()
targets = [name for name in names if name == "xjr-gitea" or re.search(r"cloister[-_](?:mcp|project)", name)]
if "xjr-gitea" not in targets or not any("project" in n for n in targets):
    raise SystemExit("Gitea or Cloister Project logs unavailable")
for name in targets:
    log = run("docker", "logs", "--since", "4m", name)
    if any(marker in log for marker in markers):
        raise SystemExit("A relevant application retained a synthetic query or Referer")
print("Nginx and relevant application logs omit both synthetic markers")
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ssh-config", required=True)
    parser.add_argument("--ssh-host", default="xjr")
    opts = parser.parse_args()
    query = "cloisterqueryprobe" + uuid.uuid4().hex
    referer = "cloisterrefererprobe" + uuid.uuid4().hex
    paths = ("/gitea/login/oauth/authorize", "/v1/project/web/gitea/callback", "/cloister-mcp/oauth/authorize")
    probe_paths = set(paths) | {"/gitea/user/login"}
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        for path in paths:
            url = ORIGIN + path + "?acceptance_probe=" + query
            for _ in range(3):
                parts = urllib.parse.urlsplit(url)
                if parts.scheme + "://" + parts.netloc != ORIGIN or parts.path not in probe_paths:
                    raise ProbeError("Unexpected probe redirect")
                # These are inert markers. No credentials, OAuth state, or session cookies are sent.
                req = urllib.request.Request(url, headers={"Referer": ORIGIN + "/?acceptance_probe=" + referer})
                try:
                    with opener.open(req, timeout=12) as response:
                        print("probe", parts.path, response.status)
                        break
                except urllib.error.HTTPError as response:
                    print("probe", parts.path, response.code)
                    location = response.headers.get("Location")
                    # Only the IdP's own redirect can decode and carry the original query
                    # to another authentication page. The generic board fallback is not
                    # part of this probe, and the SDK suppresses Referer on all GETs.
                    if path != paths[0] or not location or response.code not in (301, 302, 303):
                        break
                    url = urllib.parse.urljoin(url, location)
        result = subprocess.run(
            ["ssh", "-F", opts.ssh_config, "-o", "ControlMaster=no", opts.ssh_host,
             f"sudo -n python3 - {query} {referer}"], input=REMOTE_CHECK,
            text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
        )
        if result.returncode:
            known = (
                "Nginx retained a synthetic query or Referer",
                "No Nginx access log was available for verification",
                "Gitea or Cloister Project logs unavailable",
                "A relevant application retained a synthetic query or Referer",
            )
            raise ProbeError(next((message for message in known if message in result.stderr),
                                  "Could not verify protected log sinks"))
        print("Nginx and relevant application logs omit both synthetic markers")
    except ProbeError as error:
        raise SystemExit(str(error)) from None
    except (OSError, RuntimeError, subprocess.SubprocessError):
        raise SystemExit("Credential-free log probe failed; no OAuth credentials were sent") from None


if __name__ == "__main__":
    main()
