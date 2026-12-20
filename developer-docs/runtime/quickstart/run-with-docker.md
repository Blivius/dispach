# Run with Docker

The image starts the runtime, the browser UI, and persisted state with no model call during boot. No checkout is needed. To install the command on your machine instead, see [Install and serve](install-and-serve.md).

## Start the server

```bash
export DISPACH_API_TOKEN="$(openssl rand -hex 32)"

docker run -d --init --name dispach -p 7420:7420 \
  -v dispach-home:/home/dispach \
  -e DISPACH_API_TOKEN \
  ghcr.io/blivius/dispach:<version>
```

Use the version from the [releases page](https://github.com/blivius/dispach/releases); pin it rather than using `latest`. The same image, with the same tags, is mirrored at `docker.io/moeenmahmud007/dispach`.

- The image binds every interface inside the container, so it refuses to start without `DISPACH_API_TOKEN`.
- `--init` reaps the processes the shell tool starts.
- The `dispach-home` volume keeps agents, conversations, and keys when the container is removed.

The server is ready when this request succeeds:

```bash
curl --fail http://localhost:7420/v1/ready
```

Readiness does not require a model key. Dispach deliberately completes local startup before it connects to channels or remote tool catalogues.

## Authenticate API calls

```bash
export TOKEN="$DISPACH_API_TOKEN"

curl --fail \
  -H "Authorization: Bearer $TOKEN" \
  http://localhost:7420/v1/agents
```

Every endpoint is in the [HTTP API reference](../../reference/README.md). A running server also serves its own copy at `http://localhost:7420/docs`, which loads its viewer from a CDN, and the raw document at `/v1/openapi.json`.

The browser application is served from the same origin. To sign in, open the one-time claim link the server prints at start:

```bash
docker logs dispach
```

## With Compose

The repository's `docker-compose.yml` runs the same image with containment settings (below):

```bash
git clone https://github.com/blivius/dispach.git
cd dispach
cp .env.example .env        # set DISPACH_API_TOKEN to a long random value
docker compose up -d --wait
docker compose logs server  # the claim link
```

Compose pulls the published image; add `--build` only when you want to build from the checkout. It stores runtime data in a named volume. `docker compose down` stops the deployment without deleting that volume. `docker compose down -v` deletes it and should only be used when you intend to remove all runtime data.

The server starts with no agents, and no model key is needed to start it. Add one inside the container, or mount one:

```bash
docker compose exec server dispach init --user "<you>" --name milo   # onto the volume
echo 'AGENT_DIR=./my-agent' >> .env                                  # or mount a directory at /agent
```

An agent whose model key (`OPENAI_API_KEY`, or whichever provider `init` named) is still empty is reported as not served, and the server stays up. Pin `DISPACH_VERSION` in `.env`: the image is pulled once (`pull_policy: missing`), so an upgrade should be a visible edit. The claim link uses the port the server bound inside the container (7420); with a different `HOST_PORT`, change the port in the link by hand.

### What the compose file sets, and why

| Setting | Why |
| --- | --- |
| No `command:` override | The image's command carries `--host 0.0.0.0`, and a `command:` would drop it. |
| A named volume at `/home/dispach` | Keeps `store.db`, agents, keys, the `uv` cache and skill catalogues across upgrades. |
| `stop_grace_period: 30s` | The 10 second default can kill an outbox flush mid-write. |
| `cap_drop: [ALL]`, `no-new-privileges` | The process is uid 1000 on port 7420 and needs no capability; a setuid binary cannot raise privileges. |
| `pids_limit: 512` | A fork bomb is one `exec` call away. `init: true` reaps children; only this bounds them. |
| `mem_limit: 2g`, `cpus: 2.0` | A runaway allocation ends in a clean OOM kill and restart instead of swapping the host. |
| `read_only: true`, `tmpfs` on `/tmp` | An immutable root filesystem; `/agent` and `/home/dispach` stay writable. |

The tool policy decides *whether* a command runs; these settings decide *where*. A write root cannot bind `exec`, because `echo x > file` carries its target inside a shell string nothing can inspect.

One process hosts many agents, so a second agent needs no second container. A second container is for isolation, and needs its own port and its own home volume.

### The image

- `node:26.13.0-trixie-slim`, glibc, so Python wheels with C extensions install without a compiler.
- Runs as the non-root user `dispach` (uid 1000).
- Ships `git`, `python3`, `uv`, `jq`, `curl` and a static `ffmpeg`; leaves out Bun, `wget`, a pager and an editor. CI checks both lists.
- Ready on `/v1/ready` in seconds, even with an invalid model key: nothing touches the network before readiness.

### Developing against the container

```bash
cp .env.example .env                                  # a token and a model key
echo 'AGENT_DIR=./examples/shell-agent' >> .env       # an agent that runs shell commands
docker compose up -d --build --wait                   # again after any source change
docker compose exec server sh                         # a shell inside, as uid 1000
```

Continue with [Create an agent](create-an-agent.md).
