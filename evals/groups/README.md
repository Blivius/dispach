# Tool groups, measured: fewer tokens per call, not per task, on a small catalogue

Decision 18.2 shipped `tools.groups` with this measurement owed: pinned tools held out of the request
until a conversation needs them should cut what a request carries without costing the task. This is
that measurement, on one frontier endpoint and a nine-tool catalogue.

```bash
bun run eval:groups                                   # MODEL_ID / MODEL_BASE_URL / MODEL_API_KEY
bun run eval:groups -- --repeats 3 --dialects native,nlt --concurrency 10 --out evals/groups/results.json
```

## Method

Two arms, same tasks, same endpoint, same prompts. Every task is a real conversation through the real
runtime (`Runtime.create` and `Agent.send`, with the real `turnCatalogue`, `activeToolGroups`,
`tools_load` and missed-set nudge). The tools are mocked; the model is not. Scoring runs to the end of
the turn, because `tools_load` takes effect on the *next* step, so a first-step scorer would count the
feature's cost and none of its recovery.

| arm | catalogue |
| --- | --- |
| `full` | all nine tools in every request |
| `grouped` | `mail` (2 tools), `crm` (2) and `calendar` (2) in `tools.groups` with keywords; `notes_search`, `weather_get` and `now` ungrouped |

30 tasks in five categories, 6 each: `keyword_hit` (the message names a keyword), `keyword_miss` (needs a
grouped tool, no keyword: "What did John say yesterday about the contract?"), `ungrouped`, `chit_chat`
(needs no tool) and `follow_up` (two turns; the second has no keyword and needs the set the first loaded).

A task passes when every turn called its expected tool with arguments naming what the request named,
or, for a turn needing nothing, called no task tool. `tools_load` is never a task tool: a chit-chat turn
that loads a set still passes, and the set is counted as a **wrong load**. Token figures are the
endpoint's own `prompt_tokens`; a call whose usage was not reported would be left out and counted, and
there were none.

## Results: deepseek-v4-pro, 30 tasks × 3 repeats, 2026-11-28

| arm | success (95% CI) | prompt tok / call | prompt tok / task | cache-hit share | steps / task | cost / task |
| --- | --- | --- | --- | --- | --- | --- |
| native `full` | 90/90 (96–100%) | 1,915 | 4,659 | 0.59 | 2.4 | $0.00235 |
| native `grouped` | 90/90 (96–100%) | **1,616 (−16%)** | 4,416 (−5%) | 0.53 | 2.7 | $0.00246 (+5%) |
| nlt `full` | 88/90 (92–99%) | 1,458 | 3,370 | 0.82 | 2.3 | $0.00150 |
| nlt `grouped` | 86/90 (89–98%) | 1,312 (−10%) | 3,557 (+6%) | 0.79 | 2.7 | $0.00221 (+47%) |

Run to run: native 30/30/30 in both arms; nlt `full` 29/30/29, `grouped` 28/29/29. Cost uses the prices
passed with `--prices` (0.55 / 0.14 / 2.19 $ per million input / cache-hit / output); they are an
assumption, not a quote, and only the ratios between arms carry. Whole run: $0.77.

By category, native:

| category | `full` prompt / call | `grouped` prompt / call | `grouped` steps (`full`) | loads |
| --- | --- | --- | --- | --- |
| keyword_hit | 1,891 | 1,655 | 2.33 (2.33) | 0 |
| keyword_miss | 2,013 | 1,711 | 3.56 (2.50) | 18 |
| ungrouped | 1,768 | 1,238 | 2.00 (2.00) | 0 |
| chit_chat | 1,714 | 1,226 | 1.00 (1.00) | 0 |
| follow_up | 1,985 | 1,765 | 4.78 (4.33) | 12 |

## What it shows

- **Nothing was lost on native.** 90/90 in both arms, every keyword miss recovered through `tools_load`
  (18 loads, one per miss), and every follow-up's second turn started with the first turn's set already
  in the request (18/18). The missed-set nudge never fired: the model loaded the set itself every time.
- **The saving is real per call and small per task, here.** The withheld schemas are ~490 tokens (the
  chit-chat delta, a one-step turn). A keyword miss pays an extra step for `tools_load`, and the
  catalogue changing mid-conversation costs cache hits (0.59 → 0.53), so on this catalogue a task costs
  about the same, 5% more on native. The per-call figure is what scales: a group withholding thousands
  of tokens of schemas (one Composio toolkit can) saves that on every call of every conversation that
  never needs it, while the extra step stays one step.
- **Under NLT a load costs more than it saves on a catalogue this small.** The catalogue is prose in the
  prompt and caches well (0.82), so withholding it saves less, while the extra step adds output tokens
  (358 → 641 per task). Success is inside the noise (CIs overlap).
- **Wrong loads are rare and cheap.** Six set loads in 90 native tasks that the task did not need: three
  are the keyword working as designed ("Explain what a CRM is" names `crm`), three are the model loading
  `calendar` or `crm` in two of the "reply that I'll call him tomorrow" follow-ups. Each costs only that
  set's tokens for the rest of the session. NLT had none.

## What it does not show

- **One endpoint and one small catalogue.** The success result is the transferable half. Decision 4.3's
  claim is about small models, and this is a frontier one.
- **NLT failures here are mostly not about groups.** Five of the six NLT failures are the model writing a
  call in an invented format (`<invoke name="…">`, `<##action_start##>`, or `tools_load` / `mail_search`
  blocks without the `ACTION:` header), and it happens in the `full` arm too. That text reached the reply
  without a repair, which looks like a gap in the NLT parser's backstop and is worth its own look.
- **The "set still loaded next turn" figure is native-only.** It reads the request's `tools` parameter,
  which NLT does not send.
- **A first run was discarded** because of fixture bugs that failed both arms alike: the calendar mock
  put a standup at the time two tasks asked to book, listed the lunch a task asked to add, and the agent
  had no date tool. All three are fixed in the script; the numbers above are from the second run.
