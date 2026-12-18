"""Inside the Linux test container: what sandhold adds to `sh -c true`, in the mode this container
gives it, in an empty workspace and in a copy of this repository, and how far past a limit a command
gets before sandhold stops it. Prints one JSON object.

It runs a fork bomb and a memory hog, so it refuses to run anywhere but a container: one left on a
Mac filled its process table (bench.sh runs it in Docker)."""
import json, os, re, shutil, statistics, subprocess, sys, tempfile, time

if not os.path.exists("/.dockerenv"):
    sys.exit("measure.py runs a fork bomb: run it in Docker, through bench.sh")

S = "/target/release/sandhold"


def median_ms(cmd, runs=60, warm=10):
    times = []
    for _ in range(runs):
        start = time.perf_counter()
        subprocess.run(cmd, check=True)
        times.append((time.perf_counter() - start) * 1000)
    return round(statistics.median(times[warm:]), 2)


def settings(root, network):
    path = os.path.join(root, f"settings-{len(os.listdir(root))}.json")
    with open(path, "w") as f:
        json.dump({"write": [os.path.join(root, "ws")], "network": network}, f)
    return path


def entries(top):
    return sum(len(dirs) + len(files) for _, dirs, files in os.walk(top))


def limits():
    """The watcher's cost, and the overshoot its poll allows (every 50 ms, every 2 ms while the
    count of processes rises): a fork bomb against a process limit of 64, and an allocator as fast
    as Python can touch pages against 256 MB, five runs each. Where the kernel holds the process
    count (a user namespace), the bomb is not measured."""
    root = tempfile.mkdtemp()

    def write(name, body):
        path = os.path.join(root, name)
        with open(path, "w") as f:
            json.dump(body, f)
        return path

    def stopped_at(settings, cmd, pattern):
        got = []
        for _ in range(5):
            run = subprocess.run([S, "--settings", settings, "--", *cmd], capture_output=True, text=True)
            match = re.search(pattern, run.stderr)
            assert run.returncode == 137 and match, run.stderr
            got.append(int(match.group(1)))
        return sorted(got)

    polled = write("polled.json", {"limits": {"memoryMb": 4096, "cpuSeconds": 600, "wallSeconds": 600}})
    every = write("every.json", {"limits": {"processes": 64}})
    plan = subprocess.run([S, "--settings", every, "--print-profile"], capture_output=True, text=True)
    out = {
        "pollMs": 50,
        "pollWhileRisingMs": 2,
        "bareMs": median_ms(["sh", "-c", "true"]),
        "measuredLimitsMs": median_ms([S, "--settings", polled, "--", "sh", "-c", "true"]),
        "processesHeldBy": "kernel" if "RLIMIT_NPROC" in plan.stdout else "poll",
    }
    if out["processesHeldBy"] == "poll":
        bomb = write("bomb.json", {"limits": {"processes": 64, "wallSeconds": 20}})
        out["forkBombLimit"] = 64
        # The first shell stays, so the bomb is stopped by the limit rather than by its ending.
        out["forkBombStoppedAt"] = stopped_at(
            bomb, ["bash", "-c", "b() { b | b & }; b; sleep 30"], r"it ran (\d+)"
        )
    hog = write("hog.json", {"limits": {"memoryMb": 256, "wallSeconds": 20}})
    out["memoryLimitMb"] = 256
    out["memoryStoppedAtMb"] = stopped_at(
        hog,
        ["python3", "-c", "b = []\nwhile True: b.append(bytearray(16 << 20))"],
        r"it held (\d+) MB",
    )
    return out


root = tempfile.mkdtemp()
os.mkdir(os.path.join(root, "ws"))
none = settings(root, "none")
proxy = settings(root, {"allowedDomains": ["example.com"]})
mode = subprocess.run([S, "--settings", none, "--print-profile"], capture_output=True, text=True)
out = {
    "mode": mode.stdout.split("\n")[0].removeprefix("mode: "),
    "bareMs": median_ms(["sh", "-c", "true"]),
    "noNetworkMs": median_ms([S, "--settings", none, "--", "sh", "-c", "true"]),
    "proxyMs": median_ms([S, "--settings", proxy, "--", "sh", "-c", "true"]),
}
# A real workspace: the walk the mount layer makes is proportional to it.
shutil.rmtree(os.path.join(root, "ws"))
shutil.copytree("/src", os.path.join(root, "ws"), symlinks=True)
out["checkoutEntries"] = entries(os.path.join(root, "ws"))
out["checkoutMs"] = median_ms([S, "--settings", none, "--", "sh", "-c", "true"], 12, 2)
for dirpath, dirs, _ in os.walk(os.path.join(root, "ws")):
    if "node_modules" in dirs:
        shutil.rmtree(os.path.join(dirpath, "node_modules"))
        dirs.remove("node_modules")
out["checkoutWithoutNodeModulesEntries"] = entries(os.path.join(root, "ws"))
out["checkoutWithoutNodeModulesMs"] = median_ms([S, "--settings", none, "--", "sh", "-c", "true"], 12, 2)
out["limits"] = limits()
out["loadAverage"] = [round(x, 2) for x in os.getloadavg()]
print(json.dumps(out))
