/**
 * The message a person typed is never lost. On an owner-scoped agent with no owner, "+ new conversation"
 * asked for a rotation the server refuses, after the draft was cleared, so the first message vanished.
 */

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { DispachError } from "@dispach/client"
import {
    conversationFor,
    messageId,
    nextSent,
    parseSent,
    putBack,
    type StoredSent,
    sentAgain,
    stillSent,
    type Unsent,
} from "../src/lib/send.ts"
import { writableKey } from "../src/lib/session.ts"

const refusal = (code: string) =>
    new DispachError({ code, message: code, hint: "a hint" }, { status: 409 })

function route(over: Partial<Parameters<typeof conversationFor>[0]> = {}) {
    const calls: string[] = []
    const key = conversationFor({
        open: undefined,
        fresh: true,
        scope: "owner",
        rotate: async () => {
            calls.push("rotate")
            return { sessionKey: "owner:me:new" }
        },
        mint: () => {
            calls.push("mint")
            return "web:abc123"
        },
        ...over,
    })
    return { key, calls }
}

describe("which conversation a message goes into", () => {
    test("the open one, a rotation where the agent keeps one per person, or a key of our own", async () => {
        expect(await route({ open: "api:a" }).key).toBe("api:a")
        expect(await route().key).toBe("owner:me:new")
        expect(await route({ scope: "channel-peer" }).key).toBe("web:abc123")
        const first = route({ fresh: false })
        expect(await first.key).toBe("web:abc123")
        expect(first.calls).toEqual(["mint"])
    })

    test("an agent with nobody to rotate for gets a new conversation, not a refusal", async () => {
        const rotate = () => Promise.reject(refusal("session_not_rotatable"))
        expect(await route({ rotate }).key).toBe("web:abc123")
    })

    test("any other refusal is reported", async () => {
        const rotate = () => Promise.reject(refusal("agent_busy"))
        await expect(route({ rotate }).key).rejects.toMatchObject({ code: "agent_busy" })
    })
})

describe("a message that did not go", () => {
    test("goes back in the box, ahead of anything typed since", () => {
        expect(putBack("hello there", "")).toBe("hello there")
        expect(putBack("hello there", "and more")).toBe("hello there\nand more")
    })

    const place = { agentId: "aa", sessionKey: "web:one" }
    const image = { data: "x" }
    const failed: Unsent<{ data: string }> = {
        place,
        typed: "pay the invoice",
        images: [image],
        inBox: true,
        id: "k1",
        sessionKey: "web:one",
    }

    test("sent again unchanged, it is the same request, so a lost answer does not run it twice", () => {
        const same = { place, typed: "pay the invoice", images: [image] }
        expect(sentAgain([failed], same)?.id).toBe("k1")
        // A conversation of its own was minted for the first try: the retry is the same one.
        const minted = { ...failed, place: { agentId: "aa", sessionKey: undefined } }
        expect(sentAgain([minted], { ...same, place: minted.place })?.sessionKey).toBe("web:one")
    })

    test("anything else is a new message", () => {
        const same = { place, typed: "pay the invoice", images: [image] }
        expect(sentAgain([failed], { ...same, typed: "pay it" })).toBeUndefined()
        expect(sentAgain([failed], { ...same, images: [] })).toBeUndefined()
        expect(sentAgain([failed], { ...same, images: [{ data: "y" }] })).toBeUndefined()
        for (const other of [
            { agentId: "bb", sessionKey: "web:one" },
            { agentId: "aa", sessionKey: "web:two" },
        ])
            expect(sentAgain([failed], { ...same, place: other })).toBeUndefined()
        // Kept for a conversation that is not open: nobody has seen it in a box.
        expect(sentAgain([{ ...failed, inBox: false }], same)).toBeUndefined()
    })

    test("an id is printable, and as long as the bytes it came from", () => {
        expect(messageId((count) => new Uint8Array(count).fill(10))).toBe("0a".repeat(16))
    })
})

describe("a message waiting behind somebody else's turn", () => {
    const stored = (id: string): StoredSent => ({
        id,
        text: id,
        turnId: `t_${id}`,
        agentId: "aa",
        sessionKey: "web:one",
    })

    test("survives reading the conversation, and is dropped once its turn is shown there", () => {
        const mine = { id: "b", text: "b", turnId: "t_b", drawn: true }
        // Its turn was being followed, and the question ahead of it took the page: it waits again.
        expect(stillSent([mine], [stored("b")], new Set(["t_a"]))).toEqual([
            { id: "b", text: "b", turnId: "t_b" },
        ])
        // A reload has only what was stored.
        expect(stillSent([], [stored("b")], new Set()).map((entry) => entry.id)).toEqual(["b"])
        expect(stillSent([mine], [stored("b")], new Set(["t_b"]))).toEqual([])
        // One the server has not answered for yet is in no history, and stays.
        expect(stillSent([{ id: "c", text: "c" }], [stored("b")], new Set(["t_b"]))).toEqual([
            { id: "c", text: "c" },
        ])
    })

    test("goes in the order it was sent, and never past one the server has not taken", () => {
        const drawn = { id: "a", text: "a", turnId: "t_a", drawn: true }
        const b = { id: "b", text: "b", turnId: "t_b" }
        expect(nextSent([drawn, b, { id: "c", text: "c", turnId: "t_c" }])?.id).toBe("b")
        expect(nextSent([drawn, { id: "x", text: "x" }, b])).toBeUndefined()
        expect(nextSent([drawn])).toBeUndefined()
    })

    test("what the tab stored is read back, and anything unreadable is nothing", () => {
        expect(parseSent(JSON.stringify([stored("b")]))).toEqual([stored("b")])
        for (const bad of [null, "", "{", "{}", "7"]) expect(parseSent(bad)).toEqual([])
    })
})

test("a message written while a member's own run is open starts a conversation instead", () => {
    expect(writableKey("handoff:r_1")).toBeUndefined()
    expect(writableKey("subagent:r_1")).toBeUndefined()
    expect(writableKey("web:one")).toBe("web:one")
    expect(writableKey(undefined)).toBeUndefined()
})

test("the page uses them: the id goes with the request, and a failure returns only where it was written", () => {
    // Read from the source, because nothing here mounts the page. Without the first, a retry after a lost
    // answer runs twice; without the second, text meant for one agent lands in another's box.
    const source = readFileSync(join(import.meta.dir, "..", "src", "app.tsx"), "utf8")
    expect(source).toContain("idempotencyKey: id,")
    expect(source).toContain("const inBox = samePlace(placeRef.current, place)")
    expect(source).toMatch(/if \(inBox\) \{\s*setDraft\(/)
})
