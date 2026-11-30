# Build with Dispach

A self-hosted agent runtime your product calls over HTTP. One process hosts many agents, and each has its own model, workspace, memory, tools, schedules, channels and policy.

[site:runtime-hub]: #

## Quickstart

### 1. Install

```bash tab="npm"
npm install --global dispach
dispach --version
```

```bash tab="Homebrew"
brew install blivius/tap/dispach
dispach --version
```

```bash tab="No Node"
# A standalone build that carries its own Node: macOS and Linux, arm64 and x64, no root.
curl -fsSL https://dispach.blivius.com/install.sh | sh
```

```bash tab="Docker"
export DISPACH_API_TOKEN="$(openssl rand -hex 32)"

docker run -d --init --name dispach -p 7420:7420 \
  -v dispach-home:/home/dispach \
  -e DISPACH_API_TOKEN \
  ghcr.io/blivius/dispach:<version>
```

[Install and serve](quickstart/install-and-serve.md) and [Run with Docker](quickstart/run-with-docker.md) explain each route, including how to pin a release.

### 2. Create an agent

```bash
dispach init
```

`init` asks for your name, the agent's name, a model endpoint and its key. The agent lands in `~/.dispach/agents/<name>`. With Docker, [create one over HTTP](quickstart/create-an-agent.md) instead: `POST /v1/provision` takes the same answers.

### 3. Serve it

```bash
dispach serve
curl --fail http://localhost:7420/v1/ready
```

Readiness never waits on a model or a channel: the server is up in milliseconds and connects to the network afterwards. The banner prints a one-time link that mints your first API key; keep it in `TOKEN`. A Docker container is already serving, and its key is `$DISPACH_API_TOKEN`.

### 4. Send a turn

```bash
curl --fail \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"text":"What can you do?"}' \
  http://localhost:7420/v1/agents/milo/messages
```

The `202` carries a `turnId`. [Send and stream a turn](quickstart/send-and-stream-a-turn.md) streams its events and reads the result.

## Where to go next

- **Building a product on it:** the [TypeScript client](client/README.md), or the [HTTP API guide](http-api/README.md) from any language. Every endpoint is in the [API reference](../reference/README.md).
- **Designing an integration:** [agents and sessions](concepts/runtime-agents-and-sessions.md) before anything multi-tenant, and [security and trust](concepts/security-and-trust.md) before enabling system or web tools.
- **Understanding the runtime:** [architecture](concepts/architecture.md), then the [step loop](concepts/step-loop.md) and [context assembly](concepts/context-assembly.md).
- **Extending it:** [plugins, tool providers and channels](extending/README.md).

> [!NOTE]
> This site documents the current 0.2.x release, and [what's new since 0.2.0](whats-new-since-0-2-0.md) lists what each release added. Experimental surfaces say so where they are described. A server reports its exact version at `GET /v1/health`.

Dispach is the runtime layer: it runs the model loop, executes tools, assembles and compacts context, persists sessions, and applies control mechanisms. Your product still owns users, billing, product authorization, and the experience around the agent.
