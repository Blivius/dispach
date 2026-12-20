/**
 * Which conversation a message goes into, and what happens to what was typed when it does not go.
 */

import { DispachError } from "@dispach/client"
import { DEFAULT_BRAND } from "@dispach/core/wire"
import { sharesConversations } from "./session.ts"

/**
 * The key the next message is sent with: the open conversation's, or a new one.
 *
 * Where the agent keeps one conversation per person, "new" is a rotation, made now that it is used. An
 * agent with that scope and no owner has nothing to rotate and answers `session_not_rotatable`, whose hint
 * is the fallback: a new conversation is then a key of our own. Any other refusal is the caller's to report.
 */
export async function conversationFor(input: {
    readonly open: string | undefined
    /** "+ new conversation" was pressed, and nothing has been sent since. */
    readonly fresh: boolean
    readonly scope: string | undefined
    readonly rotate: () => Promise<{ readonly sessionKey: string }>
    readonly mint: () => string
}): Promise<string> {
    if (input.open !== undefined) return input.open
    if (!input.fresh || !sharesConversations(input.scope)) return input.mint()
    try {
        return (await input.rotate()).sessionKey
    } catch (caught) {
        if (caught instanceof DispachError && caught.code === "session_not_rotatable") {
            return input.mint()
        }
        throw caught
    }
}

/** The draft after a message did not go: what was typed, ahead of anything typed since. */
export function putBack(typed: string, since: string): string {
    return since === "" ? typed : `${typed}\n${since}`
}

/** One message's identity, long enough to be the server's idempotency key for a day. */
export function messageId(random: (count: number) => Uint8Array): string {
    return [...random(16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * A message sent from here whose turn has not been seen to end.
 *
 * A conversation runs one turn at a time, so a message can wait behind a turn somebody else started, and
 * until its own turn begins the server lists it nowhere: this is the only record that it exists.
 */
export interface Sent {
    /** Also the request's idempotency key, so one message has one identity everywhere. */
    readonly id: string
    readonly text: string
    /** Set once the server has taken it. */
    readonly turnId?: string
    /** Its turn is the one on the page, and its bubble is among the rows. */
    readonly drawn?: boolean
}

/** The same, kept for the tab: a reload, or another conversation and back, must not forget it. */
export interface StoredSent extends Sent {
    readonly turnId: string
    readonly agentId: string
    readonly sessionKey: string
}

export const SENT = `${DEFAULT_BRAND.slug}.sent`

export function parseSent(stored: string | null): readonly StoredSent[] {
    try {
        const list: unknown = JSON.parse(stored ?? "[]")
        return Array.isArray(list) ? (list as readonly StoredSent[]) : []
    } catch {
        return []
    }
}

/**
 * What is still waiting its turn after a conversation was read: everything sent or stored for it that is
 * neither in its history nor the turn in flight.
 */
export function stillSent(
    sent: readonly Sent[],
    stored: readonly StoredSent[],
    shown: ReadonlySet<string>,
): readonly Sent[] {
    const known = new Set(stored.map((entry) => entry.id))
    return [...stored, ...sent.filter((entry) => !known.has(entry.id))]
        .filter((entry) => entry.turnId === undefined || !shown.has(entry.turnId))
        .map(({ id, text, turnId }) => ({ id, text, ...(turnId === undefined ? {} : { turnId }) }))
}

/** The message whose turn comes next. None while the first in line has not been taken yet: order holds. */
export function nextSent(sent: readonly Sent[]): (Sent & { readonly turnId: string }) | undefined {
    const next = sent.find((entry) => entry.drawn !== true)
    return next?.turnId === undefined ? undefined : { ...next, turnId: next.turnId }
}

/** An agent's conversation. No key is a new one, not sent to yet. */
export interface Place {
    readonly agentId: string | undefined
    readonly sessionKey: string | undefined
}

export const samePlace = (a: Place, b: Place): boolean =>
    a.agentId === b.agentId && a.sessionKey === b.sessionKey

/** A message that did not go, kept with the conversation it was written in. */
export interface Unsent<Image> {
    readonly place: Place
    readonly typed: string
    readonly images: readonly Image[]
    /** It is in the box already. Otherwise it goes there when its conversation is opened. */
    readonly inBox: boolean
    readonly id: string
    /** The key it was sent with: a retry under another one is a different message to the server. */
    readonly sessionKey: string | undefined
}

/**
 * The failed message being sent again, unchanged. It keeps its id and key, so if the first one did arrive
 * and only the answer was lost, the server returns that turn instead of running the message twice.
 */
export function sentAgain<Image>(
    unsent: readonly Unsent<Image>[],
    message: {
        readonly place: Place
        readonly typed: string
        readonly images: readonly Image[]
    },
): Unsent<Image> | undefined {
    return unsent.findLast(
        (entry) =>
            entry.inBox &&
            samePlace(entry.place, message.place) &&
            entry.typed === message.typed &&
            entry.images.length === message.images.length &&
            entry.images.every((image, at) => image === message.images[at]),
    )
}
