"""Drive the Ink chat and the OpenTUI spike under a pty, reading the screen through pyte.

usage: python3 drive.py boot|func <manifest> [runs]
"""

import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import time

import pyte

COLS, ROWS = 100, 30
INK = ["node", "/src/packages/cli/dist/index.js", "run", "--ephemeral"]
SPIKE = ["node", "/src/evals/opentui-spike/dist/main.js"]


class Term:
    def __init__(self, argv, extra_env=None):
        self.screen = pyte.Screen(COLS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
        self.raw = bytearray()
        pid, fd = pty.fork()
        if pid == 0:
            env = dict(os.environ, TERM="xterm-256color", COLUMNS=str(COLS), LINES=str(ROWS))
            env.update(extra_env or {})
            os.execvpe(argv[0], argv, env)
        self.pid, self.fd = pid, fd
        import fcntl, struct, termios

        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        # pyte answers device-attribute queries the way a basic terminal does.
        self.screen.write_process_input = lambda data: os.write(fd, data.encode())
        self.t0 = time.monotonic()
        self.status = None

    def pump(self, seconds=0.05):
        end = time.monotonic() + seconds
        while True:
            left = end - time.monotonic()
            if left <= 0:
                return
            ready, _, _ = select.select([self.fd], [], [], left)
            if not ready:
                continue
            try:
                data = os.read(self.fd, 65536)
            except OSError:
                return
            if not data:
                return
            self.raw += data
            self.stream.feed(data)

    def text(self):
        return "\n".join(self.screen.display)

    def wait(self, pattern, timeout=60.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            self.pump(0.05)
            if re.search(pattern, self.text()):
                return time.monotonic() - self.t0
        raise TimeoutError(f"no {pattern!r} after {timeout}s; screen:\n{self.text()}")

    def send(self, data, pause=0.03):
        os.write(self.fd, data.encode() if isinstance(data, str) else data)
        self.pump(pause)

    def type(self, text):
        for char in text:
            self.send(char, 0.02)

    def rss_kb(self):
        # The node process is the child itself (execvpe), so its own /proc entry.
        try:
            with open(f"/proc/{self.pid}/status") as handle:
                for line in handle:
                    if line.startswith("VmRSS:"):
                        return int(line.split()[1])
        except FileNotFoundError:
            return None

    def finish(self, timeout=15.0):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            self.pump(0.05)
            done, status = os.waitpid(self.pid, os.WNOHANG)
            if done:
                self.status = os.waitstatus_to_exitcode(status)
                return self.status
        os.kill(self.pid, signal.SIGKILL)
        os.waitpid(self.pid, 0)
        raise TimeoutError(f"still running after {timeout}s; screen:\n{self.text()}")


def boot(manifest, runs):
    model = os.environ["SPIKE_MODEL"]
    results = {"ink": [], "opentui": []}
    for n in range(runs):
        for name, argv in (("ink", INK), ("opentui", SPIKE)):
            marks = f"/tmp/marks-{name}.jsonl"
            term = Term(argv + [manifest], {"SPIKE_MARKS": marks})
            first = term.wait(re.escape(model), 60)
            term.pump(0.5)
            rss = term.rss_kb()
            term.send("\x03", 0.3)
            term.send("\x03", 0.1)
            code = term.finish()
            results[name].append({"firstFrameMs": round(first * 1000), "rssKb": rss, "exit": code})
            print(name, n, results[name][-1], flush=True)
    for name in results:
        frames = sorted(r["firstFrameMs"] for r in results[name])
        rss = sorted(r["rssKb"] or 0 for r in results[name])
        print(f"{name}: firstFrame median {frames[len(frames)//2]} ms (min {frames[0]}, max {frames[-1]}); rss median {rss[len(rss)//2]} kB", flush=True)
    print("JSON", json.dumps(results))


def check(label, ok, detail=""):
    print(f"{'ok  ' if ok else 'FAIL'} {label}{(' — ' + detail) if detail else ''}", flush=True)
    return ok


def func(manifest):
    term = Term(SPIKE + [manifest], {"SPIKE_MARKS": "/tmp/marks-func.jsonl"})
    term.wait("Message the agent", 60)
    results = []

    # 1. Type key by key, send, and the reply streams into the transcript.
    term.type("Reply with exactly the word pong and nothing else.")
    term.send("\r", 0.1)
    term.wait(r"(?m)^pong|\npong", 90)
    term.wait(r"ready ·", 90)
    results.append(check("typed message sent; reply streamed; status back to ready", True))

    # 2. shift+enter (kitty CSI 13;2u) inserts a newline instead of sending.
    term.type("a")
    term.send("\x1b[13;2u", 0.1)
    term.type("b")
    term.pump(0.3)
    screen = term.text()
    two_lines = re.search(r"│a\s*│[\s\S]*│b\s*│", screen) is not None
    results.append(check("shift+enter inserts a newline", two_lines))
    for _ in range(3):
        term.send("\x7f", 0.05)

    # 3. Kitty press + release for one key types it once.
    term.send("\x1b[120u\x1b[120;1:3u", 0.2)
    term.pump(0.3)
    line = [row for row in term.screen.display if "│" in row and "x" in row]
    once = any(re.search(r"│x\s*│", row) for row in line) and not any("xx" in row for row in line)
    results.append(check("kitty press+release types one character", once, repr(line[:1])))
    term.send("\x7f", 0.05)

    # 4. Approval card: Yes runs the command, No refuses it.
    for marker, keys, should_exist in (("/tmp/spike-yes", "1", True), ("/tmp/spike-no", "3", False)):
        term.type(f"Use the exec tool to run exactly this command: touch {marker}")
        term.send("\r", 0.1)
        term.wait(r"Run this command\?", 90)
        card = term.text()
        term.send(keys, 0.2)
        term.wait(r"ready ·", 120)
        exists = os.path.exists(marker)
        results.append(check(f"approval card shown; '{keys}' → file {'created' if should_exist else 'not created'}", exists == should_exist, card.splitlines()[-12:][0] if not (exists == should_exist) else ""))

    # 5. Enough text to scroll, then the wheel and PgUp move the view and esc returns to the bottom.
    term.type("Print the numbers 1 to 60, one per line, nothing else.")
    term.send("\r", 0.1)
    term.wait(r"(?m)^60\s", 120)
    term.wait(r"ready ·", 60)
    bottom = term.text()
    for _ in range(5):
        term.send("\x1b[<64;20;10M", 0.05)
    term.pump(0.3)
    wheel = term.text()
    results.append(check("mouse wheel scrolls the transcript", wheel != bottom))
    term.send("\x1b", 0.3)
    term.pump(0.3)
    back = term.text()
    results.append(check("esc returns to the newest reply", "60" in back))
    term.send("\x1b[5~", 0.3)
    term.pump(0.3)
    results.append(check("PgUp scrolls", term.text() != back))
    term.send("\x1b", 0.3)

    # 6. Drag-select a transcript row copies it through OSC 52.
    before = len(term.raw)
    row = next(i for i, text in enumerate(term.screen.display) if re.match(r"^\d+\s", text))
    term.send(f"\x1b[<0;1;{row + 1}M", 0.05)
    term.send(f"\x1b[<32;6;{row + 1}M", 0.05)
    term.send(f"\x1b[<0;6;{row + 1}m", 0.3)
    term.pump(0.3)
    osc = bytes(term.raw[before:])
    results.append(check("drag-select copies through OSC 52", b"\x1b]52;" in osc))

    # 7. ^C during a turn cancels it and the composer comes back.
    term.type("Write a 600-word story about a lighthouse.")
    term.send("\r", 0.1)
    term.wait(r"thinking ·|streaming ·|working ·", 60)
    term.pump(1.5)
    term.send("\x03", 0.2)
    term.wait(r"ready ·", 30)
    results.append(check("^C cancels a running turn", True))

    # 8. ^C twice at an idle prompt leaves, restoring the screen.
    tail_from = len(term.raw)
    term.send("\x03", 0.3)
    term.send("\x03", 0.1)
    code = term.finish()
    tail = bytes(term.raw[tail_from:])
    results.append(check("^C twice exits 0", code == 0, f"exit {code}"))
    results.append(check("alternate screen left on exit", b"\x1b[?1049l" in tail))
    results.append(check("mouse tracking turned off on exit", b"\x1b[?1000l" in tail or b"\x1b[?1002l" in tail or b"\x1b[?1003l" in tail))
    warned = b"ExperimentalWarning" in term.raw or b"experimental feature" in term.raw
    results.append(check("no Node FFI warning written to the terminal", not warned))
    print(f"{sum(results)}/{len(results)} checks passed")


if __name__ == "__main__":
    mode, manifest = sys.argv[1], sys.argv[2]
    if mode == "boot":
        boot(manifest, int(sys.argv[3]) if len(sys.argv) > 3 else 5)
    else:
        func(manifest)
