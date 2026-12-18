/**
 * A person's "no" is not argued with: no nudge is sent in a turn where they refused a call.
 *
 * Found in the chat: an approval was refused with "not now, try tomorrow", the model said it would hold
 * off, and the runtime read that as a promise with no call and told it to make the call now. So these
 * count model requests and read their bodies, through a real `Runtime`, and each control shows the same
 * reply is still nudged when nobody refused.
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    type Approver,
    approvalMiddleware,
    BRAND,
    type ChatChunk,
    type ChatRequest,
    type ModelTransport,
    type Plugin,
    Runtime,
    type ToolProviderFactory,
} from "../src/index.ts"
import { describe, expect, test } from "./_harness.ts"

interface Step {
    readonly call?: string
    readonly args?: string
    readonly text?: string
}

const CALL: Step = { call: "probe" }
const HOLDING: Step = { text: "Understood. I'll hold off until tomorrow, and can run it then." }
const NOT_NOW: Approver = async () => ({ granted: false, note: "not now, try again tomorrow" })
/** What every nudge opens with or says. */
const NUDGES = ["From the runtime, not the person", "Some of your tools are not loaded"]

const nudged = (request: ChatRequest | undefined) =>
    (request?.messages ?? []).some((message) =>
        NUDGES.some((note) => message.content.includes(note)),
    )

const provider: ToolProviderFactory = () => ({
    id: "rec",
    resolve: async (slugs) =>
        ["probe", "gmail_fetch"]
            .filter((slug) => slugs.includes(slug))
            .map((slug) => ({
                spec: {
                    slug,
                    provider: "rec",
                    summary: "A fixture.",
                    whenToUse: "Always.",
                    // Read-only, so a call that runs does not count as having acted.
                    mutating: false,
                    trust: "trusted",
                    trustReason: "test fixture",
                    tags: [],
                    parameters: { type: "object", properties: {} },
                },
                handler: async () => "ran",
            })),
})

