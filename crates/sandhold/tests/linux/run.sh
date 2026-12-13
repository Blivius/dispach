#!/bin/sh
# sandhold's tests on Linux, in both modes, in Docker:
#   crates/sandhold/tests/linux/run.sh [SRT_DIR] [cargo test arguments]
# SRT_DIR holds node_modules/.bin/srt (npm i @anthropic-ai/sandbox-runtime@0.0.83); srt can run
# only beside the mount layer, so it is the oracle in the second run. SANDHOLD_NET=1 is passed on.
set -e
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
docker build -q -t sandhold-linux "$here" > /dev/null
volumes="-v $repo:/src:ro -v sandhold-cargo:/cargo -v sandhold-target:/target -e SANDHOLD_NET"
srt=""
if [ -n "$1" ] && [ -d "$1" ]; then
  srt="-v $(cd "$1" && pwd):/srt:ro -e SANDHOLD_SRT=/srt/node_modules/.bin/srt"
  shift
fi
echo "### Landlock alone (Docker's default seccomp profile)"
docker run --rm $volumes sandhold-linux cargo test -q -p sandhold --locked "$@"
echo "### with the mount layer (seccomp unconfined)"
docker run --rm --security-opt seccomp=unconfined $volumes $srt sandhold-linux \
  cargo test -q -p sandhold --locked "$@"
