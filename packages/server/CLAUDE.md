# CLAUDE.md — packages/server

Gotchas specific to the HTTP/SSE/WS server (`packages/server`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **`Bun.serve`'s `idleTimeout` defaults to 10 seconds and will kill your SSE streams.** The
  heartbeat is 15 s, so the server closed its own event streams before the first keep-alive frame —
  printing `[Bun.serve]: request timed out after 10 seconds` and closing *cleanly*, which a client
  reads as "the turn ended". No test saw it, because a test reads a stream to completion in
  milliseconds. `serve.ts` derives the timeout from `HEARTBEAT_MS` so the two cannot drift, and
  there is now a test that holds an idle stream past the old cutoff. **Run the binary.**
- **`TurnStreams.attach` does not create a buffer, and must not learn to.** A caller that starts a
  turn and attaches in the next statement arrives before the first event, so it calls `open(turnId)`
  first. Creating one inside `attach` would make a typo'd turn id indistinguishable from a real one
  and leave the client tailing an empty stream forever.
- **`GET /v1/agents/:id/context` calls `Agent.previewContext`, which calls `assembleContext` with
  the same arguments `send` does.** A server that rebuilt the argument list would answer a question
  about a prompt nothing uses, and would drift the first time a slot moved.
- **A refusal's code and hint belong on the schema, not in the route.** Nine routes each validated
  their body with `typeof` checks carrying their own code and a well-argued hint, and that is
  precisely what made the wire surface undescribable from outside a route — a generated reference
  would have had to restate all nine. Zod 4's `.meta()` carries them, `parseBody` reads the failing
  field's metadata to rebuild the same `ErrorDetail`, and `z.toJSONSchema` puts them in the document,
  so the reference names the error code a bad value produces. Two traps inside that. A field with
  nothing specific to say must get **no code**, never a neighbour's — `sessionKey` carrying
  `message_text_required` reports a text error for a session key, which is a lie about which field
  is wrong. And the metadata lookup has to walk the **whole** path, including into a record's value
  type: reading `shape[path[0]]` reported `provision_answers_required` for an answer that was
  present and the wrong type, and "required" for a value somebody sent is the same lie.
- **A generated reference is safe where a hand-written one is not, and the distinction is what to
  check.** `09-API-GUIDE.md` refuses "a third description of a surface that already has two"; that
  argument is about a description nothing checks. Derive paths from `Router.routes()` — whose
  docstring already says a hand-kept copy "is right when it is written and wrong at the next
  addition" — derive bodies from the schemas, and guard the one hand-written part (a summary per
  route) in **both** directions. A summary for a route nothing registers is worse than a missing
  one, because a reference describing an endpoint that answers 404 looks authoritative.
- **A capability injected by `serve` is injected in the container too, so "the image passes none" is
  a claim to check rather than state.** It was written twice — for `resolveAgent` and again for
  `provision` — and was false both times. What actually keeps provisioning out of the container is
  the loopback gate, because its `CMD` binds `0.0.0.0`: a fact about what was bound rather than
  about what somebody remembered to omit, which is the better mechanism anyway. Read the Dockerfile
  before writing a containment sentence.
- **A gate on "is this local" reads the bind, never the request.** `Host` is attacker-controlled and
  a separate option could disagree with what was actually bound, so the provisioning gate reads the
  origin policy's host — the bind `serve` performed. An **absent** policy reads as *not* local: a
  handler mounted inside somebody else's router is exactly the case that must not get a filesystem
  write for free.
- **A walk down the defaults lists only the questions the defaults reach.** `GET /v1/provision` was
  generated from `nextQuestion` — which is what made it drift-proof — and served thirteen of eighteen
  steps, omitting **every credential but the model key**, because `nextQuestion` skips a question whose
  opening answer was never given. A browser could ask for `telegram: connected` and not for its token,
  and write an agent whose `.env` needs a terminal visit before it starts. Explore the branches
  breadth-first, attribute each new step to the branch that opened it (`requires: {step, value}`),
  restore order from `STEP_ORDER`, and seed each branch with the **whole path** taken to reach it —
  seeded with `webBackend` alone, `nextQuestion` skips it, because it is a question only for somebody
  who already said `web: search`.
- **A value shaped for a renderer is not a value shaped for a caller, and serving one as the other is
  invisible until something consumes it.** A menu `Question` carries `fallback: "1"` — a 1-based index
  `validateAnswer` accepts from a terminal and that matches no `choices[].value`, so a `<select>` built
  from the served choices had no selectable default. The deeper half: the walk fed that index back to
  **itself**, `presetById("1")` answered `undefined`, and `model` and `baseUrl` were therefore served
  with *empty* defaults where the terminal offers a real model id and endpoint. Resolve through the
  same validator the route applies to the answer, so a served default cannot be a value the route would
  reject — one fix repairs the control, the defaults, and every branch test comparing against an index.
