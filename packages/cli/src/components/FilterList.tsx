/**
 * A long list filtered by typing: the wizard's provider and model questions (decision 21.1).
 *
 * Controlled, like every kit component: the root owns the filter text (the wizard's own editor, so ^W and ^U work) and
 * the cursor, and `lib/fuzzy.ts` ranks. What is drawn here is the filter line, the window of rows and a count, so a
 * list of 325 providers never scrolls the terminal — it is the same windowed `SelectList` the short lists use.
 */

import { Box, Text } from "ink"
import { LineCursor } from "#components/LineCursor"
import { SelectList } from "#components/SelectList"
import type { FilterOption } from "#lib/fuzzy"
import { GLYPH, THEME } from "#lib/theme"
import type { EditorState } from "#lib/types"

export interface FilterListProps {
    readonly prompt: string
    readonly filter: EditorState
    /** Already ranked by the filter; the root decides, so the row it commits is the row drawn. */
    readonly rows: readonly FilterOption[]
    /** How many there are before filtering, for the count. */
    readonly total: number
    /** How many of `rows` matched; a typed id offered as a row of its own is not a match. */
    readonly matched: number
    readonly index: number
    readonly maxRows: number
    readonly columns: number
    /** Shown above the list: why it is shorter than expected, or what failed. */
    readonly note?: string
}

export function FilterList(props: FilterListProps) {
    const shown =
        props.filter.value === "" ? `${props.total}` : `${props.matched} of ${props.total}`
    return (
        <Box flexDirection="column">
            <Text wrap="truncate">{props.prompt}</Text>
            {props.note === undefined ? null : (
                <Text color={THEME.warning} wrap="truncate">
                    {props.note}
                </Text>
            )}
            <LineCursor
                editor={props.filter}
                gutter={`${GLYPH.prompt}`}
                columns={props.columns}
                maxRows={1}
                placeholder="type to filter"
            />
            {props.rows.length === 0 ? (
                <Text dimColor>nothing matches</Text>
            ) : (
                <SelectList
                    items={props.rows.map((row) => ({
                        label: row.label,
                        ...(row.hint === undefined || row.hint === "" ? {} : { hint: row.hint }),
                    }))}
                    index={props.index}
                    maxRows={props.maxRows}
                />
            )}
            <Text dimColor wrap="truncate">
                {shown} {GLYPH.bullet}type to filter {GLYPH.bullet}↑↓ move
            </Text>
        </Box>
    )
}
