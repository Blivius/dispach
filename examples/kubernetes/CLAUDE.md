# CLAUDE.md — examples/kubernetes

Gotchas for the Kubernetes example (`examples/kubernetes`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **A volume mounted inside another makes the container runtime create the missing parent as root.**
  The workspaces volume at `~/.dispach/agents` inside the home volume left `~/.dispach` root-owned 0755,
  where `fsGroup` does not reach, so uid 1000 could not create `store.db` and the pod crash-looped with
  `store_open_failed`, whose hint talks about Node versions. Docker never shows it, because a named
  volume is seeded from the image's own directories and a Kubernetes volume is not. Found only by
  applying the example to a real cluster (k3s in Docker); the example's `layout` init container
  creates the directory first, as the same non-root user.
