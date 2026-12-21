/**
 * One conversation's queue: what is being answered, what waits, and what was said beside it.
 *
 * Turns in a conversation run one at a time, because two would race the same history. So everything a
 * person does after asking happens to a question that is either waiting or being worked on, and this is
 * where it finds it: they add to it, correct it, delete it, or say stop. Only ever **their own** — in a
 * group the queue holds several people's questions, and nobody's message may end somebody else's.
 *
 * State only. Who may ask, what the hook says and what is sent back are `channels.ts`'s.
 */

import type { RawInbound } from "../channels/channel.ts"
import { Overheard, senderKey } from "../channels/group.ts"

/** One turn to be: a question, and whatever its author said before it was answered. */
export class Job<B> {
    readonly bound: B
    /** When it reached us, which is what its age is measured by. */
    readonly arrivedAt: number
    readonly sender: string
    /** The question, as it arrived: what a word about it replies to. */
    readonly asked: RawInbound
    readonly controller = new AbortController()
    /** `waiting` until every pending message passed the gates, then `running` until the answer is out. */
    state: "waiting" | "running" | "done" = "waiting"
    /** Why it ended early. Either way its turn's text is not sent: one was told so, one asked nothing. */
    ended: "stopped" | "withdrawn" | undefined
    /** Not yet past the gates. The question first, then what joined it while it waited. */
    readonly pending: RawInbound[]
    /** Past the gates and not yet read by the running turn. */
    notes: RawInbound[] = []
    /** What the running turn has in front of it, oldest first. The last is what its answer replies to. */
    reads: RawInbound[] = []
    /** Keeps notes in the order they were sent while each is offered to the claim hook. */
    joining: Promise<void> = Promise.resolve()
    /** Messages carrying this agent's reaction, to take off when it is done. */
    readonly acks: RawInbound[] = []
    /** The claim hook was already asked about these. */
    cleared = false
    /**
     * The claim let one of its messages through. Until then its author is somebody the embedder has
     * not seen yet, so their "stop" ends it without a word said back.
     */
    passed = false
    /** Its answer, or the line saying it failed, has been handed to the outbox. */
    delivering = false
    /** What the claim hook told the agent about this message. */
    note: string | undefined
    readonly #withdrawn = new Set<string>()

    constructor(bound: B, raw: RawInbound, arrivedAt: number) {
        this.bound = bound
        this.arrivedAt = arrivedAt
        this.sender = senderKey(raw)
        this.asked = raw
        this.pending = [raw]
    }

    end(why: "stopped" | "withdrawn"): void {
        if (this.ended !== undefined) return
        this.ended = why
        this.pending.length = 0
        this.notes = []
        this.controller.abort()
    }

    gone(raw: RawInbound): boolean {
        return raw.providerMessageId !== undefined && this.#withdrawn.has(raw.providerMessageId)
    }

    withdraw(id: string): void {
        this.#withdrawn.add(id)
        const keep = (raw: RawInbound) => raw.providerMessageId !== id
        this.pending.splice(0, this.pending.length, ...this.pending.filter(keep))
        this.notes = this.notes.filter(keep)
    }

    /** What its author added after the turn last asked, taken. Nothing once it was ended. */
    unread(): readonly RawInbound[] {
        const left = this.notes
        this.notes = []
        return left
    }
}

interface Held {
    readonly mention: RawInbound
    readonly timer: ReturnType<typeof setTimeout>
    /**
     * Takes the mark off a mention that will never be answered: replaced by another, or shut down.
     * Only for a mention the agent marked: one it did not mark has nothing to take off.
     */
    readonly unmark: (() => void) | undefined
}

export class Lane<B> {
    /** The end of the queue. Never rejects for whoever chains onto it: they catch. */
    tail: Promise<void> = Promise.resolve()
    readonly jobs: Job<B>[] = []
    /** Messages on their way into a running turn. The lane is in use while there are any. */
    joins = 0
    readonly heard: Overheard
    /** Mentions with no words, each waiting for the line beside it. One per person. */
    readonly #held = new Map<string, Held>()

    constructor(overheard: number) {
        this.heard = new Overheard(overheard)
    }

    /** This person's own question, if one is waiting or running and was not ended. The newest. */
    openFor(sender: string): Job<B> | undefined {
        return this.jobs.findLast(
            (job) => job.sender === sender && job.state !== "done" && job.ended === undefined,
        )
    }

