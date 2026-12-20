/**
 * `node dist/main.js <agent.yaml>`: the chat on OpenTUI over the real runtime.
 *
 * With `SPIKE_MARKS=<file>` it appends one JSON line of timings, each measured from process start
 * (`performance.timeOrigin`): `runtime` (Runtime.create done), `imported` (OpenTUI + React loaded),
 * `renderer` (createCliRenderer resolved), `frame` (the first frame written). The order matches the Ink
 * chat's — runtime first, then the renderer is imported lazily — so the two are comparable.
 */

import { appendFileSync } from "node:fs"
import { boot } from "./boot.ts"

const marks: Record<string, number> = {}
const mark = (name: string) => {
    marks[name] = Math.round(performance.now())
}

const manifestPath = process.argv[2]
if (manifestPath === undefined) {
    process.stderr.write("usage: node dist/main.js <agent.yaml>\n")
    process.exit(2)
}

const booted = await boot(manifestPath)
mark("runtime")

// Node 26.13 ships `node:ffi` on by default and warns on first use, and the warning lands in the person's
// terminal (measured: the pty transcript of every run carried it). Drop exactly that one warning, not all of
// them, and before OpenTUI loads: its renderer also re-prints every process warning with `console.warn`.
const emitWarning = process.emitWarning
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const message = typeof warning === "string" ? warning : warning.message
    const type =
        typeof rest[0] === "string"
            ? rest[0]
            : ((rest[0] as { type?: string } | undefined)?.type ?? "")
    if (type === "ExperimentalWarning" && message.startsWith("FFI ")) return
    return (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest)
}) as typeof process.emitWarning

// Lazy, as the Ink chat imports Ink: the cost of the renderer is paid only on the rich path.
const [{ createCliRenderer }, { createRoot }, { createElement }, { Chat }] = await Promise.all([
    import("@opentui/core"),
    import("@opentui/react"),
    import("react"),
    import("./Chat.tsx"),
])
mark("imported")

const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    screenMode: "alternate-screen",
    useMouse: true,
    targetFps: 60,
})
mark("renderer")

let leaving = false
const exit = async (code: number) => {
    if (leaving) return
    leaving = true
    renderer.destroy()
    await renderer.closed
    await booted.stop()
    if (process.env.SPIKE_MARKS !== undefined) {
        appendFileSync(process.env.SPIKE_MARKS, `${JSON.stringify({ ...marks, exit: code })}\n`)
    }
    process.exit(code)
}

// The first frame the renderer finishes, which is what a person sees.
const firstFrame = () => {
    mark("frame")
    renderer.off("frame", firstFrame)
}
renderer.on("frame", firstFrame)
createRoot(renderer).render(
    createElement(Chat, {
        source: booted.source,
        sessionKey: booted.sessionKey,
        showReasoning: booted.showReasoning,
        onExit: () => void exit(0),
    }),
)
process.on("SIGTERM", () => void exit(0))
