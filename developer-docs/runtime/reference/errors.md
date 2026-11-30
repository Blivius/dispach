# Errors

Every API failure has a stable machine-readable `code`, a human-readable `message`, and a `hint` that explains the likely corrective action. A failure about one request field also names it in `field`.

```json
{
  "error": {
    "code": "agent_not_found",
    "message": "No agent \"milo\".",
    "hint": "Check the id — it is case-sensitive, and a session key includes its channel segment."
  }
}
```

Treat `code` as the application branch and `message` or `hint` as diagnostic text. Do not parse prose.

Every code, with its status or hint and where it is raised, is in [Error codes](error-codes.md), generated from the source. The [HTTP API reference](../../reference/README.md) names the code each invalid request field produces.

| HTTP status | Typical action |
| --- | --- |
| `400` | Fix the request shape, an invalid field, or a configuration that fails validation |
| `401` | Supply a valid operator key |
| `403` | Use a key whose `can` includes the capability the route needs. A key scoped away from an agent gets `404`, not `403`, so a refusal does not confirm the agent exists |
| `404` | Refresh the addressed agent, turn, session, or resource |
| `409` | Resolve state conflict; do not blindly overwrite or duplicate work |
| `429` | Back off or address configured capacity and token limits |
| `500` | Record the code, message, hint, and relevant IDs before retrying |
| `501` | The server was composed without the capability the route needs, such as a provisioner, a credential writer, or templates; use a server that provides it |
| `503` | `GET /v1/ready` while the server is still starting (retry until `200`) or draining for a stop |

A message sent with an `Idempotency-Key` header is safe to retry: the same key with the same text and session answers `200` with the first turn's id and `replayed: true`, and nothing runs again. The same key with different text or a different session is `409 idempotency_key_reused`. Keys are remembered for 24 hours, per agent. A disconnected turn stream is not a failed turn; reattach before deciding whether to retry the original message.

The typed client throws structured errors with status and code. Preserve those fields when mapping them into your application's error model.
