/**
 * Wheel scrolling and selection, decoded from the raw bytes.
 *
 * The measurement behind it: with tracking on, Ink 7 handed a wheel notch to the keymap **as text**, and the
 * composer read `abc[<64;10;5M[<64;10;5M`. Ink 8 drops every report before `useInput` instead, so the chat
 * reads stdin's `data` itself and decodes here (decision 21.33). What a raw chunk holds is what the terminal
 * wrote, so a report always carries its escape; the old bare form existed only because Ink stripped one.
 */

import { describe, expect, test } from "bun:test"
import { EMPTY_EDITOR } from "#editor"
import { keyToIntent, mouseIntent } from "#keymap"
import { DISABLE_MOUSE, ENABLE_MOUSE, mouseInput, WHEEL_ROWS } from "#lib/mouse"

const ESC = "\u001B"
const KEYS = {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageUp: false,
    pageDown: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    home: false,
    end: false,
    super: false,
} as const

const CONTEXT = {
    busy: false,
    empty: true,
    firstLine: true,
    lastLine: true,
    searching: false,
    armed: false,
    scrolled: false,
} as const

describe("the tracking sequences themselves", () => {
    test("every escape is the byte, not the letters", () => {
        // Found by reading the raw bytes off a pty rather than by a test: the second escape in each
        // constant was the literal text `ESC`, so the SGR request was *printed into the frame* and the
        // terminal was left in its default encoding. Every symptom of that is silent — the screen shows a
        // stray sequence somewhere and the reports arrive in a shape nobody asked for.
        // Three modes now: 1000 (press/release/wheel), 1002 (motion while held — without which a drag is
        // never reported at all), and 1006 (SGR encoding). Counted rather than pattern-matched, because
        // the failure being guarded against is a literal `ESC` in the string.
        for (const sequence of [ENABLE_MOUSE, DISABLE_MOUSE]) {
            expect(sequence).not.toContain("ESC")
            expect([...sequence].filter((char) => char === "\u001B")).toHaveLength(3)
        }
    })

    test("enabling and disabling are exact inverses", () => {
        expect(ENABLE_MOUSE.replaceAll("h", "l")).toBe(
            [...DISABLE_MOUSE.split("\u001B").filter(Boolean)]
                .reverse()
                .map((part) => `\u001B${part}`)
                .join(""),
        )
    })
})

