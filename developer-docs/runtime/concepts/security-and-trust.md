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

A rule is `Tool` or `Tool(pattern)`. A bare `Tool` matches every call to that tool. A pattern matches against the one argument the tool names as its `policyArg`: the command string for `exec`, the path for the file tools (normalised first, so `workspace/../.env` is `.env`), the manifest path for `config_set`. `*` matches any run of characters, a trailing `:*` means the same as a trailing ` *`, matching is case-insensitive, and a pattern ending in ` *` also matches the bare command. A skill's script is a tool too, named in full and without a pattern: `skill.pdf-tools.extract`.

A rule that cannot be read refuses the load with `policy_rule_unreadable`, in either list. The error names the list, the rule, the reason and the form to write. That covers anything that is not `Tool` or `Tool(pattern)`, an empty pattern such as `exec()`, and a rule that addresses the matched argument by name, in any case: `exec(command:rm *)` reads as protection, and a compound command defeats it, so write `exec(rm *)`. The same check runs when an agent is created and before any edit to its settings is saved, so an edit that fails it changes nothing. A server that finds its agents itself skips the refused one, says so, and serves the others.

A deny rule that no call can match is refused the same way. Commands are checked part by part (see below), so `exec(curl * | sh)` would deny nothing: write `exec(curl *)`, one rule per command.

Evaluation is deny first, then allow, then `mode`, and the first match wins. Specificity never reorders it, so a narrow allow cannot carve an exception out of a broad deny. For a shell command the string is split into subcommands on `&&`, `||`, `;`, `|`, `&` and newlines, after stripping wrappers that do not change what runs (`timeout`, `time`, `nice`, `stdbuf`, `command`, `builtin`) and the shell's own keywords (`if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!`, `{`, `(`). A part that is only a closer (`fi`, `done`, `esac`) runs nothing and is dropped, so `if [ -f x ]; then rm -rf ~; fi` is checked as `[ -f x ]` and `rm -rf ~`, and a rule such as `exec(then:*)` covers nothing. A deny rule wins if it touches any fragment; an allow rule must cover every fragment, because `git status && rm -rf ~` is not a `git status` call. For an allow rule quoting is not honoured, which errs toward more fragments and so toward refusing. Wrappers that change what runs, such as `docker`, `npx` and `uvx`, are never stripped. A match string over 10,000 characters is asked about rather than parsed.

A deny rule reads more, because a wrong reading can only refuse. It also sees each part with quotes, `VAR=value`, the folder (`/bin/rm`) and launchers with their options (`sudo`, `env`, `xargs`, `timeout -s KILL 5`, `nice -n 5` and the like) taken off, and the inside of `sh -c`, `eval`, `$(...)`, backticks and `find -exec`. There quotes decide where a command ends, so `grep 'a|rm' notes` is not cut at the `|`. `exec(rm *)` refuses `sudo env A=1 /bin/rm x`; `exec(ls:*)` in allow still does not cover `sudo ls`. A deny rule on a path matches the same file however it is written, relative or absolute, with `./`, `..` or `~`. This is still a list, not a shell: `ssh`, `python -c` and a program name in a variable get past it. `confine` is the boundary.

An allow pattern never covers a command that does more than its first words say: one that redirects its output to a file, runs a command inside itself with `$(...)`, or uses an option that writes a file or starts a program. `exec(sort:*)` covers `sort -u names.txt` and not `sort -o names.txt names.txt`; `exec(git diff:*)` covers `git diff HEAD` and not `git diff --output=x`, quoted or not. A rule for `env` or `xargs` has to name the program they start: `exec(xargs grep:*)` covers `xargs grep -l todo`, and neither `exec(xargs:*)` nor `exec(xargs -n1:*)` covers `xargs -n1 rm`. A call that is not covered gets what `mode` says instead. The options come from a list of common commands, so a program the list does not know still runs under its rule, and so does an option that `xargs` reads from its input.

A rule covers the command, not the files it reads. git runs programs that a repository's config names (`core.fsmonitor`, `diff.external`), so a git rule beside a file tool that can write into the repository allows whatever that config says. This is why `init` puts no git command on its list, and why saving one from the approval card is a choice to make knowingly. The card offers a rule for one git subcommand at most (`exec(git status:*)`), and none when an option comes before it (`git -C repo status`), never `exec(git:*)`.

