"""xjr's existing Compose projects, health endpoints, backups, and deployment files."""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

from _migrations import APPS

ROOT = Path("/srv/cloister")
ROUTE = Path("/etc/nginx/snippets/xjr-cloister.conf")
SITE = Path("/etc/nginx/conf.d/tomcat-apps.conf")
PACKAGE = "receivers/cloister-agent-clients.tar.gz"
FILES = {"compose.yaml": 0o600, "images.env": 0o600, "launch.sh": 0o755,
         "mcp/compose.yaml": 0o600, "mcp/image.env": 0o600,
         PACKAGE: 0o644, "cloister.conf": 0o644}
SERVICES = (*APPS, "mcp")
LOCK_FDS = []


def run(*args, output=None, input_file=None):
    # Compose interpolation must use only the specified env file. Child output can
    # include site configuration or credentials and must never reach scheduler logs.
    env = {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/root"), "LC_ALL": "C"}
    with subprocess.Popen(args, stdin=input_file or subprocess.DEVNULL,
                          stdout=output or subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env=env, pass_fds=tuple(LOCK_FDS)) as process:
        data, _ = process.communicate()
        if process.returncode:
            label = " ".join(str(a) for a in args[:2])
            raise RuntimeError(f"{label} failed (exit {process.returncode})")
    return data.decode().strip() if data is not None else ""


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic(path, writer, mode, owner=None):
    fd, name = tempfile.mkstemp(prefix=".activate-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            writer(output)
            if owner:
                os.fchown(output.fileno(), *owner)
            os.fchmod(output.fileno(), mode)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
        sync_dir(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def install(src, dest, mode=None):
    st = src.stat()
    with src.open("rb") as stream:
        atomic(dest, lambda out: shutil.copyfileobj(stream, out),
               stat.S_IMODE(st.st_mode) if mode is None else mode, (st.st_uid, st.st_gid))


def live(key):
    return ROUTE if key == "cloister.conf" else ROOT / key


def hashes():
    return {key: digest(live(key)) for key in FILES}


def env_tags(src, dst, tags):
    data = src.read_text().splitlines()
    for key, value in tags.items():
        matches = [i for i, line in enumerate(data) if line.startswith(key + "=")]
        if len(matches) != 1:
            raise ValueError("expected exactly one site image variable: " + key)
        data[matches[0]] = key + "=" + value
    dst.write_text("\n".join(data) + "\n")


def compose(base, mcp, *args):
    group = base / "mcp" if mcp else base
    env = group / ("image.env" if mcp else "images.env")
    return run("docker", "compose", "--env-file", env, "-f", group / "compose.yaml", *args)


def config(base, mcp):
    return json.loads(compose(base, mcp, "config", "--format", "json"))


def validate_config(old, new, mcp, refs):
    expected = {"mcp"} if mcp else {*APPS, "postgres"}
    if (old["name"] != new["name"] or set(new["services"]) != expected
            or set(old["services"]) != expected):
        raise ValueError("unexpected Compose project or service set")
    if not mcp and old["services"]["postgres"] != new["services"]["postgres"]:
        raise ValueError("release changes the installed PostgreSQL service")
    for field in ("networks", "volumes", "secrets", "configs"):
        if old.get(field) != new.get(field):
            raise ValueError("release changes shared Compose resources: " + field)
    for name in expected.intersection(SERVICES):
        svc = new["services"][name]
        if svc["image"] != refs[name]:
            raise ValueError("unexpected candidate image for " + name)
        for vol in svc.get("volumes", []):
            if vol.get("type") == "bind" and not Path(vol["source"]).exists():
                raise ValueError("missing site bind for " + name)
            if vol.get("type") == "bind" and not vol.get("read_only"):
                previous = old["services"][name].get("volumes", [])
                if not any(v.get("type") == "bind" and not v.get("read_only")
                           and v["source"] == vol["source"] for v in previous):
                    raise ValueError("release adds a writable host mount for " + name)


def containers():
    ids = {}
    for svc in SERVICES:
        cid = compose(ROOT, svc == "mcp", "ps", "-q", svc)
        if not re.fullmatch(r"[0-9a-f]{12,64}", cid):
            raise ValueError("missing running service: " + svc)
        ids[svc] = cid
    return ids


def inspect_running(ids):
    images = {}
    for svc, cid in ids.items():
        line = run("docker", "inspect", "-f",
                   "{{.Image}} {{.Config.Image}} {{.State.Health.Status}}", cid)
        iid, tag, health = line.split()
        if health != "healthy" or not tag.startswith("xjr-cloister/" + svc + ":"):
            raise ValueError("unhealthy or unexpected running image: " + svc)
        if image_id(tag) != iid:
            raise ValueError("running image and installed tag disagree: " + svc)
        images[svc] = {"id": iid, "ref": tag}
    return images


def image_id(ref):
    return run("docker", "image", "inspect", "--format", "{{.Id}}", ref)


def probe(url, expected, json_key=None, value=None):
    response = run("curl", "--silent", "--show-error", "--max-time", "10", "--noproxy", "*",
                   "--write-out", "\n%{http_code}", url)
    body, _, status = response.rpartition("\n")
    if status != str(expected) or (json_key and json.loads(body).get(json_key) != value):
        raise ValueError("health check failed: " + url)


def verify(files, images):
    if hashes() != files:
        raise ValueError("installed deployment file digest mismatch")
    ids = containers()
    for mcp in (False, True):
        group_hashes = dict(line.split() for line in compose(ROOT, mcp, "config", "--hash=*").splitlines())
        for name in (("mcp",) if mcp else APPS):
            actual = run("docker", "inspect", "-f",
                         '{{index .Config.Labels "com.docker.compose.config-hash"}}', ids[name])
            if group_hashes.get(name) != actual:
                raise ValueError("installed Compose configuration differs from running " + name)
    if inspect_running(ids) != images:
        raise ValueError("running image identity mismatch")
    with SITE.open() as stream:
        if sum(s.strip() == "include " + str(ROUTE) + ";" for s in stream) != 1:
            raise ValueError("Cloister site include missing or ambiguous")
    run("nginx", "-t")
    for port in (18085, 18086, 18087, 18088):
        probe(f"http://127.0.0.1:{port}/v1/health", 200, "status", "ok")
    base = config(ROOT, False)["services"]["access"]["environment"]["CLOISTER_PUBLIC_URL"].rstrip("/")
    origin = urlsplit(base)
    if (origin.scheme != "https" or not origin.hostname or origin.username is not None
            or origin.password is not None or origin.path or origin.query or origin.fragment):
        raise ValueError("invalid public origin in installed Access service")

    metadata = "/.well-known/oauth-protected-resource/cloister-mcp"
    for host in (base, "http://127.0.0.1:13742"):
        probe(host + metadata, 200, "resource", base + "/cloister-mcp")
    probe(base + "/v1/health", 200, "status", "ok")
    for path, status in (("/board/", 200), ("/board/agents", 302), ("/cloister-mcp", 401),
                         ("/v1/projects", 401), ("/v1/access/devices/self", 401),
                         ("/v1/sync/workspaces", 401), ("/v1/bot/instances", 401),
                         ("/v1/admin/devices", 404)):
        probe(base + path, status)
    # A healthy loopback container can coexist with a stale public upstream.
    asset = "/app/services/project/web/board.js"
    served = run("docker", "exec", ids["project"], "sha256sum", asset).split()[0]
    with tempfile.TemporaryFile() as body:
        run("curl", "--fail", "--silent", "--max-time", "10", "--noproxy", "*",
            base + "/board/board.js", output=body)
        body.seek(0)
        if hashlib.sha256(body.read()).hexdigest() != served:
            raise ValueError("public board asset differs from the running Project image")
    inside = run("docker", "exec", ids["project"], "sha256sum", "/run/cloister/" + PACKAGE)
    if inside.split()[0] != files[PACKAGE]:
        raise ValueError("Project cannot read the expected receiver archive")


def backups(dest, images):
    for key in FILES:
        target = dest / key
        target.parent.mkdir(parents=True, exist_ok=True)
        install(live(key), target)
    atomic(dest / "images.tar", lambda f: run("docker", "image", "save",
           *(item["ref"] for item in images.values()), output=f), 0o600)
    dump = dest / "cloister.dump"
    atomic(dump, lambda f: run("docker", "exec", "--user", "postgres", "xjr-cloister-postgres-1",
           "pg_dump", "-Fc", "-U", "cloister_bootstrap", "-d", "cloister", output=f), 0o600)
    with dump.open("rb") as stream:
        run("docker", "exec", "-i", "--user", "postgres", "xjr-cloister-postgres-1",
            "pg_restore", "--list", input_file=stream)
    # SQLite online backup includes committed WAL pages even while MCP serves requests.
    db = ROOT / "mcp/state/policy.db"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as src:
        with closing(sqlite3.connect(dest / "policy.db")) as dst:
            src.backup(dst)
            if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("MCP policy snapshot failed integrity check")
    with (dest / "policy.db").open("rb") as stream:
        os.fsync(stream.fileno())
    for path in (dest / "mcp", dest / "receivers", dest, dest.parent):
        sync_dir(path)


def switch(src):
    for key, mode in FILES.items():
        install(src / key, live(key), mode if src.name == "candidate" else None)
    run("nginx", "-t")
    # Upgrade the gateway before restarting Project. The new gateway can then
    # report temporary upstream loss without consuming members' refresh tokens.
    for mcp, names in ((True, ("mcp",)), (False, APPS)):
        compose(ROOT, mcp, "up", "-d", "--no-deps", "--no-build", "--pull", "never",
                "--force-recreate", "--wait", "--wait-timeout", "120", *names)
    run("systemctl", "reload", "nginx")


def config_lines(path):
    content = path.read_bytes().decode().replace("\r\n", "\n")
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]", content):
        raise ValueError("unsupported control character in candidate configuration")
    return [line.rstrip(" \t") for line in content.split("\n")
            if line.strip(" \t") and not line.lstrip(" \t").startswith("#")]


def compose_template(path):
    """Keep the installed host envelope literal. Never resolve candidate YAML imports.

    Preserve indentation, anchors, mounts, networks, hooks, service identities, env
    files and interpolation verbatim. Only existing timeout/retry and DSH version
    scalars have an automatic substitution. Application code ships in the images.
    """
    result = []
    for line in config_lines(path):
        if re.fullmatch(r" +(?:interval|timeout|start_period): [1-9][0-9]{0,2}s", line):
            line = line.split(":")[0] + ": <duration>"
        elif re.fullmatch(r" +retries: [1-9][0-9]?", line):
            line = line.split(":")[0] + ": <count>"
        elif re.fullmatch(r" +DSH_VERSION: [0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?", line):
            line = line.split(":")[0] + ": <version>"
        else:
            # Do not let a literal placeholder in source compare equal to a rule.
            result.append(("literal", line))
            continue
        result.append(("scalar", line))
    return result


def locations(path):
    blocks = {}
    selector = None
    for raw in config_lines(path):
        line = raw.strip(" \t")
        if selector is None:
            if not line.startswith("location ") or not line.endswith(" {") or line in blocks:
                raise ValueError("Nginx host directive or duplicate location requires site review")
            selector = line
            blocks[selector] = []
        elif line == "}":
            selector = None
        else:
            blocks[selector].append(line)
    if selector or not blocks:
        raise ValueError("incomplete Cloister Nginx fragment")
    return blocks


def route_body(baseline, candidate):
    if len(baseline) != len(candidate):
        return False
    for old, new in zip(baseline, candidate):
        if old == new:
            continue
        if (re.fullmatch(r"proxy_read_timeout [0-9]+s;", old)
                and re.fullmatch(r"proxy_read_timeout (?:[1-9]|[1-9][0-9]|[12][0-9]{2}|300)s;", new)):
            continue
        if (re.fullmatch(r"proxy_(?:request_)?buffering (?:on|off);", old)
                and new in (old.split()[0] + " on;", old.split()[0] + " off;")):
            continue
        return False
    return True


GATEWAY_SECRET = ROOT / "secrets/access-gateway"
GATEWAY_BIND = "      - /srv/cloister/secrets/access-gateway:/run/cloister/access-gateway:ro"
ACCESS_ANCHOR = "      - /srv/cloister/secrets/access-admin-token:/run/cloister/access-admin-token:ro"


def gateway_compose(original):
    """Only the operator-installed Access stanza can gain this single read-only bind."""
    lines = original.splitlines(keepends=True)
    if original.count(ACCESS_ANCHOR) != 1 or original.count("  access:\n") != 1:
        raise ValueError("unexpected Access configuration")
    index = lines.index(ACCESS_ANCHOR + "\n")
    service = next((line for line in reversed(lines[:index]) if re.match(r"^  [^ #]", line)), "")
    if service != "  access:\n":
        raise ValueError("gateway mount must belong to Access")
    if "/access-gateway" in original:
        if original.count("/access-gateway") != 2 or lines[index+1:index+2] != [GATEWAY_BIND + "\n"]:
            raise ValueError("unexpected gateway bind")
        return original
    lines.insert(index + 1, GATEWAY_BIND + "\n")
    return "".join(lines)


def stage_gateway(stage):
    # Presence of this host file is the operator opt-in. The release cannot supply it.
    if not GATEWAY_SECRET.exists():
        return
    st = GATEWAY_SECRET.lstat()
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 1000
            or stat.S_IMODE(st.st_mode) != 0o640):
        raise ValueError("invalid Access gateway secret permissions")
    path = stage / "compose.yaml"
    if path.read_bytes() != live("compose.yaml").read_bytes():
        raise ValueError("gateway activation requires unchanged site Compose")
    path.write_text(gateway_compose(path.read_text()))


def check_site_files(stage):
    for key in ("compose.yaml", "mcp/compose.yaml"):
        before, after = compose_template(live(key)), compose_template(stage / key)
        if before == after:
            continue
        if (key == "compose.yaml" and GATEWAY_SECRET.exists()
                and (stage / key).read_bytes() == gateway_compose(live(key).read_text()).encode()):
            continue
        # Only the Project receiver stanza can acquire its fixed public MCP URL
        # and the same reserved directory-admin IDs Access already uses. Neither
        # approval permits changing an installed value or another service.
        archive = ("literal", "      CLOISTER_RECEIVER_ARCHIVE: /run/cloister/receivers/cloister-agent-clients.tar.gz")
        origin = ("literal", "      CLOISTER_WEB_BOARD_URL: https://xjrckj.com:18081")
        mcp_url = ("literal", "      CLOISTER_MCP_PUBLIC_URL: https://xjrckj.com:18081/cloister-mcp")
        admins = ("literal", "      CLOISTER_MCP_DIRECTORY_ADMINS: rc001")
        if key == "compose.yaml" and before.count(archive) == 1:
            index = before.index(archive) + 1
            expected = list(before)
            if mcp_url not in before and expected[index:index + 1] == [origin]:
                expected.insert(index, mcp_url)
            if after == expected:
                continue
            if before.count(admins) == 1 and admins in before[:index] and expected[index:index + 2] == [mcp_url, origin]:
                expected.insert(index, admins)
                if after == expected:
                    continue
        raise ValueError(key + " changes the trusted Compose configuration; site review required")
    installed = locations(ROUTE)
    candidate = locations(stage / "cloister.conf")
    if list(candidate) != list(installed):
        old = "location ~ ^/v1/projects?(?:/|$) {"
        new = "location ~ ^/v1/(?:projects?|org/knowledge)(?:/|$) {"
        project_body = installed.get(old, [])
        # During this expansion every directive and the order of all blocks
        # must match the live fragment. Only extend the known Project upstream.
        original = ROUTE.read_bytes()
        if (project_body.count("proxy_pass http://127.0.0.1:18085;") == 1
                and original.count(old.encode()) == 1
                and (stage / "cloister.conf").read_bytes() == original.replace(old.encode(), new.encode(), 1)):
            return
        raise ValueError("changing Nginx route selectors or priority requires site review")
    for selector, body in candidate.items():
        if not route_body(installed[selector], body):
            raise ValueError("Nginx directives or upstream change site boundary; site review required")
