# Schedules

A schedule is a stored row that starts a turn on its own: a task, a time rule, and where the reply goes. The runtime keeps one timer for every agent it hosts, recomputes due-ness from the wall clock each time that timer wakes, and hands each due schedule to the agent as an ordinary turn whose reply leaves through the same outbox as any channel reply. Most of the design is about the ways a timer can silently fire twice, fire never, or fire at the wrong time.

## Three kinds

| Kind | `expr` | Anchored on | Jitter |
| --- | --- | --- | --- |
| `cron` | 5 fields, or 6 with leading seconds | the wall clock in the schedule's zone | up to a tenth of the interval, capped at 15 minutes |
| `every` | one integer and a unit: `90s`, `15m`, `2h`, `7d` | the previous occurrence | the same |
| `at` | an ISO 8601 timestamp, at most ten years out | that instant | none |

`cron` names a time of day, so it follows daylight saving. `every` names a gap, so it does not: `every: 24h` across a spring-forward fires 24 hours later, an hour earlier by the clock, and that is correct. `at` fires once. A person who wrote an instant meant that instant, so it carries no jitter.

Expressions are validated when they are written, by the same function for a manifest schedule and an API one: an unparseable expression, a cron that never matches a real date (`schedule_cron_unsatisfiable`), an `at` that is not a timestamp (`schedule_at_malformed`) or is more than ten years away (`schedule_at_too_far`). `GET /v1/agents/:id/schedules/preview?kind=&expr=&timezone=&count=` returns the next instants, the zone in force and the jitter, from the same parser, so a preview cannot disagree with a save.

## Time zones and daylight saving

A schedule's `timezone` is an IANA name; without one it uses the host's zone (what `TZ` sets), then UTC. It matters to `cron` only.

The cron search walks **local calendar fields** and asks, for each candidate, which instant that local time is. Both daylight-saving cases fall out of that rather than needing code:

- On a spring-forward, a local time inside the skipped hour has no instant, so it is skipped. A daily `15 2 * * *` does not fire that day: not shifted, not late.
- On a fall-back, the repeated hour is visited once by a forward walk over local fields, so it fires once.

Scheduling between midnight and 03:00 local time is therefore best avoided. The conversion verifies that a reconstructed local time reads back identically; without that check a 02:30 that never happened would resolve to 01:30 and fire at the wrong time instead of not at all.

The search looks up to 1,462 days ahead, four years and a day, because that is the longest gap between two 29 Februaries. A one-year horizon is the common choice and it is a defect: from March 2026 the next 29 February is in 2028, so `0 3 29 2 *` would return nothing and be refused as unsatisfiable when it is a legal expression. The search descends by calendar unit (skipping a non-matching month or day whole) rather than counting minutes, so the long horizon costs almost nothing.

## The timer

```mermaid
sequenceDiagram
  participant T as Timer
  participant S as Scheduler
  participant DB as Schedule store
  participant A as Agent turn
  participant O as Outbox
  S->>DB: soonest nextRunAt
  S->>T: arm min(due - now, 30 s)
  T->>S: wake
  S->>DB: rows due at Date.now()
  S->>DB: advance anchorAt and nextRunAt
  S->>A: run task (schedule.fired)
  A->>O: enqueue reply to deliver.to
  S->>DB: markFired(ok or error, runId)
  O-->>DB: delivery.failed recorded on the row
  S->>T: re-arm
```

The scheduler never sleeps longer than 30 seconds, whatever the next due time says. Two facts make that clamp necessary. `setTimeout` coerces its delay to a signed 32-bit integer, so a delay past 2^31-1 ms (about 24.9 days) becomes 1 ms and fires immediately; armed at the raw distance, a reminder set for next year would be delivered at boot and the one-shot marked spent. And timers run on a monotonic clock, so an NTP correction or a suspended laptop does not move an armed timer. A wake therefore means "re-read the wall clock", never "something is due": due-ness is recomputed from `Date.now()` on every wake, and after a clock jump or a sleep the timer is at most one horizon stale. The timer is deliberately not unreferenced, so a process whose only job is running schedules does not exit while one is pending.

### Advanced at dispatch

A due schedule's row is advanced to its next occurrence **before** its run starts, not after it finishes. A turn takes seconds or minutes, and until the row moves it is still due. With the advance at completion, the re-arm after dispatch read a due time in the past, armed a zero delay, woke, found the same row, deferred it as already running, and fired it a second time when the first run completed: one `at` schedule ran twice, under a second apart, in one process. Tracking in-flight runs prevents concurrency; only advancing the row stops it being due.

There is no claim-and-clear step either. The agent's lease already makes one process the only writer of its schedules, and clearing a due time while a run is in progress would leave it empty forever if the process died mid-run.

If a schedule comes due again while its previous run is still going, the fire is held until that run finishes (`schedule.deferred`), at most one deep; further fires collapse into it. A task that reliably outruns its interval ends up slightly behind rather than building a backlog or running concurrent model calls.

### Anchors and jitter

Each row stores `anchorAt`, the **pending** boundary (the un-jittered occurrence that has not run yet), and `nextRunAt`, the instant the timer aims for. At boot the scheduler leaves a pending occurrence alone. Treating `anchorAt` as already fired and asking for the occurrence after it loses one occurrence per restart: a daily brief went from "in 4 hours" to "in 28 hours" across two starts. Whether the pending occurrence has been consumed is decided by the caller (dispatch consumes it; boot does not), because the anchor alone cannot say.

