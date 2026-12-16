/**
 * The approval card's model: which options it offers, what a key does, and how tall it is.
 *
 * Pure, so the frame can charge the card's height before anything is drawn — the alternate screen has no
 * scrollback, and a card one row taller than the space it was given scrolls the status line off the
 * bottom. The component renders exactly `cardLayout`'s lines, and the frame test holds the two together.
 *
 * Esc means No, always (docs/29, Phase 43): a card is a question about something the agent is waiting to
 * do, and the key people press to make a dialog go away must never be the one that lets it happen.
 */

import { alwaysRules } from "#lib/approval-rules"
import type { ApprovalView, KeyState } from "#lib/types"

export type { ApprovalView }

import { wrapText } from "#lib/wrap"

export type CardChoice = "yes" | "always" | "no" | "explain"

export interface CardOption {
    readonly choice: CardChoice
    readonly label: string
}

/** Where the cursor is, and the reason being typed once "No, and tell it why" is open. */
export interface CardState {
    readonly cursor: number
    /** `undefined` until the reason field is open. */
    readonly note: string | undefined
}

export const CARD_START: CardState = { cursor: 0, note: undefined }

/** What a key decided. */
export type CardOutcome =
    | { readonly granted: true; readonly always?: readonly string[] }
    | { readonly granted: false; readonly note?: string }

/** Rows the command may take before the rest is counted rather than shown. */
export const CARD_COMMAND_MAX_ROWS = 8

/** Rows a directory is cut to fit. A wide-character path may take one or two more; they are charged. */
const CARD_WORKDIR_MAX_ROWS = 2

/** The border's two rows and the key hint under the card. */
const CARD_CHROME_ROWS = 3

/** Border and one column of padding on each side. */
const CARD_INSET = 4

/** `run --plain`'s question: the card's facts on one line each. */
export function plainQuestion(view: Omit<ApprovalView, "approvalId" | "mutating">): string {
    const where = view.workdir === undefined ? "" : ` in ${view.workdir}`
    const what = view.match === undefined ? "" : `: ${view.match}`
    return `  ${view.reason}\n  Allow ${view.slug}${where}${what}? [y/N] `
}

/** `in <directory>`, cut in the middle so both the root and the last folder stay readable. */
function whereRows(workdir: string | undefined, width: number): readonly string[] {
    if (workdir === undefined) return []
    const column = width - 3
    const text = [...workdir]
    const room = column * CARD_WORKDIR_MAX_ROWS - 1
    const half = Math.floor(room / 2)
    const shown =
        text.length <= room
            ? workdir
            : `${text.slice(0, half).join("")}…${text.slice(-half).join("")}`
    // Prefixed after wrapping: a path is one long word, and would leave `in` on a row of its own.
    return wrapText(shown, column).map((line, index) => `${index === 0 ? "in " : "   "}${line}`)
}

export function cardTitle(slug: string): string {
    switch (slug) {
        case "exec":
            return "Run this command?"
        case "file_write":
        case "file_edit":
            return "Change this file?"
        case "memory_forget":
            return "Forget these notes?"
        default:
            return `Use ${slug}?`
    }
}

export function cardOptions(view: ApprovalView): readonly CardOption[] {
    const rules = alwaysRules(view.slug, view.match)
    return [
        { choice: "yes", label: "Yes" },
        ...(rules === undefined
            ? []
            : [
                  {
                      choice: "always" as const,
                      label: `Yes, and don't ask again for ${rules.join(", ")}`,
                  },
              ]),
        { choice: "no", label: "No" },
        { choice: "explain", label: "No, and tell it why" },
    ]
}

/**
 * One keystroke. `cancel` is ^C: the person wants the turn stopped, not just this call refused, and the
 * caller does both.
 */
