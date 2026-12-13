# sandhold: what confinement costs per command

```bash
evals/sandhold/bench.sh
```

Linux only so far, in Docker, twice: with Docker's default seccomp profile (Landlock alone) and with
seccomp unconfined (the mount layer). Each run times `sh -c true` bare, under sandhold with
`"network": "none"`, and with a domain list (the proxy and the connect supervisor), in an empty
workspace: the median of 50 runs after 10 to warm up. Then it times the `"none"` case (10 runs) in a copy of
this repository, with and without its `node_modules`, because the mount layer walks every write root
at each start and that walk is what grows. `results.json` carries the numbers, the kernel, the
commit and the load average.

The macOS numbers in decision 21.38 were measured by hand and are not here yet.
