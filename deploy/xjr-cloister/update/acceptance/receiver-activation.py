"""Exercise receipt, package and signing gates with disposable release and host fixtures."""
import argparse
import base64
from contextlib import ExitStack
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
DEPLOY = HERE.parents[1]
sys.path.insert(0, str(HERE.parent))
import activate as activation
import receiver_feed as receiver

COMMIT = "a" * 40
ARGS = {"tag": "v0.2.0", "commit": COMMIT, "release_id": 20, "tag_object": "b" * 40}
SITE = "deploy/xjr-cloister/instance.json"
REPO = "receiver-test/releases"
rt = activation.rt


def key():
    return subprocess.check_output(["openssl", "genpkey", "-algorithm", "ED25519"], stderr=subprocess.DEVNULL)


def public_key(private):
    return receiver.openssl(["pkey", "-passin", "pass:", "-pubout"], private).decode("ascii")


def write_json(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")


def pack(source, output, profile=None):
    arguments = ["--instance-file", profile] if profile else []
    subprocess.run([sys.executable, "-IB", DEPLOY / "package-receivers.py", "--source-root",
                    source, output, *arguments], check=True, stdout=subprocess.DEVNULL)


def make_source(source, profile):
    for relative in ("deploy/xjr-cloister/compose.yaml", "deploy/xjr-cloister/cloister.conf",
                     "deploy/xjr-cloister/launch.sh", "services/cloister-mcp/compose.yaml",
                     "services/agent-inbox/README.md", "services/agent-channels/README.md"):
        path = source / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(relative, encoding="utf-8")
    (source / "services/agent-channels/RELEASE_FILES").write_text("README.md\n", encoding="utf-8")
    manifest = "README.md\n"
    if profile is not None:
        write_json(source / SITE, profile)
        (source / "services/agent-inbox/instance.mjs").write_text("export {};\n", encoding="utf-8")
        manifest += "instance.mjs\nreceiver-instance.mjs\n"
    (source / "services/agent-inbox/RELEASE_FILES").write_text(manifest, encoding="utf-8")


def test_activation(root, profile, private, other, fault):
    source = root / "export"
    make_source(source, profile)
    tree = activation.snapshot(source, root / "hash-source").hex()
    staging = {}
    builds, switches = [], []
    for directory in ("releases", "rollback", "update/secret", "update/state"):
        (root / directory).mkdir(parents=True)
    host_config = root / "update/config.json"
    state_path = root / "update/activation.json"
    key_path = root / "update/secret/receiver-release-ed25519.pem"

    def set_key(private_key):
        key_path.write_bytes(private_key)
        key_path.chmod(0o600)

    write_json(host_config, {"repo": "different/releases" if fault == "repo" else REPO, "git_dir": str(root)})
    if fault != "missing-key":
        set_key(other if fault == "key" else private)
    for item in rt.FILES:
        path = root / item
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("previous", encoding="utf-8")
    # The old runtime uses the historical profile-free package.
    old_source = root / "old-source"
    make_source(old_source, None)
    pack(old_source, root / rt.PACKAGE)
    previous = {"tag": "v0.1.9", "commit": "c" * 40, "migrations": {},
                "images": {"project": {"ref": "old/project", "id": "old-image"}},
                "files": {item: rt.digest(root / item) for item in rt.FILES}}
    write_json(state_path, {"current": previous})

    def run(*args, **kwargs):
        if args[0] == sys.executable:
            assert args[2].name == "package-receivers.py"
            staging["archive"] = args[5]
            override = None
            if fault == "bootstrap-missing":
                shutil.copyfile(old_package, args[5])
                return
            if fault in ("bootstrap-origin", "bootstrap-repo", "bootstrap-key"):
                override = root / "foreign.json"
                if fault == "bootstrap-origin":
                    write_json(override, {**profile, "publicOrigin": "https://other.invalid"})
                else:
                    replacement = {"repo": "other/releases"} if fault == "bootstrap-repo" else {"publicKey": public_key(other)}
                    write_json(override, {**profile, "receiver": {**profile["receiver"], **replacement}})
            pack(args[4], args[5], override)
        else:
            assert args[:2] == ("docker", "build")
            builds.append(args)

    def backups(before, _images):
        for item in rt.FILES:
            target = before / item
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / item, target)

    def verify_release(release):
        assert release.commit == COMMIT
        if fault == "staged-after-backup":
            shutil.copyfile(root / rt.PACKAGE, staging["archive"])
        if fault == "key-before-switch":
            set_key(other)
        if fault == "repo-before-switch":
            write_json(host_config, {"repo": "different/releases", "git_dir": str(root)})

    def switch(candidate):
        switches.append(candidate.name)
        for item in rt.FILES:
            shutil.copyfile(candidate / item, root / item)
        if fault == "installed" and candidate.name == "candidate":
            shutil.copyfile(old_package, root / rt.PACKAGE)

    old_package = root / "previous.tar.gz"
    shutil.copyfile(root / rt.PACKAGE, old_package)
    with ExitStack() as stack:
        def use(module, edits):
            for name, value in edits.items():
                stack.enter_context(patch.object(module, name, value))

        use(activation, {"ROOT": root, "STATE": state_path, "GitTree": lambda _: SimpleNamespace(resolve=lambda _: tree),
                         "ReleaseSource": lambda _: SimpleNamespace(verify=verify_release), "approvals": lambda *_: {},
                         "log": lambda _: None})
        use(rt, {"run": run, "live": lambda item: root / item, "backups": backups, "switch": switch,
                 "env_tags": lambda _source, target, tags: write_json(target, tags),
                 "check_site_files": lambda _: None, "config": lambda *_: {}, "validate_config": lambda *_: None,
                 "image_id": lambda ref: "old-image" if ref.startswith("old/") else "built:" + ref,
                 "verify": lambda _files, _images: None, "containers": lambda: {},
                 "inspect_running": lambda _: receiver.read_json(state_path)["current"]["images"]})
        use(activation.migrations, {"check_release": lambda *_: {}, "read_images": lambda *_, **_kwargs: {},
                                    "applied_ledger": lambda *_: {}})
        expected = {
            "repo": "publisher repository differs",
            "key": "signing public key differs",
            "missing-key": "configured receiver signing key is missing",
            "bootstrap-origin": "archive bootstrap differs",
            "bootstrap-repo": "archive bootstrap differs",
            "bootstrap-key": "archive bootstrap differs",
            "bootstrap-missing": "missing the instance bootstrap",
            "staged-after-backup": "archive differs from verified activation",
            "key-before-switch": "signing public key differs",
            "repo-before-switch": "release source changed during activation",
            "installed": "archive differs from verified activation",
        }
        try:
            activation.activate(argparse.Namespace(source=source, recover_only=False, **ARGS))
        except ValueError as error:
            assert fault in expected and expected[fault] in str(error), (fault, str(error))
        else:
            assert fault not in expected, fault
        active = receiver.read_json(state_path)
        if fault in expected:
            assert active == {"current": previous}, fault
            assert (root / rt.PACKAGE).read_bytes() == old_package.read_bytes(), fault
            assert switches == (["candidate", "before"] if fault == "installed" else []), fault
            if fault in ("repo", "key", "missing-key") or fault.startswith("bootstrap-"):
                assert builds == [], fault
            if fault != "installed":
                assert not list((root / "rollback").glob("*/candidate.json")), fault
            return

        assert switches == ["candidate"]
        receipt = active["current"]
        assert receipt["commit"] == COMMIT
        assert receipt.get(receiver.RECEIPT_FIELD) == profile
        assert receiver.check_package(root / rt.PACKAGE, profile) == receipt["files"][rt.PACKAGE]
        for args in builds:
            dockerfile = args[args.index("--file") + 1]
            configured = dockerfile.parent.name in ("project", "cloister-mcp") and profile is not None
            assert ("--target" in args) == configured
            if configured:
                assert args[args.index("--target") + 1] == "configured"
                assert "CLOISTER_INSTANCE_CONFIG=" + SITE in args

        live = root / "update/state/current.json"
        write_json(live, {**ARGS, "phase": "healthy"})
        signing = profile is None or "receiver" in profile
        assert receiver.publish(live, root) is signing
        assert receiver.publish(live, root) is False
        if not signing:
            assert not (root / "receivers/release.json").exists()
            return
        published = root / "receivers/release.json"
        first = published.read_bytes()
        envelope = json.loads(first)
        payload = base64.b64decode(envelope["payload"])
        assert json.loads(payload)["repo"] == REPO
        assert base64.b64decode(envelope["signature"]) == receiver.sign(payload, private)
        if profile is None:
            return
        for change, reason in (
            (lambda: set_key(other), "signing public key differs"),
            (lambda: write_json(host_config, {"repo": "different/releases"}), "publisher repository differs"),
            (lambda: write_json(state_path, {"current": {k: v for k, v in receipt.items()
                                                         if k != receiver.RECEIPT_FIELD}}), "no verified profile"),
        ):
            try:
                change()
                receiver.publish(live, root)
            except ValueError as error:
                assert reason in str(error), str(error)
            else:
                raise AssertionError("invalid receiver identity unexpectedly published")
            assert published.read_bytes() == first
            set_key(private)
            write_json(host_config, {"repo": REPO})
            write_json(state_path, active)

        # A replacement during the last health check must leave the old envelope intact.
        write_json(live, {**ARGS, "phase": "healthy", "release_id": 21})

        def rotate_during_probe(_containers):
            set_key(other)
            return receipt["images"]

        with patch.object(rt, "inspect_running", rotate_during_probe):
            try:
                receiver.publish(live, root)
            except ValueError as error:
                assert "signing public key differs" in str(error), str(error)
            else:
                raise AssertionError("publisher accepted a key changed before writing")
        assert published.read_bytes() == first


if __name__ == "__main__":
    signing_key, other_key = key(), key()
    unsigned = {"version": 1, "publicOrigin": "https://receiver.fixture.invalid"}
    signed = {**unsigned, "receiver": {"repo": REPO, "publicKey": public_key(signing_key)}}
    with tempfile.TemporaryDirectory(prefix="cloister-receiver-activation-") as work:
        root = Path(work)
        for fault in (None, "repo", "key", "missing-key", "bootstrap-origin", "bootstrap-repo",
                      "bootstrap-key", "bootstrap-missing", "staged-after-backup",
                      "key-before-switch", "repo-before-switch", "installed"):
            test_activation(root / str(fault), signed, signing_key, other_key, fault)
        test_activation(root / "unsigned", unsigned, signing_key, other_key, None)
        test_activation(root / "legacy", None, signing_key, other_key, None)
    print("PASS configured, unsigned and legacy activations, pre-switch refusal, rollback and signed receipt backfill")
