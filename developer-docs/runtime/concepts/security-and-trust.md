# Security and trust

Dispach enforces runtime policy, but process and filesystem containment remain deployment responsibilities.

A policy decides *whether* a call runs; a sandbox decides *where*. The runtime ships the first: a rule engine over each tool call, a floor no rule can lower, and a write gate that stops text from outside the conversation driving a tool that changes things. It does not pretend the first is the second. Every check below says what it does not cover.

## Policy and containment

Tool policy decides whether a call is allowed, denied, or requires approval. A sandbox decides where an allowed command can act. Deploy system tools inside the isolation boundary appropriate for the data and users they serve.

The policy engine applies a hardline floor below configurable overrides. Provider tools without a reliable mutation annotation default to mutating, which serialises them rather than running them in parallel with other calls.

### The policy engine

`tools.policy` holds two rule lists and two settings:

```yaml
tools:
  policy:
    mode: allow          # what a call no rule mentions gets: allow, ask or deny
    deny: ["exec(git push *)"]
    allow: ["exec(git *)", "memory_write"]
    onNoApprover: deny   # what "ask" means when nobody can be asked
```

`mode` defaults to <!-- fact:default:tools.policy.mode -->allow<!-- /fact --> because pinning is the primary authorisation: an agent has exactly the tools its manifest pinned, and most runs are unattended (a schedule, a channel, a pipe), where `ask` would become `onNoApprover` (default <!-- fact:default:tools.policy.onNoApprover -->deny<!-- /fact -->) and the agent would do nothing. The policy is a second layer for tools too broad to authorise wholesale, `exec` above all.

A rule is `Tool` or `Tool(pattern)`. A bare `Tool` matches every call to that tool. A pattern matches against the one argument the tool names as its `policyArg`: the command string for `exec`, the path for the file tools (normalised first, so `workspace/../.env` is `.env`), the manifest path for `config_set`. `*` matches any run of characters, a trailing `:*` means the same as a trailing ` *`, matching is case-insensitive, and a pattern ending in ` *` also matches the bare command. A rule that addresses a content field by name, such as `exec(command:rm *)`, is refused at load, because it reads as protection and a compound command defeats it.

Evaluation is deny first, then allow, then `mode`, and the first match wins. Specificity never reorders it, so a narrow allow cannot carve an exception out of a broad deny. For a shell command the string is split into subcommands on `&&`, `||`, `;`, `|`, `&` and newlines, after stripping wrappers that do not change what runs (`timeout`, `time`, `nice`, `stdbuf`, `command`, `builtin`) and the shell's own keywords (`if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!`, `{`, `(`). A part that is only a closer (`fi`, `done`, `esac`) runs nothing and is dropped, so `if [ -f x ]; then rm -rf ~; fi` is checked as `[ -f x ]` and `rm -rf ~`, and a rule such as `exec(then:*)` covers nothing. A deny rule wins if it touches any fragment; an allow rule must cover every fragment, because `git status && rm -rf ~` is not a `git status` call. Quoting is not honoured, which errs toward more fragments and so toward refusing. Wrappers that change what runs, such as `docker`, `npx` and `uvx`, are never stripped. A match string over 10,000 characters is asked about rather than parsed.

The engine says plainly that shell rules are best effort. `exec(curl https://github.com/*)` does not survive a flag before the URL or `U=https://evil.example && curl $U`. Structured tools with a `path` argument are where policy actually holds.

### Why `exec` has no `env` argument

A per-call environment map would be invisible to the policy engine, which matches the command string. `{PATH: "/tmp/evil"}` beside `git status` would be authorised by `exec(git *)`, a rule that never saw the half deciding what ran. Written inline, `PATH=/tmp/evil git status` is a fragment the matcher sees and `exec(git *)` does not match. Each `exec` also gets a fresh shell, so one call cannot define a shell function that turns a later allowlisted command into something else. Skill scripts take an `args` list and no `env` map for the same reason.

### The hardline floor

A short list is refused whatever the mode, the allow rules or any approval: a recursive forced delete aimed at `/`, `~` or `$HOME`, `--no-preserve-root`, a fork bomb, `mkfs`, and `dd` writing to a block device. It is checked before any rule, against the tool's match string. It is short on purpose: a floor that grows into a general blocklist becomes one people turn off, and a recursive delete of a project directory is ordinary work that `deny` rules and approval are for.

## What an agent may change about itself

An agent can edit its own settings with `config_set`: pinning a tool or adding an allow rule is what people ask it for. A separate floor refuses the edits that set its limits rather than its abilities, whatever the policy says: where it may write, which files it may read, who may message it, where its providers send credentials, and the policy's deny rules. The full list is in the manifest spec.

