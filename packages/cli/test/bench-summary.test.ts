import { describe, expect, test } from "bun:test"
import { summarise } from "../../../scripts/bench/report.ts"
import type { RunRow } from "../../../scripts/bench/run.ts"
import { build, passK, readme, standing } from "../../../scripts/bench/summary.ts"

describe("bench summary", () => {
    const summary = build()

    test("the README's table is replaced between its markers and nothing else moves", () => {
        const strip =
            "| <!-- benchmark:headline -->old<!-- /benchmark --> | <!-- benchmark:rivals -->old<!-- /benchmark --> |\n"
        const text = `${strip}intro\n<!-- benchmark:start -->\nold table\n<!-- benchmark:end -->\noutro\n`
        const out = readme(text, summary)
        expect(out).toContain("<!-- benchmark:headline -->**Ahead on ")
        expect(out).toContain(
            "<!-- benchmark:rivals -->Against Hermes, OpenClaw, nanobot and ZeroClaw: same model, same tasks<!-- /benchmark -->",
        )
        expect(out).toContain("intro\n<!-- benchmark:start -->\n| Model |")
        expect(out.endsWith("\n<!-- benchmark:end -->\noutro\n")).toBe(true)
        expect(out).not.toContain("old table")
        // Running it twice changes nothing, which is what `--check` relies on.
        expect(readme(out, summary)).toBe(out)
    })

    test("a README without the markers is refused, never appended to", () => {
        expect(() => readme("no markers here\n", summary)).toThrow(/benchmark:/)
    })

    test("standing: ahead only when every rival's interval is below, behind when any is above", () => {
        const c = (low: number, high: number) => ({ low, high })
        const fixture = {
            ...summary,
            models: [
                { native: c(0.9, 0.98), hermes: c(0.7, 0.85), openclaw: c(0.6, 0.8) },
                { native: c(0.9, 0.98), hermes: c(0.7, 0.85), openclaw: c(0.85, 0.95) },
                { native: c(0.6, 0.7), hermes: c(0.75, 0.9) },
                { native: c(0.9, 0.98) },
            ],
        } as unknown as Parameters<typeof standing>[0]
        expect(standing(fixture)).toEqual({ models: 3, ahead: 1, tied: 1, behind: 1 })
    })

    test("qwen's NLT arm, paused at 52 runs until 2026-11-28, is published as a full rate", () => {
        const qwen = summary.models.find((m) => m.key === "qwen3.5-9b")
        expect(qwen?.nlt?.paused).toBeUndefined()
        expect(qwen?.nlt?.n).toBe(125)
    })

    test("pass^k: one task failed once in five counts as 24 of 25, throttled row excluded", () => {
        const row = (task: string, repeat: number, pass: boolean, throttled = false): RunRow => ({
            harness: "dispach",
            model: "fixture",
            task,
            category: "single",
            repeat,
            pass,
            reply: "",
            errored: false,
            retries: 0,
            ...(throttled ? { throttled: true as const } : {}),
            wallMs: 1,
            toolCalls: 0,
            modelCalls: 1,
            promptTokens: 0,
            completionTokens: 0,
            cost: 0,
            generationIds: [],
            at: "2026-10-26T00:00:00.000Z",
        })
        const rows: RunRow[] = []
        for (let t = 1; t <= 25; t++)
            for (let r = 1; r <= 5; r++)
                rows.push(row(`task-${String(t).padStart(2, "0")}`, r, !(t === 25 && r === 5)))
        // A trial the provider rate-limited: scored as a failure it would drop task-01 too.
        rows.push(row("task-01", 6, false, true))
        expect(passK(summarise("native.fixture", rows))).toEqual({ pass: 24, tasks: 25 })
    })

    test("the published arms carry the pass^k the issue computed from the runs", () => {
        const byKey = new Map(summary.models.map((m) => [m.key, m]))
        // Counted from the run files with jq, independently of `passK`: tasks whose every
        // trial passed, throttled trials left out (sweep-5a2dabf, 2026-11-28).
        expect(byKey.get("gemini-4-hydrogen")?.native?.passK).toEqual({ pass: 25, tasks: 25 })
        expect(byKey.get("glm-5.3")?.native?.passK).toEqual({ pass: 23, tasks: 25 })
        expect(byKey.get("kimi-k3.1-pro")?.native?.passK).toEqual({ pass: 24, tasks: 25 })
    })
})
