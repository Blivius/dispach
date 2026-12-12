/**
 * A read-only tap on stdin, for the `keys` probe.
 *
 * `useInput` cannot tell you what the terminal sent: for a special key Ink reports `input: ""` with flags
 * set, so a probe built on `input` printed an empty byte row for every arrow, Home and cmd chord — the exact
 * keys worth probing. This hands the probe the bytes instead.
 *
 * It used to correct modifiers too, because Ink 7 folded cmd into option on its legacy path. Ink 8 decodes
 * `CSI 1;9D` as super with or without the kitty event-type field, measured across 56 spellings against both
 * versions, so the modifier correction this tap used to feed is gone (decision 21.32).
 *
 * Two listeners on one `data` event both receive the chunk, so this consumes nothing from Ink. Ink reads
 * stdin in its `readable` handler and this fires inside that `read()`, so a chunk is queued before any
 * `useInput` hears about it.
 */

/**
 * How many unread chunks to keep. A probe drains them on every keystroke, so anything older than a handful
 * of chunks belongs to a key Ink never reported (a terminal reply it swallowed) and is still shown, joined
 * onto the next keystroke's bytes, rather than kept forever.
 */
const MAX_QUEUED = 16

export interface StdinTap {
    /**
     * Every chunk since the last call, joined, or `undefined` when none arrived.
     *
     * Drained rather than taken one at a time: a chunk is not a keystroke. One key can arrive split across two
     * chunks (`ESC` then `[A`), one chunk can carry two keys, and Ink swallows whole sequences (a terminal's
     * reply) without reporting a key at all. Taking one chunk per keystroke put the probe's byte row out of
     * step from the first of those for the rest of the session.
     */
    takeRaw(): string | undefined
    close(): void
}

interface DataStream {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown
    off(event: "data", listener: (chunk: Buffer | string) => void): unknown
}

export function openTap(stdin: DataStream = process.stdin): StdinTap {
    const raw: string[] = []

    const listener = (chunk: Buffer | string): void => {
        raw.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
        if (raw.length > MAX_QUEUED) raw.splice(0, raw.length - MAX_QUEUED)
    }

    stdin.on("data", listener)

    return {
        takeRaw: () => (raw.length === 0 ? undefined : raw.splice(0).join("")),
        close: () => {
            stdin.off("data", listener)
        },
    }
}
