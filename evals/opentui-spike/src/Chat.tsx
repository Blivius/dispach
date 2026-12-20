/**
 * The chat core on OpenTUI: transcript, live turn, composer, status line and the approval card.
 *
 * What is reused, unchanged, from `packages/cli`: `useTurn` (the bus → reducer bridge), the transcript
 * reducer and its items, `cardKey`/`cardLayout` (the approval card's reducer and geometry), `formatStats`
 * and the theme tokens. What is **not** ported, because OpenTUI does it natively: the row buffer and its
 * window (`lib/scroll.ts`, `transcriptRows`, `wrapText`), the frame arithmetic (`lib/chat-frame.ts`),
 * mouse decoding and selection (`lib/text-selection.ts`, the stdin tap), and the line editor
 * (`editor.ts`, `LineCursor`). That list is the spike's question: how much of our TUI is deletable.
 */

import type { KeyEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import {
    useKeyboard,
    useRenderer,
    useSelectionHandler,
    useTerminalDimensions,
} from "@opentui/react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useTurn } from "../../../packages/cli/src/hooks/useTurn.ts"
import {
    CARD_START,
    type CardState,
    cardKey,
    cardLayout,
} from "../../../packages/cli/src/lib/approval-card.ts"
import type { AgentSource } from "../../../packages/cli/src/lib/source.ts"
import { ROLE_COLOR, THEME } from "../../../packages/cli/src/lib/theme.ts"
import type { KeyState, TranscriptItem } from "../../../packages/cli/src/lib/types.ts"
import { EMPTY_TRANSCRIPT, formatStats, lastStats } from "../../../packages/cli/src/transcript.ts"

/** Ink's names are the theme's; OpenTUI takes CSS names, and Ink's `gray` is CSS `gray` too. */
const colour = (name: string | undefined): string | undefined => name

/** `cardKey` reads Ink's `(input, key)`. One adapter, so the card's reducer is reused as it ships. */
export function inkKey(event: KeyEvent): { input: string; key: KeyState } {
    const name = event.name
    const printable =
        event.sequence.length === 1 && event.sequence >= " " && event.sequence !== "\u007f"
    return {
        input: event.ctrl ? name : printable ? event.sequence : "",
        key: {
            upArrow: name === "up",
            downArrow: name === "down",
            leftArrow: name === "left",
            rightArrow: name === "right",
            pageUp: name === "pageup",
            pageDown: name === "pagedown",
            return: name === "return" || name === "enter" || name === "kpenter",
            escape: name === "escape",
            ctrl: event.ctrl,
            shift: event.shift,
            tab: name === "tab",
            backspace: name === "backspace",
            delete: name === "delete",
            meta: event.meta || event.option,
            home: name === "home",
            end: name === "end",
            super: event.super === true,
        },
    }
}

const PREFIX: Record<TranscriptItem["role"], string> = {
    user: "› ",
    assistant: "",
    reasoning: "  ",
    note: "",
    error: "✗ ",
    tool: "  · ",
    banner: "",
}

function Item({
    item,
    showReasoning,
}: {
    readonly item: TranscriptItem
    readonly showReasoning: boolean
    readonly key?: string
}) {
    if (item.role === "reasoning" && !showReasoning) return null
    const fg = colour(ROLE_COLOR[item.role])
    return (
        <box style={{ flexDirection: "column", marginBottom: 1 }}>
            <text {...(fg === undefined ? {} : { fg })} selectable>
                {`${PREFIX[item.role]}${item.text}${item.pending === true ? " …" : ""}`}
            </text>
            {item.stats === undefined ? null : (
                <text fg={THEME.muted} selectable>
                    {formatStats(item.stats)}
                </text>
            )}
        </box>
    )
}

export function Chat(props: {
    readonly source: AgentSource
    readonly sessionKey: string
    readonly showReasoning: boolean
    readonly onExit: () => void
}) {
    const { source, sessionKey, showReasoning, onExit } = props
    const renderer = useRenderer()
    const { width } = useTerminalDimensions()
    const turn = useTurn({ source, sessionKey, initial: EMPTY_TRANSCRIPT })
    const { state, busy } = turn
    const described = source.describe()

    const scroller = useRef<ScrollBoxRenderable>(null)
    const composer = useRef<TextareaRenderable>(null)
    const [armed, setArmed] = useState(false)
    const [card, setCard] = useState<{ id: string; state: CardState } | undefined>(undefined)

    const asking = state.approvals?.[0]
    const cardState = card !== undefined && card.id === asking?.approvalId ? card.state : CARD_START

    // A drag selects natively; releasing copies, the way the Ink chat's ⌘C-less copy does.
    useSelectionHandler((selection) => {
        const text = selection.getSelectedText()
        if (text !== "") renderer.copyToClipboardOSC52(text)
    })

    // A click anywhere moves OpenTUI's focus to whatever was clicked, and the `focused` prop below does not
    // win it back because React sees no change. Without this, the first click in the transcript sends
    // every later keystroke nowhere, silently. The composer owns the keyboard unless a card is open.
    useEffect(() => {
        const reclaim = () => {
            const field = composer.current
            if (
                field !== null &&
                asking === undefined &&
                renderer.currentFocusedRenderable !== field
            ) {
                field.focus()
            }
        }
        renderer.on("focused_renderable", reclaim)
        return () => {
            renderer.off("focused_renderable", reclaim)
        }
    }, [renderer, asking])

    useEffect(() => {
        if (!armed) return
        const timer = setTimeout(() => setArmed(false), 2000)
        return () => clearTimeout(timer)
    }, [armed])

    const answer = useCallback(
        (approvalId: string, outcome: { granted: boolean; note?: string }) => {
            void source.answerApproval(
                approvalId,
                outcome.note === undefined ? outcome.granted : outcome,
            )
        },
        [source],
    )

    useKeyboard((event) => {
        if (asking !== undefined) {
            const { input, key } = inkKey(event)
            const next = cardKey(cardState, asking, input, key)
            setCard({ id: asking.approvalId, state: next.state })
            const outcome = next.outcome
            if (outcome !== undefined) {
                if (outcome.granted && outcome.always !== undefined && outcome.always.length > 0) {
                    answer(asking.approvalId, { granted: true })
                    void source
                        .allowAlways(outcome.always)
                        .then(turn.note, (error: unknown) =>
                            turn.note(`not saved: ${String(error)}`),
                        )
                } else {
                    answer(asking.approvalId, outcome)
                }
                if (next.cancel === true) turn.cancel()
            }
            return
        }
        if (event.ctrl && event.name === "c") {
            if (busy) return turn.cancel()
            if (armed) return onExit()
            return setArmed(true)
        }
        const box = scroller.current
        if (box === null) return
        if (event.name === "pageup") box.scrollBy(-0.5, "viewport")
        else if (event.name === "pagedown") box.scrollBy(0.5, "viewport")
        else if (event.name === "escape") box.scrollTo(box.scrollHeight)
    })

    const submit = useCallback(() => {
        const field = composer.current
        if (field === null) return
        const text = field.plainText.trim()
        if (text === "" || busy) return
        field.setText("")
        if (text === "/exit") return onExit()
        turn.send(text)
    }, [busy, turn, onExit])

    const stats = lastStats(state.items)
    const status = [
        state.status === "idle" ? "ready" : state.status,
        described.model,
        stats === undefined ? undefined : formatStats(stats),
        armed ? "^C again to leave" : "^C twice to leave",
    ]
        .filter((part) => part !== undefined)
        .join(" · ")

    const layout =
        asking === undefined
            ? undefined
            : cardLayout(asking, cardState, width - 2, state.approvals?.length ?? 1)

    return (
        <box style={{ flexDirection: "column", height: "100%", width: "100%" }}>
            <text fg={THEME.brand}>
                <b>{`${described.name} · ${described.model}`}</b>
            </text>
            <scrollbox
                ref={scroller}
                stickyScroll
                stickyStart="bottom"
                style={{ flexGrow: 1, rootOptions: { flexGrow: 1 } }}
            >
                {state.items.map((item) => (
                    <Item key={item.id} item={item} showReasoning={showReasoning} />
                ))}
                {state.live === undefined ? null : (
                    <box style={{ flexDirection: "column" }}>
                        {showReasoning && state.live.reasoning !== "" ? (
                            <text fg={THEME.muted}>{state.live.reasoning}</text>
                        ) : null}
                        {state.live.text === "" ? null : <text>{state.live.text}</text>}
                    </box>
                )}
            </scrollbox>
            {layout === undefined || asking === undefined ? null : (
                <box
                    style={{
                        flexDirection: "column",
                        border: true,
                        borderStyle: "rounded",
                        borderColor: asking.mutating ? THEME.warning : THEME.info,
                        paddingLeft: 1,
                        paddingRight: 1,
                        flexShrink: 0,
                    }}
                >
                    <text>
                        <b>{layout.title}</b>
                    </text>
                    {layout.reason.map((line) => (
                        <text key={`r${line}`} fg={THEME.muted}>
                            {line}
                        </text>
                    ))}
                    {layout.command.map((line) => (
                        <text key={`c${line}`} fg={THEME.emphasis}>{`  ${line}`}</text>
                    ))}
                    {layout.options.map((option) => (
                        <text key={option.label} {...(option.selected ? { fg: THEME.accent } : {})}>
                            {`${option.selected ? "❯ " : "  "}${option.label}`}
                        </text>
                    ))}
                    {layout.note === undefined
                        ? null
                        : layout.note.map((line) => <text key={`n${line}`}>{line}</text>)}
                    <text fg={THEME.muted}>{layout.hint}</text>
                </box>
            )}
            <box
                style={{
                    border: true,
                    borderStyle: "rounded",
                    borderColor: asking === undefined ? THEME.borderActive : THEME.border,
                    flexShrink: 0,
                    minHeight: 3,
                    maxHeight: 10,
                }}
            >
                <textarea
                    ref={composer}
                    focused={asking === undefined}
                    placeholder={busy ? "working… ^C to stop" : "Message the agent"}
                    keyBindings={[
                        { name: "return", action: "submit" },
                        { name: "return", shift: true, action: "newline" },
                        { name: "return", meta: true, action: "newline" },
                    ]}
                    onSubmit={submit}
                />
            </box>
            <text fg={THEME.muted} style={{ flexShrink: 0 }}>
                {status}
            </text>
        </box>
    )
}