Jitter spreads a fleet of agents written `0 8 * * *` so they do not all call the model at 08:00:00. It is derived by hashing the schedule id, not drawn at random, so the 08:00 brief fires at the same offset every day and on every machine, and `dispach schedules` shows the real next run. The next occurrence is always computed from the un-jittered anchor. Feeding the jittered instant back would add the offset once per fire: an `every: 15m` drifted to 16 minutes 19 seconds between fires before this rule existed. `jitter: none` (0.4.0) opts a schedule out, for the one that must fire on the minute.

An `every` schedule with a `start` (0.4.0) is anchored to it: the series is `start` plus whole intervals, and one written after `start` joins at its next occurrence. An interval of whole days is counted in calendar days at `start`'s time of day in `timezone`, so a `14d` series at 09:00 stays at 09:00 across daylight saving, where a plain `every` would shift by the hour. Without `start` the first run is one interval after the write.

### Downtime

At boot, a recurring schedule that missed occurrences moves to its next one and emits `schedule.skipped` with `reason: "downtime"` and the count it dropped; it never replays a backlog, because forty briefs at once is the stampede the policy exists to prevent. A one-shot whose moment passed fires **once, late**, and its `schedule.fired` carries `late: true`: nobody else will ever fire it, and dropping it silently would be a failure that exits clean. Nothing fires inside boot itself; the first wake does it, so an idle agent with schedules makes no model calls until one is due.

## Who owns a schedule

Schedules come from two writers. Those declared under `schedules:` in the manifest are **reconciled** into the store at every load: created, updated or removed to match the file. Reconciliation keeps a row's anchor when its definition is unchanged, so restarting twice in a minute does not push an hourly schedule back an hour each time; an edited expression, zone, kind or session mode resets it.

Schedules created through `POST /v1/agents/:id/schedules` have `origin: "api"` and are left alone by reconciliation. The manifest owns exactly what it declares, including `enabled`: `PATCH` and `DELETE` on a manifest schedule answer `409 schedule_manifest_owned`, because the next start would restore every field from the file. The agent itself can add schedules through `config_set`, which writes the manifest and validates the result the way a load would.

Each manifest row also records the manifest path that wrote it (`source_path`), and removal is scoped to it. The store is keyed by agent `id`, and two directories can declare the same one. Without that scope, loading one copy deleted the other's rows and the next load recreated them with fresh anchors, so a schedule reloaded more often than its own interval never fired, and nothing reported a fault.

## The run

A run is an ordinary turn sent through the agent with the schedule's `task` as input. By default (`session: isolated`) each run gets a fresh session, `schedule:<id>:<runId>`, so a daily brief never accumulates history it was not asked to carry, and every run stays in the store as its own conversation. `session: shared:<key>` writes every run into one named session when continuity is the point.

Three fields narrow what a run may do, and only narrow: `tools.allow` selects from the agent's catalogue in the phase grammar (a slug, `tag:<name>`, or `*`), and `timeoutMs` and `maxSteps` are capped by `limits.turnTimeoutMs` and `limits.maxSteps`. An agent can write its own schedules, so a schedule that could raise them would be a way round its own budget. `role` runs the turn on another model role. See [Turn lifecycle](turn-lifecycle.md) for how the turn itself proceeds.

A run whose turn ends `timeout`, `max_steps`, `no_progress` or `error` is recorded as an error and emits `schedule.error` with the turn's own code, after whatever text it produced has been delivered.

## Delivery

`deliver` is required: `{channel, to}` names a channel id on this agent and an address on it, or the literal `"none"` returns the result through the event stream and the store only. An unknown channel id is refused at write time (`schedule_delivery_channel_unknown`).

`deliver.to` is an address the channel can **send** to. It is not the vocabulary `allowFrom` uses, which is inbound-only and confers nothing on delivery. On Telegram the difference bites: `@name` addresses a channel, and a private chat has no address but its numeric chat id. A schedule delivering to `@someone` fires perfectly and fails every send with `Bad Request: chat not found`. Loading such a manifest warns (`schedule_delivery_handle`) and still loads, because `@somechannel` is a legitimate target. `dispach schedules <agent> --recipients` lists the addresses this agent has actually been reached on, from its stored sessions, which is the only trustworthy source: a bot cannot ask Telegram for the chat id behind a handle.

`markFired` records the **turn**, not the delivery. The reply is handed to the outbox, which sends it on a later tick and can fail permanently long after the run was recorded `ok`. So the runtime listens for `delivery.failed` on any session that belongs to a scheduled run and writes the failure onto the schedule's row, but only when its run id still matches the schedule's last run, so a report that arrives after the schedule fired again is not blamed on the wrong run. A `shared:<key>` session carries no schedule id, so delivery failures from those runs cannot be attributed and stay on the bus and in the outbox row. Delivery semantics, including the crash window that can duplicate a message, are on [Turn lifecycle](turn-lifecycle.md#delivery).

`POST /v1/agents/:id/schedules/:sid/run` fires a schedule out of band with the same role, limits and delivery as a timed run, which is what makes it a real test of one.

For writing a schedule, see [Channels, schedules, and teams](../guides/channels-schedules-and-teams.md#schedules). The field table and addressing rules are in the [Manifest specification](../../../docs/02-SPEC-MANIFEST.md); the routes and events are in the [Wire specification](../../../docs/04-SPEC-WIRE.md) and [Events and streaming](../reference/events-and-streaming.md).
