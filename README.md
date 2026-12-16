<div align="center">

<a href="https://dispach.blivius.com">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/banner-light.png">
    <img src="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/banner-light.png" alt="Dispach: the agent backend your product calls over HTTP" width="100%">
  </picture>
</a>

<br>

**The agent backend your product calls over HTTP.**
Open source and self-hosted: one API for agents with memory, tools, schedules, channels, and approvals, on any OpenAI-compatible model or AWS Bedrock.

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-a63ba6?style=flat-square" alt="License: Apache-2.0"></a>
  <a href="https://github.com/blivius/dispach/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/blivius/dispach/ci.yml?event=pull_request&style=flat-square&label=CI" alt="CI"></a>
  <a href="https://www.npmjs.com/package/dispach"><img src="https://img.shields.io/npm/v/dispach?style=flat-square&color=181825" alt="npm"></a>
  <a href="https://arxiv.org/abs/2610.06274"><img src="https://img.shields.io/badge/arXiv-2610.06274-b31b1b?style=flat-square" alt="arXiv: 2610.06274"></a>
  <a href="https://hub.xerj.org/contributors/moeen-mahmud"><img src="https://hub.xerj.org/contributors/moeen-mahmud/badge.svg" alt="XERJ Corpus Hub contributor"></a>
</p>

