/**
 * Session checkpoints (decision 15.21, `docs/25-SPEC-FAN-OUT.md`): compaction's first durable state.
 *
 * Read off the request bodies the next turn sends and the rows the store holds, never off the
 * function's return value: the property is that a *later* turn starts from the checkpoint.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { AnyEvent } from "../src/events/types.ts"
import type { FetchLike } from "../src/model/provider.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { describe, expect, test } from "./_harness.ts"

function manifest(context = ""): string {
    const dir = mkdtempSync(join(tmpdir(), "checkpoint-"))
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: test
model:
  main:
    id: gpt-4o-mini
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY
${context}`,
    )
    return join(dir, "agent.yaml")
}

/** The whole of the n-th reply at the default detail, to tell a kept reply from its opening. */
const whole = (n: number) => `REPLY-${n} ${"and some detail about it ".repeat(100)}`.trimEnd()

/** Replies `REPLY-<n>` to the n-th request and keeps every request body. */
function model(detail: number) {
    const bodies: string[] = []
    const fetch: FetchLike = async (_url, init) => {
        bodies.push(String(init?.body ?? ""))
        // Long enough that folding a reply into a digest is a saving.
        const content = `REPLY-${bodies.length} ${"and some detail about it ".repeat(detail)}`
        const frame = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
        return new Response(`${frame}data: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
        })
    }
    return { fetch, bodies }
}

async function boot(context = "", detail = 100) {
    const scripted = model(detail)
    const runtime = await Runtime.create({
        agents: [manifest(context)],
        env: { MODEL_API_KEY: "k" },
        fetch: scripted.fetch,
    })
    const events: AnyEvent[] = []
    runtime.bus.on("*", (event) => events.push(event))
    const agent = runtime.agent("test")
    if (agent === undefined) throw new Error("no agent")
    return { runtime, agent, events, ...scripted }
}

describe("compactSession", () => {
    test("the next turn starts from the digest and the kept turns; the store keeps everything", async () => {
        const { runtime, agent, bodies, events } = await boot()
        for (const n of [1, 2, 3, 4, 5]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:c" })
        const stored = (await agent.history("api:c")).length

        const result = await agent.compactSession("api:c")
        expect(result.keptTurns).toBe(2)
        expect(result.digest).toBe("mechanical")
        expect(result.after).toBeLessThan(result.before)
        expect(events.some((event) => event.type === "session.compacted")).toBe(true)

        await agent.send("QUESTION-6", { sessionKey: "api:c" })
        const next = bodies.at(-1) ?? ""
        expect(next).toContain("Earlier in this conversation")
        // The person's requests survive verbatim. A folded turn's reply survives as its opening only, so
        // the question reads as answered without the detail the digest exists to replace.
        expect(next).toContain("QUESTION-1")
        expect(next).toContain("REPLY-1 and some detail")
        expect(next).toContain("the rest of this answer is in the summary above")
        expect(next).not.toContain(whole(1))
        expect(next).not.toContain(whole(3))
        // The kept turns are verbatim.
        expect(next).toContain("REPLY-4")
        expect(next).toContain("REPLY-5")

        // The transcript is untouched: every message, plus the new turn's two.
        expect((await agent.history("api:c")).length).toBe(stored + 2)
        const summary = (await agent.sessions()).find((session) => session.sessionKey === "api:c")
        expect(summary?.compactedAt).toBeDefined()
        await runtime.stop()
    })

    test("a second compaction folds the first one's digest in", async () => {
        const { runtime, agent, bodies } = await boot()
        for (const n of [1, 2, 3, 4]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:d" })
        await agent.compactSession("api:d")
        for (const n of [5, 6, 7]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:d" })
        await agent.compactSession("api:d", { keepTurns: 1 })
        await agent.send("QUESTION-8", { sessionKey: "api:d" })
        const next = bodies.at(-1) ?? ""
        // One digest, not two stacked, and only the last kept turn's reply whole.
        expect(next.split("Earlier in this conversation").length - 1).toBe(1)
        expect(next).not.toContain(whole(6))
        expect(next).toContain(whole(7))
        await runtime.stop()
    })

    test("a session with nothing before its kept turns is refused", async () => {
        const { runtime, agent } = await boot()
        await agent.send("QUESTION-1", { sessionKey: "api:s" })
        let code: string | undefined
        try {
            await agent.compactSession("api:s")
        } catch (error) {
            code = (error as { code?: string }).code
        }
        expect(code).toBe("session_too_short")
        await runtime.stop()
    })

    test("clearing a session removes its checkpoint", async () => {
        const { runtime, agent } = await boot()
        for (const n of [1, 2, 3]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:x" })
        await agent.compactSession("api:x", { keepTurns: 1 })
        await agent.store.sessions.clear(agent.id, "api:x")
        expect(await agent.store.sessions.checkpoint(agent.id, "api:x")).toBeUndefined()
        await runtime.stop()
    })
})

describe("the automatic reset", () => {
    test("a turn whose reset fired saves a checkpoint", async () => {
        // A window where a few long replies cannot fit, so the ladder reaches `reset`. The questions
        // are short, as a person's are: the request spine is kept verbatim through every stage.
        const { runtime, agent, events } = await boot(
            `context:
  window: 4000
  reserveOutput: 500
`,
            200,
        )
        const resetIn = (from: number) =>
            events
                .slice(from)
                .some(
                    (event) =>
                        event.type === "compaction.stage" &&
                        (event.data as { stage: string; changed: boolean }).stage === "reset" &&
                        (event.data as { changed: boolean }).changed,
                )
        // Turns until one resets.
        let n = 0
        let seen = 0
        do {
            seen = events.length
            n += 1
            await agent.send(`QUESTION-${n}`, { sessionKey: "api:r" })
        } while (!resetIn(seen) && n < 10)
        expect(resetIn(seen)).toBe(true)
        expect(await agent.store.sessions.checkpoint(agent.id, "api:r")).toBeDefined()
        expect(events.slice(seen).some((event) => event.type === "session.compacted")).toBe(true)

        // The point of saving it: the very next turn starts from the checkpoint and does not reset.
        // Without the checkpoint the whole history is compacted again, and it resets on every turn.
        const after = events.length
        await agent.send(`QUESTION-${n + 1}`, { sessionKey: "api:r" })
        expect(resetIn(after)).toBe(false)
        await runtime.stop()
    })
})

describe("the turn a reset fires in", () => {
    test("asks the current question last, after every earlier request and its answer", async () => {
        // Read off the request body, because every layer was right on its own: the ladder kept the
        // trace, assembly placed it after the input, and the loop told assembly the trace was however
        // many messages the history had grown by. A reset shrinks the history, so kept requests were
        // counted as trace and sent after the current question — and the model answered the old one.
        const { runtime, agent, events, bodies } = await boot(
            `context:
  window: 4000
  reserveOutput: 500
`,
            200,
        )
        let n = 0
        let seen = 0
        const resetIn = (from: number) =>
            events
                .slice(from)
                .some(
                    (event) =>
                        event.type === "compaction.stage" &&
                        (event.data as { stage: string; changed: boolean }).stage === "reset" &&
                        (event.data as { changed: boolean }).changed,
                )
        do {
            seen = events.length
            n += 1
            await agent.send(`QUESTION-${n}`, { sessionKey: "api:o" })
        } while (!resetIn(seen) && n < 10)
        expect(resetIn(seen)).toBe(true)
        const body = JSON.parse(bodies.at(-1) ?? "{}") as {
            messages: { role: string; content: string }[]
        }
        const turns = body.messages.filter((m) => m.role !== "system")
        expect(turns.at(-1)?.role).toBe("user")
        expect(turns.at(-1)?.content).toContain(`QUESTION-${n}`)
        const at = (text: string) => turns.findIndex((m) => m.content.includes(text))
        expect(at(`QUESTION-${n - 1}`)).toBeGreaterThan(-1)
        expect(at(`QUESTION-${n - 1}`)).toBeLessThan(at(`QUESTION-${n}`))
        await runtime.stop()
    })
})

describe("compaction that shrinks (0.2.6)", () => {
    test("a pasted document is kept as its opening; the whole of it is one artifact_read away", async () => {
        const { runtime, agent, bodies } = await boot("tools:\n  local:\n    - artifact_read\n")
        const paste = `PASTE-START ${"a line of the pasted contract text ".repeat(800)} PASTE-END`
        await agent.send(paste, { sessionKey: "api:p" })
        for (const n of [2, 3]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:p" })

        const result = await agent.compactSession("api:p")
        // Most of the paste was the cost; now it is not.
        expect(result.after).toBeLessThan(result.before / 2)

        await agent.send("QUESTION-4", { sessionKey: "api:p" })
        const next = bodies.at(-1) ?? ""
        expect(next).toContain("PASTE-START")
        expect(next).not.toContain("PASTE-END")
        const id = /artifact_read\(\\"([^"\\]+)\\"\)/.exec(next)?.[1]
        expect(id).toBeDefined()
        const stored = await agent.store.artifacts.get(agent.id, "api:p", id ?? "")
        expect(stored?.content).toBe(paste)

        // A second compaction leaves the excerpt as it is: the pointer still names the whole paste.
        for (const n of [5, 6]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:p" })
        await agent.compactSession("api:p")
        await agent.send("QUESTION-7", { sessionKey: "api:p" })
        const later = bodies.at(-1) ?? ""
        expect(/artifact_read\(\\"([^"\\]+)\\"\)/.exec(later)?.[1]).toBe(id)
        await runtime.stop()
    })

    test("without artifact_read the excerpt says where the rest is, not a tool it lacks", async () => {
        const { runtime, agent, bodies } = await boot()
        await agent.send(`PASTE ${"pasted text ".repeat(2000)}`, { sessionKey: "api:q" })
        for (const n of [2, 3]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:q" })
        await agent.compactSession("api:q")
        await agent.send("QUESTION-4", { sessionKey: "api:q" })
        const next = bodies.at(-1) ?? ""
        expect(next).toContain("ask the person for the part you need")
        expect(next).not.toContain("artifact_read(")
        await runtime.stop()
    })

    test("a compaction that would not shrink the conversation is refused and saves nothing", async () => {
        // Terse replies: the digest costs more than the turn it would replace.
        const { runtime, agent } = await boot("", 0)
        for (const n of [1, 2]) await agent.send(`Q${n}`, { sessionKey: "api:n" })
        let code: string | undefined
        try {
            await agent.compactSession("api:n", { keepTurns: 1 })
        } catch (error) {
            code = (error as { code?: string }).code
        }
        expect(code).toBe("nothing_to_gain")
        expect(await agent.store.sessions.checkpoint(agent.id, "api:n")).toBeUndefined()
        await runtime.stop()
    })

    test("a failing compactor is reported, and the plain digest still lands", async () => {
        const runtime = await Runtime.create({
            agents: [
                manifest(`  compactor:
    id: tiny-summariser
    baseUrl: https://api.example.com/v1
    apiKeyEnv: MODEL_API_KEY
`),
            ],
            env: { MODEL_API_KEY: "k" },
            fetch: async (_url, init) => {
                if (String(init?.body ?? "").includes("tiny-summariser"))
                    return new Response("upstream down", { status: 500 })
                const content = `REPLY ${"and some detail about it ".repeat(100)}`
                const frame = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
                return new Response(`${frame}data: [DONE]\n\n`, {
                    headers: { "content-type": "text/event-stream" },
                })
            },
        })
        const events: AnyEvent[] = []
        runtime.bus.on("*", (event) => events.push(event))
        const agent = runtime.agent("test")
        if (agent === undefined) throw new Error("no agent")
        for (const n of [1, 2, 3]) await agent.send(`QUESTION-${n}`, { sessionKey: "api:f" })
        const result = await agent.compactSession("api:f")
        expect(result.digest).toBe("mechanical")
        const warning = events.find(
            (event) =>
                event.type === "agent.warning" &&
                (event.data as { code?: string }).code === "compactor_failed",
        )
        expect(warning).toBeDefined()
        await runtime.stop()
    })
})
