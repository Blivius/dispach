/**
 * `start` and `jitter: none` on a schedule (decisions 20.10, 20.11), from VelaCrew's pilot: a
 * fortnightly routine could only count 14 days from when it was saved (PL-17), and every routine
 * fired up to 15 minutes after the time a person picked (PL-21).
 *
 * The DST case is the one that cannot be checked by hand before March.
 */

import { decideDue, parseSchedule } from "../src/schedule/kinds.ts"
import { describe, expect, test } from "./_harness.ts"

const at = (iso: string): number => Date.parse(iso)
const iso = (ms: number | undefined): string | undefined =>
    ms === undefined ? undefined : new Date(ms).toISOString()

function codeOf(run: () => unknown): string {
    try {
        run()
    } catch (error) {
        return (error as { code?: string }).code ?? "no-code"
    }
    return "did-not-throw"
}

const fortnightly = (now: number, extra: { jitter?: "none" } = {}) =>
    parseSchedule({
        id: "standup-review",
        kind: "every",
        expr: "14d",
        timezone: "Europe/London",
        start: "2026-12-14T09:00:00+00:00",
        now,
        field: "expr",
        ...extra,
    })

describe("jitter: none", () => {
    const daily = (jitter?: "none") =>
        parseSchedule({
            id: "daily-brief",
            kind: "cron",
            expr: "0 9 * * *",
            timezone: "Asia/Dhaka",
            jitter,
            now: at("2026-12-08T00:00:00Z"),
            field: "expr",
        })

    test("fires at the occurrence itself; absent keeps the id's offset (measured +14m24s)", () => {
        const from = at("2026-12-08T00:00:00Z")
        const exact = decideDue(daily("none"), "daily-brief", from, from)
        expect(iso(exact.runAt)).toBe("2026-12-08T03:00:00.000Z")
        expect(exact.runAt).toBe(exact.anchor)
        const offset = decideDue(daily(), "daily-brief", from, from)
        expect((offset.runAt ?? 0) - (offset.anchor ?? 0)).toBe(864_235)
    })
})

describe("an every series with a start", () => {
    test("a start ahead of now is the first run, not one interval after saving", () => {
        const now = at("2026-12-08T10:37:00Z")
        const first = decideDue(fortnightly(now, { jitter: "none" }), "x", now, now)
        expect(iso(first.runAt)).toBe("2026-12-14T09:00:00.000Z")
    })

    test("saved mid-series, it joins the series rather than restarting it", () => {
        const now = at("2026-12-20T15:00:00Z")
        const next = decideDue(fortnightly(now, { jitter: "none" }), "x", now, now)
        expect(iso(next.anchor)).toBe("2026-12-28T09:00:00.000Z")
    })

    test("whole days keep 09:00 London across the change to summer time", () => {
        const now = at("2026-12-08T00:00:00Z")
        const parsed = fortnightly(now, { jitter: "none" })
        const seen: string[] = []
        let cursor = now
        for (let index = 0; index < 9; index += 1) {
            const anchor = decideDue(parsed, "x", cursor, cursor).anchor ?? 0
            seen.push(new Date(anchor).toISOString())
            cursor = anchor
        }
        // 22 March is GMT (09:00Z); 5 April is BST, so 09:00 by the clock is 08:00Z. Counted in
        // hours (336h) it would have fired at 10:00 by the clock.
        expect(seen[7]).toBe("2027-03-22T09:00:00.000Z")
        expect(seen[8]).toBe("2027-04-05T08:00:00.000Z")
    })

    test("downtime skips to the next occurrence and counts what it missed", () => {
        const parsed = fortnightly(at("2026-12-08T00:00:00Z"), { jitter: "none" })
        const decision = decideDue(
            parsed,
            "x",
            at("2026-12-14T09:00:00Z"),
            at("2027-01-12T00:00:00Z"),
        )
        expect(decision.missed).toBe(2)
        expect(iso(decision.anchor)).toBe("2027-01-25T09:00:00.000Z")
    })

    test("an interval that is not whole days is start plus whole intervals", () => {
        const now = at("2026-12-08T10:05:00Z")
        const parsed = parseSchedule({
            id: "x",
            kind: "every",
            expr: "90m",
            start: "2026-12-08T10:00:00Z",
            jitter: "none",
            now,
            field: "expr",
        })
        expect(iso(decideDue(parsed, "x", now, now).anchor)).toBe("2026-12-08T11:30:00.000Z")
    })

    test("start is refused on cron, and without an offset", () => {
        const now = at("2026-12-08T00:00:00Z")
        expect(
            codeOf(() =>
                parseSchedule({
                    id: "x",
                    kind: "cron",
                    expr: "0 9 * * 1",
                    start: "2026-12-14T09:00:00Z",
                    now,
                    field: "expr",
                }),
            ),
        ).toBe("schedule_start_unsupported")
        expect(
            codeOf(() =>
                parseSchedule({
                    id: "x",
                    kind: "every",
                    expr: "14d",
                    start: "2026-12-14T09:00:00",
                    now,
                    field: "expr",
                }),
            ),
        ).toBe("schedule_start_malformed")
    })
})
