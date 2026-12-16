# Install and serve

Install the command, create an agent, and start the HTTP server on `127.0.0.1:7420`. For a container instead, see [Run with Docker](run-with-docker.md).

## Install

With Node <!-- fact:node -->26.13.0<!-- /fact --> or later:

```bash
npm install --global dispach
dispach --version
```

Without Node, one line installs a standalone build that carries its own Node (macOS and Linux, arm64 and x64, no root):

```bash
curl -fsSL https://dispach.blivius.com/install.sh | sh
```

It checks the archive against the release's `SHA256SUMS`, unpacks it into `~/.dispach/versions/<version>`, links `~/.dispach/bin/dispach`, and adds that directory to `PATH` in your shell's rc file, saying which. Open a new shell, or run the line it prints, before `dispach --version`.

- Run it again to upgrade; `DISPACH_VERSION=<version>` pins a release.
- The address redirects to the script attached to the [latest GitHub release](https://github.com/blivius/dispach/releases/latest). To read it first: `curl -fsSL https://dispach.blivius.com/install.sh | less`.
- It also works on slim Linux images (`debian:*-slim`) once `libatomic1` is installed. The script names it if it is missing.

The installer reads three variables:

| Variable | Effect |
| --- | --- |
| `DISPACH_VERSION=<version>` | that release instead of the latest |
| `DISPACH_NO_MODIFY_PATH=1` | change no rc file; it prints the line to add |
| `DISPACH_INSTALL_DIR=<dir>` | install somewhere other than `~/.dispach` |

- **Upgrading with a background server:** an upgrade does not move a server installed with `dispach daemon install`, because the service names the version directory it started from. The script says so and keeps that version; run `dispach daemon install` again to move it.
- **Uninstalling:** delete `~/.dispach/bin`, `~/.dispach/versions` and the `PATH` line. Your agents beside them in `~/.dispach` are left alone.
- **Windows:** run it inside WSL (`wsl --install`), or use the [container](run-with-docker.md).

### With Homebrew

```bash
brew install blivius/tap/dispach
```

The formula depends on `node` and installs the same npm tarball, so every install runs identical code. Name the formula in full: that is what lets Homebrew load a third-party tap without a separate `brew tap`. After a plain `brew tap blivius/tap`, `brew install dispach` refuses until `brew trust blivius/tap` is run. `brew services start dispach` runs the always-on server.

### From a checkout

For working on the runtime itself. Build before linking, because `bin` points at `dist/`:

```bash
git clone https://github.com/blivius/dispach && cd dispach
bun install
bun run build                       # every package the binary imports
cd packages/cli && bun link         # puts `dispach` on your PATH
```

Rebuild after a change; the link follows the working tree. Node <!-- fact:node -->26.13.0<!-- /fact -->+ must be on `PATH`, since the built entry runs under Node. `DISPACH_HOME=/tmp/sandbox` moves every agent, the store and the logs to a throwaway directory.

### From a coding agent

The official plugin, [blivius/dispach-plugins](https://github.com/blivius/dispach-plugins), gives Claude Code, Codex, Antigravity, Gemini CLI and any skills.sh agent the procedures on this page and the ones after it: install, create an agent without prompts, channels, tools, schedules, the HTTP API and debugging. [Coding agents: plugin and MCP](../guides/coding-agents.md) lists each agent's install command, and how a coding agent reaches a running agent over MCP.

## Create an agent

```bash
dispach init
```

`init` asks for your name, the agent's name and a model provider, then how to reach it: sign in (OpenAI, OpenRouter), a key saved on this machine, or a new key, which it saves to `~/.dispach/credentials` with mode `0600` for every agent to use. It lists the provider's models, checks the one you pick with a short turn, and offers a fallback. A key already exported is used by name, whichever of the provider's variables holds it (`GEMINI_API_KEY` as well as `GOOGLE_API_KEY`), and Bedrock's region defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`. A local server is asked for by address, as the main model and as the fallback: inside a container that is usually `http://host.docker.internal:<port>/v1`, not `localhost`. If that server loaded the model with a small context (Ollama's default is often 4,096 tokens), `init` warns and says [how to raise it](../concepts/models.md#a-local-servers-loaded-size). The agent lands in `~/.dispach/agents/<name>`. `dispach init --yes --name milo` takes every default without asking.

That is all it asks. The agent can read and write files and run commands, and asks you before anything risky in `dispach run` or the web console. Telegram and WhatsApp are added afterwards with `dispach channels pair <name> telegram` (or `whatsapp`); the web, other apps and the rest it can turn on itself when you ask, or `init` takes them as flags (`--web fetch`, `--web search`, `--composio connected`, `--system read`).

On macOS, `init` also installs a LaunchAgent that serves every agent on `127.0.0.1:7420` and starts at login. Pass `--daemon none` to skip it, and `dispach daemon uninstall` removes it later. If you installed with Homebrew and use `brew services start dispach`, pass `--daemon none`: two background servers contend for the same agents.

## Start the server

Skip this step if `init` installed the background service.

```bash
dispach serve
```

```
Dispach serving on http://127.0.0.1:7420
  web UI http://127.0.0.1:7420/ · API reference http://127.0.0.1:7420/docs
  milo — no channels
  open once to claim this server:
    http://127.0.0.1:7420/?claim=dispach_…
    without a browser: curl -sX POST http://127.0.0.1:7420/v1/keys -H 'Authorization: Bearer dispach_…' -H 'content-type: application/json' -d '{"label":"my browser"}'
  ctrl-c to stop — this ends when the terminal does. `dispach daemon install` keeps it running.
```

`serve` hosts every agent in `~/.dispach/agents`. An agent whose model key is still blank is reported as not served; the server still starts.

## Check it

```bash
curl --fail http://localhost:7420/v1/ready
```

```json
{"status":"ready","agents":1}
```

`/v1/ready` and `/v1/health` never need a credential. A server on loopback with no `server.tokenEnv` set answers the rest openly until its first API key exists; from then on every other route needs one. Open the claim link from the banner once in a browser, or run the `curl` line under it, which mints an API key and prints it:

```bash
export TOKEN='dispach_…'   # the "secret" field from that response
```

## Keep it running on Linux

```bash
dispach daemon install
```

This writes a systemd user unit and prints three commands to run yourself: `systemctl --user daemon-reload`, `systemctl --user enable --now <unit>`, and `loginctl enable-linger <user>`. Without lingering, the server stops when you log out.

Continue with [Send and stream a turn](send-and-stream-a-turn.md). Every endpoint is in the [HTTP API reference](../../reference/README.md).
