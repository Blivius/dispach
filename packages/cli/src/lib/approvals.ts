/**
 * Approvals for a runtime this process owns: the embedded `run`.
 *
 * The server's registry does the same job for a host, and is deliberately not imported here: `run`
 * would then load the whole HTTP package to hold a map. What a terminal needs is smaller — an approver to
 * hand `Runtime.create`, and a way for the card to answer by id. The question itself reaches the screen
 * as core's `approval.requested` event, the same one an attached view reads off the wire, so the card
 * has one source in both modes.
 */

import type { ApprovalAnswer, ApprovalRequest, Approver } from "@dispach/core"

export interface LocalApprovals {
    /** The runtime's `approve` option. */
    readonly approver: Approver
    /** Answer one. False when it is no longer waiting: answered already, or its turn ended. */
    answer(approvalId: string, answer: ApprovalAnswer): boolean
}

export function localApprovals(): LocalApprovals {
    const waiting = new Map<string, (answer: ApprovalAnswer) => void>()
    return {
        approver: (request: ApprovalRequest) =>
            new Promise<ApprovalAnswer>((resolve) => {
                const settle = (answer: ApprovalAnswer) => {
                    waiting.delete(request.approvalId)
                    resolve(answer)
                }
                waiting.set(request.approvalId, settle)
                // Core already races the turn's signal and reports `abandoned`; this only takes the
                // entry out of the map, so a card answered late gets `false` instead of a stale hit.
                request.signal.addEventListener("abort", () => settle(false), { once: true })
            }),
        answer: (approvalId, answer) => {
            const settle = waiting.get(approvalId)
            if (settle === undefined) return false
            settle(answer)
            return true
        },
    }
}
