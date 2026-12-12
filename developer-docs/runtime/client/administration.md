# Administration

Everything the client does besides running turns: switching agents on and off, editing their configuration, creating them, minting keys, managing conversations and schedules, and reading what they cost. This page groups those calls by job, with one example each, the capability the route needs, and the behaviour worth knowing before you build on it. The [method reference](reference.md) lists every method with its route.

Every example runs against a local `dispach serve` with two agents, `milo` and `support`, on a mock model that echoes its input. Outputs are what the calls returned, with ids shortened. Failures are `DispachError`s, so each example branches on `error.code`; [Errors and retries](errors-and-retries.md) covers the error type.

## Capabilities at a glance

A scoped key holds some of `read`, `chat`, `write` and `admin` ([Scopes and capabilities](../http-api/scopes-and-capabilities.md)). The server token and an unscoped key hold all of them. A missing capability is `403 capability_required` with `field: "scope.can"`.

| Job | Methods | Needs |
| --- | --- | --- |
| [Agent lifecycle](#agent-lifecycle) | `agents`, `describe` | `read` |
| | `stop`, `start`, `reload`, `deleteAgent` | `admin` |
| [Configuration](#configuration) | `config`, `setConfig`, `setConfigs`, `removeConfig`, `workspaceFiles`, `workspaceFile`, `putWorkspaceFile`, `setChannel`, `unpairChannel` | `admin` |
| [Secrets and template variables](#secrets-and-template-variables) | `secrets`, `setSecrets`, `vars`, `setVars` | `admin` |
| [Creating agents](#creating-agents) | `provision`, `templates` | `read` |
| | `createAgent`, `createAgentFromTemplate`, `openaiPlan`, `openaiSignIn`, `openaiSignOut`, `openrouterStatus`, `openrouterSignIn`, `openrouterSignOut`, `providers`, `providerModels` | `admin` |
| [Keys](#keys) | `keys`, `createKey`, `revokeKey` | `admin` |
| [Sessions](#sessions) | `sessions`, `session`, `messages`, `turns`, `context` | `read` |
| | `clearSession`, `setPhase`, `setRecall`, `compactSession` | `write` |
| | `resolveSessionKey`, `rotateSession` | `chat` |
| [Schedules](#schedules) | `schedules`, `previewSchedule` | `read` |
| | `createSchedule`, `updateSchedule`, `deleteSchedule`, `runSchedule` | `write` |
| [Approvals and deferred actions](#approvals-and-deferred-actions) | `approvals`, `actions` | `read` |
| | `approve`, `decideAction` | `chat` |
| [People](#participants-presence-and-assignees) | `participants`, `assignment` | `read` |
| | `setPresence` | `chat` |
| | `registerParticipant`, `deleteParticipant`, `assign`, `unassign` | `admin` |
| [Conversations and projects](#conversations-and-projects) | `conversations`, `conversation`, `conversationMessages`, `projects` | `read` |
| | `postMessage` | `chat` |
| | `createConversation`, `setMembers`, `putProject`, `deleteProject` | `admin` |
| [Shared memory](#shared-memory-notes) | `notes`, `memoryReads` | `read` |
| | `addNote`, `deleteNote` | `chat` |
| | `setSpaceWriter` | `admin` |
| [Deliveries](#deliveries) | `deliver` | `admin` |
| [Usage and activity](#usage-and-activity) | `usage` (client and agent) | `read` |
| | `activity` | `admin` |
| [Export, import and backup](#export-import-and-backup) | `exportBundle`, `importBundle`, `backup` | `admin` |
| [Tools and skills](#tools-and-skills) | `tools`, `skills` | `read` |
| | `refreshTools` | `admin` |

Webhooks (`webhooks`, `createWebhook`, `deleteWebhook`, all `admin`) are on [Events](events.md#when-to-use-webhooks-instead). The routes marked experimental in the wire specification (participants, conversations, presence, actions, shared memory and projects, export and import, assignees) may change within a minor series; the [HTTP API overview](../http-api/README.md#base-url-and-versioning) lists them.

## Agent lifecycle

```ts
import { createClient, DispachError } from "dispach/client"

const client = createClient({ baseUrl: "http://127.0.0.1:7420", token: process.env.DISPACH_API_TOKEN })
const milo = client.agent("milo")

console.log(await milo.stop("maintenance window"))
console.log((await client.agents()).map((a) => [a.id, a.status, a.reason]))

try {
  await milo.send("are you there?")
} catch (error) {
  if (error instanceof DispachError) console.log(error.status, error.code)
}

console.log(await milo.start())
console.log(await milo.reload())
```

```text
{ id: 'milo', status: 'disabled', disabledAt: '2026-11-30T13:09:42.826Z', reason: 'maintenance window' }
[ [ 'support', 'loaded', undefined ], [ 'milo', 'disabled', 'maintenance window' ] ]
404 agent_not_found
{ id: 'milo', status: 'loaded', disabledAt: '2026-11-30T13:09:42.826Z', reason: 'maintenance window', adopted: [ 'milo' ] }
{ id: 'milo', status: 'loaded', adopted: [ 'milo' ] }
```

- **`stop()` is durable and immediate.** It records the agent as off in the store, so it stays off across a restart, and then removes it from the running host. While a turn is running the teardown is refused with `409 agent_turn_in_flight`, but the record is written first, so the agent is off at the next start either way. It never signals the process, which hosts other agents too.
- **A stopped agent is not hosted, so turn routes answer `404 agent_not_found`**, as above. `client.agents()` still lists it, as a thin row: `id`, `name`, `status: "disabled"`, `disabledAt` and `reason`, and none of the model, window or channel fields, because nothing is loaded to report them. Read `status` before anything else on an `AgentDescriptionLike`.
- **`disabledAt` and `reason` survive `start()`.** They are the record of the last stop, so a running agent can carry both. `status` is the field that says whether it is on.
- **`start()` needs a server that can find the manifest.** `dispach serve` can; a handler embedded over the embedder's own agent store answers `501 start_not_supported`.
- **`reload()` replaces the agent with a new instance** built from its manifest. `adopted` can name several agents, because a supervisor reloads with its team. With a turn running it is accepted and deferred (`202`, `status: "pending"`, `running`, `holdAfterMs`): the running turns finish on the old settings and `agent.reloaded` announces the swap.
- **`deleteAgent(id, confirm)` is permanent** and removes the agent's directory, conversations and memory. `confirm` must repeat the id; a mismatch is `400 agent_remove_unconfirmed`. The answer counts what went: `{ id, removed: true, dir, sessions, messages, turns, artifacts, outbox, schedules, passages, … }`. `stop()` is the reversible alternative.

`describe()` returns the full row for one agent: resolved model capabilities, `window`, `dialect`, tool and skill counts, phases, channels with their state, `warnings`, and on this route only `team` and `peers`.

## Configuration

```ts
const { editable, settings } = await milo.config()
console.log(editable, settings.length, settings.filter((s) => s.confirm !== undefined).map((s) => s.path))

const result = await milo.setConfig("limits.maxSteps", "12")
if (!result.applied) console.warn(result.pending?.message)
console.log(result)

console.log(await milo.setConfigs([
  { path: "limits.maxSteps", value: "20" },
  { path: "description", value: "Answers billing questions" },
]))
console.log(await milo.removeConfig("limits.maxSteps"))
```

```text
true 46 [ 'tools.policy.deny', 'tools.untrusted.onMutate' ]
{ path: 'limits.maxSteps', after: 12, reflowed: true, changed: true, reloaded: true, applied: true }
{
  changes: [
    { path: 'limits.maxSteps', before: 12, after: 20, reflowed: false, changed: true },
    { path: 'description', after: 'Answers billing questions', reflowed: true, changed: true }
  ],
  reloaded: true,
  applied: true
}
{ path: 'limits.maxSteps', before: 20, reflowed: false, changed: true, reloaded: true, applied: true }
```

`config()` lists every manifest field a person may set on this agent: `path`, what it `means`, its current `value`, and a `confirm` sentence on the two fields that exist to stop a check running. `editable: false` means the agent was loaded from an object rather than a file, and every write will fail. What each field does is in the [manifest field reference](../reference/manifest-fields.md).

- **`value` is text, read the way the terminal reads it.** `"12"` is a number, `"[now, memory_write]"` a list, `"{system: {}}"` a map, `"true"` a boolean. The server parses it with the same function `dispach config` uses. A string value can be sent as is.
- **Values come back as the manifest's source text, unexpanded.** `${MODEL_ID}` reads as `${MODEL_ID}`. Writing back a value taken from the loaded agent instead would replace the reference with what it expanded to.
- **Read `applied`.** The file is written first and the agent is then reloaded. With a turn in flight the reload is deferred, so a successful write can arrive with `applied: false` and the reason under `pending` (`reload_pending`).
- **`changed: false` means nothing happened.** Writing the value already in the file writes nothing and reloads nothing (`reloaded: false`).
- **`reflowed: true` means comments moved.** When the source editor cannot place the path in the existing text, the file is re-serialised. The values are right; the layout and comment positions changed.
- **`setConfigs` is all or nothing.** Changes apply in order, each checked against the file the earlier ones left, and the agent reloads once. Any refusal writes none of them.
- **The two `confirm` fields** answer `409 config_confirm_required` until the call passes `{ confirm: true }`. Show the `confirm` sentence to a person first.

The refusals carry a field and a way forward:

```text
400 config_path_unknown   GET /v1/agents/:id/config lists every one. Nearest: limits.maxSteps.
400 manifest_edit_invalid Nothing was written. Check the value's shape …
```

### Workspace files and channels

`workspaceFiles()` lists the files the manifest declares for the prompt (`context.static`, `context.volatile` and the rest), with `tier`, the declaring `field`, `exists` and `bytes`. `workspaceFile(name)` reads one, and `putWorkspaceFile(name, content)` replaces it whole:

```ts
const support = client.agent("support")
const soul = await support.workspaceFile("SOUL.md")
console.log(await support.putWorkspaceFile("SOUL.md", soul.content.replace("billing", "billing and refund")))
```

```text
{ id: 'support', file: 'SOUL.md', written: true, loads: true, applied: true }
```

Only declared files are reachable: anything else is `404 workspace_file_unknown`, whose hint says to add the file to the manifest with a configuration write first. On a running agent the new text is tried before it is kept; text that would stop the agent loading is refused with `loads: false` and the old text put back.

`setChannel(channelId, { enabled?, credential? })` connects or disconnects a channel the manifest declares and writes its credential to the agent's `.env`. The credential is write-only: `describe()` reports a channel's `credentialSet`, never its value. `unpairChannel(channelId)` forgets a channel's stored pairing, so the next start offers a new code to scan.

## Secrets and template variables

```ts
console.log(await milo.secrets())
console.log(await milo.setSecrets({ MODEL_API_KEY: process.env.NEW_MODEL_KEY ?? "" }))
```

```text
[ { name: 'MODEL_API_KEY', set: true, usedBy: [ 'model.main.apiKeyEnv' ] } ]
{ id: 'milo', written: [ 'MODEL_API_KEY' ], shadowed: [], applied: 'reloaded', adopted: [ 'milo' ] }
```

`secrets()` lists every variable the manifest reads, whether it is set and which fields use it. No route returns a value. `setSecrets()` accepts only names the manifest reads, all or nothing; another name is `400 secret_not_referenced` and the hint lists the names that are accepted. Read `applied`: `reloaded` for a running agent, `adopted` for one that was not running (often because this key was what it lacked), `none` when it is stopped or applying failed, with `error` saying why. `shadowed` names values written to `.env` that the server's own environment overrides.

`vars()` and `setVars()` are for agents made from a template, covered next. On any other agent they answer `409 agent_not_from_template`.

## Creating agents

Two ways: answer the same questions `dispach init` asks (`provision()` lists them, `createAgent(answers)` submits them), or render an operator-written template.

```ts
console.log(await client.templates())

const made = await client.createAgentFromTemplate({
  template: "helper",
  name: "Billing Helper",
  vars: { team: "Helps the billing team", modelKey: process.env.BILLING_MODEL_KEY ?? "" },
})
if (made.adopted.length === 0) console.warn("created but not running:", made.error?.message)
console.log(made.id, made.files, made.adopted)

const helper = client.agent(made.id)
console.log(await helper.vars())
console.log(await helper.setVars({ team: "Helps the finance team" }))
```

```text
[
  {
    name: 'helper',
    description: 'A helper for one team',
    vars: [
      { name: 'team', description: 'The team it serves, in a sentence', required: true, secret: false },
      { name: 'modelKey', description: 'The model API key', required: true, secret: true }
    ]
  }
]
billing-helper [ 'agent.yaml', '.env' ] [ 'billing-helper' ]
{ id: 'billing-helper', template: 'helper', vars: { team: 'Helps the billing team' } }
{ id: 'billing-helper', rendered: [ 'agent.yaml' ], skipped: [], reload: 'loaded' }
```

- **The id is derived from `name`**: `Billing Helper` became `billing-helper`. Use `made.id`, not your own slug.
- **A `201` is not proof the agent is running.** The agent exists on disk once the call returns, and `adopted` says whether the host took it on. An empty `adopted` with `error` means "created, not running", and sending the request again would make a second agent.
- **Secret variables go to the new agent's `.env`** and never come back: `vars()` above has `team` and not `modelKey`.
- **A missing required variable is `400 template_vars_missing`** naming each one. Templates are written by the operator on disk and never uploaded through the API. A placeholder in a YAML file must be the whole value (`name: {{agent.name}}`); one embedded in a longer string is refused when the template is used, with `400 template_placeholder_placement`.
- **`setVars()` re-renders the agent's files** with new values. A file edited since it was rendered is listed in `skipped` rather than overwritten.

`provision()` describes the question flow and whether this caller may use it:

```text
true true true 15
```

That is `available`, `local`, `allowed` and the number of `steps` on a loopback server. Branch on `allowed`, which is about this request; `local` is about the bind. `createAgent(answers)` takes a subset of the step answers, defaults the rest as `init --yes` would, except `system` and `web`, which are `none` here (send `system: full` and `web: fetch` for what `init` writes), and reports a bad answer as `400` with `field` naming the step. Without a provisioner the server answers `available: false`, and `createAgent` answers `501`.

`openaiPlan()`, `openaiSignIn()` and `openaiSignOut()` manage a ChatGPT plan sign-in, which only a loopback server started by the CLI offers (`available: false` elsewhere). `openaiSignIn()` returns a URL for a person to open. The `chatgpt*` methods are the same calls under their older names. `openrouterSignIn()` does the same for OpenRouter, which creates a key on the person's account and saves it on the server's machine.

`providers()` lists every model provider the server's catalogue knows, and `providerModels(id, { credential })` lists one provider's models live. A refused key is an answer there (`ok: false` with a `hint`), not a thrown error.

## Keys

The common job is minting a narrowed key on a backend and handing it to a browser:

```ts
// On the backend, with the server token or an unscoped key.
const minted = await client.createKey({
  label: "web user_8812",
  scope: {
    agents: ["milo"],
    sessions: "app:user_8812:",
    can: ["chat", "read"],
    participant: "ana",
    expiresIn: 3600,
  },
})

// In the browser, with only that secret.
const browser = createClient({ baseUrl: "http://127.0.0.1:7420", token: minted.secret })
const turn = await browser.agent("milo").send("hi", { sessionKey: "app:user_8812:main" })
console.log((await turn.get()).sender)

for (const attempt of [
  () => browser.agent("milo").send("hi"),
  () => browser.agent("support").describe(),
  () => browser.agent("milo").config(),
]) {
  try {
    await attempt()
  } catch (error) {
    if (error instanceof DispachError) console.log(error.status, error.code)
  }
}
```

```text
ana
404 session_not_found
404 agent_not_found
403 capability_required
```

The three refusals are the scope working: no `sessionKey` means `api:default`, outside the prefix; `support` is outside `agents` and answers as if it did not exist; `config()` needs `admin`. The bound `participant` became the turn's sender without the browser naming one.

- **The secret comes back once**, from `createKey()`, and is stored only as a fingerprint. `keys()` lists `keyId`, `label`, `scope`, `createdAt`, `lastUsedAt`, `expiresAt` and `revokedAt`, never a secret, and includes revoked keys as the record that they existed.
- **`expiresIn` is seconds from now**; the response carries the absolute `expiresAt` the server computed and drops `expiresIn` from `scope`.
- **`revokeKey()` is permanent.** A revoked, expired or wrong key all answer `401 unauthorized`, deliberately alike.
- **A scope is fixed at mint.** To change one, mint a new key and revoke the old.

### A scoped `admin` key manages only narrower keys

A key holding `admin` can mint, list and revoke keys only within its own scope: every scope field it has, a new key must have too, and no wider.

```ts
const tenant = await client.createKey({
  label: "tenant admin",
  scope: { agents: ["milo"], sessions: "app:", can: ["read", "chat", "write", "admin"] },
})
const tenantClient = createClient({ baseUrl: "http://127.0.0.1:7420", token: tenant.secret })

const narrower = await tenantClient.createKey({
  label: "user_9",
  scope: { agents: ["milo"], sessions: "app:user_9:", can: ["read"] },
})
console.log(narrower.scope)

try {
  await tenantClient.createKey({ label: "everything" })
} catch (error) {
  if (error instanceof DispachError) console.log(error.status, error.code, error.field)
}
```

```text
{ agents: [ 'milo' ], sessions: 'app:user_9:', can: [ 'read' ] }
403 key_scope_exceeds_caller scope.agents
```

An omitted field on the new key means "everything", which is wider, so `{ label: "everything" }` is refused on the first field the caller has set. `tenantClient.keys()` lists only keys it could have minted (its own included), and revoking any other key answers `404 key_not_found`. `admin` still opens configuration, secrets, workspace files and start and stop for the agents in scope, so it belongs with a tenant administrator, not a browser. The rule in full is in [Scopes and capabilities](../http-api/scopes-and-capabilities.md#a-scoped-admin-key-manages-only-narrower-keys).

## Sessions

```ts
const key = "app:acct-7:main"
for (const text of ["first", "second", "third"]) await (await milo.send(text, { sessionKey: key })).text()

console.log((await milo.sessions()).find((s) => s.sessionKey === key))

// Newest first, three at a time, until there is no cursor.
const transcript = []
let before: number | undefined
do {
  const page = await milo.messages(key, { limit: 3, ...(before === undefined ? {} : { before }) })
  transcript.push(...page.messages)
  before = page.nextBefore
} while (before !== undefined)
console.log(transcript.reverse().map((m) => `${m.id} ${m.role}: ${m.content}`))

console.log(await milo.setPhase(key, "work"))
console.log(await milo.setRecall(key, false))
console.log(await milo.clearSession(key))
console.log(await milo.session(key))
```

```text
{
  agentId: 'milo', sessionKey: 'app:acct-7:main', channel: 'app', peerId: 'acct-7', thread: 'main',
  phase: 'intake', createdAt: '…', updatedAt: '…', messages: 6, turns: 3, lastActivityAt: '…', head: true
}
[
  '45 user: first',      '46 assistant: You said: first',
  '47 user: second',     '48 assistant: You said: second',
  '49 user: third',      '50 assistant: You said: third'
]
{ sessionKey: 'app:acct-7:main', phase: 'work' }
{ sessionKey: 'app:acct-7:main', recall: false }
{ cleared: 'app:acct-7:main', memoryFilesKept: true }
{
  agentId: 'milo', sessionKey: 'app:acct-7:main', channel: 'app', peerId: 'acct-7', thread: 'main',
  phase: 'work', recall: false, createdAt: '…', updatedAt: '…'
}
```

- **`messages()` pages newest first.** Feed `nextBefore` back as `before`; the last page has none. Order by `id`, which is monotonic, never by timestamp. `origin` is set only on rows the harness wrote (`observation`, `call`, `repair`, `digest`), so a transcript for a person keeps the rows with no `origin`.
- **`session(key)` is a thinner row than the listing.** It has no `messages`, `turns`, `lastActivityAt` or `head`, although the `SessionSummary` type declares them; take counts from `sessions()`.
- **`clearSession()` empties, it does not remove.** History and turns go; the session row, its `phase` and its `recall` setting stay, and memory files on disk are untouched. The key keeps working, and clearing a key that never existed also answers success.
- **`setPhase()` does not check the name.** The server stores any string, and the next turn runs in the entry phase instead: a session set to an undeclared `done` read `intake` after its next turn. Take the names from `describe().phases`.
- **`setRecall(key, false)`** keeps a conversation's messages and stops history recall from drawing on it.
- **`compactSession(key, { keepTurns })`** folds everything before the last `keepTurns` turns (default 2) into a saved digest the next turn starts from; every message stays stored. It refuses with `409 session_too_short` when nothing is older than the kept turns, and `409 nothing_to_gain` when the digest would not be smaller. [Compaction and checkpoints](../concepts/compaction-and-checkpoints.md) explains the digest.
- **`resolveSessionKey()` and `rotateSession()`** matter under `sessions.scope: owner` or `peer`, where the key a message names is not always the one it runs in. On a `channel-peer` agent, `rotateSession()` is `409 session_not_rotatable`: a new conversation there is a new `sessionKey`. [Sessions over HTTP](../http-api/sessions.md) covers both.

`turns({ limit, before })` lists the agent's turns across sessions, newest first, with the same cursor shape. `context({ sessionKey, input })` returns the prompt the next turn would send (`slots`, `history`, `total`, `window` and the budgeting figures), which is the way to see what an agent is actually given.

## Schedules

```ts
console.log(await milo.previewSchedule({ kind: "cron", expr: "0 9 * * 1-5", timezone: "Europe/London", count: 3 }))

const created = await milo.createSchedule({
  id: "weekday-brief",
  kind: "cron",
  expr: "0 9 * * 1-5",
  timezone: "Europe/London",
  task: "Summarise yesterday's tickets.",
  deliver: "none",
})
console.log(created.origin, created.nextRunAt)

const paused = await milo.updateSchedule("weekday-brief", { enabled: false })
console.log(paused.enabled, paused.timezone)

const fired = await milo.runSchedule("weekday-brief")
console.log(fired)
console.log(await milo.turn(fired.turnId).text())

await milo.deleteSchedule("weekday-brief")
```

```text
{ kind: 'cron', zone: 'Europe/London', next: [ '2026-12-01T09:00:00.000Z', '2026-12-02T09:00:00.000Z', '2026-12-03T09:00:00.000Z' ], jitterMs: 624439 }
api 2026-12-01T09:02:37.904Z
false Europe/London
{ scheduleId: 'weekday-brief', turnId: 't_mx3acha9…', sessionKey: 'schedule:weekday-brief:r_mx3acha9…', outOfBand: true }
You said: Summarise yesterday's tickets.
```

- **Preview before writing.** `previewSchedule()` runs the same parser the write does and returns the un-jittered next instants and the zone in force, so a form can show what an expression means. A bad expression is refused the same way as on write (`400 schedule_cron_malformed`, with the field count it found).
- **The preview's `jitterMs` is not the schedule's.** Jitter is derived from the schedule id, and the preview has no id yet, so it computes one for a placeholder: above it said 624,439 ms, and the schedule written next fired 157,904 ms after the boundary. `nextRunAt` on the written schedule is the instant the timer aims for, jitter included, which is why it reads 09:02:37 above. [Schedules](../concepts/schedules.md#anchors-and-jitter) explains the jitter.
- **The schedule body is untyped on purpose** (`Record<string, unknown>`): the server's validator is the single definition of a valid schedule. The fields are in [Schedules](../concepts/schedules.md) and the [manifest field reference](../reference/manifest-fields.md).
- **`createSchedule()` with an id that exists replaces that schedule.** There is no conflict error: writing `weekday-brief` again with a different `task` and no `timezone` replaced both. Check `schedules()` first when ids come from people.
- **`updateSchedule()` is a patch**: fields not sent keep their values, as `timezone` did above.
- **`runSchedule()` fires one now, out of band.** It works on a disabled schedule, returns the turn it started, and does not move the next scheduled run.
- **A schedule the manifest declares is the manifest's.** `updateSchedule()` and `deleteSchedule()` refuse it with `schedule_manifest_owned`, because the next start would restore it from the file. `schedules()` reports `origin` (`api` or `manifest`) so a UI can tell which rows it may change. `runSchedule()` works on either.

## Approvals and deferred actions

An agent whose policy says to `ask` suspends a turn until somebody answers. The live notice is `approval.requested` on the event stream ([Events](events.md#answering-approvals-from-the-stream)); the listing is how a client that missed it finds out. Here `support` had `tools.pinned: [now]` and `tools.policy.mode: ask` set through `setConfigs()`, and since the mock model echoes its input, the message below makes it call `now`:

```ts
const turn = await support.send("check\nACTION: now\nEND", { sessionKey: "api:approvals" })

// The recovery path a page runs on mount: what is waiting right now.
let waiting = await support.approvals()
while (waiting.length === 0) {
  await new Promise((resolve) => setTimeout(resolve, 100))
  waiting = await support.approvals()
}
console.log(waiting)
await support.approve(waiting[0]!.approvalId, false)

try {
  await support.approve(waiting[0]!.approvalId, true)
} catch (error) {
  if (error instanceof DispachError) console.log(error.status, error.code)
}
```

```text
[
  {
    approvalId: 'a_mx3adc1t…',
    agentId: 'support',
    sessionKey: 'api:approvals',
    slug: 'now',
    callId: 'c1',
    mutating: false,
    reason: 'No rule matched now, so it needs an answer from a person.',
    requestedAt: '2026-11-30T13:10:44.033Z'
  }
]
404 approval_not_found
```

`approve(id, granted)` always sends `granted`; there is no default. A second answer, or an answer after the turn ended, is `404 approval_not_found`: nothing about a settled approval is kept, so the two cases look the same. The turn continues after `approve()` returns, so read the turn rather than assuming it finished. There is no approval timeout; the turn's own `limits.turnTimeoutMs` bounds the wait.

`client.actions({ status })` lists mutating calls an agent queued while standing in for an absent owner, and `decideAction(id, approve)` runs the exact call or declines it. A key bound to a participant sees that participant's own.

## Participants, presence and assignees

```ts
await client.registerParticipant({ id: "ana", name: "Ana", role: "admin", timezone: "Europe/London" })
await client.registerParticipant({ id: "ben", name: "Ben", channelIds: ["telegram:51234"] })
console.log(await client.setPresence("ben", "offline"))
console.log(await client.agent("milo").assign("ben"))
console.log((await client.agents()).map((a) => [a.id, a.assignee]))

// Registering an id again replaces the record: fields left out are gone.
console.log(await client.registerParticipant({ id: "ben", name: "Benjamin" }))
```

```text
{ id: 'ben', kind: 'human', name: 'Ben', role: 'member', channelIds: [ 'telegram:51234' ], createdAt: '…', presence: 'offline', presenceAt: '…' }
{ agentId: 'milo', participantId: 'ben', assignedAt: '…' }
[ [ 'support', null ], [ 'milo', 'ben' ] ]
{ id: 'ben', kind: 'human', name: 'Benjamin', role: 'member', createdAt: '…', presence: 'offline', presenceAt: '…' }
```

Participants are the humans an embedder registers; Dispach has no user accounts of its own. `role` defaults to `member`. `channelIds` (`<channel type>:<id>`) is how `peer` session scope recognises a person arriving on a channel. **`registerParticipant()` with an existing id replaces the record**: Ben's `channelIds` are gone above because the second call did not send them. Presence is pushed by the embedder and kept separately (absent reads as online); an offline person's assigned agent stands in for them in a DM. `assign()`, `assignment()` and `unassign()` record which member an agent works for, shown as `assignee` on the listing. `deleteParticipant()` removes one.

## Conversations and projects

```ts
const room = await client.createConversation({ kind: "room", title: "Billing", members: ["ana", "ben", "agent:milo"] })
await client.postMessage(room.id, { text: "@milo what is due today?", mentions: ["agent:milo"], authorId: "ana" })

const page = await client.conversationMessages(room.id, { after: 0, limit: 50 })
console.log(page.messages.map((m) => [m.seq, m.authorId, m.origin]), page.nextAfter)
```

```text
[ [ 3, 'ana', 'human' ], [ 4, 'agent:milo', 'agent' ] ] 4
```

A conversation is a `room` or a `dm` among participants and agents (`agent:<id>`). In a room only the mentioned agents answer, and their replies arrive as `conversation.message` events and in `conversationMessages()`, which pages forward by `seq` with `after` and `nextAfter`. `setMembers(id, { add, remove })` edits membership. The agent's turn runs after `postMessage()` returns, so poll or watch the stream for its reply. [Multi-agent work](../concepts/multi-agent.md) explains how rooms route.

`putProject(id, { name, agents })` defines a project (sending `agents` replaces the membership), `projects()` lists them, and `deleteProject()` removes one. A project is a memory scope as well as a grouping.

## Shared memory notes

```ts
await client.putProject("q4-close", { name: "Q4 close", agents: ["milo"] })
console.log(await client.addNote({ scope: "project:q4-close", text: "Freeze the ledger on Dec 20." }))
console.log((await client.notes("project:q4-close")).map((n) => n.text))
```

```text
{ id: 'mn_d3f11bf6…', scope: 'project:q4-close', text: 'Freeze the ledger on Dec 20.', writtenBy: 'operator', createdAt: '…' }
[ 'Freeze the ledger on Dec 20.' ]
```

Notes live in shared scopes that agents recall from, separate from each agent's private memory. The scopes the server accepts are named in its refusal of any other:

```text
400 memory_scope_invalid A shared scope is `space`, `owner:<participantId>`, `agents:<participantId>` or `project:<projectId>`. An agent's private memory is written by the agent itself.
```

Who may write which scope is the server's decision, not the client's; a note written with the server token records `writtenBy: "operator"`. `deleteNote(id)` removes one. `memoryReads(participantId)` is a person's audit of reads of their `owner:` scope made on someone else's behalf. `setSpaceWriter(writer)` names the one non-admin writer of `space`, a participant or `agent:<id>`. [Workspace and memory](../concepts/workspace-and-memory.md#shared-scopes) covers recall.

## Deliveries

`deliver({ channel, to, text, key })` sends exact text on one of the agent's channels with no model turn, through the same outbox replies use. `key` makes it idempotent: a repeat answers `duplicate: true` and sends nothing, so derive it from what the message is about (`report-2026-11-30`) rather than generating one per attempt. The channel must be running:

```text
404 delivery_channel_unknown Name a channel id from the agent's manifest (GET /v1/agents/:id lists them with their status). A disabled channel is not running and cannot send.
```

A failed send is reported later as `delivery.failed`, not by this call; [Reliability and errors](../http-api/reliability-and-errors.md#direct-deliveries-and-the-outbox) covers the outbox.

## Usage and activity

```ts
console.log(await client.activity())
console.log(await milo.usage({ by: ["model"] }))
console.log((await client.usage({ by: ["agent", "day"], from: "2026-11-01T00:00:00Z" })).buckets.map((b) => [b.agentId, b.day, b.calls]))
```

```text
{ idle: true, turnsRunning: 0, deliveries: { outbox: { pending: 0, inflight: 0 }, webhooks: { pending: 0, inflight: 0 } } }
{
  id: 'milo',
  buckets: [ { model: 'mock-model', calls: 24, promptTokens: 264, cachedPromptTokens: 0, cacheWriteTokens: 0, outputTokens: 189, images: 0, audioSeconds: 0, estimatedCalls: 0 } ],
  meteredSince: '2026-11-30T13:00:55.748Z'
}
[ [ 'milo', '2026-11-30', 24 ], [ 'support', '2026-11-30', 2 ] ]
```

`usage()` sums the per-call meter. `by` groups by any of `agent`, `model`, `day` and `sender` (default `agent` and `model`; `[]` is one total), and `from` (inclusive) and `to` (exclusive) bound it. A grouping field is present in a bucket exactly when it was asked for. A non-zero `estimatedCalls` means some figures were estimated because the endpoint reported no usage, and nothing before `meteredSince` is counted. A scoped key's totals include only what it could have reached turn by turn.

`activity()` is for whatever suspends and wakes the server. `idle` means no turn is running, no delivery is on the wire and none is due yet; `nextWakeAt` is the earliest of a schedule's due time and a pending delivery's retry. It cannot see a channel holding a connection open, such as a Telegram long-poll. It needs the server token or an unscoped key.

## Export, import and backup

```ts
import { writeFile } from "node:fs/promises"

const archive = await client.backup()
await writeFile("dispach-backup.tar.gz", new Uint8Array(await archive.arrayBuffer()))
console.log(archive.type, archive.size)

const bundle = await milo.exportBundle(["MEMORY.md", "memory/"])
console.log(bundle.version, bundle.agentId, bundle.files.length)
```

```text
application/gzip 20596
1 milo 0
```

`backup(include?)` returns the whole server as a tar.gz `Blob`: `backup.json`, a consistent `store.db` snapshot and every hosted agent's files. `.env` files are left out unless `include` names `"env"`; `"git"` and `"home"` add the agents' `.git` and the rest of the state directory. The archive above held `backup.json`, `store.db`, and each agent's `agent.yaml` and workspace files.

`exportBundle(paths?)` returns a JSON slice of one agent (its `MEMORY.md`, `memory/` archive and `knowledge/`), and `importBundle(bundle, mode?)` merges one into an agent: memory note by note, knowledge kept or replaced by `mode` (`skip` by default, or `overwrite`). Importing knowledge into an agent with no `knowledge:` block is `400 bundle_no_knowledge`. The import body may be up to 25 MB, against 1 MB for other requests.

## Tools and skills

`tools()` returns the resolved catalogue: `slug`, `summary`, `mutating`, `trust`, `provider`, `tags` and, on a phased agent, the `phases` each tool is visible in. `skills()` returns `configured: false` for an agent with no `skills:` block, which is different from a block that found nothing. `refreshTools({ providers? })` fetches the tool providers' catalogues now and reloads the agent only if what it serves changed:

```text
{ id: 'support', providers: [], added: [], removed: [], changed: [], reload: 'none' }
```

Boot never waits for a remote catalogue, so this is how a deployment picks up a provider's new tools without a restart. [Tools and phases](../concepts/tools-and-phases.md) explains providers and caching.

## Reading the shapes

Most result types are structural (`AgentDescriptionLike`, `SessionSummary`, `ScheduleRecord` and so on) and the server sends more than some of them declare: the approval listing carries `sessionKey`, usage buckets carry `images` and `audioSeconds`, and `runSchedule()` returns `outOfBand`. Fields are added within `v: 1`, so read what you need and ignore the rest. The [HTTP API reference](../../reference/README.md) has the full response schema of every route, and the [error code catalogue](../reference/error-codes.md) has every refusal named on this page.
