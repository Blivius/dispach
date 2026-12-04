/**
 * `answerUnansweredCalls`: a stored call with no result gets one, in place, and a history with none
 * missing comes back untouched.
 */
import { answerUnansweredCalls, UNANSWERED_CALL } from "../src/context/pairing.ts"
import type { ChatMessage } from "../src/model/provider.ts"
import { describe, expect, test } from "./_harness.ts"

const call = (...ids: string[]): ChatMessage => ({
    role: "assistant",
    content: "",
    toolCalls: ids.map((id) => ({ id, name: "now", arguments: "{}" })),
})
const result = (id: string): ChatMessage => ({ role: "tool", content: "ok", toolCallId: id })
const user = (content: string): ChatMessage => ({ role: "user", content })

describe("answerUnansweredCalls", () => {
    test("a history with every call answered is returned as it is", () => {
        const history = [user("a"), call("c1", "c2"), result("c1"), result("c2"), user("b")]
        expect(answerUnansweredCalls(history)).toBe(history)
    })

    test("a call at the end with no result gets one", () => {
        const out = answerUnansweredCalls([user("a"), call("c1", "c2")])
        expect(out.map((m) => [m.role, m.toolCallId ?? ""])).toEqual([
            ["user", ""],
            ["assistant", ""],
            ["tool", "c1"],
            ["tool", "c2"],
        ])
        expect(out[2]?.content).toBe(UNANSWERED_CALL)
    })

    test("a missing result goes after the ones that exist, before what follows", () => {
        const out = answerUnansweredCalls([
            call("c1", "c2"),
            result("c1"),
            user("next"),
            call("c3"),
            result("c3"),
        ])
        expect(out.map((m) => m.toolCallId ?? m.role)).toEqual([
            "assistant",
            "c1",
            "c2",
            "user",
            "assistant",
            "c3",
        ])
        expect(out[1]?.content).toBe("ok")
        expect(out[2]?.content).toBe(UNANSWERED_CALL)
    })
})
