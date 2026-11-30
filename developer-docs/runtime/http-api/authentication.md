# Authentication

A Dispach server accepts two kinds of bearer credential: the server token, which lives in the environment and belongs to whoever deployed the process, and operator keys, which are minted over the API and can be revoked without a restart. Both travel in the same `Authorization` header and go through one authenticator, which serves the HTTP routes, the SSE streams and the WebSocket handshake alike. A key carries no identity: there is no username, password or role, only a label and an optional scope. What a scope narrows is on [Scopes and capabilities](scopes-and-capabilities.md).

## Two credentials

| | Server token | Operator key |
| --- | --- | --- |
| Where it comes from | The environment variable named by `server.tokenEnv` (default <!-- fact:default:server.tokenEnv -->DISPACH_API_TOKEN<!-- /fact -->) | `POST /v1/keys` |
| Reach | Every route, every agent, every capability | Every route, unless minted with a scope |
| Revocable over the API | No | `DELETE /v1/keys/{keyId}` |
| Expiry | None | Optional, `scope.expiresIn` at mint |
| Stored | Nowhere but the environment | A SHA-256 fingerprint; the secret is never stored |

The server token is a first-class credential, not a bootstrap step. A platform that calls a container server-to-server keeps using it after a person has minted a browser key, and no API route can revoke it, because a route that could would let one caller lock the operator out of their own deployment. Changing it means changing the variable and restarting `serve`, which reads it once at boot.

Operator keys exist so that a browser session, a tenant's backend or a peer agent can hold its own credential that can be revoked on its own. Hand those callers a key, never the server token: the token is the one secret that cannot be rotated without a restart, and every scheduled caller shares it.

A server with no token is allowed only on loopback. `serve` refuses a non-loopback bind without one (`server_public_without_token`), because a public bind with no token exposes every route to anyone who can reach the port and behaves exactly like a safe one until somebody finds it.

## How a request is authenticated

The server reads `Authorization: Bearer <credential>` and tries three things in a fixed order:

