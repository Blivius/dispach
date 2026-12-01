# Errors and retries

Every method that talks to the server rejects with one class, `DispachError`, whether the server refused the request, something in between answered instead, or the request never got anywhere. One `catch` with one `instanceof` check covers a call, and `code` is what to branch on. This page covers what the error carries, where each kind comes from, which failures are safe to retry, and the one case the class does not cover: a stream cut off part-way.

The wire envelope behind the error and the server's retry rules are on [Reliability and errors](../http-api/reliability-and-errors.md). The catalogue of codes is in the [error code reference](../reference/error-codes.md).

## `DispachError`

```ts
import { DispachError } from "dispach/client"

try {
  await client.agent("milo").send("hi", { role: "fast" })
} catch (error) {
  if (!(error instanceof DispachError)) throw error
  console.log(error.status, error.code, error.field, error.request)
  console.log(error.message)
}
```

```text
400 model_role_unknown role { method: 'POST', path: '/v1/agents/milo/messages' }
No model role named "fast" is declared. Declared: main, selector, compactor.
  hint: Add a "fast" entry under model: in the manifest (a person can add one with PATCH /config path model.fast), or name one of the declared roles.
```

It is a single class rather than one subclass per code because codes are data. The server grows a new refusal whenever it needs one, and a subclass per code would mean a client release before anyone could catch what the server already sends.

| Field | Type | Meaning |
| --- | --- | --- |
| `code` | `string` | Stable and machine-readable. The only field to branch on |
| `message` | `string` | The server's message, followed by one line per entry in `details` and a final `hint:` line. Built that way so an uncaught error prints the fix as well as the fault |
| `hint` | `string` | What to do about it, on its own. Every error the server sends carries one, and so does every error the client makes up |
| `field` | `string \| undefined` | The request field, header or manifest path at fault, when there is one: `text`, `Idempotency-Key`, `scope.can`, `limits.maxConcurrentTurns` |
| `details` | `readonly WireError[]` | One entry per failure when an error stands for several. See the caveat below |
| `status` | `number \| undefined` | The HTTP status. `undefined` when no response was involved |
| `request` | `{ method, path } \| undefined` | The request that failed, query string included, so a logged error is traceable without the call site |
| `name` | `"DispachError"` | Survives serialisation where `instanceof` does not |
| `cause` | `unknown` | The underlying exception, set on transport failures |

Do not parse `message` or `hint`. Their wording improves between releases; `code`, and `field` where present, do not change meaning inside `v1`.

**`details` is always empty for an error from the server, in the current client.** The server's envelope can carry `details` (a manifest that broke more than one rule) and `detail` (a model provider's own words), but the client reads only `code`, `message`, `hint` and `field` from the body, so neither reaches the error. Sending a body with two `details` entries through the client produced `details: []`. Until that is fixed, read the individual failures from the server's log or reproduce the request with `curl`; the first failure is usually in `message`.

## Where an error comes from

A `DispachError` arises in one of four places, and `status` together with `code` tells them apart.

| Source | `status` | `code` | Example |
| --- | --- | --- | --- |
| The server refused the request | the HTTP status | the server's code | `404 agent_not_found`, `429 agent_at_capacity` |
| Something else answered: a proxy, a gateway, a load balancer | the HTTP status | `http_<status>` | `http_502` |
| The request never produced a response | `undefined` | `transport_failed` | refused connection, DNS failure, aborted before the response |
| The client refused to hand back something misleading | `undefined`, or the stream's status | `replay_truncated`, `turn_not_observable`, `no_response_body` | reattaching to a turn whose replay lost its front |

So `status === undefined` does not mean "network failure" on its own. Check `code`.

### Responses that are not the server's

The client reads an error body only when it is the server's envelope, `{ error: { code, message, … } }`. Anything else, such as a proxy's HTML page, becomes `http_<status>` with a hint that says so, rather than a JSON parse error hiding the status. With a client whose `fetch` got a gateway's HTML `502`:

```ts
try {
  await client.agents()
} catch (error) {
  if (error instanceof DispachError) console.log(error.status, error.code, error.message.split("\n")[0])
}
```

```text
502 http_502 GET /v1/agents returned 502 with no error body.
```

Its `hint` says that something other than the server answered and to check the URL and whatever is in front of the server.