- **An answer accepted by a route and read by nobody is worse than a missing field.**
  `POST /v1/agents {"answers":{"daemon":"service"}}` answered **201 and installed no service** — it is
  in `FLAG_FOR`, so it validated and landed in `answers`, and only `init.ts` ever reads it.
  `skills: "find"` is the same with a louder promise: the terminal mounts a catalogue picker, while
  over the wire it wrote `skills/.keep` — byte-identical to `none` — under a label offering to search
  440+ skills. Both refused by name now, from **one map each that the step list also reads**, so a
  question the route rejects is never offered. Hard rule 8 from inside a route that reports success.
- **A scope is a boundary only where a caller cannot decline it, and the omission is the attack.**
  `?agentId=` on `/v1/events` is a filter a caller *chooses*; the scope is not. The widest hole in the
  surface was reached by **leaving a parameter out** — `/v1/events` and `/v1/ws` with no agent named
  are the firehose, so a key narrowed to one agent read every other agent's turns, prompts and tool
  calls without asking for anything. `POST /messages` is the mirror: the session key arrives in the
  **body**, so a caller names a conversation they may never have seen. Anywhere a scope is enforced,
  ask what the request looks like when the field is simply absent.
- **Out of scope answers `404`, never `403` — and a capability refusal is the one exception.** A
  refusal that confirms existence turns a key narrowed to one tenant into a directory of the others,
  so an out-of-scope agent answers byte-identically to an imaginary one, **code included**. A
  capability refusal is `403` because it discloses nothing about what exists, only about what this
  credential may do: a `404` there would tell somebody holding a read-only key that the agent they
  are plainly reading had vanished. Listings **filter** rather than refuse, because a listing is how
  a client discovers what it can reach — and the half that is easy to miss is that
  `GET /v1/agents`' stopped rows come from `agentState` rather than `runtime.list()`, so filtering
  only the hosted ones leaks every disabled agent's id.
- **A required field on the route is the mechanism; a table beside the router is the bug.**
  `router.add` takes a required `capability`, the same shape as `CommandSpec.inSession` — a new route
  cannot be registered without deciding. TypeScript enforces presence and **cannot check the value**,
  and the first pass over 39 routes got three wrong in ways that compile perfectly: `POST /messages`
  required `admin` (so no chat-scoped key could send anything) and two GETs required nothing at all.
  The assignment is therefore documented in `04-SPEC-WIRE.md` and checked both ways, plus a shape
  assertion that nothing mutating is `read` or `open`. Related, from the audit itself: **bound a
  source scan by the *next* match, not by matching parentheses** — a balanced scan has to understand
  template literals to know which `)` closes a call, and the version that did not found 18 of 39
  routes and reported the rest as fine.
- **`instanceof`'s sibling for credentials: one authenticator, or the two surfaces disagree.**
  `/v1/ws` compared `?token=` against the configured token alone, so an operator key authenticated
  every route *except the socket* — undocumented, and not a decision. `createHandler` returns the
  dispatcher with its authenticator attached precisely so `serve.ts` composes no second copy of the
  rule, which is how the divergence happened. The credential travels in `Sec-WebSocket-Protocol`
  (`new WebSocket(url, ["dispach.bearer", key])`) because a browser cannot set headers on a handshake
  and a credential in a URL lands in an access log, a `Referer` and anything that proxies — and the
  server must **echo** the chosen subprotocol or the browser closes the socket with no readable
  reason. One trap found by running the suite: a **claim** must skip the capability check, because
  `authorise` has already restricted it to `POST /v1/keys` and nothing else; layering `admin` on top
  broke the entire bootstrap, which is the one flow that has to work on a server with no credentials.
- **Absence of a scope must be byte-identical to the behaviour before scopes existed, and an empty
  set must not be.** All fields absent means an unscoped key — which is what keeps a key a credential
  for a *server* rather than for an agent, so `operator_keys` still has no `agent_id` and
  `purgeAgent` still leaves it alone. An **empty** `can` is honoured as written: a key that may do
  nothing is coherent, and promoting it to everything would be the worst available reading. Expiry
  rides the same query that hides a revoked key, so expired, revoked and wrong all answer the same —
  "expired" would date a leaked credential and "revoked" would confirm it had once been real. A scope
  naming an agent this server does not hold is **refused at mint**, because a credential that
  authenticates and reaches nothing is indistinguishable from a working one until it is used.