The engine says plainly that shell rules are best effort. `exec(curl https://github.com/*)` does not survive a flag before the URL or `U=https://evil.example && curl $U`. Structured tools with a `path` argument are where policy actually holds.

### Why `exec` has no `env` argument

A per-call environment map would be invisible to the policy engine, which matches the command string. `{PATH: "/tmp/evil"}` beside `git status` would be authorised by `exec(git *)`, a rule that never saw the half deciding what ran. Written inline, `PATH=/tmp/evil git status` is a fragment the matcher sees and `exec(git *)` does not match. Each `exec` also gets a fresh shell, so one call cannot define a shell function that turns a later allowlisted command into something else. Skill scripts take an `args` list and no `env` map for the same reason.

### The hardline floor

A short list is refused whatever the mode, the allow rules or any approval: a recursive forced delete aimed at `/`, `~` or `$HOME`, `--no-preserve-root`, a fork bomb, `mkfs`, and `dd` writing to a block device. It is checked before any rule, against the command as written and against each command it runs, as bash would run it: `'rm' -rf /`, `sh -c 'rm -rf ~'`, `git status && rm -rf "$HOME"` and `echo 'rm -rf /' | sh` are all refused, while `echo "rm -rf /"`, a comment, a heredoc's text, and `rm -rf "$HOME"` after the script set `HOME` to a scratch folder are not. It is a backstop for a model's mistake, not a boundary: brace expansion, `cd / && rm -rf *` and other ways of writing around it are what `confine` is for. It is short on purpose: a floor that grows into a general blocklist becomes one people turn off, and a recursive delete of a project directory is ordinary work that `deny` rules and approval are for.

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

An `ask`, from `mode: ask` or from `onMutate: confirm` on a tainted call, reaches a person only when an approver exists. Under `serve` one always does: core emits `approval.requested` with an `approvalId`, the slug, the match string, the directory when it is not the workspace, and the reason, and waits. A client answers with `POST /v1/agents/:id/approvals/:approvalId` and a body of `{"granted": true}` or `{"granted": false}`; there is no default, so a body without a real boolean is a `400`. `GET /v1/agents/:id/approvals` lists what is waiting, which is how a client that missed the event recovers. `approval.resolved` reports `by` as `approver`, `error` (a thrown approver is a denial, never consent) or `abandoned` (the turn ended first). Nothing about a settled approval is kept, so an answered, abandoned or unknown id is the same `404 approval_not_found`. Pending questions live in the serving process and the turn's own timeout bounds the wait. A turn from a channel, a schedule or a stand-in runs with no approver, so nobody is asked, unless `onNoApprover` is `wait`: then it keeps the approver and waits for an answer from any client. With no approver at all, `onNoApprover` settles a policy `ask` (`wait` refuses, as `deny` does), while `confirm` refuses exactly as `refuse` does; a manifest asking for `confirm` where nothing can answer is warned about at load.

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

