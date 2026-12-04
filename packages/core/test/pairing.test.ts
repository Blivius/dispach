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

describe("results out of place", () => {
    test("a result stored after something else is moved up beside its call", () => {
        const history = [user("a"), call("c1"), user("note"), result("c1"), user("b")]
        const out = answerUnansweredCalls(history)
        expect(out.map((m) => m.toolCallId ?? m.content)).toEqual(["a", "", "c1", "note", "b"])
        expect(out[2]?.content).toBe("ok")
    })

    test("a result with no call before it is left out", () => {
        // A compaction or a checkpoint that kept a result and cut its call: both providers refuse it.
        const out = answerUnansweredCalls([user("a"), result("gone"), user("b")])
        expect(out.map((m) => m.role)).toEqual(["user", "user"])
    })

    test("a second result for the same call is left out", () => {
        const history = [call("c1"), result("c1"), { ...result("c1"), content: "again" }, user("b")]
        const out = answerUnansweredCalls(history)
        expect(out.map((m) => m.content)).toEqual(["", "ok", "b"])
    })

    test("an id reused by a later call block answers that block, not the earlier one", () => {
        // Some endpoints number call ids per turn, so `call_0` comes round again.
        const history = [
            call("call_0"),
            user("next"),
            call("call_0"),
            { ...result("call_0"), content: "second" },
        ]
        const out = answerUnansweredCalls(history)
        expect(out.map((m) => m.content)).toEqual(["", UNANSWERED_CALL, "next", "", "second"])
    })

    test("the supplied result does not claim the call never ran", () => {
        expect(UNANSWERED_CALL).toContain("may or may not have run")
        expect(UNANSWERED_CALL).not.toMatch(/was not run/)
    })
})
