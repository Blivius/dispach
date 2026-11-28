# History cache marks: does the next turn read the conversation from the cache?

Decision 18.1 adds two cache marks inside the history: **H2** at the end of the prior history, so a
turn writes its prefix for the next turn to read, and **H1** at the end of the turn before the last,
where the previous turn's H2 was, because a provider looks back only about twenty positions for an
earlier entry. The claim it makes is narrow: without them, the first call of every turn paid the
cache-*write* price for the whole history again. This eval measures that claim, nothing wider.

```bash
bun run eval:history-cache                    # claude-haiku-5-5, two repeats, ~$0.64
bun run eval:history-cache -- --repeats 1 --model claude-sonnet-5-5
```

Needs `ANTHROPIC_API_KEY`, read from this repository's `.env`.

## Method

`scripts/eval-history-cache.ts` plays one synthetic, tool-heavy session: 15 turns, native tool
calls, JSON and shell observations, 47 tool-calling steps. Two turns (6 and 11) run 12 and 11 steps,
so each spans more than twenty positions on its own, the case H1 exists for. It is played step by
step, the way `runTurn` plays it. Each step's prompt is built by the real `assembleContext` with
`traceAfterInput` and a constant reminder after the history, and sent through the real
`ANTHROPIC_MESSAGES_TRANSPORT`, so the four-marker cap and the rolling tail marker are the shipped
ones. The reply is discarded (`max_tokens` 16, thinking off). Only `input_tokens`,
`cache_read_input_tokens` and `cache_creation_input_tokens` are read.

Two arms over byte-identical prompts:

- **after**: the messages exactly as `messagesOf` marks them on this branch.
- **before**: the same messages with every history mark removed and the skill mark restored, which
  is v0.2.14's marking (the static prefix and the skill). It is derived by editing the marks, not by
  checking out the old code, because 18.1 changes the marks and nothing in the prompt.

There are two variants. **base** has no skill. **skill** has an active skill and a knowledge entry
that changes every third turn, which is the trade-off 18.1 names: with both history marks present the
skill mark is dropped, so on a turn where knowledge changes, H1 misses and the skill is written again.

Every run starts its static prefix with its own nonce, so no arm, variant or repeat can read
another's cache entries. A run's calls are sequential and seconds apart, inside the 5-minute TTL.
Cost uses Claude Haiku 5.5's list prices: $0.10/MTok input, writes 1.25×, reads 0.1×, $0.50/MTok
output. The session is sized so the largest prompt (92,603 tokens) stays under the 100K-token tier.

## Results

`claude-haiku-5-5`, 2026-11-28, two repeats per arm. Token counts were identical across repeats.

Per session (62 calls):

| Variant | Arm | Cache read | Cache write | Hit rate | First-call hit rate | Cost |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| base | before | 2,234,811 | 634,144 | 77.9% | 6.2% | $0.1021 |
| base | after | 2,698,041 | 170,914 | 94.0% | 85.6% | $0.0489 |
| skill | before | 2,322,588 | 636,781 | 78.5% | 9.2% | $0.1033 |
| skill | after | 2,662,956 | 296,413 | 90.0% | 65.4% | $0.0642 |

Uncached input was 154 tokens per session in every arm: the rolling tail marker puts nearly the
whole prompt either in a write or a read, so the cost lies in which of the two it is.

**base: cache writes fall 73% and the session costs 52% less.** The before arm already reads 78% of
its tokens from the cache, because the rolling marker lets each step of a turn read the steps before
it. That was true at v0.2.14. The difference is concentrated in the **first call of each turn**:

| Turn | before: read / write | after: read / write |
| ---: | ---: | ---: |
| 2 | 2,585 / 414 | 2,585 / 414 |
| 5 | 2,585 / 12,943 | 10,302 / 5,226 |
| 6 | 2,585 / 13,024 | 15,418 / 191 |
| 7 | 2,585 / 35,116 | 15,496 / 22,205 |
| 8 | 2,585 / 36,997 | 37,600 / 1,982 |
| 12 | 2,585 / 69,319 | 50,192 / 21,712 |
| 15 | 2,585 / 79,387 | 79,957 / 2,015 |

Before, every turn reads only the static prefix (2,585 tokens) and writes the whole history again.
After, a turn writes roughly the previous turn's own content and reads the rest. On a turn that
follows an ordinary one, almost nothing is written: 191 tokens at turn 6, 175 at turn 11.

**H1 lands where it should.** Turns 7 and 12 follow the two long turns. Each reads up to the end of
the turn before the long one (15,496 and 50,192 tokens, the position the previous turn's H2 was
written at), then writes the long turn once (22,205 and 21,712). That is the lookback case H1 was
added for: from the end of the history, a provider walking back twenty positions would not reach an
earlier entry across a 12-step turn.

**skill: the trade-off is real and smaller than the gain, with 38% saved per session.** On the four
turns where the knowledge entry changes (4, 7, 10, 13), both arms re-write the history, because
knowledge sits ahead of it. On turns 10 and 13 the after arm reads 2,586 tokens where the before arm
reads 3,968: without the skill mark, the skill's ~1,400 tokens are written again, as 18.1 says. Every
other turn reads the history in the after arm and re-writes it in the before arm.

## What this does not show

- **Answer quality.** The prompt is byte-identical in both arms, so there is nothing to compare.
- **Other providers.** DeepSeek caches by prefix and ignores the marks, since chat-completions sends
  them only for Claude on OpenRouter. A DeepSeek control arm was attempted and refused: in thinking
  mode `deepseek-v4-pro` requires each assistant tool-call turn to replay its `reasoning_content`, and
  a synthetic transcript has none. Bedrock, Nova's tool-result rule included, is not measured here.
- **Gaps longer than the TTL.** A conversation resumed after more than five minutes starts cold in
  both arms.
- **H1 and H2 separately.** No arm keeps one mark without the other. The turn 7 and 12 rows show H1
  doing what it is for, but its separate contribution is not a number here.
- **Other session shapes.** The saving depends on how much of a turn is its first call. A session of
  many short turns gains more than this one, and a session of one long turn gains nothing.

## Files

- `results.json`: every call of every run (prompt, uncached, read, write, output, markers sent), the
  per-turn first-call averages and the totals above.