    finish(job: Job<B>): void {
        job.state = "done"
        const index = this.jobs.indexOf(job)
        if (index !== -1) this.jobs.splice(index, 1)
    }

    /** Nothing waits, runs or was overheard here: the lane can be forgotten. */
    get idle(): boolean {
        return (
            this.jobs.length === 0 &&
            this.joins === 0 &&
            this.#held.size === 0 &&
            this.heard.size === 0
        )
    }

    /** End everything this person has here, and return what was ended. */
    stop(sender: string): readonly Job<B>[] {
        const own = this.jobs.filter((job) => job.sender === sender && job.ended === undefined)
        for (const job of own) job.end("stopped")
        return own
    }

    /**
     * New words for a message already here. True when that settles it: one that was waiting now says
     * something else, and one the running turn has read reaches it again as a correction. An edit
     * from anybody but the message's author changes nothing, and is settled too.
     */
    revise(raw: RawInbound): boolean {
        const id = raw.providerMessageId
        if (id === undefined) return false
        const author = senderKey(raw)
        if (this.heard.heldFromOther(raw)) return true
        for (const job of this.jobs) {
            for (const list of [job.pending, job.notes]) {
                const index = list.findIndex((entry) => entry.providerMessageId === id)
                const before = list[index]
                if (before === undefined) continue
                if (senderKey(before) === author) list[index] = { ...before, text: raw.text }
                return true
            }
            const read = job.reads.find((entry) => entry.providerMessageId === id)
            if (read === undefined) continue
            if (senderKey(read) !== author) return true
            if (job.state !== "running" || job.ended !== undefined) continue
            job.notes.push({ ...read, text: raw.text })
            return true
        }
        return false
    }

    /** A deleted message. Returns the questions it ended or emptied, to take the reaction off. */
    withdraw(id: string, by?: string): readonly RawInbound[] {
        // Talk nobody asked about is forgotten whoever deleted it; a question only by its author.
        this.heard.drop(id)
        const theirs = (sender: string) => by === undefined || sender === by
        const gone: RawInbound[] = []
        for (const [sender, held] of this.#held) {
            if (held.mention.providerMessageId !== id || !theirs(sender)) continue
            if (held.unmark !== undefined) gone.push(held.mention)
            this.release(sender)
        }
        for (const job of this.jobs) {
            if (!theirs(job.sender)) continue
            job.withdraw(id)
            gone.push(...job.acks.filter((raw) => raw.providerMessageId === id))
            // Read already: the turn is only worth finishing when its author asked something else too.
            const left = job.reads.filter((raw) => raw.providerMessageId !== id)
            const emptied = left.length === 0 && job.reads.length > 0 && job.notes.length === 0
            job.reads = left
            if (emptied) job.end("withdrawn")
        }
        return gone
    }

    holds(sender: string): boolean {
        return this.#held.has(sender)
    }

    /**
     * Wait for the words that go with a mention, then `otherwise`. A second mention from the same person
     * replaces the first, which is then never answered, so its mark comes off. `unmark` is given only
     * when the agent marked the mention.
     */
    hold(
        sender: string,
        mention: RawInbound,
        ms: number,
        otherwise: () => void,
        unmark?: () => void,
    ): void {
        this.#held.get(sender)?.unmark?.()
        this.release(sender)
        const timer = setTimeout(() => {
            this.#held.delete(sender)
            otherwise()
        }, ms)
        timer.unref?.()
        this.#held.set(sender, { mention, timer, unmark })
    }

    /**
     * Stop waiting on this person's mention, now that their words came. Returns it only when the agent
     * marked it, as the one more mark to take off with their answer: a mark never put there is never
     * taken off, which on WhatsApp would be a message sent for nothing.
     */
    release(sender: string): RawInbound | undefined {
        const held = this.#held.get(sender)
        if (held === undefined) return undefined
        clearTimeout(held.timer)
        this.#held.delete(sender)
        return held.unmark === undefined ? undefined : held.mention
    }

    /** Shutting down: nothing held will be answered, so each mark comes off. */
    close(): void {
        for (const [sender, held] of [...this.#held]) {
            this.release(sender)
            held.unmark?.()
        }
    }
}