export function cardKey(
    state: CardState,
    view: ApprovalView,
    input: string,
    key: KeyState,
): { readonly state: CardState; readonly outcome?: CardOutcome; readonly cancel?: true } {
    if (key.ctrl && input === "c") return { state, outcome: { granted: false }, cancel: true }
    if (key.escape) return { state, outcome: { granted: false } }

    const options = cardOptions(view)

    if (state.note !== undefined) {
        if (key.return) {
            const note = state.note.trim()
            return { state, outcome: note === "" ? { granted: false } : { granted: false, note } }
        }
        if (key.backspace || key.delete) {
            return { state: { ...state, note: [...state.note].slice(0, -1).join("") } }
        }
        // Printable text only: a stray escape sequence or a control character in a reason the model
        // reads is noise at best.
        const text = [...input].filter((char) => char >= " " && char !== "\u007f").join("")
        if (text === "" || key.ctrl || key.meta) return { state }
        return { state: { ...state, note: state.note + text } }
    }

    const choose = (at: number) => {
        const option = options[at]
        if (option === undefined) return { state }
        const moved = { ...state, cursor: at }
        switch (option.choice) {
            case "yes":
                return { state: moved, outcome: { granted: true } as const }
            case "always":
                return {
                    state: moved,
                    outcome: { granted: true, always: alwaysRules(view.slug, view.match) ?? [] },
                }
            case "no":
                return { state: moved, outcome: { granted: false } as const }
            case "explain":
                return { state: { cursor: at, note: "" } }
        }
    }

    if (key.tab) return choose(options.findIndex((option) => option.choice === "explain"))
    if (key.return) return choose(state.cursor)
    if (key.upArrow) return { state: { ...state, cursor: Math.max(0, state.cursor - 1) } }
    if (key.downArrow) {
        return { state: { ...state, cursor: Math.min(options.length - 1, state.cursor + 1) } }
    }
    const digit = Number.parseInt(input, 10)
    if (input.length === 1 && digit >= 1 && digit <= options.length) return choose(digit - 1)
    return { state }
}

export interface CardLayout {
    readonly title: string
    readonly reason: readonly string[]
    /** Where the call would run, when not the workspace. Empty otherwise. */
    readonly where: readonly string[]
    readonly command: readonly string[]
    /** Command rows not shown, beyond `CARD_COMMAND_MAX_ROWS`. */
    readonly hidden: number
    readonly options: readonly { readonly label: string; readonly selected: boolean }[]
    /** The reason field's rows, when it is open. */
    readonly note: readonly string[] | undefined
    readonly hint: string
    /** Every row the card draws, border and hint included. */
    readonly rows: number
}

export function cardLayout(
    view: ApprovalView,
    state: CardState,
    columns: number,
    waiting: number,
): CardLayout {
    const width = Math.max(10, columns - CARD_INSET)
    const command = view.match === undefined ? [] : wrapText(view.match, width - 2)
    const where = whereRows(view.workdir, width - 2)
    const shown = command.slice(0, CARD_COMMAND_MAX_ROWS)
    const hidden = command.length - shown.length
    // The reason is the engine's sentence, which can run long; two rows say which rule or mode decided.
    const reason = wrapText(view.reason, width).slice(0, 2)
    const options = cardOptions(view).map((option, index) => ({
        label: wrapText(`${index + 1}. ${option.label}`, width - 2)[0] ?? "",
        selected: index === state.cursor,
    }))
    const note = state.note === undefined ? undefined : wrapText(`› ${state.note}`, width).slice(-3)
    const hint = [
        state.note === undefined
            ? `↑↓ or 1–${options.length} · enter choose · tab tell it why · esc no`
            : "enter send · esc no",
        ...(waiting > 1 ? [`${waiting - 1} more waiting`] : []),
    ].join(" · ")
    return {
        title: cardTitle(view.slug),
        reason,
        where,
        command: shown,
        hidden,
        options,
        note,
        hint,
        rows:
            CARD_CHROME_ROWS +
            1 +
            reason.length +
            where.length +
            shown.length +
            (hidden > 0 ? 1 : 0) +
            options.length +
            (note?.length ?? 0),
    }
}
