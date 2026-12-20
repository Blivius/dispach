/**
 * Chords, verified against the bytes a terminal actually sends.
 *
 * CLAUDE.md's rule is that a key chord is verified against a real terminal and never against the parser —
 * and until this file existed nothing in the repo did that. `test/helpers/frame.tsx` defined `metaLeft`,
 * `metaRight`, `csiMetaLeft`, `csiMetaRight` and `metaBackspace`, and **no test used any of them**: every
 * chord assertion built a `KeyState` by hand and handed it straight to `keyToIntent`, which proves the
 * switch and nothing about whether Ink reports what the switch is matching on.
 *
 * So this mounts a real `useInput` behind the harness's fake stdin, writes the escape sequence, and asserts
 * the `Intent` that came out the far end — Ink's parser included. It is the far-end test the "a field
 * threaded through a pipeline needs one test at the *end* of it" rule asks for, applied to the keyboard.
 *
 * Ink parses `CSI u` unconditionally; only *negotiation* is opt-in. So these bytes are read correctly here
 * with no `kittyKeyboard` option in the harness, which is what makes the test hermetic — it measures the
 * parser and the keymap, not a terminal handshake.
 */

import { describe, expect, test } from "bun:test"
import { Text, useInput } from "ink"
import { createElement as h } from "react"
import { applyIntent, EMPTY_EDITOR } from "#editor"
import { keyContext, keyToIntent } from "#keymap"
import type { EditorState, Intent, KeyState } from "#lib/types"
import { KEY, mount } from "./helpers/frame.tsx"

function Probe({ onIntent, editor }: { onIntent: (i: Intent) => void; editor: EditorState }) {
    useInput((input, key) => {
        onIntent(keyToIntent(input, key as KeyState, keyContext(editor, false)))
    })
    return h(Text, null, "probe")
}

/** Press one byte sequence and return every intent it produced. One press, so usually exactly one. */
async function press(sequence: string, editor: EditorState = EMPTY_EDITOR): Promise<Intent[]> {
    const seen: Intent[] = []
    const harness = mount(h(Probe, { onIntent: (intent: Intent) => seen.push(intent), editor }), {
        columns: 80,
        rows: 24,
    })
    await harness.press(sequence)
    harness.unmount()
    return seen
}

const LINE = { ...EMPTY_EDITOR, value: "hello world", cursor: 6 }

describe("the bytes a terminal sends, through Ink, to an intent", () => {
    test("option chords in both legacy spellings", async () => {
        // The claim `keymap.ts` makes in its comment table, asserted against bytes for the first time.
        expect(await press(KEY.metaLeft, LINE)).toEqual([{ kind: "wordLeft" }])
        expect(await press(KEY.csiMetaLeft, LINE)).toEqual([{ kind: "wordLeft" }])
        expect(await press(KEY.metaRight, LINE)).toEqual([{ kind: "wordRight" }])
        expect(await press(KEY.csiMetaRight, LINE)).toEqual([{ kind: "wordRight" }])
        expect(await press(KEY.metaBackspace, LINE)).toEqual([{ kind: "killWord" }])
        expect(await press(KEY.metaEnter, LINE)).toEqual([{ kind: "newline" }])
    })

    test("option-r under the kitty protocol, which is the spelling that actually arrives", async () => {
        // The reported bug. Without the protocol Warp sends the composed character `®` for ⌥r, which is
        // printable and was therefore typed into the message; negotiated, it is `CSI 114;3u`.
        expect(await press(KEY.kittyMetaR, LINE)).toEqual([{ kind: "reasoning" }])
        // And the composed character really is an insert, which is what made this look like a dead key
        // rather than a misconfigured one.
        expect(await press("\u00ae", LINE)).toEqual([{ kind: "insert", text: "\u00ae" }])
    })

    test("command chords, which no legacy sequence can express", async () => {
        // `super` is bit 8, so the modifier is 9. Ink 7's legacy branch folded super into `meta`
        // (`modifier & 10`) and cmd+← word-moved like ⌥←; Ink 8 reads it (see the Warp block below).
        expect(await press(KEY.kittySuperLeft, LINE)).toEqual([{ kind: "cursorHome" }])
        expect(await press(KEY.kittySuperRight, LINE)).toEqual([{ kind: "cursorEnd" }])
        expect(await press(KEY.kittySuperUp, LINE)).toEqual([{ kind: "bufferStart" }])
        expect(await press(KEY.kittySuperDown, LINE)).toEqual([{ kind: "bufferEnd" }])
        expect(await press(KEY.kittySuperZ, LINE)).toEqual([{ kind: "undo" }])
    })

    test("ctrl with an arrow is the other spelling of a word move", async () => {
        expect(await press(KEY.kittyCtrlLeft, LINE)).toEqual([{ kind: "wordLeft" }])
        expect(await press(KEY.kittyCtrlRight, LINE)).toEqual([{ kind: "wordRight" }])
    })

    test("all four spellings of home and end", async () => {
        // Ink flags the CSI H/F pair as `key.home`/`key.end`; the tilde forms fall through to the raw
        // check. Both routes have to work, which is why there are two.
        for (const sequence of [KEY.home, KEY.homeTilde]) {
            expect(await press(sequence, LINE), sequence).toEqual([{ kind: "cursorHome" }])
        }
        for (const sequence of [KEY.end, KEY.endTilde]) {
            expect(await press(sequence, LINE), sequence).toEqual([{ kind: "cursorEnd" }])
        }
    })

    test("a key release does nothing at all", async () => {
        // We no longer ask for releases (decision 21.32), but a terminal can send them anyway and Ink
        // passes the event type through. A release must not reach the reducer even as a no-op intent a
        // caller acts on; `useKeys` drops it earlier still, and this is the keymap's own guard.
        expect(await press(KEY.kittyMetaRRelease, LINE)).toEqual([{ kind: "none" }])
    })
})

