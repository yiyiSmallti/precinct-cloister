#!/usr/bin/env python3
"""Drive the installed Pi TUI over a PTY with a private, ephemeral home."""
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import tempfile
import termios
import time

HERE = Path(__file__).resolve().parent
OFFER = b"178b32d8-1cee-4dae-9e44-2116ee6ff121"
RECEIVER = b"178b32d8-1cee-4dae-9e44-2116ee6ff122"
ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")


def run():
    pi = shutil.which("pi")
    if not pi:
        raise SystemExit("Pi executable unavailable")
    with tempfile.TemporaryDirectory(prefix="cloister-pi-qa-") as tmp:
        root = Path(tmp)
        (root / "agent").mkdir(mode=0o700)
        (root / "work").mkdir(mode=0o700)
        pid, terminal = pty.fork()
        if pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 204, 0, 0))
            os.chdir(root / "work")
            env = {
                "PATH": os.environ["PATH"],
                "HOME": tmp,
                "TERM": "xterm-256color",
                "CLOISTER_AGENT_INBOX_MODULE": str(HERE / "receiver.mjs"),
            }
            if "CLOISTER_INSTANCE_FILE" in os.environ:
                env["CLOISTER_INSTANCE_FILE"] = os.environ["CLOISTER_INSTANCE_FILE"]
            args = [
                pi, "--agent-dir", str(root / "agent"), "--no-session", "--no-tools", "--no-mcp",
                "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files",
                "-e", str(HERE.parent / "pi-extension.mjs"), "-e", str(HERE / "pi-guard.mjs"),
            ]
            os.execve(pi, args, env)
        rendered = bytearray()
        try:
            fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", 42, 204, 0, 0))
            deadline = time.monotonic() + 22
            seen_at = None
            while time.monotonic() < deadline:
                if select.select([terminal], [], [], .25)[0]:
                    try:
                        chunk = os.read(terminal, 8192)
                    except OSError:
                        break
                    rendered.extend(chunk)
                visible = ANSI.sub(b"", rendered)
                if (b"ISOLATED_QA_UNEXPECTED_TURN" in visible or b"PRIVATE_QA_TITLE_DO_NOT_RENDER" in visible
                        or b"PRIVATE_QA_BODY_DO_NOT_RENDER" in visible):
                    raise SystemExit("Pi rendered private fixture text or entered a model turn")
                if OFFER in visible and RECEIVER in visible and b"/board/dispatch/" in visible:
                    if seen_at is None:
                        seen_at = time.monotonic()
                    elif time.monotonic() - seen_at > 1:
                        print("PASS installed Pi TUI automatically rendered fixed invitation and receiver URL, without a model turn.")
                        return
            visible = ANSI.sub(b"", rendered).lower()
            categories = [str(label, "utf-8") for label in (
                b"trust", b"extension error", b"failed to load", b"no models", b"ctrl+c",
                b"ISOLATED_QA_PRESENTER_NOT_READY", b"ISOLATED_QA_MCP_DELIVERY_FAILED",
                "连廊接收器不可用".encode(), "收到连廊派单".encode()
            ) if label.lower() in visible]
            raise SystemExit("Installed Pi did not render the MCP subscription notice; UI categories: " + ", ".join(categories))
        finally:
            try:
                os.write(terminal, b"\x04")
                for termination in (None, signal.SIGTERM, signal.SIGKILL):
                    if termination:
                        os.kill(pid, termination)
                    until = time.monotonic() + 2
                    while time.monotonic() < until:
                        if os.waitpid(pid, os.WNOHANG)[0]:
                            break
                        time.sleep(.1)
                    else:
                        continue
                    break
            except (OSError, ChildProcessError):
                pass
            os.close(terminal)


if __name__ == "__main__":
    run()
