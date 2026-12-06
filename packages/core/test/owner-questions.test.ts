/**
 * Questions to the owner (decision 20.4, `docs/28-SPEC-MCP-INBOUND.md`): `ask` delivers to
 * `delivery.targets.owner`, and the owner's next message in that chat answers it instead of starting a
 * turn.
 *
 * Through a booted runtime, like `channel-claim.test.ts`, because the defect worth guarding is the
 * plumbing: the target travels from the manifest into the hub, and the answer has to be caught after
 * `allowFrom` and before the turn. The model fetch fails on purpose, so a turn that should not have
 * run shows up as a model call.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import type { ChannelHost } from "../src/channels/channel.ts"
import { EventBus } from "../src/events/bus.ts"
import type { AnyEvent } from "../src/events/types.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { type Question, Questions } from "../src/runtime/questions.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { describe, expect, test } from "./_harness.ts"

const OWNER = "8801711223344"
const STRANGER = "8801999999999"

function stub(report: (host: ChannelHost) => void, sent: { to: string; text: string }[]) {
    const factory: ChannelFactory = (context) => ({
        id: context.id,
        type: "stub",
        limits: { maxMessageChars: 4096, idempotentSend: false },
        start: async (host: ChannelHost) => {
            report(host)
        },
        stop: async () => {},
        send: async (message) => {
            sent.push({ to: message.recipient, text: message.text })
            return { ok: true as const, providerMessageId: String(sent.length) }
        },
    })
    return factory
}

async function booted(
    options: { owner?: boolean; allowFrom?: readonly string[]; scope?: string } = {},
) {
    const dir = mkdtempSync(join(tmpdir(), "owner-questions-"))
    const delivery =
        options.owner === false
            ? ""
            : `\ndelivery:\n  targets:\n    owner: { channel: wa, to: "${OWNER}" }\n`
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: owned
model:
  main:
    id: test-model
    baseUrl: https://example.invalid/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: wa
    allowFrom: ${JSON.stringify(options.allowFrom ?? ["*"])}
${options.scope === undefined ? "" : `sessions:\n  scope: ${options.scope}\n`}${delivery}`,
        "utf8",
    )
    const events: AnyEvent[] = []
    const sent: { to: string; text: string }[] = []
    let modelCalls = 0
    let host: ChannelHost | undefined
    const bus = new EventBus({ runtimeId: "rt_test" })
    bus.on("*", (event) => {
        events.push(event)
    })
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: { MODEL_API_KEY: "test-key" },
        bus,
        fetch: async () => {
            modelCalls += 1
            return new Response("no model here", { status: 500 })
        },
        channels: { stub: stub((h) => (host = h), sent) },
        startChannels: true,
    })
    if (host === undefined) throw new Error("the stub never started")
    const live = host
    return {
        hub: runtime.channels,
        say: async (text: string, peer = OWNER, extra: { group?: boolean } = {}) => {
            live.receive({
                peerId: peer,
                senderHandle: peer,
                text,
                providerMessageId: `m${Math.random()}`,
                receivedAt: new Date().toISOString(),
                ...extra,
            })
            await new Promise((resolve) => setTimeout(resolve, 100))
        },
        sent,
        modelCalls: () => modelCalls,
        of: (type: string) => events.filter((event) => event.type === type),
        history: (key = `wa:${OWNER}`) => runtime.store.messages.history("owned", key),
        assignOwner: () =>
            runtime.store.conversations.assign({
                agentId: "owned",
                participantId: "me:owner1",
                channelIds: [`stub:${OWNER}`],
                assignedAt: new Date().toISOString(),
            }),
        cleanup: async () => {
            await runtime.stop("test")
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

describe("questions to the owner", () => {
    test("the owner's next message answers: no turn, recorded, acknowledged", async () => {
        const run = await booted()
        try {
            const { questionId } = await run.hub.ask("owned", {
                text: "Ship the migration?",
                askedBy: "key:k1",
            })
            expect(run.sent[0]?.to).toBe(OWNER)
            expect(run.sent[0]?.text).toContain("Ship the migration?")
            expect(await run.hub.reply("owned", questionId, "key:k1", 0)).toEqual({
                kind: "pending",
            })

            await run.say("yes, ship it")

            expect(run.modelCalls()).toBe(0)
            expect(await run.hub.reply("owned", questionId, "key:k1", 0)).toEqual({
                kind: "answered",
                answer: "yes, ship it",
            })
            expect(run.sent.at(-1)?.text).toBe("Got it, passed on.")
            const history = (await run.history()).map((m) => String(m.content))
            expect(history.some((c) => c.includes("Ship the migration?"))).toBe(true)
            expect(history.some((c) => c.includes("yes, ship it"))).toBe(true)
            expect(run.of("question.asked").length).toBe(1)
            expect(run.of("question.answered").length).toBe(1)
        } finally {
            await run.cleanup()
        }
    })

    test("a waiting reply wakes when the answer arrives", async () => {
        const run = await booted()
        try {
            const { questionId } = await run.hub.ask("owned", {
                text: "Which repo?",
                askedBy: "operator",
            })
            const waiting = run.hub.reply("owned", questionId, "operator", 5_000)
            await run.say("dispach")
            expect(await waiting).toEqual({ kind: "answered", answer: "dispach" })
        } finally {
            await run.cleanup()
        }
    })

    test("another chat, a group, or an empty message never answers", async () => {
        const run = await booted()
        try {
            const { questionId } = await run.hub.ask("owned", {
                text: "Ship?",
                askedBy: "operator",
            })
            await run.say("I'm not the owner", STRANGER)
            await run.say("group chatter", OWNER, { group: true })
            await run.say("   ")
            expect(await run.hub.reply("owned", questionId, "operator", 0)).toEqual({
                kind: "pending",
            })
            // The stranger's and the group's messages went on to be turns, as they always did.
            expect(run.modelCalls()).toBeGreaterThan(0)
        } finally {
            await run.cleanup()
        }
    })

    test("a sender allowFrom refuses cannot answer, even from the owner's chat id", async () => {
        const run = await booted({ allowFrom: [STRANGER] })
        try {
            const { questionId } = await run.hub.ask("owned", {
                text: "Ship?",
                askedBy: "operator",
            })
            await run.say("yes")
            expect(await run.hub.reply("owned", questionId, "operator", 0)).toEqual({
                kind: "pending",
            })
            expect(run.of("agent.channel.rejected").length).toBe(1)
        } finally {
            await run.cleanup()
        }
    })

    test("one at a time: a second question waits until the first is answered", async () => {
        const run = await booted()
        try {
            const first = await run.hub.ask("owned", { text: "First?", askedBy: "operator" })
            const second = await run.hub.ask("owned", { text: "Second?", askedBy: "operator" })
            expect(run.sent.filter((m) => m.text.includes("Second?")).length).toBe(0)
            expect(
                run.of("question.asked").map((e) => (e.data as { queued: boolean }).queued),
            ).toEqual([false, true])

            await run.say("one")
            expect(run.sent.filter((m) => m.text.includes("Second?")).length).toBe(1)
            await run.say("two")

            expect(await run.hub.reply("owned", first.questionId, "operator", 0)).toEqual({
                kind: "answered",
                answer: "one",
            })
            expect(await run.hub.reply("owned", second.questionId, "operator", 0)).toEqual({
                kind: "answered",
                answer: "two",
            })
        } finally {
            await run.cleanup()
        }
    })

    test("only the principal that asked can read the answer", async () => {
        const run = await booted()
        try {
            const { questionId } = await run.hub.ask("owned", { text: "Ship?", askedBy: "key:a" })
            await run.say("yes")
            expect(await run.hub.reply("owned", questionId, "key:b", 0)).toEqual({
                kind: "not_found",
            })
            expect(await run.hub.reply("owned", "q_nope", "key:a", 0)).toEqual({
                kind: "not_found",
            })
        } finally {
            await run.cleanup()
        }
    })

    test("notify reaches the owner and lands in that chat's history", async () => {
        const run = await booted()
        try {
            await run.hub.notify("owned", "Codex finished the task.")
            await run.hub.notify("owned", "Codex finished the task.")
            expect(run.sent.filter((m) => m.to === OWNER).length).toBe(2)
            const history = (await run.history()).map((m) => String(m.content))
            expect(history.filter((c) => c.includes("Codex finished")).length).toBe(2)
        } finally {
            await run.cleanup()
        }
    })

    test("under sessions.scope owner, the exchange lands in the owner's conversation", async () => {
        const run = await booted({ scope: "owner" })
        try {
            await run.assignOwner()
            const { questionId } = await run.hub.ask("owned", {
                text: "Which repo?",
                askedBy: "op",
            })
            await run.say("dispach")
            await run.hub.notify("owned", "Codex finished, thread t_1.")
            expect(await run.hub.reply("owned", questionId, "op", 0)).toEqual({
                kind: "answered",
                answer: "dispach",
            })
            // The owner's turns from this chat run in owner:<P>; the channel key would be a session
            // no later turn reads.
            const owner = (await run.history("owner:me:owner1")).map((m) => String(m.content))
            expect(owner.some((c) => c.includes("Which repo?"))).toBe(true)
            expect(owner.some((c) => c.includes("dispach"))).toBe(true)
            expect(owner.some((c) => c.includes("thread t_1"))).toBe(true)
            expect((await run.history()).length).toBe(0)
        } finally {
            await run.cleanup()
        }
    })

    test("no owner target: asking and notifying refuse with owner_target_missing", async () => {
        const run = await booted({ owner: false })
        try {
            expect(run.hub.ownerTarget("owned")).toBeUndefined()
            await expect(run.hub.ask("owned", { text: "?", askedBy: "operator" })).rejects.toThrow(
                /no owner target/,
            )
            await expect(run.hub.notify("owned", "hi")).rejects.toThrow(/no owner target/)
        } finally {
            await run.cleanup()
        }
    })
})

describe("Questions registry", () => {
    const target = { channel: "wa", to: OWNER }

    test("an unanswered question is abandoned at its ttl and the next one is handed on", async () => {
        const seen: { id: string; next?: string; outNow?: string }[] = []
        const questions = new Questions({
            ttlMs: 30,
            onAbandon: (q: Question, _reason, next) => {
                if (next !== undefined) questions.markAsked(next)
                // Read inside the callback: the next question has a ttl of its own, so checking after
                // a sleep would race it.
                const outNow = questions.outstanding("a")?.id
                seen.push({
                    id: q.id,
                    ...(next === undefined ? {} : { next: next.id }),
                    ...(outNow === undefined ? {} : { outNow }),
                })
            },
        })
        const first = questions.add({ agentId: "a", askedBy: "op", text: "1", target })
        questions.markAsked(first.question)
        const second = questions.add({ agentId: "a", askedBy: "op", text: "2", target })
        expect(second.deliverNow).toBe(false)

        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(seen[0]).toEqual({
            id: first.question.id,
            next: second.question.id,
            outNow: second.question.id,
        })
        expect(await questions.reply("a", first.question.id, "op", 0)).toEqual({
            kind: "not_found",
        })
        questions.shutdown()
    })

    test("shutdown abandons what is open and hands nothing on", () => {
        const reasons: string[] = []
        const nexts: (Question | undefined)[] = []
        const questions = new Questions({
            onAbandon: (_q, reason, next) => {
                reasons.push(reason)
                nexts.push(next)
            },
        })
        const first = questions.add({ agentId: "a", askedBy: "op", text: "1", target })
        questions.markAsked(first.question)
        questions.add({ agentId: "a", askedBy: "op", text: "2", target })
        questions.shutdown()
        expect(reasons).toEqual(["shutdown", "shutdown"])
        expect(nexts).toEqual([undefined, undefined])
    })
})
