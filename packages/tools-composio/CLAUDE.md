# CLAUDE.md — packages/tools-composio

Gotchas specific to the Composio provider (`packages/tools-composio`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **`tools --warm` refreshes the slugs already in `pinned`, so it can never discover one.** A slug
  had to be known before it could be warmed and warmed before it could be pinned, and the only way
  in was composio.dev in a browser. Nothing said so, and an agent asked to connect a Gmail account
  spent 4,417 output tokens finding out. `composio_search` is the way in now; `--warm` is still
  right for a slug someone typed in by hand.
- **Composio's router is for discovery; schemas come from `GET /tools/{slug}`.** Every router-side
  schema surface is thin — `tool_schemas` in a search result *and* `COMPOSIO_GET_TOOL_SCHEMAS* both
  return`tool_slug` for `slug`,`input_schema` for `input_parameters`, and **no`tags` at all**.
  Caching one fails three ways silently: a pinned tool reaches the model with **no arguments**;
  everything is assumed mutating for want of a `readOnlyHint`, so reading your own inbox serialises
  and holds a write slot; and the map does not reliably hold every slug the same response
  recommends. The first live search tagged all eight hits "(changes things)",`OUTLOOK_GET_MAIL_TIPS`
  included.
- **A discovered tool becomes a pinned tool, never an executed one.** `composio_search` finds a slug
  and caches its schema, `config_set` writes it into `tools.pinned`, and a restart makes it ordinary
  — one hop, phase-scopable. That is why there is no `composio_execute(slug, args)`: it would make
  every Composio task two-hop forever, which is what decision 4.7 refuses. Discovery is setup and
  setup happens once, at a moment the person is already pausing to click an OAuth link.
- **A meta tool that puts tool calls inside its own arguments is a hole, not a convenience.**
  `COMPOSIO_MULTI_EXECUTE_TOOL` is not shipped for the same reason `exec` has no `env` map and
  `memory_write` no file argument: the policy engine matches a tool plus a policy arg, and a batch
  is invisible to it. `composio_connect` carries `policyArg: "toolkit"` so `deny
  composio_connect(slack)` is expressible. The live session exposes six meta tools, not the four the
  docs list — the extra two are a remote bash and a schema fetcher.
- **Composio's published reference and its live API disagree, and the live one wins.** The docs
  describe a `summary` with `active_connections`; the response has `{message, results}` and no
  `summary`, with the link at `results.<toolkit>.redirect_url`. A renderer written to the docs
  reports "no link" on a call that returned one — a failure shaped like success. Same lesson one
  layer down: the workbench argument is `code_to_execute`, undocumented, and `code` came back
  "Validation error". Read a field first, walk as a fallback, and verify against the endpoint.
