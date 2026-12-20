/**
 * Terminal width, kept current across resizes.
 *
 * `columns` can genuinely be 0 — measured, under a pty allocated by `script -q`, which is how a real
 * TTY gets driven in a test harness. Anything dividing by the width has to survive that, so the
 * fallback is applied here rather than at each call site.
 */

import { useStdout } from "ink"
import { useEffect, useState } from "react"
import { FALLBACK_COLUMNS, FALLBACK_ROWS } from "#lib/const"

interface Size {
    readonly columns: number
    readonly rows: number
}

/**
 * Module-level and pure, so the resize listener has a stable identity. A reader defined inside the
 * hook would be a new function every render, which means either a stale listener or re-subscribing
 * on every frame.
 */
function readSize(stdout: NodeJS.WritableStream | undefined): Size {
    // Ink 8 types `stdout` as any writable stream, so the TTY's dimensions are read as what they are on
    // the stream we were handed: present on a terminal (and on the test harness's fake), absent on a pipe.
    const columns = dimension(stdout, "columns")
    const rows = dimension(stdout, "rows")
    return {
        columns: columns === undefined || columns <= 0 ? FALLBACK_COLUMNS : columns,
        rows: rows === undefined || rows <= 0 ? FALLBACK_ROWS : rows,
    }
}

function dimension(
    stream: NodeJS.WritableStream | undefined,
    name: "columns" | "rows",
): number | undefined {
    if (stream === undefined || !(name in stream)) return undefined
    const value: unknown = Reflect.get(stream, name)
    return typeof value === "number" ? value : undefined
}

/**
 * Ours rather than Ink 8's `useWindowSize`, which falls back to `terminal-size` (the `COLUMNS` variable, then
 * `/dev/tty`) when a pty reports 0: a run driven under a pty would then be laid out for whichever terminal
 * the developer happened to be sitting in. The fixed fallback keeps it deterministic.
 */
export function useTerminalSize(): Size {
    const { stdout } = useStdout()
    const [size, setSize] = useState(() => readSize(stdout))

    useEffect(() => {
        if (stdout === undefined) return
        const onResize = () => setSize(readSize(stdout))
        stdout.on("resize", onResize)
        return () => void stdout.off("resize", onResize)
    }, [stdout])

    return size
}