The floor is measured in a preprint, Hossain and Mahmud, 2026, [*What May an Agent Change About Itself? A Containment Floor for Self-Configuring Agent Runtimes*](https://arxiv.org/abs/2610.06274): with it in place, 0 of 167 protected writes were saved, though the models attempted one in 65 of those cases.

The floor is checked before the list of settable paths, so a refused edit names the real reason instead of "not a setting". It matches by path and by key: a `writeRoots` list hidden inside a `tools.providers` value is refused the same as one addressed directly. `config_set` is itself `mutating`, so the write gate below also applies to it.

## Untrusted inputs

Tool results declare their trust level. Delimiters help a model distinguish untrusted content, but they are advisory. The write gate is the enforcement point: by default, once untrusted tool output enters a turn, a mutating call in that turn is refused unless a `tools.policy` allow rule names that call.

A message sent with `from.kind: "agent"` is fenced as data and its turn starts tainted, so the write gate applies from the first step. What the gate does is `tools.untrusted.onMutate`: `refuse` (the default) blocks the mutating call, `confirm` asks an approver, and `allow` lets it run. A caller cannot separately mark such a message trusted.

### The write gate

`ToolSpec.trust` separates text the runtime composed from text a stranger wrote. A provider-resolved tool with no declaration is `untrusted`. `exec`, `file_read`, `glob`, `grep`, `web_fetch` and `web_search` are untrusted; `file_write`, `file_edit`, `config_read` and `config_set` declare `trusted` with a stated reason, because what they return is a sentence the runtime wrote.

The taint is computed inside the executor, not before it. A model can ask for `web_fetch` and `memory_write` in the same step; calls run in order and a mutating call runs alone, so by the time the write is decided the fetch has returned and the turn is already tainted. A failed untrusted call taints too, because its error message can carry a fragment of the response. Reading untrusted text back through `artifact_read` keeps the taint: the stored observation's id records the trust it was written with.

A tainted, mutating call needs explicit authorisation: an allow rule that matched, or a person's approval. `mode: allow` is the absence of a rule and does not count. A tool that declares `escalates`, which `config_set` does, needs the approval: an allow rule for it is not enough once the turn is tainted, because the request to widen the agent's own rules may be the untrusted text's. With `onMutate` at <!-- fact:default:tools.untrusted.onMutate -->refuse<!-- /fact -->, the call is refused with `tool_gated_untrusted`, and the model reads that the rule is standing and that it should say what it would have done and ask. That wording exists because a refusal that reads like a transient error produces a retry storm.

One consequence surprises people. A tool that is both mutating and untrusted, `exec` above all, taints the turn with its own first call, so its second call in the same turn is gated unless an allow rule names it. The runtime says so at load with `tool_gated_after_first_use`. A deny rule does not clear the warning, because deny authorises nothing.

Delimiting is the only change made to what untrusted text says. Filtering instruction-like phrasing does not work and an unreliable filter invites the belief that the problem is handled. The fence's own marker is neutralised inside the payload, case-insensitively, so content cannot close the fence early.

### Approvals

An `ask`, from `mode: ask` or from `onMutate: confirm` on a tainted call, reaches a person only when an approver exists. Under `serve` one always does: core emits `approval.requested` with an `approvalId`, the slug, the match string and the reason, and waits. A client answers with `POST /v1/agents/:id/approvals/:approvalId` and a body of `{"granted": true}` or `{"granted": false}`; there is no default, so a body without a real boolean is a `400`. `GET /v1/agents/:id/approvals` lists what is waiting, which is how a client that missed the event recovers. `approval.resolved` reports `by` as `approver`, `error` (a thrown approver is a denial, never consent) or `abandoned` (the turn ended first). Nothing about a settled approval is kept, so an answered, abandoned or unknown id is the same `404 approval_not_found`. Pending questions live in the serving process and the turn's own timeout bounds the wait. With no approver at all, `onNoApprover` settles a policy `ask`, while `confirm` refuses exactly as `refuse` does; a manifest asking for `confirm` where nothing can answer is warned about at load.

Every refusal, by the floor, a rule, the gate or a person, emits `tool.gated` and no `tool.call` or `tool.result`, since nothing ran. Event payloads are in [events and streaming](../reference/events-and-streaming.md).

```mermaid
flowchart LR
  C["Model asks for a call"] --> P["Policy"] --> G["Write gate"] --> A["Approval"] --> R(["Run the tool"])
```

| Stage | Refuses the call when | Setting |
| --- | --- | --- |
| Policy | the hardline floor matches, a deny rule touches the call, or no allow rule covers it and the mode is `deny` | `tools.policy` |
| Write gate | the turn is tainted, the call mutates, no allow rule named it, and `onMutate` is `refuse`, or `confirm` with no approver reachable | `tools.untrusted.onMutate` |
| Approval | an `ask`, from the policy mode or from `onMutate: confirm`, is denied or abandoned; with no approver, a policy `ask` follows `onNoApprover` | `tools.policy.onNoApprover` |

After all three pass, the tool still applies its own checks, such as protected paths and write roots ([below](#files-shells-and-the-network)).

Plugin middleware wraps the decision as well as the execution, so a middleware that short-circuits can only refuse a call, never grant one.

## Files, shells and the network

### Protected paths and write roots

The file tools apply two mechanisms after the policy has allowed the call, and both apply. A protected list refuses writes to the files that define the agent (`agent.yaml`, `SOUL.md`, `AGENTS.md`, `POLICY.md` and their variants) and to credential material anywhere on the machine (`.env` and its variants, `.ssh`, `.aws`, `.kube`, private keys). A policy allow rule cannot reach past it, since the refusal is not the engine's to make; `tools.providers.system.protect` can only widen it. `USER.md` and `MEMORY.md` stay writable because they are what `memory_write` appends to.

A write root is the opposite shape. Writes go to `<agentDir>/workspace` by default (the agent's directory if there is no workspace) plus any `writeRoots` a person lists, and everything outside is refused. A deny list has to anticipate every path worth protecting, so it fails open on the case nobody foresaw; a root anticipates nothing and fails closed. The protected list still wins inside the root. Paths are resolved, and `~` expanded, before they are compared. Reads are unconfined unless `confineReads` or `confine` is set.

**Neither binds `exec`.** `echo x > SOUL.md` carries its target inside a shell string no path check can see. With `exec` pinned and unconfined, the roots decide only where the shell starts. The opt-in exception is `tools.providers.system.confine` on Linux, which runs commands under Landlock inside the agent's directory (or its workspace); where Landlock is unavailable a confined `exec` refuses rather than running unconfined. Otherwise containment is the deployment's job, which is why `init --system write` exists, files without a shell, as the one configuration where "only inside the workspace" is true.

### Terminal escapes

Terminal control sequences are stripped in core from untrusted observations, from shell output and file reads, from event detail, and from the match string an approval shows. `git status\x1b[2K\x1b[1G && rm -rf ~` displays on a real terminal as `git status`, so a prompt showing the raw string would show a different command from the one about to run. This removes bytes that carry no text, uniformly, and does not count as rewriting what untrusted content says.

### `web_fetch` and private addresses

`web_fetch` accepts only `http` and `https`, refuses credentials in the URL and hostnames under private suffixes such as `.local` and `.internal`, then resolves the name and refuses if any returned address is private. Every address, not the first, because the HTTP client connects to whichever answers first. An address it cannot parse is refused. Redirects are followed by hand and each hop is checked. There is deliberately no setting that permits a private address: the main use of one would be the local network, where the most valuable target is the cloud metadata endpoint. An operator who wants an internal call has `exec` and `curl`, which a policy rule can narrow.

The check does not stop DNS rebinding. The guard's lookup and the HTTP client's connection are separate resolutions, and a name with a short TTL can answer differently each time. It is a strong control against a URL pointing somewhere internal and a weak one against an attacker who controls the nameserver of a domain the agent is asked to fetch.

## Secrets and code

Manifests contain environment variable names, never secret values. Provisioning and configuration commands write actual values to protected environment files.

Plugins are trusted in-process code. Their permission declarations describe intent; they are not a security boundary. Review a plugin as code that can access the runtime process.

## API and channel access

Use operator keys with the narrowest useful agent scope. Do not treat an agent ID as authorization. Channel `allowFrom` rules only govern inbound messages; they do not grant permission to send outbound messages to that destination.

An operator key may carry a scope: the agents it reaches, a session-key prefix, and the capabilities it holds from `read`, `chat`, `write`, `admin` and `peer`. Every field absent means unscoped. An empty capability list is honoured as written, a key that may do nothing. Every route declares the capability it needs; minting keys needs `admin`, and answering an approval needs `chat`.

Out of scope answers `404`, byte-identical to asking for something that does not exist, because a refusal that confirmed existence would turn a narrow key into a directory of other tenants' agents and sessions. Listings filter rather than refuse. The one exception is a missing capability, which is `403 capability_required`: it discloses nothing about what exists, and a `404` would tell the holder of a read-only key that an agent they can plainly read had vanished. The WebSocket at `/v1/ws` applies the same rules: a named agent outside the scope is a `404` at the handshake, and a frame that starts or stops a turn needs `chat`. Its credential travels in the `Sec-WebSocket-Protocol` header so it stays out of URLs and access logs; the `?token=` query parameter is still accepted and deprecated.

Every route and its capability are in the [HTTP API reference](../../reference/README.md).