describe("the navigation table, from bytes all the way to a moved cursor", () => {
    // The intent is only half the claim: a chord that resolves correctly and then moves the wrong
    // distance still fails somebody's muscle memory. So each row is applied to a real buffer.
    //
    //                     "hello world\nsecond line"
    //  cursor 6 is the `w` of world, on the first line.
    const buffer: EditorState = { ...EMPTY_EDITOR, value: "hello world\nsecond line", cursor: 6 }

    const rows: readonly (readonly [string, Intent["kind"], number])[] = [
        [KEY.metaLeft, "wordLeft", 0],
        [KEY.csiMetaLeft, "wordLeft", 0],
        [KEY.metaRight, "wordRight", 11],
        [KEY.kittyCtrlLeft, "wordLeft", 0],
        [KEY.kittyCtrlRight, "wordRight", 11],
        [KEY.kittySuperLeft, "cursorHome", 0],
        [KEY.kittySuperRight, "cursorEnd", 11],
        [KEY.kittySuperUp, "bufferStart", 0],
        [KEY.kittySuperDown, "bufferEnd", 23],
        [KEY.home, "cursorHome", 0],
        [KEY.endTilde, "cursorEnd", 11],
        [KEY.left, "cursorLeft", 5],
        [KEY.right, "cursorRight", 7],
    ]

    for (const [sequence, kind, cursor] of rows) {
        test(`${kind} via ${JSON.stringify(sequence)} lands the cursor at ${cursor}`, async () => {
            const [intent, ...rest] = await press(sequence, buffer)
            expect(rest).toEqual([])
            expect(intent?.kind).toBe(kind)
            expect(applyIntent(buffer, intent ?? { kind: "none" }).cursor).toBe(cursor)
        })
    }

    test("cmd+backspace kills to the start of the line, not of the buffer", async () => {
        // The distinction the two pairs exist for: cmd with a horizontal arrow is the line, cmd with a
        // vertical one is the whole message — and `killToStart` follows the horizontal pair.
        // "hello world\nsecond line" — the newline is 11, "second" is 12-17, so 18 is the space after it.
        // Killing to the *line* start removes "second" and leaves the space; killing to the buffer start
        // would have taken the first line with it, which is the mistake the two pairs exist to prevent.
        const onSecondLine: EditorState = { ...buffer, cursor: 18 }
        const [intent] = await press(KEY.kittySuperBackspace, onSecondLine)
        expect(intent).toEqual({ kind: "killToStart" })
        expect(applyIntent(onSecondLine, intent ?? { kind: "none" }).value).toBe(
            "hello world\n line",
        )
    })
})

describe("the form Warp actually sends, which has no event type", () => {
    // The reported symptom: `cmd+←` and `⌥←` both navigated by word, because Ink 7 parsed `CSI 1;9D` on
    // its legacy branch and folded super into meta. We used to correct it from the raw bytes.
    // Ink 8 makes the modifier and event type optional in its kitty branch (`parse-keypress.js:129`), so
    // the plain form reads as super with nothing of ours in between, and the correction is gone
    // (decision 21.32). If Ink ever regresses this, the first assertion fails.
    test("cmd+left and option+left are two different chords, straight from Ink", async () => {
        expect(await press("\u001B[1;9D", LINE)).toEqual([{ kind: "cursorHome" }])
        expect(await press("\u001B[1;3D", LINE)).toEqual([{ kind: "wordLeft" }])
    })

    test("and the rest of the cmd set arrives too", async () => {
        expect(await press("\u001B[1;9C", LINE)).toEqual([{ kind: "cursorEnd" }])
        expect(await press("\u001B[1;9A", LINE)).toEqual([{ kind: "bufferStart" }])
        expect(await press("\u001B[1;9B", LINE)).toEqual([{ kind: "bufferEnd" }])
    })

    test("ctrl+left stays a word move rather than becoming a cmd chord", async () => {
        expect(await press("\u001B[1;5D", LINE)).toEqual([{ kind: "wordLeft" }])
    })
})

describe("what the terminal says back", () => {
    test("the protocol reply never reaches a handler", async () => {
        // From a real Warp session under Ink 7: `bytes 1b 5b 3f 30 75` / `intent insert`, which would
        // have put `[?0u` into somebody's first message, because Warp answered after Ink's detection
        // window closed. Ink 8 drops `CSI ? … u` and unnamed CSI (`App.js:199-208`) whenever they
        // arrive, so our filter is gone and this holds Ink to it: no handler call at all.
        expect(await press("\u001B[?0u", LINE)).toEqual([])
        expect(await press("\u001B[?3u", LINE)).toEqual([])
    })

    test("ctrl+o expands reasoning, needing neither the protocol nor a terminal setting", async () => {
        // ⌥r needs one or the other; a control byte needs neither, which is the point of having both.
        expect(await press(KEY.ctrl("o"), LINE)).toEqual([{ kind: "reasoning" }])
    })
})
