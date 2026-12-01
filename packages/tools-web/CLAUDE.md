# CLAUDE.md — packages/tools-web

Gotchas specific to the web tool provider (`packages/tools-web`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **`web_fetch` has no setting that permits a private address, and that absence is the design.** The
  reference manifest carried an `allowPrivateHosts: false` line before the code existed; writing the
  guard is what made the problem with it obvious. The single real use of the flag is reaching the local
  network, and the highest-value thing there is `169.254.169.254`. An operator who wants an internal
  HTTP call has `exec` and `curl` — deliberate, and narrowable by a policy rule.
- **Check every address DNS returned, not the first, and fail closed on one you cannot parse.** Node
  connects to whichever answers first, so a name resolving to one public and one private address is an
  attack rather than a configuration. Decode IPv4-in-IPv6 first (`::ffff:127.0.0.1`, `64:ff9b::7f00:1`),
  and accept exactly one spelling of a dotted quad — a parser that accepts more forms than the checker
  understands *is* the bypass, which is why `017.0.0.1` is not a literal here.
- **DNS rebinding is not covered and says so in three places.** The guard's lookup and the HTTP client's
  connection are separate resolutions, and pinning the checked address into the socket is not
  expressible through `fetch`. A checker described as airtight is one nobody revisits.
- **`maxBytes` is enforced while reading, and the test asserts on bytes pulled off the socket.**
  `await response.text()` on a 50 MB page has already spent the 50 MB by the time anything can measure
  it, so a cap applied afterwards describes the observation rather than the download. Expect one chunk
  of overshoot: a `ReadableStream` fills its queue one ahead of the reader. It is constant, not a leak.
