/**
 * The stdin tap behind the `keys` probe: what it hands back, and that closing it really detaches.
 *
 * Drained per keystroke rather than taken a chunk at a time, because a chunk is not a keystroke: one key can
 * be split across two chunks, one chunk can hold two keys, and Ink swallows whole sequences (a terminal's
 * reply) without reporting a key. One chunk per keystroke put the probe's byte row out of step from the
 * first of those for the rest of the session.
 */

import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { openTap } from "#lib/stdin-tap"

/** Stands in for `process.stdin`: the tap uses only `on` and `off` for `data`. */
class FakeStdin extends EventEmitter {
    send(text: string): void {
        this.emit("data", text)
    }
}

describe("openTap", () => {
    test("a chunk comes back once, then nothing", () => {
        const stdin = new FakeStdin()
        const tap = openTap(stdin)
        stdin.send("\u001B[1;9D")
        expect(tap.takeRaw()).toBe("\u001B[1;9D")
        expect(tap.takeRaw()).toBeUndefined()
        tap.close()
    })

    test("a Buffer chunk is decoded as UTF-8", () => {
        // `process.stdin` hands over Buffers unless an encoding is set, and Ink sets one on its own copy —
        // not on ours. Reading it as a string without decoding would put replacement characters in a byte
        // row, which is the one place they would be actively misleading.
        const stdin = new FakeStdin()
        const tap = openTap(stdin)
        stdin.emit("data", Buffer.from("®", "utf8"))
        expect(tap.takeRaw()).toBe("®")
        tap.close()
    })

    test("a key split across two chunks comes back whole", () => {
        const stdin = new FakeStdin()
        const tap = openTap(stdin)
        stdin.send("\u001B")
        stdin.send("[A")
        expect(tap.takeRaw()).toBe("\u001B[A")
        tap.close()
    })

    test("a sequence Ink swallowed is shown with the next keystroke, not instead of it", () => {
        // A terminal's reply to the protocol query never becomes a keystroke. Taken one chunk at a time, the
        // reply would have been printed as the next key's bytes and every row after it shifted by one.
        const stdin = new FakeStdin()
        const tap = openTap(stdin)
        stdin.send("\u001B[?1u")
        stdin.send("a")
        expect(tap.takeRaw()).toBe("\u001B[?1ua")
        stdin.send("b")
        expect(tap.takeRaw()).toBe("b")
        tap.close()
    })

    test("close detaches, so a later chunk is not queued", () => {
        const stdin = new FakeStdin()
        const tap = openTap(stdin)
        tap.close()
        stdin.send("a")
        expect(tap.takeRaw()).toBeUndefined()
        expect(stdin.listenerCount("data")).toBe(0)
    })

    test("unread chunks are bounded rather than kept forever", () => {
        const stdin = new FakeStdin()
        const tap = openTap(stdin)
        for (let at = 0; at < 100; at += 1) stdin.send(String(at % 10))
        // The newest sixteen, so a probe nobody reads from cannot grow an array for the life of the session.
        expect(tap.takeRaw()).toBe("4567890123456789")
        tap.close()
    })
})
