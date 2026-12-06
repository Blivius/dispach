/**
 * Questions put to an agent's owner on a channel (decision 20.4, `docs/28-SPEC-MCP-INBOUND.md`).
 *
 * The state only — who asked what, which one is out, who is waiting on an answer. Delivery and the
 * inbound match live in `ChannelHub`, which owns both directions of a channel; this registry does no
 * I/O so its rules can be read and tested apart from a transport.
 *
 * **One question out per agent.** The answer is "the owner's next message in that chat", which is
 * only unambiguous when there is exactly one question it could be answering. A second ask queues.
 *
 * **In memory, like approvals and for their reason.** What a question serves is a caller waiting on
 * it in this process; a row surviving a restart would describe a wait nobody holds. A restart
 * abandons it, and `reply` then answers as for an id that never existed.
 *
 * **Bound to who asked.** `reply` from any other principal is indistinguishable from an unknown id:
 * the class of bug where a task was readable by whoever guessed its id.
 */

import { randomUUID } from "node:crypto"

/** How long a question may wait for the owner before it is abandoned. */
export const QUESTION_TTL_MS = 24 * 60 * 60 * 1000

export interface OwnerTarget {
    readonly channel: string
    readonly to: string
}

export interface Question {
    readonly id: string
    readonly agentId: string
    /** The principal that asked, opaque here: `operator` or `key:<id>`. */
    readonly askedBy: string
    readonly text: string
    readonly target: OwnerTarget
    status: "queued" | "asked" | "answered" | "abandoned"
    answer?: string
}

export type Reply =
    | { readonly kind: "answered"; readonly answer: string }
    | { readonly kind: "pending" }
    | { readonly kind: "not_found" }

/**
 * Told when a question is abandoned. `next` is the question that became the one out because of it,
 * for the caller to deliver; never set during shutdown, when nothing more is sent.
 */
export type AbandonHandler = (
    question: Question,
    reason: "ttl" | "shutdown",
    next: Question | undefined,
) => void

export class Questions {
    readonly #byId = new Map<string, Question>()
    /** Per agent, oldest first. The head is the one out, unless it is still `queued`. */
    readonly #queues = new Map<string, Question[]>()
    readonly #waiters = new Map<string, Set<() => void>>()
    readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
    readonly #ttlMs: number
    readonly #onAbandon: AbandonHandler

    constructor(options: { readonly ttlMs?: number; readonly onAbandon: AbandonHandler }) {
        this.#ttlMs = options.ttlMs ?? QUESTION_TTL_MS
        this.#onAbandon = options.onAbandon
    }

    /** Record a question. `deliverNow` is true when nothing else is out, so the caller sends it. */
    add(input: {
        readonly agentId: string
        readonly askedBy: string
        readonly text: string
        readonly target: OwnerTarget
    }): { readonly question: Question; readonly deliverNow: boolean } {
        const question: Question = {
            id: `q_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
            ...input,
            status: "queued",
        }
        const queue = this.#queues.get(input.agentId) ?? []
        queue.push(question)
        this.#queues.set(input.agentId, queue)
        this.#byId.set(question.id, question)
        const timer = setTimeout(() => this.#expire(question), this.#ttlMs)
        timer.unref?.()
        this.#timers.set(question.id, timer)
        return { question, deliverNow: queue.length === 1 }
    }

    /** The question out for this agent, if one has been delivered and not answered. */
    outstanding(agentId: string): Question | undefined {
        const head = this.#queues.get(agentId)?.[0]
        return head?.status === "asked" ? head : undefined
    }

    markAsked(question: Question): void {
        if (question.status === "queued") question.status = "asked"
    }

    /** Resolve the question out; returns the next one to deliver, if any is queued. */
    answer(question: Question, text: string): Question | undefined {
        question.status = "answered"
        question.answer = text
        this.#wake(question.id)
        return this.#advance(question.agentId)
    }

    /**
     * The answer, waiting up to `waitMs` for one. Anything not visible to `askedBy` — unknown,
     * abandoned, another principal's, another agent's — is `not_found`, one answer for all of them.
     */
    async reply(
        agentId: string,
        questionId: string,
        askedBy: string,
        waitMs: number,
    ): Promise<Reply> {
        const question = this.#byId.get(questionId)
        const visible = (): boolean =>
            question !== undefined &&
            question.agentId === agentId &&
            question.askedBy === askedBy &&
            question.status !== "abandoned"
        if (!visible() || question === undefined) return { kind: "not_found" }
        if (question.status !== "answered" && waitMs > 0) {
            await new Promise<void>((resolve) => {
                const waiters = this.#waiters.get(question.id) ?? new Set<() => void>()
                const done = (): void => {
                    clearTimeout(timer)
                    waiters.delete(done)
                    resolve()
                }
                const timer = setTimeout(done, waitMs)
                waiters.add(done)
                this.#waiters.set(question.id, waiters)
            })
        }
        if (!visible()) return { kind: "not_found" }
        return question.status === "answered" && question.answer !== undefined
            ? { kind: "answered", answer: question.answer }
            : { kind: "pending" }
    }

    /** Abandon everything still open, for a process going down. */
    shutdown(): void {
        for (const question of [...this.#byId.values()]) {
            if (question.status === "queued" || question.status === "asked") {
                this.#abandon(question, "shutdown")
            }
            this.#forget(question)
        }
    }

    #expire(question: Question): void {
        const open = question.status === "queued" || question.status === "asked"
        if (open) this.#abandon(question, "ttl")
        this.#forget(question)
    }

    #abandon(question: Question, reason: "ttl" | "shutdown"): void {
        const wasOut = this.outstanding(question.agentId) === question
        question.status = "abandoned"
        this.#wake(question.id)
        const queue = this.#queues.get(question.agentId) ?? []
        const at = queue.indexOf(question)
        if (at !== -1) queue.splice(at, 1)
        if (queue.length === 0) this.#queues.delete(question.agentId)
        const next = wasOut && reason === "ttl" ? queue[0] : undefined
        this.#onAbandon(question, reason, next)
    }

    #advance(agentId: string): Question | undefined {
        const queue = this.#queues.get(agentId) ?? []
        queue.shift()
        if (queue.length === 0) this.#queues.delete(agentId)
        return queue[0]
    }

    #wake(questionId: string): void {
        for (const done of [...(this.#waiters.get(questionId) ?? [])]) done()
        this.#waiters.delete(questionId)
    }

    #forget(question: Question): void {
        clearTimeout(this.#timers.get(question.id))
        this.#timers.delete(question.id)
        this.#byId.delete(question.id)
        this.#wake(question.id)
    }
}
