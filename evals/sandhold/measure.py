"""Inside the Linux test container: what sandhold adds to `sh -c true`, in the mode this container
gives it, in an empty workspace and in a copy of this repository. Prints one JSON object."""
import json, os, shutil, statistics, subprocess, tempfile, time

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
out["loadAverage"] = [round(x, 2) for x in os.getloadavg()]
print(json.dumps(out))
