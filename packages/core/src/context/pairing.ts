/**
 * Every tool call in a stored history answered, before a prompt is built from it.
 *
 * Under the `native` dialect an assistant message carries its calls and each result is a `tool` message
 * naming one by id. Converse refuses a request holding a `toolUse` with no `toolResult`, and the refusal
 * is a `ValidationException` on *every* later turn of the conversation, a plain "hi" included, because
 * the broken pair is in the history each one sends. A turn that ended on its second unusable call stored
 * the call and none of its results (live, 2026-12-04); `turn.ts` now answers them before it ends. This is
 * the read side, so a conversation stored before that fix, or by any path that ends a turn between a call
 * and its result, still works: a missing result is supplied as the runtime's record that the call did not
 * run. The store is not touched.
 */

import type { ChatMessage } from "../model/provider.ts"

/** The result supplied for a call that has none. */
export const UNANSWERED_CALL = "This call was not run: the turn it was made in ended first."

/** `history` with a result after every call that lacked one; the same array when nothing was missing. */
export function answerUnansweredCalls(history: readonly ChatMessage[]): readonly ChatMessage[] {
    let out: ChatMessage[] | undefined
    for (let i = 0; i < history.length; i += 1) {
        const message = history[i]
        if (message === undefined) continue
        out?.push(message)
        const calls = message.role === "assistant" ? (message.toolCalls ?? []) : []
        if (calls.length === 0) continue
        // The results are the `tool` messages directly after it.
        let end = i + 1
        const answered = new Set<string>()
        for (let next = history[end]; next?.role === "tool"; next = history[end]) {
            if (next.toolCallId !== undefined) answered.add(next.toolCallId)
            end += 1
        }
        const missing = calls.filter((call) => !answered.has(call.id))
        if (missing.length === 0) continue
        out ??= history.slice(0, i + 1)
        out.push(...history.slice(i + 1, end))
        for (const call of missing) {
            out.push({
                role: "tool",
                content: UNANSWERED_CALL,
                toolCallId: call.id,
                origin: "repair",
            })
        }
        i = end - 1
    }
    return out ?? history
}