The function that does this, `errorFromResponse`, is internal to the client and not exported, so code that calls a route with its own `fetch` (a plugin's route, say) parses the envelope itself.

### Transport failures

A `fetch` that throws (connection refused, DNS, TLS, an abort before the response) becomes `transport_failed`, with the original exception on `cause`. Calling `health()` on a port with nothing listening, and printing the error's fields:

```text
{"name":"DispachError","code":"transport_failed","details":[],"request":{"method":"GET","path":"/v1/health"},"cause":"TypeError: fetch failed"}
message: GET /v1/health did not reach http://127.0.0.1:8799: fetch failed
```

A `send()` aborted through its own `signal` before the response is also `transport_failed`, with `cause.name === "AbortError"`. Check that before retrying: an abort is your own code asking to stop.

```ts
const aborted = error.code === "transport_failed" && (error.cause as Error | undefined)?.name === "AbortError"
```

### Errors the client makes

Three codes come from the client rather than the server, each because returning normally would mislead:

| Code | Raised by | Why |
| --- | --- | --- |
| `replay_truncated` | `tokens()` | The replay is missing its oldest events, so concatenated tokens would be a shorter reply with no symptom. Read `get()` for the text, or pass `allowTruncated: true` |
| `turn_not_observable` | `tokens()` | The turn is running in another process sharing the store. Poll `get()` |
| `no_response_body` | `stream()`, `tokens()`, `text()`, `events()` | An SSE response arrived with no body, which means something in between buffered it |

`stream()` does not raise the first two: it yields the `replay` report and the `unavailable` item as values for the caller to handle. [Sending and streaming](sending-and-streaming.md) covers both.

## A stream that breaks is not a failed turn

Once a stream's response has arrived, the client reads its body with the platform's stream reader, and a failure there is not wrapped. A server that went away mid-stream, observed under Node:

```text
w0 w1 w2 w3 w4 w5 w6
caught: [ 'TypeError', 'terminated', 'SocketError: other side closed' ]
```

An aborted `signal` on `stream()` or `tokens()` surfaces the same way, as the platform's `AbortError`. So a `catch` around a `for await` over a stream needs to handle a non-`DispachError` as well, and it should treat both the same way: the connection ended, and the turn did not. Turns are detached from every connection, so a dropped stream says nothing about the turn's outcome. Reattach by turn id and let the replay say where things stand:

```ts
async function follow(agent: AgentClient, turnId: string, onItem: (item: TurnStreamItem) => void) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      for await (const item of agent.turn(turnId).stream({ chunks: true })) onItem(item)
      return
    } catch (error) {
      if (error instanceof DispachError && error.status !== undefined && error.status < 500) throw error
      if (attempt >= 5) throw error
      console.log("attempt", attempt, "failed:", error instanceof DispachError ? error.code : (error as Error).message)
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
    }
  }
}
```

Run against a server that was killed two seconds into a turn and restarted, with an `onItem` that prints each non-event item:

```text
{"kind":"replay","report":{"state":"running","events":5,"truncated":false,"dropped":0,"chunks":"start"}}
attempt 1 failed: terminated
attempt 2 failed: transport_failed
attempt 3 failed: transport_failed
attempt 4 failed: transport_failed
{"kind":"ended","turnId":"t_mx3a9tga8qbwt0mv","status":"error","steps":0,"errorCode":"turn_abandoned"}
```

The first failure is the raw `TypeError` from the cut stream, the next three are the restart window, and the fifth attach finds the turn's record. An attach that finds the turn's buffer starts with a `replay` item, and `onItem` should reset what it rendered when it sees one. A `404 turn_not_found` is rethrown: the turn does not exist, or the key's scope does not reach it. If the server restarted while the turn ran, the turn is gone with the process; the next attach yields `ended` with `status: "error"` and `errorCode: "turn_abandoned"`, and `get()` says so:

```text
error turn_abandoned | The process holding this turn exited before it finished (the process exited before the turn finished).
```

Its hint says the turn cannot be resumed by another process and that the input has to be sent again.

That is the one case where the right response to a lost stream is to send the message again, and it is a new message: a fresh idempotency key, because the old one is claimed by the abandoned turn.

## What is safe to retry

The server decides everything it can refuse before it creates a turn, so a refused `send()` recorded nothing and a retry starts clean. What remains is knowing which refusals can change on their own.

| Failure | Retry? | How |
| --- | --- | --- |
| `transport_failed` (not an abort) | Yes | A `send()` only with an idempotency key, because the request may have arrived and its response been lost |
| `429` (`agent_at_capacity`, `agent_token_budget_exhausted`) | Yes, after backing off | Nothing was recorded and the key was not spent. There is no `Retry-After`; back off with jitter, or wait for a `turn.end` on the event stream |
| `500` | Once | A `send()` only with its idempotency key |
| `http_502`, `http_503`, `http_504` from a proxy | Yes, with backoff | The server may not have seen the request; with a key it does not matter |
| `503` from `ready()` | Not an error | `ready()` returns `false` |
| `409` | Not unchanged | The code names the state in the way. `idempotency_key_reused` means the key belongs to a different message |
| `400`, `401`, `403`, `404`, `405`, `501` | No | The request, the credential or the server's composition has to change |
| A dropped or aborted stream | Reattach, never resend | See above |
| A turn that ended `error` | Send again with a new key | The old key replays the failed turn |

The idempotency key is what makes a blind retry of `send()` safe. The server claims the key after validation and admission and before the turn starts, so two retries a millisecond apart resolve to one turn, and a retry after a lost response gets the original back with `replayed: true` instead of starting a second one. Other writes have no such key: before repeating one after a transport failure, read the resource to see whether the first attempt landed.

### A retry helper for `send()`

```ts
import { type AgentClient, DispachError, type SendOptions, type TurnHandle } from "dispach/client"

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504])

function retryable(error: unknown, signal?: AbortSignal): error is DispachError {
  if (!(error instanceof DispachError) || signal?.aborted) return false
  if (error.status === undefined) return error.code === "transport_failed"
  return RETRYABLE_STATUS.has(error.status)
}

export async function sendWithRetry(
  agent: AgentClient,
  text: string,
  options: SendOptions = {},
  { attempts = 5, baseMs = 500, maxMs = 10_000 } = {},
): Promise<TurnHandle> {
  // One key for every attempt: a retry after a lost response replays the first turn.
  const send = { ...options, idempotencyKey: options.idempotencyKey ?? crypto.randomUUID() }
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await agent.send(text, send)
    } catch (error) {
      if (attempt >= attempts || !retryable(error, send.signal)) throw error
      const ceiling = Math.min(maxMs, baseMs * 2 ** (attempt - 1))
      const delay = ceiling / 2 + Math.random() * (ceiling / 2)
      console.warn(`attempt ${attempt}: ${error.code}, retrying in ${Math.round(delay)} ms`)
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}
```

The key is generated once, outside the loop. A key generated per attempt would make every retry a new message, which is the duplicate the helper exists to prevent. Against an agent with `limits.maxConcurrentTurns: 1` and a turn already running, the helper waited until that turn was stopped:

```text
429 agent_at_capacity limits.maxConcurrentTurns | Nothing was run. Retry when a turn finishes, or raise limits.maxConcurrentTurns in the manifest. Turns in the same session already queue behind each other; this limit is across sessions.
attempt 1: agent_at_capacity, retrying in 497 ms
attempt 2: agent_at_capacity, retrying in 894 ms
attempt 3: agent_at_capacity, retrying in 1018 ms
attempt 4: agent_at_capacity, retrying in 2720 ms
accepted t_mx3a33nid8tm3xhv false
```

And with a `fetch` that delivered the first `POST` and then threw, as a dropped connection does after the request is sent:

```text
attempt 1: transport_failed, retrying in 485 ms
t_mx3a3as6p3nqwjo4 replayed: true
```

One turn ran. The retry got the original back, and `replayed: true` is the signal not to repeat whatever the send triggers downstream.

`agent_at_capacity` can last as long as the longest running turn, so five attempts with a ten-second ceiling suits an interactive caller and not a batch job. A batch job does better subscribing to `turn.end` for the agent on `client.events()` and sending when one arrives.

### Waiting for the server

A process that starts alongside its Dispach server should wait for readiness rather than retry its first real call:

```ts
async function waitUntilReady(client: DispachClient, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      if (await client.ready()) return
    } catch (error) {
      if (!(error instanceof DispachError) || error.code !== "transport_failed") throw error
    }
    if (Date.now() > deadline) throw new Error(`Dispach not ready after ${timeoutMs} ms`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}
```

`ready()` returns `false` on `503`, which the server answers while it starts or drains, and throws `transport_failed` while nothing is listening yet; both mean "not yet". Any other error means the URL or the deployment is wrong and waiting will not fix it.

## Mapping into an application's errors

An application usually has its own error type, and the mapping is where information gets lost. Keep the fields that make a failure actionable later:

- **`code`** for branching and for metrics. It is the stable part.
- **`hint`** for whoever reads the log or the support ticket. It is the part that says what to change.
- **`field`** when the error is shown beside a form, so the message lands on the input at fault.
- **`status`** for choosing your own HTTP status when you proxy the call. Leave `undefined` as its own case.
- **`request`**, and the agent, session and turn ids involved, for correlating with the server's log and event stream.

```ts
type AppError =
  | { kind: "invalid"; field?: string; message: string; code: string }
  | { kind: "not_found"; code: string }
  | { kind: "busy"; code: string }
  | { kind: "unavailable"; code: string; cause: unknown }
  | { kind: "internal"; code: string; hint: string; request?: { method: string; path: string } }

function toAppError(error: unknown): AppError {
  if (!(error instanceof DispachError)) return { kind: "unavailable", code: "stream_interrupted", cause: error }
  if (error.status === undefined) return { kind: "unavailable", code: error.code, cause: error.cause }
  if (error.status === 404) return { kind: "not_found", code: error.code }
  if (error.status === 429) return { kind: "busy", code: error.code }
  if (error.status === 400) return { kind: "invalid", field: error.field, message: error.message, code: error.code }
  return { kind: "internal", code: error.code, hint: error.hint, request: error.request }
}
```

Two cautions. A `404` from a scoped key means "not found or not yours", deliberately indistinguishable, so do not render it as "this was deleted". And `message` was written for the operator who configured the agent; what an end user should see is your application's sentence, chosen by `code`, with the hint kept in your logs. The [error code reference](../reference/error-codes.md) lists what each code means.

A turn that failed after it was accepted does not reach this mapping at all, because `send()` already resolved. Its failure is on the turn: `status: "error"` and `errorCode` on `get()`, or an `error` event and `turn.end` with `reason: "error"` on the stream. Map those from the turn record, with the same fields.