/** `script` answers by session and by the number of requests that session has made, from 1. */
async function boot(
    script: (step: number, request: ChatRequest) => Step,
    approve: Approver,
    options: { policy?: string; extra?: string; plugin?: Plugin } = {},
) {
    const dir = mkdtempSync(join(tmpdir(), "refusal-nudge-"))
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: careful
model:
  main:
    id: scripted
    api: scripted
    capabilities:
      nativeTools: true
${options.plugin === undefined ? "" : 'plugins:\n  - "@fixture/approval"\n'}${options.extra?.startsWith("subagents") ? options.extra : ""}tools:
  dialect: native
  providers:
    rec: {}
  pinned: [probe, gmail_fetch]
  policy:
    ${options.policy ?? "mode: ask"}
${options.extra?.startsWith("  groups") ? options.extra : ""}`,
    )
    const requests: ChatRequest[] = []
    let step = 0
    const transport: ModelTransport = {
        create: (context) => ({
            id: context.id,
            async *chat(request): AsyncIterable<ChatChunk> {
                requests.push(request)
                step += 1
                const next = script(step, request)
                if (next.call !== undefined) {
                    if (next.text !== undefined) yield { type: "text", delta: next.text }
                    const id = `c${requests.length}`
                    yield {
                        type: "tool_call",
                        call: { id, name: next.call, arguments: next.args ?? "{}" },
                    }
                    yield { type: "finish", reason: "tool_calls" }
                    return
                }
                yield { type: "text", delta: next.text ?? "" }
                yield { type: "finish", reason: "stop" }
            },
        }),
    }
    const { plugin } = options
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: {},
        store: ":memory:",
        modelTransports: { scripted: transport },
        toolProviders: { rec: provider },
        approve,
        ...(plugin === undefined ? {} : { builtInPlugins: { "@fixture/approval": plugin } }),
    })
    const agent = runtime.agent("careful")
    const send = (text = "run it") => {
        step = 0
        return agent.send(text, { sessionKey: "api:ada" })
    }
    return { runtime, agent, requests, send }
}

const SUBAGENTS = `subagents:
  - name: researcher
    task: Research one question.
    tools: [probe]
    spawn: true
`

/** Call the tool, then say `reply`; a third request only happens when the loop nudged. */
const thenSay = (reply: Step) => (step: number) =>
    step === 1 ? CALL : step === 2 ? reply : { text: "All settled." }

describe("after a person refuses a call", () => {
    test("a promise to wait is the reply, and the call is not asked for again", async () => {
        const { runtime, requests, send } = await boot(thenSay(HOLDING), NOT_NOW)
        const result = await send()
        expect(requests.length).toBe(2)
        // The model did hear the person, in their own words.
        expect(JSON.stringify(requests[1]?.messages)).toContain("not now, try again tomorrow")
        expect(requests.some(nudged)).toBe(false)
        expect(result.reason).toBe("final")
        expect(result.text).toBe(HOLDING.text ?? "")
        await runtime.stop()
    })

    test("the model is told a person said no to this call, not that a standing rule did", async () => {
        const refused = await boot(thenSay(HOLDING), async () => false)
        await refused.send()
        const heard = JSON.stringify(refused.requests[1]?.messages)
        expect(heard).toContain("The person was asked about this call just now")
        expect(heard).toContain("another tool or command")
        expect(heard).not.toContain("standing rule")
        await refused.runtime.stop()

        // A rule is still called a rule, and a broken approver is nobody's answer.
        const ruled = await boot(thenSay(HOLDING), async () => true, {
            policy: "{ mode: allow, deny: [probe] }",
        })
        await ruled.send()
        expect(JSON.stringify(ruled.requests[1]?.messages)).toContain("standing rule")
        await ruled.runtime.stop()

        const broken = await boot(thenSay(HOLDING), async () => {
            throw new Error("closed")
        })
        await broken.send()
        const said = JSON.stringify(broken.requests[1]?.messages)
        expect(said).toContain("No person and no rule said no")
        expect(said).not.toContain("standing rule")
        await broken.runtime.stop()
    })

    test("a reply that reads as a claim is not sent back to make the call", async () => {
        const said = { text: "I've set that aside for tomorrow." }
        const { runtime, requests, send } = await boot(thenSay(said), NOT_NOW)
        const result = await send()
        expect(requests.length).toBe(2)
        expect(result.text).toBe(said.text)
        await runtime.stop()
    })

    const GROUPS = `  groups:
    gmail:
      description: the person's Gmail
      tools: [gmail_fetch]
      keywords: [inbox]
`
    const MISSED = { text: "I don't have anything on that." }

    test("a reply that has nothing is not sent on to look in an unloaded set", async () => {
        const { runtime, requests, send } = await boot(thenSay(MISSED), NOT_NOW, { extra: GROUPS })
        await send()
        expect(requests.length).toBe(2)
        await runtime.stop()
    })

    test("an empty reply ends as an error that says so, and the refusal stays in the history", async () => {
        const { runtime, agent, requests, send } = await boot(thenSay({ text: "" }), NOT_NOW)
        const warnings: unknown[] = []
        runtime.bus.on("agent.warning", (event) => warnings.push(event.data))
        const result = await send()
        expect(requests.length).toBe(2)
        expect(result.reason).toBe("error")
        expect(result.error?.code).toBe("no_reply_after_refusal")
        expect((result.error?.hint ?? "").length).toBeGreaterThan(0)
        expect(JSON.stringify(warnings)).toContain("no_reply_after_refusal")
        // A failed turn normally keeps nothing; dropped, the next turn would ask for the same call again.
        const kept = await agent.history("api:ada")
        expect(JSON.stringify(kept)).toContain("not now, try again tomorrow")
        await runtime.stop()
    })

    test("a reply written beside a later call is the reply, and an empty last step ends cleanly", async () => {
        const said = "Understood, I will not run it. Tell me when you want it."
        const { runtime, requests, send } = await boot(
            (step) =>
                step === 1 ? CALL : step === 2 ? { text: said, call: "gmail_fetch" } : { text: "" },
            async (request) => request.slug !== "probe",
        )
        const result = await send()
        expect(requests.length).toBe(3)
        expect(result.reason).toBe("final")
        expect(result.error).toBe(undefined)
        expect(result.text).toBe(said)
        await runtime.stop()
    })

    test("text from before the refusal is not a reply to it, the first time or the second", async () => {
        const { runtime, send } = await boot(
            (step) =>
                step === 1
                    ? { text: "Let me run it.", call: "probe" }
                    : step === 2
                      ? { text: "Then I will read the mail.", call: "gmail_fetch" }
                      : { text: "" },
            NOT_NOW,
        )
        const result = await send()
        expect(result.error?.code).toBe("no_reply_after_refusal")
        await runtime.stop()
    })

    test("the next turn is nudged as usual: a refusal lasts for its own turn", async () => {
        let turn = 1
        const { runtime, requests, send } = await boot(
            (step) =>
                turn === 1
                    ? thenSay(HOLDING)(step)
                    : step === 1
                      ? HOLDING
                      : { text: "All settled." },
            NOT_NOW,
        )
        await send()
        expect(requests.length).toBe(2)
        turn = 2
        // Calls nothing, so nobody refuses anything here, and the earlier refusal is in its history.
        await send("and now?")
        expect(requests.length).toBe(4)
        expect(nudged(requests[3])).toBe(true)
        await runtime.stop()
    })

    test("a delegated run that submits its answer and says nothing more still delivers it", async () => {
        // Its answer is the artifact, so an error for the empty last reply would throw the answer away.
        let childSteps = 0
        const { runtime, requests, send } = await boot(
            (_step, request) => {
                if (JSON.stringify(request.messages).includes("## Your task")) {
                    childSteps += 1
                    if (childSteps === 1) return CALL
                    return childSteps === 2
                        ? { call: "submit_artifact", args: '{"summary":"ANSWER they declined"}' }
                        : { text: "" }
                }
                return request.messages.some((message) => message.role === "tool")
                    ? HOLDING
                    : { call: "delegate", args: '{"tasks":[{"task":"Run the probe"}]}' }
            },
            async (request) => request.slug !== "probe",
            { extra: SUBAGENTS },
        )
        const result = await send()
        expect(childSteps).toBe(3)
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain("ANSWER they declined")
        expect(result.reason).toBe("final")
        await runtime.stop()
    })

    test("a refusal inside a delegated run counts for the turn that delegated it", async () => {
        let childSteps = 0
        const { runtime, requests, send } = await boot(
            (_step, request) => {
                const body = JSON.stringify(request.messages)
                if (body.includes("## Your task")) {
                    childSteps += 1
                    return childSteps === 1 ? CALL : { text: "They said no." }
                }
                return request.messages.some((message) => message.role === "tool")
                    ? HOLDING
                    : { call: "delegate", args: '{"tasks":[{"task":"Run the probe"}]}' }
            },
            async (request) =>
                request.slug === "probe" ? { granted: false, note: "not now" } : true,
            { extra: SUBAGENTS },
        )
        const result = await send()
        // Two for the parent and two for the child: neither was sent back.
        expect(childSteps).toBe(2)
        expect(requests.length).toBe(4)
        expect(requests.some(nudged)).toBe(false)
        expect(result.text).toBe(HOLDING.text ?? "")
        await runtime.stop()
    })

    test("a run delegated after the refusal is not told to make the call either", async () => {
        let childSteps = 0
        const { runtime, requests, send } = await boot(
            (_step, request) => {
                if (JSON.stringify(request.messages).includes("## Your task")) {
                    childSteps += 1
                    return { text: childSteps === 1 ? "I'll run the probe." : "All settled." }
                }
                const seen = request.messages.filter((message) => message.role === "tool").length
                if (seen === 0) return CALL
                return seen === 1
                    ? { call: "delegate", args: '{"tasks":[{"task":"Run the probe"}]}' }
                    : HOLDING
            },
            async (request) => request.slug !== "probe",
            { extra: SUBAGENTS },
        )
        await send()
        expect(childSteps).toBe(1)
        expect(requests.some(nudged)).toBe(false)
        await runtime.stop()
    })

    /** Gates `probe` in a middleware, which has no bus to report the refusal on. */
    const GATE: Plugin = {
        name: "approval",
        version: "1.0.0",
        dispachApi: "^0.3 || ^0.4",
        setup(context) {
            context.use(
                approvalMiddleware({
                    when: ({ slug }) => slug === "probe",
                    ask: async () => false,
                }),
            )
        },
    }

    test("a refusal given to approvalMiddleware in a delegated run counts for both turns", async () => {
        let childSteps = 0
        const { runtime, requests, send } = await boot(
            (_step, request) => {
                if (JSON.stringify(request.messages).includes("## Your task")) {
                    childSteps += 1
                    return childSteps === 1 ? CALL : { text: "They said no." }
                }
                return request.messages.some((message) => message.role === "tool")
                    ? HOLDING
                    : { call: "delegate", args: '{"tasks":[{"task":"Run the probe"}]}' }
            },
            async () => true,
            { policy: "mode: allow", extra: SUBAGENTS, plugin: GATE },
        )
        const result = await send()
        expect(requests.length).toBe(4)
        expect(requests.some(nudged)).toBe(false)
        expect(result.text).toBe(HOLDING.text ?? "")
        await runtime.stop()
    })

    test("a refusal given to approvalMiddleware counts too", async () => {
        const { runtime, requests, send } = await boot(thenSay(HOLDING), async () => true, {
            policy: "mode: allow",
            plugin: GATE,
        })
        await send()
        expect(requests.length).toBe(2)
        await runtime.stop()
    })

    test("'try again tomorrow' in the person's note is not a temporary failure", async () => {
        // The note is quoted in the error, and "try again" there let the identical call past the guard.
        let asked = 0
        const { runtime, send } = await boot(
            () => CALL,
            async () => {
                asked += 1
                return { granted: false, note: "not now, try again tomorrow" }
            },
        )
        const result = await send()
        expect(result.reason).toBe("no_progress")
        expect(asked).toBe(2)
        await runtime.stop()
    })
})

describe("control: the nudge still fires when no person refused", () => {
    const cases: readonly (readonly [string, Approver, string | undefined])[] = [
        ["the call was approved", async () => true, undefined],
        ["a policy rule denied it", async () => true, "mode: ask\n    deny: [probe]"],
        [
            "the approver crashed",
            async () => {
                throw new Error("the prompt broke")
            },
            undefined,
        ],
    ]
    for (const [name, approve, policy] of cases) {
        test(name, async () => {
            const { runtime, requests, send } = await boot(
                thenSay(HOLDING),
                approve,
                policy === undefined ? {} : { policy },
            )
            await send()
            expect(requests.length).toBe(3)
            expect(nudged(requests[2])).toBe(true)
            await runtime.stop()
        })
    }

    test("a delegated run promises and nobody refused anything", async () => {
        let childSteps = 0
        const { runtime, requests, send } = await boot(
            (_step, request) => {
                if (JSON.stringify(request.messages).includes("## Your task")) {
                    childSteps += 1
                    return { text: childSteps === 1 ? "I'll run the probe." : "All settled." }
                }
                return request.messages.some((message) => message.role === "tool")
                    ? { text: "All settled." }
                    : { call: "delegate", args: '{"tasks":[{"task":"Run the probe"}]}' }
            },
            async () => true,
            { extra: SUBAGENTS },
        )
        await send()
        expect(childSteps).toBe(2)
        expect(requests.some(nudged)).toBe(true)
        await runtime.stop()
    })

    test("the refusal was in another turn running at the same time", async () => {
        let other: Promise<unknown> | undefined
        const booted = await boot(
            (_step, request) => {
                const body = JSON.stringify(request.messages)
                if (!request.messages.some((message) => message.role === "tool")) return CALL
                return body.includes("From the runtime") ? { text: "All settled." } : HOLDING
            },
            async (request) => {
                if (request.sessionKey === "api:bob") return false
                // Ada's question is open while Bob's whole turn runs and is refused.
                other = booted.agent.send("run it", { sessionKey: "api:bob" })
                await other
                return true
            },
        )
        await booted.send()
        expect(other).toBeDefined()
        // Bob: two requests. Ada: three, the third carrying the note.
        expect(booted.requests.length).toBe(5)
        expect(nudged(booted.requests[4])).toBe(true)
        await booted.runtime.stop()
    })
})
