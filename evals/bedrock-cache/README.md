# Bedrock: the history cache marks, and the Nova rule that keeps them legal

Decision 18.1 marks two cache points inside the history: the end of the prior history and the end of
the turn before the last. In a tool loop on Claude or Nova the prior history ends on the current turn's
tool results, so a mark lands on a message carrying a `toolResult`. **Nova refuses a `cachePoint` in such
a message; Claude takes it.** `packages/model-bedrock/src/request.ts` therefore skips the point on Nova
there, and takes one out when a tool result merges into a Nova message that already holds it. This
measures both halves live: that development's requests are accepted, and that the rule is protecting
something real.

```bash
bun run eval:bedrock-cache     # reads AWS_PROFILE and AWS_REGION from .env
```

## Method

A scripted conversation of eight turns with ten tool steps (one to three calls each, JSON order records
and policy files as results) is replayed step by step. Every step's prompt is assembled through the
**real** `assembleContext` and built by the **real** Bedrock request builder, sent with `maxTokens: 48`,
and the reply discarded. The tool calls and results come from the script, so every arm sends the same
conversation. Each arm's static prefix carries its own nonce, so no arm reads another's cache entries.

| Arm | Marks | Request builder |
| --- | --- | --- |
| `nova-dev`, `claude-dev` | development's (static + H1 + H2) | development's, through `bedrockTransport().create` |
| `nova-main`, `claude-main` | v0.2.14's (static prefix only; no skill is loaded here) | `origin/main`'s `request.ts`, loaded from git |
| `nova-unguarded` | development's | `origin/main`'s — 18.1 without the Nova rule |
| `probe` | one `cachePoint` placed by hand in a `toolResult` message | sent raw |

## Results

`eu-west-2`, 2026-11-28, `global.amazon.nova-2-lite-v1:0` and `eu.anthropic.claude-haiku-5-5`, 16
requests per arm. Token figures are Converse's `metadata.usage`.

| Arm | Accepted | Max points | Points in a tool result | Uncached | Cache read | Cache write | Hit ratio |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `nova-dev` | **16/16** | 4 | 0 | 7,150 | 53,139 | 17,304 | 68.5% |
| `nova-main` | 16/16 | 2 | 0 | 18,632 | 36,313 | 22,648 | 46.8% |
| `nova-unguarded` | **8/16** | 4 | 8 | — | — | — | — |
| `claude-dev` | **16/16** | 4 | 15 | 62 | 97,653 | 14,319 | 87.2% |
| `claude-main` | 16/16 | 2 | 8 | 62 | 92,517 | 19,439 | 82.6% |

- **Development is accepted on both models**, never sends more than Converse's four points, and on Nova
  puts none in a tool-result message.
- **The rule is load-bearing.** Development's marks through v0.2.14's builder failed every request whose
  prior history ended on a tool result — 8 of 16, each with `ValidationException: Malformed input request:
  #/messages/N/content/M: extraneous key [cachePoint] is not permitted`. The hand-placed probe was refused
  with the same message. Without `request.ts`'s change, 18.1 would have broken every second step of a
  tool loop on Nova.
- **The marks pay on both models.** On Nova, uncached input fell from 18,632 to 7,150 tokens over the
  session and the hit ratio rose from 46.8% to 68.5%: from turn 3 on, v0.2.14 re-sent the whole history on
  every tool step, where development read it. On Claude, cache writes fell from 19,439 to 14,319 (−26%)
  and reads rose; Claude's rolling tail point already caught most of the history, so the gain is smaller.

## What this does not show

- **Sixteen requests, one session, one run.** A shape and an existence proof, not a rate.
- **No skill is loaded**, so the skill-mark trade-off 18.1 describes is not exercised here.
- **Two Nova requests per arm report zero usage** (turns 3 and 6, step 1). Not a stream bug: with
  `maxTokens: 48` Nova's tool call is cut off mid-arguments, it stops with `malformed_tool_use`, and Bedrock
  reports `inputTokens: 0` on that stop. They count as accepted and contribute nothing to the token columns.
- **Dollar figures are estimates** at assumed list prices (in `results.json`): about $0.04 for the whole
  run, under two cents per arm.
