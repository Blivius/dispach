/**
 * Opening a conversation: what is stored, the turn still running in it, and which question to go to.
 *
 * A turn's messages are stored when it ends, so a conversation opened mid-turn has history that stops
 * before the person's own message, and a question waiting in it was nowhere on the page. What is missing
 * is the turn's row (its id and its input), and the turn's stream then replays everything since.
 */

import type { AgentClient, PendingApproval } from "@dispach/client"
import type { Row } from "./transcript.ts"

export interface OpenedConversation {
    readonly rows: readonly Row[]
    /** The turn in flight here, with what was asked: neither is in `rows` yet. */
    readonly turn?: { readonly turnId: string; readonly input: string }
    /** Every turn above, stored or in flight, so a message sent from here is not shown a second time. */
    readonly shown: ReadonlySet<string>
}

/**
 * Read a conversation, or `undefined` when the page moved on while it was being read.
 *
 * The turn is read **before** the messages. The other order loses the reply of a turn that ends between the
 * two reads: not in the history that was read, and no longer running. This way round such a turn is in both,
 * and its id on the stored messages is what stops it being shown twice.
 */
export async function readConversation(
    agent: Pick<AgentClient, "turn" | "turns" | "messages">,
    sessionKey: string,
    options: {
        /** The turn a waiting question belongs to, when one is known. */
        readonly turnId?: string | undefined
        readonly stale: () => boolean
    },
): Promise<OpenedConversation | undefined> {
    // Without a question, the newest page of turns: one that has been running for longer than the agent's
    // last 50 turns is missed, and its question, if it asks one, brings it here by id.
    const known =
        options.turnId === undefined
            ? (await agent.turns({ limit: 50 })).turns.find(
                  (turn) => turn.sessionKey === sessionKey && turn.status === "running",
              )
            : await agent.turn(options.turnId).get()
    if (options.stale()) return undefined
    const { messages } = await agent.messages(sessionKey, { limit: 200 })
    if (options.stale()) return undefined
    const shown = new Set(messages.flatMap((message) => message.turnId ?? []))
    if (known?.status !== "running" || shown.has(known.turnId)) {
        return { rows: proseRows(messages), shown }
    }
    return {
        rows: proseRows(messages),
        turn: { turnId: known.turnId, input: known.input },
        shown: shown.add(known.turnId),
    }
}

/**
 * Stored messages as transcript rows: prose only.
 *
 * **Reversed, because the page is newest-first and the screen is oldest-first.** `GET …/messages` pages
 * backwards on purpose, which is how a chat scrolls up; rendered in wire order every reply sat above the
 * question that prompted it. `origin` separates prose from what the runtime authored (an observation, a
 * call, a repair, a digest): under NLT the invocation *is* the content, so without this a resumed
 * conversation shows `ACTION:` blocks as replies.
 */
function proseRows(
    messages: Awaited<ReturnType<AgentClient["messages"]>>["messages"],
): readonly Row[] {
    return [...messages]
        .reverse()
        .filter(
            (message) =>
                message.origin === undefined &&
                (message.role === "user" || message.role === "assistant") &&
                (message.content ?? "") !== "",
        )
        .map((message, index) => ({
            kind: message.role === "user" ? ("user" as const) : ("reply" as const),
            id: `h${index}`,
            text: message.content,
        }))
}

const cardFor = (rows: readonly Row[], approvalId: string) =>
    rows.find((row) => row.kind === "approval" && row.approvalId === approvalId)

/**
 * The questions this page counts and leads to: this agent's, not answered as far as the page knows, each
 * under the conversation it belongs to.
 *
 * The listing is up to five seconds old, so after a switch it is still the previous agent's, and turns are
 * found by id alone: following one of those would draw another agent's conversation in this one. A
 * subagent asks from a throwaway session, and its card is drawn in the turn that ran it.
 */
export function stillWaiting(
    pending: readonly PendingApproval[],
    agentId: string | undefined,
    rows: readonly Row[],
): readonly PendingApproval[] {
    return pending
        .filter((question) => {
            const card = cardFor(rows, question.approvalId)
            return (
                question.agentId === agentId &&
                (card?.kind !== "approval" || card.settled === undefined)
            )
        })
        .map((question) => ({
            ...question,
            sessionKey: question.parentSessionKey ?? question.sessionKey,
            turnId: question.parentTurnId ?? question.turnId,
        }))
}

/**
 * The conversation "waiting on you" goes to: the oldest question's, or the next one's when a waiting
 * conversation is already on screen, so pressing it again reaches every question in turn.
 */
export function nextWaiting(
    waiting: readonly PendingApproval[],
    open: { readonly sessionKey: string | undefined; readonly onScreen: boolean },
): string | undefined {
    const conversations = [...new Set(waiting.map((question) => question.sessionKey))]
    const at =
        open.onScreen && open.sessionKey !== undefined ? conversations.indexOf(open.sessionKey) : -1
    return conversations[(at + 1) % conversations.length]
}

/**
 * A question in the open conversation that has no card on the page and whose turn is not the one being
 * followed, which would bring the card itself. `tried` holds the ones already gone looking for: without it
 * a turn this page cannot stream would be looked up again by every poll.
 */
export function missingQuestion(
    waiting: readonly PendingApproval[],
    sessionKey: string | undefined,
    rows: readonly Row[],
    known: { readonly tried?: ReadonlySet<string>; readonly following?: string | undefined } = {},
): PendingApproval | undefined {
    return waiting.find(
        (question) =>
            question.sessionKey === sessionKey &&
            question.turnId !== known.following &&
            known.tried?.has(question.approvalId) !== true &&
            cardFor(rows, question.approvalId) === undefined,
    )
}