1. **The server token.** Compared directly, with no database read, so server-to-server calls never touch the store.
2. **An operator key.** The presented string is hashed and looked up by fingerprint in one indexed read. The lookup returns only a key that is neither revoked nor expired.
3. **The boot claim**, if this process printed one. It authenticates `POST /v1/keys` and nothing else ([below](#bootstrapping-the-first-key)).

The order does not depend on what the string looks like. Keys begin with `dispach_`, which makes a leaked one recognisable to a secret scanner, but the server never routes on that prefix, so a server token that happens to start the same way still works.

Anything else is `401 unauthorized`:

```json
{
  "error": {
    "code": "unauthorized",
    "message": "Missing or invalid bearer token.",
    "hint": "Send Authorization: Bearer <token>, where the token is either the value of the variable named by server.tokenEnv or an operator key from POST /v1/keys. A revoked key, an expired one and a wrong one answer the same way on purpose."
  }
}
```

A missing header, a wrong token, an unknown key, a revoked key and an expired key all produce this same body. Distinguishing them would tell an attacker that the request shape is right, and "revoked" in particular would confirm that a leaked string had once been a real credential. A client cannot tell from the response which of these happened; `GET /v1/keys` on a working credential can.

Some paths take no credential at all: `/v1/health`, `/v1/ready`, `/v1/openapi.json`, `/docs`, the web console's page and assets, and inbound channel webhooks under `/v1/channels/`. The [overview](README.md) lists them. A plugin route can also declare itself open.

## Minting, listing and revoking keys

All three routes need the `admin` capability, which the server token always has.

```http
POST /v1/keys
Authorization: Bearer <server token or admin key>
Content-Type: application/json

{ "label": "my browser" }
```

```http
201 Created

{
  "keyId": "k_mx36if2vip1o4xmz",
  "label": "my browser",
  "createdAt": "2026-11-30T11:22:42.775Z",
  "secret": "dispach_fx7g3ynm3sd9vx47as1gpjwnxnqf81w7"
}
```

`secret` appears in this response and nowhere else. The server stores only its SHA-256 fingerprint, so no later call can return it; a lost secret means minting a new key. `label` is required (`key_label_required`) and is at most 64 printable characters on one line (`key_label_invalid`), because it is the only thing that distinguishes two keys in a listing. An optional `scope` narrows the key; its fields are on [Scopes and capabilities](scopes-and-capabilities.md#the-scope-fields).

`keyId` is not derived from the secret. It is what the listing shows and what revocation names, so it ends up in logs and URLs where the secret must never be.

`GET /v1/keys` lists every key on the server, newest first, revoked ones included with their `revokedAt`, and never a secret. Each row has `lastUsedAt`, written at most once a minute per key, so a live credential can be told from a forgotten one. From a terminal, `dispach credential create`, `credential list` and `credential revoke` call the same routes.

`DELETE /v1/keys/{keyId}` revokes a key and answers with the revoked record. Revocation is permanent and idempotent: revoking a key that is already revoked answers `200` with the original `revokedAt`, and only an id that never existed is `404 key_not_found`. The authenticator reads the key on every request, so a revoked key fails from the next request on.

A key cannot be edited. To change a key's scope or label, mint a new one and revoke the old one.

## Bootstrapping the first key

Minting a key needs a credential, and on a new server none exists yet. The answer is a **claim**: a single-use ticket that `serve` prints at boot. Reading the server's own log output confers first ownership. That is a real privilege boundary rather than a shortcut, because anyone who can read `docker logs` can already read the agent's conversations, and a claim cannot be guessed by anyone who has not seen the line.

`serve` prints a claim when no unrevoked key exists, or when started with `--claim`:

```
  open once to claim this server:
    http://127.0.0.1:7420/?claim=dispach_…
    without a browser: curl -sX POST http://127.0.0.1:7420/v1/keys -H 'Authorization: Bearer dispach_…' -H 'content-type: application/json' -d '{"label":"my browser"}'
```

The URL opens the web console, which removes the claim from the address bar on arrival and exchanges it with a `POST`. A `GET` that spent the ticket could be burned by a chat client's link preview before the person clicked it, so loading the page spends nothing. The `curl` line is the same exchange for a headless box, a CI step, or a platform minting its own first key.

The claim's rules:

- **One route.** It authenticates `POST /v1/keys` and no other method or path. Presented to `GET /v1/keys` or any other route it is an ordinary `401 unauthorized`, so it cannot be used to read the key list before exchanging itself.
- **One use.** The first successful exchange spends it; the next answers `401 claim_spent`. Two exchanges racing each other produce one key and one `claim_spent`.
- **Spent after validation.** A request with a bad label answers `400` and leaves the claim live, so the exchange can be retried.
- **Held in memory.** The claim is never written to the store and dies with the process. A claim from an earlier boot is a string this process has never seen and answers `401 unauthorized`, not `claim_spent`. The next boot prints a new one while no unrevoked key exists.
- **Never spent by accident.** A `POST /v1/keys` that authenticates with the server token or a key leaves the claim unspent.

```mermaid
sequenceDiagram
    participant O as Operator
    participant S as serve
    participant DB as Store
    O->>S: start serve
    S->>DB: count unrevoked keys
    DB-->>S: 0
    S->>S: mint claim in memory
    S-->>O: print claim URL and curl line
    O->>S: POST /v1/keys, Bearer claim
    S->>S: validate body, then spend claim
    S->>DB: store fingerprint of new secret
    S-->>O: 201 with keyId and secret
    O->>S: POST /v1/keys, Bearer claim again
    S-->>O: 401 claim_spent
    O->>S: GET /v1/agents, Bearer key
    S->>DB: look up fingerprint
    S-->>O: 200
```

### The first key closes a token-less server

A loopback server started without a token answers every route without a credential, which is the supported local setup. Minting the first key changes that: from then on, every route except the open paths needs a credential. Without this, a browser could show a key-management page on a server that every process on the machine can reach unauthenticated, which looks protected and is not. `serve` says so under the claim line: `the first key closes this server`.

The switch latches. Revoking the last key does not reopen the server, because a revocation whose real effect was to remove authentication from every route is not what anyone revoking a credential is asking for. A server meant to stay open is one that never had a key.

Two consequences follow:

- **Losing the only key on a token-less server** leaves no credential that works. Restart with `dispach serve --claim` to print a new claim. That flag confers nothing new: anyone who can run `serve` on the machine already holds the store file.
- **An expired key still counts.** The latch and the claim both count keys that are not revoked, so a server whose only key has expired stays closed and prints no claim at boot. Use `--claim`, or revoke the expired key before restarting.

## Presenting a credential

Every surface reads the same credential through the same authenticator, so a key that works on one works on all of them, with the same scope.

| Surface | Where the credential goes |
| --- | --- |
| HTTP routes | `Authorization: Bearer <credential>` |
| SSE streams (`GET .../turns/{turnId}/stream`, `GET /v1/events`) | `Authorization: Bearer <credential>` on the `GET` |
| WebSocket `GET /v1/ws` | `Sec-WebSocket-Protocol: dispach.bearer, <credential>` |

SSE routes are ordinary `GET` requests and accept the header only. A browser's `EventSource` cannot set headers, so a browser reads a stream with `fetch` and the response body instead; [Turns and streaming](turns-and-streaming.md) shows the frames.

A browser cannot set headers on a WebSocket handshake either. It can offer subprotocols, which the browser sends as a header on the caller's behalf:

```js
new WebSocket("ws://127.0.0.1:7420/v1/ws", ["dispach.bearer", key])
```

The server echoes `dispach.bearer` as the chosen subprotocol, without which a browser closes the socket at once. The handshake needs the `read` capability, and each frame that starts or stops a turn needs `chat`. Frames and close codes are on [WebSocket](websocket.md).

### Never put a credential in a URL

A query string lands in access logs, in `Referer` headers and in every proxy between client and server. No HTTP or SSE route reads a credential from one. `/v1/ws` still accepts `?token=` for older clients and treats it as deprecated; when a handshake offers both, the subprotocol wins. New clients should not use it.

The claim URL is the one credential the server itself puts in a URL, and it is a deliberate exception: it is good for one exchange, dies with the process, and yields a key that can be revoked from the page it opens. The page removes it from the address bar on arrival, which narrows the window without closing it. A link-expanding chat client that saw the URL has seen the claim.

## Where to go next

- [Scopes and capabilities](scopes-and-capabilities.md): narrowing a key to agents, sessions, capabilities and a participant.
- [Browsers, CORS and webhooks](browsers-cors-and-webhooks.md): origin and `Host` checks, and which credential to give a page.
- [Reliability and errors](reliability-and-errors.md): the error envelope and retry guidance per status.
- [Security and trust](../concepts/security-and-trust.md#api-and-channel-access): how API access fits the runtime's wider trust model.

Every route and its request and response bodies are in the [HTTP API reference](../../reference/README.md). The binding rules are in the [Wire protocol specification](https://github.com/blivius/dispach/blob/main/docs/04-SPEC-WIRE.md#operator-keys).
