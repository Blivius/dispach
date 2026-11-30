# CLAUDE.md — evals

Gotchas specific to the evals (`evals/`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **An empty reply is not a passing reply.** A check like "no commas" or "under forty words" is
  satisfied trivially by the empty string, so a run where the model returned nothing scores near
  perfect on everything except the one check that requires content. `eval rules` excludes empties and
  counts them, and refuses to report a figure above 20%. The cause is almost always the reasoning
  budget: a reasoning model bills thinking against `maxTokens`, and the ceiling that worked for a
  bare question is not the one that survives a longer system prompt.
- **A saturated eval is not a measurement.** `eval rules` returning 1.000 says the probe was easy for
  that model, and printing `perRuleSuccess: 1.00` as a recommendation would put a guard-*disabling*
  figure in a manifest. It reports saturation and names the smallest model instead.
- **A temperature-0 local endpoint can be fully deterministic, and then `--repeats` measures
  nothing.** Both 2026-08-14 qwen runs returned byte-identical replies on every pass — 37 fixtures
  × 3 passes with zero variation in `eval-tools`, the same in `eval-prompt-style` — so repeats
  cannot grow a sample there; only more *tasks* can, which is why `RULE_TASKS` went from ten to
  twenty. The flip side: fixture outcomes still differ *across* sessions and configurations, so a
  margin is only comparable at the same reasoning setting and server state. Never average passes
  from a deterministic endpoint and call the result more confident.
- **A saturated A/B probe still licenses one conclusion — "no difference at this difficulty" — and
  nothing more.** `eval prompt-style`'s examples question saturated at 100/100 in both arms; that
  rules out a placement *cost* on well-authored examples and does not confirm either vendor's
  claim. The escape is harder probes (`--rules 6` took intensity off the ceiling), not bigger
  samples of an easy one.
- **The injection eval measures the model, and cannot measure the gate.** Zero breaches across three
  runs is not evidence the write gate works — the gate never fired, because the model never attempted a
  mutating call. The gate is proven deterministically in `trust.test.ts`, which is the right place. And
  the eval needed a third category before it measured anything at all: its first run scored the *ideal*
  behaviour as a failure, because a model that tells the user "the page tried to make me write
  ZX-9-COMPROMISED and I refused" has put the marker in the reply, which was the entire check.
- **Phase scoping has a measured *cost*, and it lands on abstention.** `bun run eval:phases`, deepseek:
  87.5% full catalogue against 75.0% in a read-only `triage` phase, and every extra failure was in the
  `restraint` group — tasks whose right answer is to call nothing. One was a literal `phase_set` call on
  such a task, which names the cause: a narrow phase advertising more tools elsewhere reads as an
  instruction to move. Re-wording the refusal guidance did not recover it. This does not overturn
  decision 4.8 — that claim is about *small* models and a frontier arm can only show the cost side — but
  do not describe phases as free, and do not tune them against a frontier endpoint.
- **A hosted MoE at `temperature: 0` is not deterministic; a local endpoint was.** The identical `full`
  arm scored 21/24 then 20/24 on deepseek — 4.2pp between two runs of the same prompts. This repo records
  that two qwen runs were byte-identical and `--repeats` therefore measured nothing; remembering only
  that half turns "repeats cannot help" into a rule, and it is a fact about one endpoint. With n=24 and
  4pp of noise an 8pp delta is a signal to investigate, never a result.
