import os, pty, re, select, signal, subprocess, sys, time, fcntl, struct, termios
# First frame and RSS on macOS, both chats, no model calls: python3 mac.py <agent.yaml> <model id>
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
MANIFEST, MODEL = sys.argv[1], sys.argv[2]
RUNS = {"ink": ["node", f"{ROOT}/packages/cli/dist/index.js", "run", "--ephemeral"], "opentui": ["node", f"{ROOT}/evals/opentui-spike/dist/main.js"]}
strip = re.compile(rb"\x1b\[[0-9;?<>]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b.")
def once(argv):
    pid, fd = pty.fork()
    if pid == 0:
        os.execvpe(argv[0], argv + [MANIFEST], dict(os.environ, TERM="xterm-256color"))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
    t0, raw, first = time.monotonic(), b"", None
    while time.monotonic() - t0 < 30:
        r, _, _ = select.select([fd], [], [], 0.02)
        if r:
            try: raw += os.read(fd, 65536)
            except OSError: break
            if first is None and MODEL.encode() in strip.sub(b"", raw):
                first = time.monotonic() - t0
                rss = int(subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout.strip() or 0)
                os.write(fd, b"\x03"); time.sleep(0.3); os.write(fd, b"\x03")
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            return round(first * 1000) if first else None, rss if first else None, os.waitstatus_to_exitcode(status), b"ExperimentalWarning" in raw
    os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0); return None, None, "killed", False
for n in range(5):
    for name, argv in RUNS.items():
        print(name, n, once(argv), flush=True)
