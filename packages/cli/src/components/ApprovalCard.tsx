/**
 * The question a turn is waiting on, drawn where the prompt's attention already is.
 *
 * Controlled and keyboard-free: `App` owns the `useInput` and feeds `cardKey`. Every line comes from
 * `cardLayout`, which the frame also charges, so what is drawn is what was paid for. The border says how
 * much is at stake — a call that changes something is drawn in the warning colour.
 */

import { Box, Text } from "ink"
import { type ApprovalView, type CardState, cardLayout } from "#lib/approval-card"
import { BORDER_STYLE, GLYPH, THEME } from "#lib/theme"

export interface ApprovalCardProps {
    readonly view: ApprovalView
    readonly state: CardState
    readonly columns: number
    /** Questions in the queue, this one included. */
    readonly waiting: number
}

export function ApprovalCard({ view, state, columns, waiting }: ApprovalCardProps) {
    const layout = cardLayout(view, state, columns, waiting)
    const pad = " ".repeat(GLYPH.pointer.length)
    return (
        <Box flexDirection="column" width={columns}>
            <Box
                flexDirection="column"
                borderStyle={BORDER_STYLE}
                borderColor={view.mutating ? THEME.warning : THEME.info}
                paddingX={1}
                width={columns}
            >
                <Text bold wrap="truncate">
                    {layout.title}
                </Text>
                {layout.reason.map((line, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: wrapped rows have no identity but position
                    <Text key={`r${index}`} dimColor wrap="truncate">
                        {line}
                    </Text>
                ))}
                {layout.where.map((line, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: wrapped rows have no identity but position
                    <Text key={`w${index}`} color={THEME.info} wrap="truncate">
                        {`  ${line}`}
                    </Text>
                ))}
                {layout.command.map((line, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: wrapped rows have no identity but position
                    <Text key={`c${index}`} color={THEME.emphasis} wrap="truncate">
                        {`  ${line}`}
                    </Text>
                ))}
                {layout.hidden > 0 ? (
                    <Text color={THEME.warning} wrap="truncate">
                        {`  … ${layout.hidden} more line${layout.hidden === 1 ? "" : "s"} not shown`}
                    </Text>
                ) : null}
                {layout.options.map((option) => (
                    <Text
                        key={option.label}
                        wrap="truncate"
                        {...(option.selected ? { color: THEME.accent } : {})}
                    >
                        {`${option.selected ? GLYPH.pointer : pad}${option.label}`}
                    </Text>
                ))}
                {layout.note?.map((line, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: wrapped rows have no identity but position
                    <Text key={`n${index}`} color={THEME.accent} wrap="truncate">
                        {line}
                    </Text>
                ))}
            </Box>
            <Text dimColor wrap="truncate">
                {`  ${layout.hint}`}
            </Text>
        </Box>
    )
}
