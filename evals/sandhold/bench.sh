#!/bin/sh
# Per-exec overhead of sandhold on Linux, both modes: evals/sandhold/results.json.
set -e
repo=$(cd "$(dirname "$0")/../.." && pwd)
docker build -q -t sandhold-linux "$repo/crates/sandhold/tests/linux" > /dev/null
volumes="-v $repo:/src:ro -v sandhold-cargo:/cargo -v sandhold-target:/target"
run() {
  docker run --rm "$@" $volumes sandhold-linux \
    sh -c 'cargo build -q --release -p sandhold --locked && python3 /src/evals/sandhold/measure.py'
}
floor=$(run)
layered=$(run --security-opt seccomp=unconfined)
size=$(docker run --rm $volumes sandhold-linux sh -c 'stat -c %s /target/release/sandhold')
kernel=$(docker run --rm sandhold-linux uname -sr)
python3 - "$repo/evals/sandhold/results.json" "$floor" "$layered" "$size" "$kernel" \
  "$(git -C "$repo" rev-parse --short HEAD)" <<'PY'
import datetime, json, sys
path, floor, layered, size, kernel, commit = sys.argv[1:]
json.dump({
    "measuredAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
    "commit": commit, "kernel": kernel, "binaryBytes": int(size),
    "landlockOnly": json.loads(floor), "withMountLayer": json.loads(layered),
}, open(path, "w"), indent=2)
open(path, "a").write("\n")
PY
cat "$repo/evals/sandhold/results.json"
