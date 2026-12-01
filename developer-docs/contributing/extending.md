# Changing the extension contract

Writing a plugin, a tool provider or a channel, or embedding the runtime, is covered in the runtime docs under [Extending](../runtime/extending/README.md). This page is for a change to the contract itself.

First-party packages use the public plugin API too: the channels, the tool providers, the Bedrock transport, the AWS media providers and the OTLP exporter all register through `PluginContext`. If a package needs something the API cannot express, the API is wrong and gets fixed. Do not add a private escape hatch for one package.

A change to the contract:

1. Changes the [Plugin API specification](../../docs/03-SPEC-PLUGIN-API.md) in the same pull request as the code. The specification is binding, and the site renders it.
2. Keeps the rule that nothing performs network I/O before `runtime.ready`: a new registration point registers in `setup`, and anything that connects starts after readiness and reports its state through events.
3. Carries a `hint` on every new error, and a test in `packages/core` for every new behaviour.
4. Updates the [Extending](../runtime/extending/README.md) pages where they describe the part that changed.
