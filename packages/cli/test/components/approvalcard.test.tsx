/**
 * The approval card: what each key does, and that the rows drawn are the rows the frame was charged.
 *
 * The second half is the one only a render can check. `cardLayout` is what `chatFrame` subtracts from the
 * terminal before anything is drawn, and a card one row taller than that scrolls the alternate screen.
 */

import { describe, expect, test } from "bun:test"
import type { AnyEvent } from "@dispach/core"
import { createElement as h } from "react"
import { App } from "#components/App"
import { ApprovalCard } from "#components/ApprovalCard"
import {
    type ApprovalView,
    CARD_COMMAND_MAX_ROWS,
    CARD_START,
    type CardState,
    cardKey,
    cardLayout,
    cardOptions,
} from "#lib/approval-card"
import type { AppProps } from "#lib/schema"
import type { KeyState } from "#lib/types"
import { KEY, mount, overflowing, renderFrame } from "../helpers/frame.tsx"

const NONE: KeyState = {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageUp: false,
    pageDown: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    home: false,
    end: false,
    super: false,
}

const PUSH: ApprovalView = {
    approvalId: "ap_1",
    slug: "exec",
    match: "git push origin main",
    mutating: true,
    reason: "No rule matched exec, so it needs an answer from a person.",
}

function keys(view: ApprovalView, presses: readonly [string, Partial<KeyState>][]) {
    let state: CardState = CARD_START
    for (const [input, key] of presses) {
        const next = cardKey(state, view, input, { ...NONE, ...key })
        if (next.outcome !== undefined || next.cancel === true) return next
        state = next.state
    }
    return { state }
}

describe("what each answer does", () => {
    test("1 is yes, 2 is yes with the rule, 3 is no", () => {
        expect(keys(PUSH, [["1", {}]]).outcome).toEqual({ granted: true })
        expect(keys(PUSH, [["2", {}]]).outcome).toEqual({
            granted: true,
            always: ["exec(git push:*)"],
        })
        expect(keys(PUSH, [["3", {}]]).outcome).toEqual({ granted: false })
    })

    test("esc is no, from the options and from the reason field alike", () => {
        expect(keys(PUSH, [["", { escape: true }]]).outcome).toEqual({ granted: false })
        expect(
            keys(PUSH, [
                ["", { tab: true }],
                ["x", {}],
                ["", { escape: true }],
            ]).outcome,
        ).toEqual({
            granted: false,
        })
    })

    test("tab opens the reason, and enter sends it as the note", () => {
        const done = keys(PUSH, [
            ["", { tab: true }],
            ["use ", {}],
            ["staging", {}],
            ["", { return: true }],
        ])
        expect(done.outcome).toEqual({ granted: false, note: "use staging" })
    })

    test("arrows then enter choose the highlighted option", () => {
        expect(
            keys(PUSH, [
                ["", { downArrow: true }],
                ["", { return: true }],
            ]).outcome,
        ).toEqual({
            granted: true,
            always: ["exec(git push:*)"],
        })
    })

    test("^C refuses and asks for the turn to stop", () => {
        const done = keys(PUSH, [["c", { ctrl: true }]])
        expect(done.outcome).toEqual({ granted: false })
        expect(done.cancel).toBe(true)
    })

    test("no rule worth offering means no second option, and the numbers follow", () => {
        const redirect = { ...PUSH, match: "cat notes > ~/.bashrc" }
        expect(cardOptions(redirect).map((option) => option.choice)).toEqual([
            "yes",
            "no",
            "explain",
        ])
        expect(keys(redirect, [["2", {}]]).outcome).toEqual({ granted: false })
        expect(cardLayout(redirect, CARD_START, 80, 1).hint).toContain("1–3")
        expect(cardLayout(PUSH, CARD_START, 80, 1).hint).toContain("1–4")
    })
})

describe("the card on screen", () => {
    const long: ApprovalView = {
        ...PUSH,
        match: Array.from({ length: 20 }, (_, i) => `echo line ${i}`).join("\n"),
    }

    for (const columns of [60, 80, 100]) {
        test(`draws exactly the rows it was charged, at ${columns} columns`, () => {
            for (const [view, state] of [
                [PUSH, CARD_START],
                [long, CARD_START],
                [
                    PUSH,
                    {
                        cursor: 3,
                        note: "a reason that is long enough to wrap onto a second row ".repeat(2),
                    },
                ],
            ] as const) {
                const frame = renderFrame(h(ApprovalCard, { view, state, columns, waiting: 2 }), {
                    columns,
                })
                expect(frame.lines.length).toBe(cardLayout(view, state, columns, 2).rows)
                expect(overflowing(frame, columns)).toEqual([])
            }
        })
    }

    test("shows the command verbatim, the rule it would save, and how many are waiting", () => {
        const frame = renderFrame(
            h(ApprovalCard, { view: PUSH, state: CARD_START, columns: 80, waiting: 3 }),
            {
                columns: 80,
            },
        )
        expect(frame.text).toContain("Run this command?")
        expect(frame.text).toContain("git push origin main")
        expect(frame.text).toContain("don't ask again for exec(git push:*)")
        expect(frame.text).toContain("2 more waiting")
    })

    test("a command too long to show says how much is hidden", () => {
        const layout = cardLayout(long, CARD_START, 80, 1)
        expect(layout.command.length).toBe(CARD_COMMAND_MAX_ROWS)
        expect(layout.hidden).toBe(20 - CARD_COMMAND_MAX_ROWS)
    })
})

