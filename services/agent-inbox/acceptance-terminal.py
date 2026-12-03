"""Observe a dedicated test TUI in memory. Only a readiness/display boolean leaves the PTY."""
import fcntl, os, pty, re, select, signal, struct, sys, termios, time

socket, thread, offer, workspace = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(workspace)
    os.execvp('codex', ['codex', '--remote', 'unix://'+socket, '--no-alt-screen','resume',thread])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH',55,220,0,0))
screen = b''
seen = False
def terminate(*_):
    raise SystemExit(0)
signal.signal(signal.SIGTERM, terminate)
try:
    deadline = time.monotonic()+200
    while time.monotonic()<deadline:
        if not select.select([fd],[],[],0.3)[0]: continue
        chunk = os.read(fd, 65536)
        if not chunk: break
        if b'\x1b[6n' in chunk: os.write(fd,b'\x1b[1;1R')
        if b'\x1b[?u' in chunk: os.write(fd,b'\x1b[?0u')
        screen = (screen+chunk)[-200000:]
        plain = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]',b'',screen)
        if not seen and offer.encode() in plain and '收到这个任务，是否开始？'.encode() in plain:
            seen=True
            print('displayed',flush=True)
except OSError:
    pass
finally:
    try: os.kill(pid,signal.SIGTERM)
    except ProcessLookupError: pass
    os.close(fd)
    os.waitpid(pid,0)
