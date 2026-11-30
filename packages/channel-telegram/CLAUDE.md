# CLAUDE.md — packages/channel-telegram

Gotchas specific to the Telegram channel (`packages/channel-telegram`). Loaded when working on files under this directory; the
repository-wide brief, hard rules and cross-cutting gotchas are in the root `CLAUDE.md`.

## Things that are easy to get wrong

- **A long-poll holds for 30 seconds, so "connected" comes from `getMe`.** Reporting from the first
  `getUpdates` return left a working bot silent for half a minute, which is indistinguishable from
  a broken one. And do not key "announce once" on `offset === 0`: that stays true until the first
  message *ever* arrives, so an idle bot re-announced every 30 s forever.
- **The Telegram poll loop must never exit on its own.** A loop that throws and returns leaves a
  process that is running, reports nothing, and receives nothing forever. It catches everything,
  backs off, reports on the first failure and every eighth, and only `stop()` ends it. The offset
  advances *before* handling and unconditionally — durability is the outbox's job, not the cursor's.