/**
 * React flushes passive effects after Ink's commit, so a frame can show the card before the effect that
 * attaches its `useInput`, or rings the bell, has run. A zero-delay settle reads in between.
 */
const SETTLE_MS = 30

describe("the card in the chat (Phase 43)", () => {
    function chat() {
        let emit: (event: AnyEvent) => void = () => {}
        const answers: string[] = []
        const saved: string[][] = []
        const attention: string[] = []
        const filter = { push: (text: string) => text, endStep: () => "", end: () => "" }
        const source: AppProps["source"] = {
            kind: "embedded",
            agentId: "milo",
            describe: () => ({
                agentId: "milo",
                name: "milo",
                model: "m",
                dialect: "nlt",
                window: 32_768,
                catalogueTokens: 120,
                thinking: "none",
                warnings: [],
            }),
            subscribe: (handler) => {
                emit = handler
                return () => {}
            },
            send: async () => ({
                text: "",
                reason: "final" as const,
                steps: 1,
                durationMs: 1,
                tokens: { prompt: 0, output: 0 },
            }),
            streamFilter: () => filter as unknown as ReturnType<AppProps["source"]["streamFilter"]>,
            history: async () => [],
            sessions: async () => [],
            clearSession: async () => {},
            ownConversation: async () => undefined,
            answerApproval: async (approvalId, answer) => {
                answers.push(`${approvalId}:${JSON.stringify(answer)}`)
                return true
            },
            allowAlways: async (rules) => {
                saved.push([...rules])
                return `saved to agent.yaml: ${rules.join(", ")}`
            },
            resolveSessionKey: async (key: string) => key,
            rotateSession: async () => undefined,
            tools: async () => ({ dialect: "nlt", catalogueTokens: 120, tools: [] }),
            context: async () => {
                throw new Error("unused")
            },
            close: async () => {},
        }
        const app = mount(
            h(App, {
                source,
                sessionKey: "local:abc",
                model: "m",
                agentName: "milo",
                initial: {
                    items: [],
                    live: undefined,
                    status: "idle",
                    nextId: 1,
                    turnFrom: undefined,
                },
                showReasoning: false,
                quiet: true,
                onAttention: (bytes: string) => attention.push(bytes),
            }),
            { columns: 80, rows: 30 },
        )
        const event = <K extends AnyEvent["type"]>(
            type: K,
            data: Extract<AnyEvent, { type: K }>["data"],
        ) =>
            emit({
                v: 1,
                ts: "2026-12-12T00:00:00.000Z",
                runtimeId: "t",
                sessionKey: "local:abc",
                type,
                data,
            } as AnyEvent)
        const ask = (approvalId: string, match: string) =>
            event("approval.requested", {
                approvalId,
                slug: "exec",
                callId: approvalId,
                match,
                mutating: true,
                reason: "No rule matched exec, so it needs an answer from a person.",
            })
        const resolve = (approvalId: string, granted: boolean) =>
            event("approval.resolved", { approvalId, slug: "exec", granted, by: "approver" })
        return { app, ask, resolve, answers, saved, attention }
    }

    test("replaces the composer, answers on a key, and rings once", async () => {
        const { app, ask, resolve, answers, attention } = chat()
        await app.settle(SETTLE_MS)
        ask("ap_1", "git push origin main")
        await app.settle(SETTLE_MS)
        const shown = app.frame()
        expect(shown.text).toContain("Run this command?")
        expect(shown.lines.length).toBeLessThanOrEqual(30)
        expect(attention).toEqual(["\u0007\u001b[22;0t\u001b]0;milo needs your answer\u0007"])

        await app.press("3")
        await app.settle(SETTLE_MS)
        expect(answers).toEqual(["ap_1:false"])
        resolve("ap_1", false)
        await app.settle(SETTLE_MS)
        expect(app.frame().text).not.toContain("Run this command?")
        expect(attention.at(-1)).toBe("\u001b[23;0t")
        app.unmount()
    })

    test("a reason typed after tab reaches the answer, and not the draft under the card", async () => {
        const { app, ask, resolve, answers } = chat()
        await app.settle(SETTLE_MS)
        ask("ap_1", "psql prod")
        await app.settle(SETTLE_MS)
        await app.press(KEY.tab)
        for (const char of "staging") await app.press(char)
        await app.press(KEY.enter)
        await app.settle(SETTLE_MS)
        expect(answers).toEqual(['ap_1:{"granted":false,"note":"staging"}'])
        resolve("ap_1", false)
        await app.settle(SETTLE_MS)
        expect(app.frame().text).not.toContain("staging")
        app.unmount()
    })

    test("don't ask again saves the rule and answers the next matching question itself", async () => {
        const { app, ask, resolve, answers, saved } = chat()
        await app.settle(SETTLE_MS)
        ask("ap_1", "git push origin main")
        await app.settle(SETTLE_MS)
        await app.press("2")
        await app.settle(SETTLE_MS)
        expect(answers).toEqual(["ap_1:true"])
        expect(saved).toEqual([["exec(git push:*)"]])
        expect(app.frame().text).toContain("saved to agent.yaml")
        resolve("ap_1", true)
        ask("ap_2", "git push --tags")
        await app.settle(SETTLE_MS)
        await app.settle(SETTLE_MS)
        expect(answers).toEqual(["ap_1:true", "ap_2:true"])
        app.unmount()
    })
})
