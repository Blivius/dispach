# Tools, skills, and plugins

Dispach resolves capabilities at startup so each turn sees a known, validated tool set.

## Tools

Tools are pinned by slug in the manifest. A pinned slug no provider can resolve does not stop the agent from loading, and it does not vanish silently either: the load reports a warning naming the slug, and the model is told the tool was not given. Phase configuration can narrow the visible set during a turn without changing the installed catalogue. [Tools and phases](../concepts/tools-and-phases.md) explains both.

Provider catalogues may refresh after readiness. Warm a remote provider before latency-sensitive use rather than moving network work into boot.

The system provider supplies shell and file access outside core. Its policy evaluates the command string, while deployment isolation controls the filesystem and process boundary. Web search and provider catalogue search are separate tools.

## Skills

Skills package instructions and supporting resources. The harness ranks skills against each turn's input and injects the best matches; it does not depend on a model deciding to browse a directory.

At most `skills.maxActive` (default <!-- fact:default:skills.maxActive -->1<!-- /fact -->) skills activate per turn, and only above `skills.threshold` (default <!-- fact:default:skills.threshold -->0.35<!-- /fact -->, a normalised BM25 score). There is no token budget: the catalogue shows each skill's size, and `skills validate` warns above 5,000 tokens.

`skills.trusted` limits whose scripts become tools. Validate third-party skills before placing them in a catalogue available to agents.

## Plugins

Plugins register seven kinds of extension through the public plugin API: channels, tool providers, model transports, media providers, a script runner, HTTP routes, and middleware. Middleware wraps a turn, the context assembly, each model call, or each tool call (`wrapTurn`, `wrapContext`, `wrapModelCall`, `wrapToolCall`), and `onEvent` observes events without changing them. They run as trusted code in the runtime process. Install them at boot through the manifest; the runtime does not install packages.

Writing one in 0.2.x needs a repository checkout, because the plugin types are in a private workspace package rather than the published `dispach` package.

First-party plugins use the same public contracts as external plugins. If an integration cannot be expressed through those contracts, improve the contract instead of reaching into core internals.

Writing one is covered under [Extending](../extending/README.md), and the contract is the [Plugin API
specification](../../../docs/03-SPEC-PLUGIN-API.md).
