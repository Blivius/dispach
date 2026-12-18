/**
 * The chat mounted over a fake source that hands events in by hand, so an approval can be asked and answered
 * with no runtime. Shared by the card's tests and the key matrix, which drives the same card in every spelling.
 */

import type { AnyEvent } from "@dispach/core"
import { createElement as h } from "react"
import { App } from "#components/App"
import type { AppProps } from "#lib/schema"
import { mount } from "./frame.tsx"

export function chat() {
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
    const ask = (approvalId: string, match: string, workdir?: string) =>
        event("approval.requested", {
            approvalId,
            slug: "exec",
            callId: approvalId,
            match,
            ...(workdir === undefined ? {} : { workdir }),
            mutating: true,
            reason: "No rule matched exec, so it needs an answer from a person.",
        })
    const resolve = (approvalId: string, granted: boolean) =>
        event("approval.resolved", { approvalId, slug: "exec", granted, by: "approver" })
    return { app, ask, resolve, answers, saved, attention }
}