describe("mouseInput", () => {
    test("a wheel notch is recognised, with its escape", () => {
        expect(mouseInput(`${ESC}[<64;10;5M`)).toEqual({ rows: -WHEEL_ROWS })
        expect(mouseInput(`${ESC}[<65;10;5M`)).toEqual({ rows: WHEEL_ROWS })
    })

    test("a report without its escape is text, because raw bytes always carry one", () => {
        // Only Ink 7's stripping produced the bare form. Off the wire, "[<64;10;5M" is somebody typing it.
        expect(mouseInput("[<64;10;5M")).toBeUndefined()
    })

    test("several notches in one chunk are summed", () => {
        // A flick of the wheel is coalesced into one chunk. Honouring one of them moves a single row and
        // reads as the wheel not working.
        const chunk = `${ESC}[<64;1;1M${ESC}[<64;1;1M${ESC}[<64;1;1M`
        expect(mouseInput(chunk)).toEqual({ rows: -3 * WHEEL_ROWS })
    })

    test("opposite notches in one chunk cancel", () => {
        expect(mouseInput(`${ESC}[<64;1;1M${ESC}[<65;1;1M`)).toEqual({ rows: 0 })
    })

    test("a click is a report with no scroll in it, and carries where it happened", () => {
        // `rows: 0` with a position, not `undefined`: a click is still a report. The conversion from SGR's
        // 1-based cells to zero-based happens here so no caller repeats it.
        expect(mouseInput(`${ESC}[<0;10;5M`)).toEqual({
            rows: 0,
            at: { column: 9, row: 4 },
            kind: "press",
        })
    })

    test("press, drag and release are told apart, and shift is carried", () => {
        // Motion is bit 5, so a left-button drag is 32. `m` as the final byte is a release whatever the
        // button bits say — a terminal reports the button that *was* held, not one being pressed.
        expect(mouseInput(`${ESC}[<32;3;7M`)?.kind).toBe("drag")
        expect(mouseInput(`${ESC}[<0;3;7m`)?.kind).toBe("release")
        // Shift is bit 2, so a shift-click is 4: it extends an existing selection instead of starting one.
        expect(mouseInput(`${ESC}[<4;3;7M`)?.shift).toBe(true)
        expect(mouseInput(`${ESC}[<0;3;7M`)?.shift).toBeUndefined()
    })

    test("only the newest position in a chunk survives, while wheel notches sum", () => {
        // A drag arrives as a stream of motion reports and a selection follows the pointer rather than
        // retracing it, so the last position wins. The wheel is the opposite case and is summed, which is
        // why `rows` is a separate field — a flick coalesces several notches into one chunk, and honouring
        // only the last would move a single row.
        const dragged = mouseInput(`${ESC}[<32;3;7M${ESC}[<32;9;11M`)
        expect(dragged?.at).toEqual({ column: 8, row: 10 })
        const flicked = mouseInput(`${ESC}[<64;1;1M${ESC}[<64;1;1M`)
        expect(flicked?.rows).toBe(-WHEEL_ROWS * 2)
        expect(flicked?.at).toBeUndefined()
    })

    test("X10 is not decoded: a stated ceiling, not an oversight", () => {
        // We ask for SGR (1006) and every maintained terminal answers in it. A terminal that ignores it
        // replies in X10, whose three payload bytes Ink passes to `useInput` as typed text whatever this
        // module does (`lib/mouse.ts` says why a claim cannot work). Decoding it here would scroll while the
        // same bytes were typed into the message, so it is left alone and documented instead.
        expect(mouseInput(`${ESC}[M\u0060!!`)).toBeUndefined()
    })

    test("ordinary typing is not a mouse report", () => {
        for (const input of [
            "",
            "a",
            "hello",
            "[",
            "[<",
            "[<64",
            "see [<64;10;5M in the middle",
            `${ESC}[A`,
        ]) {
            expect(mouseInput(input)).toBe(undefined)
        }
    })
})

describe("mouseIntent: what a raw chunk means to the chat", () => {
    test("a wheel notch is a scroll carrying its row count", () => {
        expect(mouseIntent(`${ESC}[<64;10;5M`)).toEqual({
            kind: "scroll",
            move: "up",
            times: WHEEL_ROWS,
        })
        expect(mouseIntent(`${ESC}[<65;10;5M`)).toEqual({
            kind: "scroll",
            move: "down",
            times: WHEEL_ROWS,
        })
    })

    test("a click becomes a pointer gesture the component resolves against its frame", () => {
        expect(mouseIntent(`${ESC}[<0;10;5M`)).toEqual({
            kind: "pointer",
            gesture: "press",
            column: 9,
            row: 4,
            shift: false,
        })
        expect(mouseIntent(`${ESC}[<32;10;5M`)).toMatchObject({ gesture: "drag" })
        expect(mouseIntent(`${ESC}[<0;10;5m`)).toMatchObject({ gesture: "release" })
    })

    test("a chunk of typing, or notches that cancel, mean nothing to the mouse", () => {
        expect(mouseIntent("hello")).toBeUndefined()
        expect(mouseIntent(`${ESC}[A`)).toBeUndefined()
        expect(mouseIntent(`${ESC}[<64;1;1M${ESC}[<65;1;1M`)).toBeUndefined()
    })

    test("the keymap no longer sees the mouse, and a keystroke is still a keystroke", () => {
        // Ink 8 never hands a report to `useInput` (use-keys.test.tsx holds that), so `keyToIntent` has no
        // mouse branch to keep in step with this one.
        expect(keyToIntent("a", { ...KEYS }, { ...CONTEXT })).toEqual({ kind: "insert", text: "a" })
        expect(EMPTY_EDITOR.value).toBe("")
    })
})