A write root is the opposite shape. Writes go to `<agentDir>/workspace` by default (the agent's directory if there is no workspace) plus any `writeRoots` a person lists, and everything outside is refused. A deny list has to anticipate every path worth protecting, so it fails open on the case nobody foresaw; a root anticipates nothing and fails closed. The protected list still wins inside the root. Paths are resolved, `~` expanded and links followed before they are compared, so a link in the workspace to a folder outside is refused: add that folder to `writeRoots`. Where the roots really are is fixed at boot. Reads are unconfined unless `confineReads` or `confine` is set.

**Under `confine` the runtime itself follows a link a command could have made only to another place commands can write.** The runtime is not confined, so without this a confined command could replace its own `.env`, a memory file or an attachment with a link to another agent's, and the runtime would read or send that agent's file. Every file the runtime opens in an agent's directory goes through one object that checks where the path leads and opens exactly what it checked; on Linux nothing can be swapped in between, and on macOS a small race remains. A refused file is `link_leads_outside`: `.env` or `agent.yaml` fails the load, a workspace, memory, knowledge or skill file is left out with a warning, a tool call fails, an API route answers 400. Any other link was made by a person and is followed. If a person made one inside a writable place, add the real folder to `writeRoots`. Under `confine: agent` a command can still edit its own `agent.yaml`, so use `confine: workspace` where agents that must not reach each other share a runtime.

**Neither binds `exec`.** `echo x > SOUL.md` carries its target inside a shell string no path check can see. With `exec` pinned and unconfined, the roots decide only where the shell starts. With no `confine`, containment is the deployment's job, which is why `init --system write` exists: files without a shell.

### Confining commands

`tools.providers.system.confine` runs every `exec` and skill script inside a sandbox, on macOS and on Linux. `agent` gives a command the agent's directory and its `writeRoots`. `workspace` gives it only the workspace, the agent's private `.tmp` and its `writeRoots`, with `skills/` readable, so the agent's `.env` and `agent.yaml` are out of reach. `agent` keeps a command away from the rest of the machine, not from other agents in the same runtime: a command can edit the agent's own `agent.yaml`, `.env` and plugins, and the next load acts on them, so it can drop `confine` or add a write root. Where agents that must not reach each other share a runtime, use `workspace`. Either one also confines the file tools' reads, and scrubs the command's environment unless `env` lists names to pass. It is off by default, and `config_set` cannot change it.

Output too long to show is kept in the runtime's state folder (`~/.dispach/output`, or under `DISPACH_HOME`), in a folder the agent can read and not write, and no other agent can read. Keep that folder out of `writeRoots` when you confine: where sandhold cannot keep that folder closed, as in a default Docker container, it refuses every command, and without sandhold the folder is open to a command.

The sandbox is [sandhold](https://github.com/blivius/dispach/blob/main/crates/sandhold/README.md), a separate program the npm package, the standalone archives, the brew formula and the image install for you. What holds a command depends on the system:

| | macOS | Linux | Linux without sandhold |
| --- | --- | --- | --- |
| Held by | a Seatbelt profile | Landlock and a seccomp filter, and a mount layer where user namespaces are allowed | Landlock, from a launcher in `python3` |
| Can write | its own roots | its own roots | its own roots |
| Can read | everything except your home folder and the folder of agents; its own roots stay open | its own roots and the system's folders, such as `/usr` and `/etc` | the same |
| `.git/hooks` in its roots | not writable | not writable with the mount layer; writable without it, as under Docker's default seccomp profile | writable |
| `network` and `limits` | yes | yes | refused |

Where nothing can confine, which includes macOS without sandhold, a confined command is refused with `exec_confine_unavailable`. sandhold itself needs Linux 6.2, and 6.7 for a list of domains. On an older kernel it refuses the command, which ends with exit code 125 and a line starting `sandhold:`, and the `python3` launcher is not tried in its place. An operator who accepts the launcher's limits starts the runtime with `DISPACH_SANDHOLD=""`. Below Linux 6.2 the launcher, like any Landlock sandbox there, cannot stop a command emptying (truncating) a file outside the agent's places: any file the runtime's user owns, other agents' files and `store.db` included. So on those kernels `workspace` does not separate agents, with or without sandhold installed. A confined command never runs unconfined. On Docker Desktop, a folder bind-mounted from the host cannot be confined at all: sandhold refuses it the same way and names it. Use a named Docker volume for the workspace, or leave `confine` off.

Two more settings go with `confine`, and a manifest that has one without it does not load. `network: none` closes every connection, and `network: {allow: [...], deny: [...]}` lets a command reach only the hosts you name, through a proxy sandhold runs. Leave it out and every connection is open, so a confined command can still send what it can read. `limits` caps the memory, processes, CPU time and running time of a command and everything it starts together, and the size of a file it writes. Memory and CPU time are measured every 50 ms or less rather than held by the kernel, and so is the number of processes on macOS and in most containers, so a fast command can pass a limit for a moment before it is stopped.

None of this is policy. A confined command still needs the policy's permission to run, and a rule that allows it does not widen the sandbox. The sandbox decides only where an allowed command can act and how much it can use.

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
