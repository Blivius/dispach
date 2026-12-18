# Inside the container: copy the checkout, build the CLI and the spike, make an agent, drive it.
set -e
mkdir -p /src && cd /ro && tar -cf - -T /w/files.txt | tar -xf - -C /src
cd /src
export BUN_INSTALL_CACHE_DIR=/src/.bun-cache
bun install --frozen-lockfile >/tmp/install.log 2>&1 && echo "install ok"
bun run build >/tmp/build.log 2>&1 && echo "built"
(cd evals/opentui-spike && bun install --frozen-lockfile >/tmp/spike-install.log 2>&1 && bun run build >/tmp/spike-build.log 2>&1) && echo "spike built"
export HOME=/tmp/home DISPACH_NO_BOOTSTRAP=1
node packages/cli/dist/index.js init --yes --user Tester --name spike --provider deepseek --model "$SPIKE_MODEL" \
    --daemon none --server none --skills none --dir /tmp/agent >/tmp/init.log 2>&1 && echo "agent ok"
python3 /w/drive.py "$@"