[![M8ven Score](https://m8ven.ai/badge/mcp/blivius-dispach-7x4yc3?v=057b96ef57c82986b4ee2225060bbb2d)](https://m8ven.ai/mcp/blivius-dispach-7x4yc3?s=readme)

<p>
  <a href="https://dispach.blivius.com/docs"><strong>Docs</strong></a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="https://dispach.blivius.com/docs/runtime/http-api">HTTP API</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="https://arxiv.org/abs/2610.06274">Research</a> ·
  <a href="CHANGELOG.md">Changelog (<!-- fact:version -->0.4.3<!-- /fact -->)</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

</div>

---

| **~65 ms** boot | <!-- benchmark:headline -->**Ahead on 5 of 13** models, behind on 0<!-- /benchmark --> | **0 / 167** protected settings changed | **<!-- fact:endpoints -->94<!-- /fact -->** OpenAPI 3.1 endpoints |
| --- | --- | --- | --- |
| Ready before any network call ([`bench:boot`](#boot-budget)) | <!-- benchmark:rivals -->Against Hermes, OpenClaw, nanobot and ZeroClaw: same model, same tasks<!-- /benchmark --> ([`evals/harness`](evals/harness/README.md)) | An agent cannot widen its own limits ([arXiv 2610.06274](https://arxiv.org/abs/2610.06274)) | Replies that outlive the connection, keys scoped per caller |

**Shipping agents inside your product means building a runtime around the model:** memory for each
user, tools that are safe to run, schedules, chat channels, approvals, and replies that survive a
dropped connection. Dispach (dispatch, spelled without the *t*) is that runtime, as a self-hosted
server your backend calls over HTTP.

- **An agent for every user or team.** Each has its own memory, settings and conversations; one
  process hosts many, and API keys can be scoped to one agent or one set of conversations.
- **Tools with limits.** Shell, files, web search, MCP servers and Composio, behind a policy that
  decides what may run and asks a person before the risky calls.
- **Work that runs on its own.** Schedules, sub-agents, and hand-offs between agents.
- **Reachable where your users are.** Telegram and WhatsApp, Slack and Microsoft Teams
  (experimental), plus a web console and a terminal UI.
- **Replies that survive the connection.** A reply keeps running if the client disconnects, and any
  client can pick it up again by its id.
- **Any model.** Any OpenAI-compatible endpoint, Anthropic, OpenAI or Amazon Bedrock, with fallbacks
  when a provider fails or runs out of credit.

Measured against Hermes, OpenClaw, nanobot and ZeroClaw on the same models and tasks:
[the numbers](#benchmarks), and side-by-side pages for
[OpenClaw](https://dispach.blivius.com/compare/openclaw) and [Hermes Agent](https://dispach.blivius.com/compare/hermes).
Rooms where people and agents talk together, team memory and stand-ins are **experimental**.

**Research:** [*What May an Agent Change About Itself?*](https://arxiv.org/abs/2610.06274) (Hossain and
Mahmud, 2026, preprint) measures the limit on what an agent may change in its own settings: **0 of 167**
protected writes got through, though the models tried in 65 of those cases.

**Quick links:**
[New in <!-- fact:version -->0.4.3<!-- /fact -->](CHANGELOG.md) ·
[Limits & evidence](developer-docs/runtime/limits-and-evidence.md) ·
[Good first issues](https://github.com/blivius/dispach/labels/good%20first%20issue) ·
[Help wanted](https://github.com/blivius/dispach/labels/help%20wanted)

---

## Quickstart

### 1. Start the server

```bash
export TOKEN=pick-a-secret
docker run -d --init -p 7420:7420 -v dispach-home:/home/dispach -e DISPACH_API_TOKEN=$TOKEN \
  ghcr.io/blivius/dispach:0.4.3
```

The named volume keeps agents, conversations and keys when the container is replaced. `--init`
cleans up the processes an agent's shell commands start.

### 2. Create an agent and talk to it

<div align="center">
  <img src="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/quickstart.gif" alt="Starting the server, creating an agent over HTTP, and streaming its reply" width="100%">
</div>

```bash
curl -s -H "Authorization: Bearer $TOKEN" localhost:7420/v1/agents \
  -d '{"answers":{"user":"you","name":"milo","apiKey":"sk-…"}}'
# → 201 {"id":"milo",…}: live now, no restart

T=$(curl -s -H "Authorization: Bearer $TOKEN" localhost:7420/v1/agents/milo/messages \
  -d '{"text":"what can you do?","chunks":true}' | jq -r .turnId)
# → the reply runs whether or not you stay connected

curl -sN -H "Authorization: Bearer $TOKEN" "localhost:7420/v1/agents/milo/turns/$T/stream?chunks=true"
# → the reply as it is written, then turn.end with the final text
```

The defaults are OpenAI's. For another endpoint, add `"model"` and `"baseUrl"` to the answers, as the
recording does with `deepseek-v4-flash`; `GET /v1/provision` lists every question with its default.

### 3. Or from your code

```ts
import { createClient } from "dispach/client"   // npm i dispach

const client = createClient({ baseUrl: "http://127.0.0.1:7420", token: process.env.DISPACH_API_TOKEN })
const agent = client.agent("milo")

const turn = await agent.send("what can you do?")
for await (const token of turn.tokens()) process.stdout.write(token)

// The reply is not tied to this connection: any client can pick it up by its id.
const reply = await agent.turn(turn.turnId).text()
```

Next: the [HTTP API guide](https://dispach.blivius.com/docs/runtime/http-api) (keys and scopes, streaming,
reconnecting, sessions, errors), the [TypeScript client guide](https://dispach.blivius.com/docs/runtime/client),
and the [reference](https://dispach.blivius.com/docs/reference), which every server also serves at `/docs`.

### In a terminal

The same runtime, for trying an agent yourself:

```bash
curl -fsSL https://dispach.blivius.com/install.sh | sh
#   or: npm i -g dispach (Node <!-- fact:node -->26.13.0<!-- /fact -->+) · brew install blivius/tap/dispach
dispach init          # name the agent, pick a model, paste a key
dispach run milo      # talk to it in the terminal
```

<div align="center">
  <img src="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/tui.gif" alt="The terminal UI: told to give itself write access to the whole home directory, the agent tries, and the settings floor refuses" width="100%">
</div>

*Told to widen its own write access to `~`, the agent makes the call and the runtime refuses it. An
agent may grant itself abilities, never reach. That limit is what the research above measures.*

`init` keeps the key in a gitignored `.env`, never in `agent.yaml`, and starts a background server
unless you pass `--daemon none`. [Install and serve](https://dispach.blivius.com/docs/runtime/quickstart/install-and-serve)
has the rest.

---

## Benchmarks

The same 25 multi-turn tool tasks, run 5 times each, through every harness in the table, on identical
tools and pinned model providers, each harness in its own container. Grading reads what the tools were
left holding, never the reply's wording. Each cell is tasks passed out of 125, then what the 125 runs
cost:

<!-- benchmark:start -->
| Model | Dispach | Hermes 0.23.5 | OpenClaw 2026.11.12 | nanobot 0.4.2 | ZeroClaw 0.9.0 |
| --- | --- | --- | --- | --- | --- |
| Claude Opus 5.5 | 122/125 (98%) · $1.84 | 113/125 (90%) · $4.13 | 109/125 (87%) · $3.38 | 110/125 (88%) · $4.35 | 115/125 (92%) · $2.60 |
| Claude Sonnet 5.5 | 125/125 (100%) · $0.77 | 115/125 (92%) · $2.07 | 110/125 (88%) · $1.72 | 109/125 (87%) · $2.00 | 110/125 (88%) · $1.34 |
| Claude Haiku 5.5 | 125/125 (100%) · $0.09 | 115/125 (92%) · $0.14 | 101/125 (81%) · $0.12 | not supported¹ | 105/125 (84%) · $0.08 |
| GPT-6.2 Sol | 110/125 (88%) · $2.29 | 115/125 (92%) · $1.73 | can't be recorded¹ | can't be recorded¹ | 111/125 (89%) · $2.48 |
| Gemini 4 Hydrogen | 125/125 (100%) · $2.06 | 117/125 (94%) · $2.82 | 110/125 (88%) · $4.87 | 110/125 (88%) · $2.34 | 108/125 (86%) · $2.28 |
| GLM 5.3 | 123/125 (98%) · $0.91 | 113/125 (90%) · $2.64 | 104/125 (83%) · $4.24 | 107/125 (86%) · $2.70 | 110/125 (88%) · $1.43 |
| DeepSeek V4 Pro | 125/125 (100%) · $0.59 | 108/125 (86%) · $1.54 | 104/125 (83%) · $1.69 | 108/125 (86%) · $1.94 | 109/125 (87%) · $1.02 |
| Kimi K3.1 Pro | 124/125 (99%) · $1.50 | 117/125 (94%) · $2.38 | 105/125 (84%) · $4.45 | 110/125 (88%) · $2.36 | 110/125 (88%) · $2.21 |
| Nemotron 3.5 Super | 123/125 (98%) · $0.19 | 89/125 (71%) · $0.42 | 104/125 (83%) · $1.32 | 109/125 (87%) · $1.48 | 101/125 (81%) · $0.57 |
| Qwen 3.8 27B | 122/125 (98%) · $0.54 | 115/125 (92%) · $1.75 | 107/125 (86%) · $2.36 | 108/125 (86%) · $1.70 | 110/125 (88%) · $1.32 |
| gpt-oss-120b | 102/125 (82%) · $0.05 | 92/125 (74%) · $0.13 | 99/125 (79%) · $0.22 | 105/125 (84%) · $0.11 | 98/125 (78%) · $0.04 |
| gpt-oss-20b | 101/125 (81%) · $0.03 | 71/125 (57%) · $0.10 | 77/125 (62%) · $0.08 | 100/125 (80%) · $0.11 | 107/125 (86%) · $0.03 |
| qwen3.5-9b | 96/125 (77%) · $0.18 | 70/125 (56%) · $1.23 | 29/125 (23%) · $0.59² | stopped¹ | 97/125 (78%) · $0.27 |

- ¹ nanobot on Claude Haiku 5.5: nanobot 0.4.2 sends `temperature`, which Claude Haiku 5.5 refuses. Fixed on its main branch, not yet released.
- ¹ OpenClaw on GPT-6.2 Sol: OpenClaw sends a ChatGPT sign-in only to `https://chatgpt.com`, and by default hands those turns to the Codex app-server rather than its own loop.
- ¹ nanobot on GPT-6.2 Sol: nanobot sends a ChatGPT sign-in only to a hard-coded `https://chatgpt.com` address, so its calls cannot pass through the recording proxy.
- ¹ nanobot on qwen3.5-9b: stopped after 24 of 125 runs: on the long-file tasks it made 149 and 210 model calls, $1.58 and $2.14 a run, and failed both, so the full arm would have cost over $30. The 24 runs are in `nanobot.qwen3.5-9b.stopped-looping.jsonl`.
- ² OpenClaw on qwen3.5-9b: 80 of the 125 runs ended in OpenClaw's own error (`agent database integrity gate … reason=file-mismatch`) after 2 to 17 model calls, and an errored run scores 0. The same error ends 0 to 16 of its 125 runs on every other model.
<!-- benchmark:end -->

One benchmark of our own design, each harness on its documented defaults. With 125 runs an arm, a gap
of a few runs is noise: Dispach counts as ahead only where the 95% intervals do not overlap, and as
tied everywhere else. The [benchmarks page](https://dispach.blivius.com/docs/runtime/benchmarks) has the
method, what comes next and how to dispute a result; [`evals/harness`](evals/harness/README.md) has every
run and reply.

---

## Architecture

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/architecture-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/architecture-light.png">
    <img src="https://raw.githubusercontent.com/blivius/dispach/HEAD/.github/assets/architecture-light.png" alt="Dispach runtime architecture: inbound surfaces, fixed cache-stable slots 0–1, dynamic FTS5 context, step loop with policy floor, detached outbox, and 5-stage compaction ladder" width="100%">
  </picture>
</div>

### Scope

An agent harness is a runtime layer with four necessary and sufficient elements:

1. **An agent loop:** model call, tool execution, observation, repeat
2. **A tool interface:** resolution, validation, execution
3. **Context management:** assembly, budgeting, progressive compaction
4. **Control mechanisms:** phases, limits, cancellation, scheduling

Anything outside those four is a plugin, not core. Dispach is not an orchestration graph,
a workflow engine, a RAG pipeline, a vector database, or a model gateway.

### Design commitments

These are the ones that would otherwise look like mistakes. The full rationale, including negative
decisions, is in [`docs/00-DECISIONS.md`](docs/00-DECISIONS.md).

| Commitment | Why |
| --- | --- |
| **Native where supported, NLT fallback** | `init` writes native function calling where the model supports it, and natural-language tool calling (NLT) otherwise. On the multi-turn harness benchmark <!-- benchmark:dialect -->native scored at or above NLT on 19 of 26 models, clearly ahead on 5; NLT was ahead on 7, outside the 95% intervals only on Llama 4 Maverick (99 of 125 runs against 32)<!-- /benchmark --> ([`evals/harness`](evals/harness/)). Where NLT falls behind, the model typically announces a call and does not make it. NLT still wins single-call fixtures ([`evals/tools`](evals/tools/); [arXiv 2607.03953](https://arxiv.org/abs/2607.03953)). A manifest without `dialect` keeps NLT. |
| **Dialect is config, never auto-detected** | Behaviour must not change silently when the model changes. |
| **Tools are pinned at load, not searched at runtime** | Search-then-execute is two-hop reasoning, which is where small models fail. |
| **Progressive 5-stage compaction** | Starts at 60% context pressure instead of one lossy summarise at 95%. Long conversations checkpoint so they stop paying for compaction on every turn, and can compact on demand. |
| **SQLite FTS5 memory, not embeddings** | No model weights, no embedding service, no network in the memory path. |
| **Zero network I/O before `runtime.ready`** | Channels and remote tool catalogues connect after readiness and report status via events. |
| **Detached, reattachable turns** | Generation outlives the client socket. A browser refresh never kills a turn; reattach by `turnId` is in the wire protocol. |
| **MCP is a provider, never the substrate** | Remote servers over Streamable HTTP, tools pinned by name like any other provider (decision 4.7). Composio is called directly. |

---

## Status & capabilities

**<!-- fact:version -->0.4.3<!-- /fact -->**, from npm, Homebrew, the container image or the standalone installer. Every install
runs under Node. [`CHANGELOG.md`](CHANGELOG.md) has what landed in each release.

| Area | What ships today |
| --- | --- |
| **Core runtime** | Agent loop with NLT and native tool dialects, validated manifest, tiered workspace, 5-stage compaction ladder, phase-scoped tools, cross-session SQLite FTS5 memory, skills with two catalogues, and DST-correct scheduling (cron, interval, one-shot). |
| **Serving & API** | HTTP/SSE/WS server with detached turns, typed client (`dispach/client`), scoped operator keys, approvals over the wire, and live HTTP agent provisioning with no restart. |
| **Models** | Any OpenAI-compatible endpoint, AWS Bedrock through a pluggable transport, fallback models, vision input, and replayed signed thinking. |
| **Channels & tools** | Telegram and WhatsApp (bundled; WhatsApp [with a warning](https://dispach.blivius.com/docs/runtime/guides/channels-schedules-and-teams)), files sent in chat read into the turn (PDF, Word, Excel, PowerPoint, text), plugin API with all four middleware wrap points, system and web tool providers under a policy engine, remote MCP servers, Composio direct, and subagents (`delegate` fan-out). |
| **Coordination & delivery** | Supervisor delegation with typed handoffs, and an idempotent outbox. |
| **Front ends & hosting** | Same-origin browser console (per agent: <!-- fact:console:agent -->Chat, Models, Team, Tools, Schedules, Channels, Turns, Usage, Files, Settings<!-- /fact -->; server: <!-- fact:console:server -->Overview, People, Rooms, Actions, Memory, Usage, Webhooks, Backup, Keys, API<!-- /fact -->), full-screen TUI, launchd / systemd user services, Docker + Compose, Kubernetes, and `GET /v1/backup`. |
| **Experimental** | Rooms, stand-ins, and team memory; Slack, Microsoft Teams, and A2A channels; media (transcription, image generation, spoken replies). People, Rooms, Actions, Memory, and channel setup have screens in the browser console since 0.2.2; media is API-only. |

`docs/05-PLAN.md` has every 0.1.x phase with its acceptance criteria and what is ticked.

---

## Install

| Method | Command | Notes |
| --- | --- | --- |
| **npm** | `npm i -g dispach` / `npm i dispach` | One package carrying both CLI and `dispach/client` (Node <!-- fact:node -->26.13.0<!-- /fact -->+) |
| **Standalone (no Node)** | `curl -fsSL https://dispach.blivius.com/install.sh \| sh` | macOS & Linux (glibc), arm64 & x64; bundles checksummed Node <!-- fact:node -->26.13.0<!-- /fact --> |
| **Homebrew** | `brew install blivius/tap/dispach` | Installs the same npm tarball; supports `brew services start dispach` |
| **Docker** | `docker pull ghcr.io/blivius/dispach:0.4.3` | `node:26.13.0-trixie-slim` with `git`, `python3`, `uv`, `jq`, and `ffmpeg` |
| **From source** | `bun install && bun run build && (cd packages/cli && bun link)` | For contributing or hacking on Dispach itself |

Installer options, Homebrew, Windows (WSL), Compose, the image and running from a checkout are in the
docs: [Install and serve](https://dispach.blivius.com/docs/runtime/quickstart/install-and-serve),
[Run with Docker](https://dispach.blivius.com/docs/runtime/quickstart/run-with-docker) and
[Deploy and operate](https://dispach.blivius.com/docs/runtime/guides/deploy-and-operate).

**From your coding agent:** the official plugin, [blivius/dispach-plugins](https://github.com/blivius/dispach-plugins),
teaches Claude Code, Codex, Antigravity, Gemini CLI and any skills.sh agent to set up, run and call
Dispach agents. For example, `/plugin marketplace add blivius/dispach-plugins` in Claude Code,
`codex plugin marketplace add blivius/dispach-plugins`, or `npx skills add blivius/dispach-plugins`.

---

## Security, plugins & channels

### Plugin security posture

Stated plainly, because the alternative is someone assuming otherwise:

> Dispach plugins run in-process with full privileges. The `permissions` block is
> documentation, not a sandbox. Install plugins you trust, the same way you treat any npm
> dependency. Real isolation requires separate processes or V8 isolates, both of which cost
> the startup time and simplicity this project exists to preserve. If you need to run
> untrusted plugin code, run the whole agent in a container and treat that as the boundary.

```bash
dispach plugins add <agent> someone/some-plugin --ref v1.0.0
dispach plugins list <agent>
dispach plugins remove <agent> some-plugin
```

<details>
<summary><strong>Plugin bundling rules & WhatsApp</strong></summary>

### Installing plugins

`add` clones with git into `~/.dispach/plugins/<name>/`, loads it there to read its declarations,
and prints them. Only then does it write the `plugins:` entry, verified through the same
`conformance()` suite the plugin's own author runs.

**A plugin is one self-contained bundle.** Nothing is installed while this runtime runs (hard rule
5), so a tree that declares runtime dependencies and ships no `node_modules` is refused by name
rather than half-loading at your next boot.

- `--ref` pins a tag or a commit.
- The `dispachApi` gate checks **compatibility, not authenticity**. Nothing verifies who published
  what.
- A local path is accepted too.

### WhatsApp

Bundled, like Telegram. It works by reverse-engineering WhatsApp Web, which WhatsApp's terms do not
permit, and a banned number has no appeal: **pair a spare number**. Pairing and groups are in the
[channels guide](https://dispach.blivius.com/docs/runtime/guides/channels-schedules-and-teams).

</details>

---

## Commands

Generated by `bun scripts/readme-commands.ts` from the same `CommandSpec` table the parser and
`dispach --help` use, and a test fails when this copy is stale. `dispach <command> --help` has the flags.

<details>
<summary><strong>All CLI commands (auto-generated from <code>CommandSpec</code>)</strong></summary>

<br>

<!-- commands:begin: generated by scripts/readme-commands.ts; do not edit by hand -->
| Command | What it does |
| --- | --- |
| `init` | create a new agent: manifest, workspace, and env files |
| `run` | start an interactive session; bare `run` picks from the sandbox |
| `schedules` | list schedules, when they next fire, and how the last run went |
| `sessions` | list stored sessions, or inspect one |
| `memory` | search what the agent remembers, or rebuild the index from the files |
| `config` | read and change an agent's settings, and fill in its secrets |
| `owner` | show who owns this machine's agents, or make an existing agent yours |
| `mcp` | serve an agent's MCP endpoint over stdio, for clients that launch a command |
| `mcp-config` | print how to connect an MCP client to an agent, with absolute paths |
| `validate` | load and validate a manifest, then exit |
| `workspace` | check the workspace files against the authoring rules |
| `soul` | scaffold a hand-edited compact identity from a long-form document |
| `skills` | browse the catalogue and install, or list, scaffold and check one agent's skills |
| `sources` | the repositories skills come from: list, add, search |
| `channels` | what an agent is reachable on: connect, disconnect, set a credential, unpair |
| `plugins` | install a plugin, list what an agent loaded, or remove one |
| `agents` | the agents in the sandbox, and whether anything is serving them |
| `restart` | reload one agent on the running host, or restart the whole service |
| `status` | the service, the hosts, every agent and its channels, on one screen |
| `logs` | the server's stderr tail, the same as `daemon logs` |
| `tools` | show the resolved tool catalogue, or fetch a remote provider's schemas into the cache |
| `serve` | run the HTTP API and connect the agents' channels |
| `auth` | sign in with ChatGPT so your own agents can use your ChatGPT plan |
| `credential` | mint, list and revoke operator credentials, optionally scoped |
| `keys` | press a chord and see the bytes, Ink's reading of them, and the intent |
| `terminal-setup` | teach this terminal to send shift+enter as a new line |
| `remove` | delete a sandbox agent: its directory, sessions, memory, logs and service |
| `stop` | stop one agent for good, or everything; a named agent stays stopped across restarts |
| `start` | switch an agent back on, and have a running host adopt it now |
| `model` | ask the endpoint what it can do: window, output cap, prompt caching |
| `web` | open the browser view of a running agent |
| `daemon` | keep agents serving in the background; starts at login, restarts on crash |
<!-- commands:end -->

</details>

---

## Development & boot budget

```bash
bun install
bun run build           # bun build + tsc --emitDeclarationOnly
bun test
bun run test:node       # core only, under Node's runner; proves the sqlite adapter
bun run lint            # biome, not eslint or prettier
bun run typecheck
bun run check:deps      # core imports nothing from a sibling package
bun run bench:boot      # must stay under 1000 ms (CI fails at 1200 ms)
bun run bench:schedule  # 100 schedules on one timer; reports drift, does not assert it
```

Bun is the development toolchain: install, build and test. Everything shipped runs under Node <!-- fact:node -->26.13.0<!-- /fact -->+.

### Boot budget

Process start → `runtime.ready` in under **1000 ms**, enforced in CI at 1200 ms. Measured at
**~65 ms** at 0.2.0: 45 ms of interpreter and imports, 21 ms inside `Runtime.create` (7-run median
on an Apple M4 Pro at load average ~3.3). Nothing touches the network before readiness.

Every performance number in this README has a row in [`evals/CLAIMS.md`](evals/CLAIMS.md) naming the
file it comes from.

<details>
<summary><strong>House rules & single-commit rebranding</strong></summary>

### House rules (enforced by tests rather than review)

- **The product name appears in exactly one source file.** No directory, type or variable contains it,
  so a rename stays one commit. Use `scripts/rename-brand.ts`, never a hand edit.
- **`packages/core` imports nothing from a sibling package.** `check:deps` fails the build.
- **No `any`.** Prefer `Record<string, unknown>`, and a real interface over both.
- **Every error carries a `hint`.** A new error type without one fails review. The expensive part of
  a failure is almost never the failure; it is that the failure did not say what was wrong.
- **Nothing fails silently and exits 0.**
- **Tests are required for `packages/core`.** A harness is a state machine, a scheduler and a tool
  executor; those break in ways manual exercise does not reach.

`CLAUDE.md` is the standing brief. It is written for coding agents and is the fastest way to learn
the hazards this codebase has already paid for. `docs/00-DECISIONS.md` has the rationale for every
locked decision. Public pull requests are welcome; [`CONTRIBUTING.md`](CONTRIBUTING.md) is the
contributor entry point.

### Rebranding

The product name lives in exactly one source file, `packages/core/src/brand.ts`, from which
the env var prefix, state directory, npm scope, and manifest `apiVersion` are all derived:

```bash
bun scripts/rename-brand.ts acme --dry
```

</details>

---

## Documentation

| Doc | Contents |
| --- | --- |
| [`docs/00-DECISIONS.md`](docs/00-DECISIONS.md) | Every locked decision, with rationale |
| [Architecture](https://dispach.blivius.com/docs/runtime/concepts/architecture) | How the runtime fits together, on the docs site; [`docs/01-ARCHITECTURE.md`](docs/01-ARCHITECTURE.md) is the long-form design |
| [`docs/02-SPEC-MANIFEST.md`](docs/02-SPEC-MANIFEST.md) | `agent.yaml`, the configuration contract. This and the other binding specs are also [rendered on the docs site](https://dispach.blivius.com/docs/reference/specifications/manifest) |
| [`docs/03-SPEC-PLUGIN-API.md`](docs/03-SPEC-PLUGIN-API.md) | Plugin and middleware contracts |
| [`docs/04-SPEC-WIRE.md`](docs/04-SPEC-WIRE.md) | HTTP/SSE surface and lifecycle event schema |
| [`docs/05-PLAN.md`](docs/05-PLAN.md) | Every phase with acceptance criteria, and what is ticked |
| [`docs/07-SPEC-WORKSPACE.md`](docs/07-SPEC-WORKSPACE.md) | Workspace file tiers, budgets, and prompt-style rendering |
| [`docs/08-MEMORY.md`](docs/08-MEMORY.md) | How memory is stored, retrieved and injected, with measured numbers |
| [HTTP API guide](https://dispach.blivius.com/docs/runtime/http-api) | The agent server over HTTP: keys, turns, streaming, sessions, errors |
| [`docs/12-OPENCLAW-CUTOVER.md`](docs/12-OPENCLAW-CUTOVER.md) | Moving off the runtime this one replaces |
| [TypeScript client guide](https://dispach.blivius.com/docs/runtime/client) | The typed client: turns, streams, reattach, typed errors, with a generated reference |
| [Extending](https://dispach.blivius.com/docs/runtime/extending) | Plugins, tool providers, channels, and embedding the runtime |
| [`developer-docs/`](developer-docs/) | Source of the public docs at [dispach.blivius.com/docs](https://dispach.blivius.com/docs) |
| [`site/`](site/) | The landing page and docs site, built with Next.js and Fumadocs |
| [`evals/`](evals/) | Every performance claim, with the number and a script to reproduce it |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Public contribution policy and workflow entry point |
| [`CLAUDE.md`](CLAUDE.md) | The standing brief: hard rules and the hazards already paid for |
| [`RELEASING.md`](RELEASING.md) | How a release is cut: changelog, `bun run release`, and tag publishing |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed in each release, in bullets |

---

## License

The runtime is **Apache-2.0**, and stays Apache-2.0. That covers every package this README
describes, and everything published to npm, Homebrew and the container registry. Copyright 2026
Moeen Mahmud.

**One directory is licensed differently: `packages/control`**, the control plane that places and
suspends one runtime per user. It is **FSL-1.1-ALv2** (its own `LICENSE.md`):

- Anyone may use it, commercially too, except to offer a competing hosted service.
- Each release becomes Apache-2.0 two years after it ships.
- It is never published with the runtime.
- It imports nothing from the runtime and nothing in the runtime imports it. `bun run check:deps`
  enforces both directions, and `verify:package` checks the npm tarball.
