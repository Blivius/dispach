# Control plane

If each of your users or teams should have their own agents, memory and keys, a single runtime
serving everyone is the wrong boundary: one tenant's data, credentials and shell commands would share
a process with every other tenant's. The control plane gives each user or team their own Dispach
runtime, called a **silo**, and runs them for you:

- **Creates** a silo the first time you ask for a user, and returns the same one every time after.
- **Routes** your backend's requests to the right silo, with a key that works in that silo only.
- **Suspends** idle silos to save CPU, and wakes them for a request or a schedule (off by default).
- **Backs up, restores, recreates and deletes** a silo, one user at a time.
- **Sums usage** across silos and, with the monitor on, alerts on rising turn and tool error rates.

It is a separate package, `packages/control`, licensed **FSL-1.1-ALv2**, and not part of the
Apache-2.0 runtime or the published `dispach` package. It is a pilot component.

Start with the [architecture](architecture.md), then follow the
[integration lifecycle](integration-lifecycle.md) from creating a user's silo to deleting it.
Operators should read [deployment and operations](deployment-and-operations.md), especially the
Docker socket trust boundary.

This guide documents the control plane in the current release. Read [stable and
pre-releases](../runtime/releases.md) before choosing an image or source revision.
