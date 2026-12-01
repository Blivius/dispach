# Architecture

Each user or team (the **subject**, named by your own ID for it) gets one silo: a Dispach runtime in
its own container with its own volume. Your backend talks to the control plane in two ways, with two
different credentials:

```mermaid
flowchart LR
  B["Your backend"] -- "operator token" --> C["Control API"]
  C -- "create, pause, back up" --> S["Silo: one per subject"]
  B -- "silo key" --> P["Proxy"] --> S
  S -- "signed webhook" --> W["Your backend or the monitor"]
```

| Path | Credential | What it is for |
| --- | --- | --- |
| Control API (`/v1/silos/…`) | The operator token | Creating, pausing, waking, backing up, recreating and deleting silos; minting a silo's keys; summed usage |
| Proxy (`/silos/<subject>/v1/…`) | A key minted inside that silo | The silo's own runtime API: agents, messages, streams, sessions |
| Webhooks | Signed by the silo | Turn and delivery events, to your backend or the built-in monitor |

The control plane decides **where** a silo runs and **when** it is up. Everything inside a silo
(agents, conversations, tool policy, schedules, who may do what) is that silo's own runtime, exactly
as on a single server.

## Boundary from the runtime

`packages/control` imports no runtime package, and the runtime imports nothing from it. They talk
only over the public `/v1` API. CI enforces this in both directions and keeps control-plane code out
of the published runtime package.

The package has its own FSL-1.1-ALv2 license. The rest of the repository, including the runtime,
remains Apache-2.0.

## Placement

Silos run on Docker: one container and one persistent volume per subject. On the bundled Compose
network a silo publishes no host port; the control plane reaches it by container name.

Silos stay up by default, because a paused container cannot hold a Telegram or WhatsApp connection.
Suspension is opt-in: it saves CPU, and wakes a silo before its next schedule or when an
authenticated request arrives through the proxy.

## Isolation

- **A silo key works in one silo only.** It is minted and checked inside that silo, and the proxy
  passes it through rather than swapping in an operator credential, so another silo has never heard
  of it.
- **The two credentials do not cross.** Silos refuse the operator token, and operator routes refuse
  a silo key.
- **A wrong guess learns nothing.** An unknown subject and a bad key get the same unauthorized
  response on the proxy path.
