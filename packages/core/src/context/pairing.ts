/**
 * Every tool call in a stored history answered, and every result beside its call, before a prompt is
 * built from it.
 *
 * Under the `native` dialect an assistant message carries its calls and each result is a `tool` message
 * naming one by id. Converse refuses a request holding a `toolUse` with no `toolResult`, and the refusal
 * is a `ValidationException` on *every* later turn of the conversation, a plain "hi" included, because
 * the broken pair is in the history each one sends. A turn that ended on its second unusable call stored
 * the call and none of its results (live, 2026-12-04); `turn.ts` now answers them before it ends. This is
 * the read side, so a conversation stored before that fix, or by any path that ends a turn between a call
 * and its result, still works. The store is not touched.
 *
 * A call's results are the `tool` messages naming it before the next message that makes calls: one
 * further down is moved up beside the call, since Converse reads a result only in the message right
 * after its call. The search stops at the next call block because some endpoints number their call ids
 * per turn (`call_0`), so an id further on can belong to a different call. A `tool` message that answers
 * no call there, or answers one a second time, is left out: both providers refuse it, and it carries
 * nothing the model could tie to a request. A call with no result at all gets the runtime's record that
 * none was kept.
 */

import type { ChatMessage } from "../model/provider.ts"

/**
 * The result supplied for a call that has none. It does not say the call did not run: a turn stopped or
 * killed while a tool was running ends with the work done and no result kept.
 */
export const UNANSWERED_CALL =
    "No result was kept for this call: the turn it was made in ended first. It may or may not have run, so check before doing it again."

/** `history` with each call's results right after it and none missing; the same array when nothing moved. */
export function answerUnansweredCalls(history: readonly ChatMessage[]): readonly ChatMessage[] {
    const out: ChatMessage[] = []
    for (let i = 0; i < history.length; i += 1) {
        const message = history[i]
        if (message === undefined) continue
        // A result reaches `out` only beside its call; one reached here was not one.
        if (message.role === "tool") continue
        out.push(message)
        const calls = message.role === "assistant" ? (message.toolCalls ?? []) : []
        if (calls.length === 0) continue
        const ids = new Set(calls.map((call) => call.id))
        const found = new Map<string, number>()
        for (let j = i + 1; j < history.length; j += 1) {
            const next = history[j]
            if (next === undefined) continue
            if (next.role === "assistant" && (next.toolCalls?.length ?? 0) > 0) break
            const id = next.role === "tool" ? next.toolCallId : undefined
            if (id !== undefined && ids.has(id) && !found.has(id)) found.set(id, j)
        }
        // In the order they were stored, so a history already in order comes back as it was.
        for (const at of [...found.values()].sort((a, b) => a - b)) {
            out.push(history[at] as ChatMessage)
        }
        for (const call of calls) {
            if (found.has(call.id)) continue
            out.push({
                role: "tool",
                content: UNANSWERED_CALL,
                toolCallId: call.id,
                origin: "repair",
            })
        }
    }
    const same = out.length === history.length && out.every((m, k) => m === history[k])
    return same ? history : out
}
