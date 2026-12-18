#!/bin/sh
# Reproduces evals/opentui-spike/README.md in Docker.
#   bench.sh func         14 checks on the OpenTUI chat against a real model (needs DEEPSEEK_API_KEY)
#   bench.sh boot [runs]  first frame and RSS, Ink chat against the spike, no model calls
#   bench.sh size         install size and import cost of each renderer
set -e
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
mode=${1:-func}
docker build -q -t opentui-spike-bench "$here" >/dev/null
if [ "$mode" = size ]; then
    exec docker run --rm --tmpfs /tmp:exec,size=2g -v "$here:/w:ro" opentui-spike-bench sh /w/size.sh
fi
work=$(mktemp -d)
cp "$here/drive.py" "$here/run.sh" "$work/"
(cd "$root" && git ls-files -co --exclude-standard) >"$work/files.txt"
exec docker run --rm --tmpfs /src:exec,size=4g --tmpfs /tmp:exec,size=2g \
    -e DEEPSEEK_API_KEY -e SPIKE_MODEL="${SPIKE_MODEL:-deepseek-flash}" \
    -v "$root:/ro:ro" -v "$work:/w:ro" opentui-spike-bench sh /w/run.sh "$mode" /tmp/agent/agent.yaml ${2:-}
