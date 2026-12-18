/**
 * Opening a conversation that has a turn in flight, and going to the questions that wait.
 *
 * The page showed nothing for a question another client queued: history stops before a running turn's own
 * message, and the count in the header led nowhere. `packages/client/test/client.test.ts` runs
 * the same functions against a real server.
 */

import { describe, expect, test } from "bun:test"
import type { AgentClient, PendingApproval } from "@dispach/client"
import { missingQuestion, nextWaiting, readConversation, stillWaiting } from "../src/lib/open.ts"
import type { Row } from "../src/lib/transcript.ts"

const question = (
    approvalId: string,
    sessionKey: string,
    over: Partial<PendingApproval> = {},
): PendingApproval => ({
    approvalId,
    agentId: "milo",
    sessionKey,
    turnId: `turn_${approvalId}`,
    slug: "exec",
    callId: "c1",
    mutating: true,
    reason: "asked",
    requestedAt: "2026-12-15T00:00:00.000Z",
    ...over,
})

const card = (approvalId: string, settled?: "granted"): Row => ({
    kind: "approval",
    id: approvalId,
    approvalId,
    slug: "exec",
    reason: "asked",
    ...(settled === undefined ? {} : { settled }),
})

function agent(
    turns: readonly { turnId: string; sessionKey: string; status: string; input: string }[],
    messages: readonly { role: string; content: string; turnId?: string; origin?: string }[],
) {
    const calls: string[] = []
    const fake = {
        turns: async () => {
            calls.push("turns")
            return { turns }
        },
        turn: (turnId: string) => ({
            get: async () => {
                calls.push(`turn:${turnId}`)
                return turns.find((turn) => turn.turnId === turnId)
            },
        }),
        messages: async () => {
            calls.push("messages")
            return { messages }
        },
    } as unknown as Pick<AgentClient, "turn" | "turns" | "messages">
    return { fake, calls }
}

const fresh = { stale: () => false }

describe("reading a conversation", () => {
    test("a running turn comes back with what was asked, and the turn is read before the messages", async () => {
        const { fake, calls } = agent(
            [
                { turnId: "t_other", sessionKey: "api:b", status: "running", input: "not here" },
                { turnId: "t_2", sessionKey: "api:a", status: "running", input: "make a file" },
            ],
            [
                { role: "assistant", content: "hello", turnId: "t_1" },
                { role: "assistant", content: "ACTION: now", turnId: "t_1", origin: "call" },
                { role: "user", content: "hi", turnId: "t_1" },
            ],
        )
        expect(await readConversation(fake, "api:a", fresh)).toEqual({
            rows: [
                { kind: "user", id: "h0", text: "hi" },
                { kind: "reply", id: "h1", text: "hello" },
            ],
            turn: { turnId: "t_2", input: "make a file" },
            shown: new Set(["t_1", "t_2"]),
        })
        expect(calls).toEqual(["turns", "messages"])
    })

    test("a turn that ended between the two reads is shown once, from the history", async () => {
        const { fake } = agent(
            [{ turnId: "t_1", sessionKey: "api:a", status: "running", input: "hi" }],
            [
                { role: "assistant", content: "hello", turnId: "t_1" },
                { role: "user", content: "hi", turnId: "t_1" },
            ],
        )
        const opened = await readConversation(fake, "api:a", fresh)
        expect(opened?.turn).toBeUndefined()
        expect(opened?.rows.length).toBe(2)
    })

    test("a question's own turn is read by id, and a finished one is not followed", async () => {
        const { fake, calls } = agent(
            [{ turnId: "t_1", sessionKey: "api:a", status: "final", input: "hi" }],
            [],
        )
        expect(await readConversation(fake, "api:a", { ...fresh, turnId: "t_1" })).toEqual({
            rows: [],
            shown: new Set(),
        })
        expect(calls[0]).toBe("turn:t_1")
    })

    test("a page that moved on gets nothing, whichever read it moved during", async () => {
        const { fake } = agent(
            [{ turnId: "t_1", sessionKey: "api:a", status: "running", input: "hi" }],
            [],
        )
        for (const during of [1, 2]) {
            let asked = 0
            const stale = () => {
                asked += 1
                return asked >= during
            }
            expect(await readConversation(fake, "api:a", { stale })).toBeUndefined()
        }
    })
})

describe("waiting on you", () => {
    const two = [question("a1", "api:a"), question("a2", "api:a"), question("b1", "api:b")]

    test("goes to the oldest, then to each other conversation, then round again", () => {
        const press = (sessionKey: string | undefined, onScreen = true) =>
            nextWaiting(two, { sessionKey, onScreen })
        expect(press(undefined)).toBe("api:a")
        expect(press("api:unrelated")).toBe("api:a")
        expect(press("api:a")).toBe("api:b")
        expect(press("api:b")).toBe("api:a")
        // Open behind a panel is not on screen: the press shows it rather than skipping it.
        expect(press("api:a", false)).toBe("api:a")
        expect(nextWaiting([], { sessionKey: "api:a", onScreen: true })).toBeUndefined()
    })

    test("a subagent's question leads to the conversation that ran it, and to that turn", () => {
        const child = question("c1", "subagent:x", {
            parentSessionKey: "api:a",
            parentTurnId: "turn_parent",
        })
        const waiting = stillWaiting([child, question("b1", "api:b")], "milo", [])
        expect(nextWaiting(waiting, { sessionKey: undefined, onScreen: true })).toBe("api:a")
        expect(missingQuestion(waiting, "api:a", [])).toMatchObject({
            approvalId: "c1",
            turnId: "turn_parent",
        })
        expect(missingQuestion(waiting, "subagent:x", [])).toBeUndefined()
    })

    test("another agent's questions are not this page's, even under the same conversation key", () => {
        // After a switch the listing is the previous agent's until the next one is read.
        expect(stillWaiting(two, "bo", [])).toEqual([])
        expect(stillWaiting(two, undefined, [])).toEqual([])
    })

    test("an answer seen here stops counting before the poll catches up", () => {
        expect(
            stillWaiting(two, "milo", [card("a1", "granted"), card("a2")]).map(
                (row) => row.approvalId,
            ),
        ).toEqual(["a2", "b1"])
    })

    test("only a question of the open conversation with no card is looked for, and once", () => {
        expect(missingQuestion(two, "api:a", [])?.approvalId).toBe("a1")
        expect(missingQuestion(two, "api:a", [card("a1")])?.approvalId).toBe("a2")
        expect(missingQuestion(two, "api:a", [], { tried: new Set(["a1", "a2"]) })).toBeUndefined()
        expect(missingQuestion(two, "api:c", [])).toBeUndefined()
        expect(missingQuestion(two, undefined, [])).toBeUndefined()
    })

    test("a question is looked for while this page's own message is followed, not while its turn is", () => {
        // The message sent from here is behind the turn that asks, so following it shows nothing.
        const one = [question("a1", "api:a")]
        expect(missingQuestion(one, "api:a", [], { following: "t_mine" })?.approvalId).toBe("a1")
        expect(missingQuestion(one, "api:a", [], { following: "turn_a1" })).toBeUndefined()
    })
})
