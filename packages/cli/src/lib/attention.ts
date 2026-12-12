/**
 * Getting a person's attention when a turn stops for them: the bell, and the window title.
 *
 * A question nobody sees is a turn that waits until it times out, and the person who asked for the work
 * is often in another window by then. The title is pushed and popped (xterm's `CSI 22;0 t` / `CSI 23;0 t`)
 * rather than set and guessed back, because this process never knew what the title was. A terminal
 * without the title stack ignores both and keeps the question in its title.
 * ponytail: no stack on that terminal means the title stays until something else sets it; read the old
 * one with `CSI 21 t` if that is ever reported as a problem.
 */

const BELL = "\u0007"
const PUSH_TITLE = "\u001b[22;0t"
const POP_TITLE = "\u001b[23;0t"

/** Written when a question appears. */
export function askAttention(agentName: string): string {
    // Control characters out of the name: it goes inside an OSC sequence, where a stray BEL ends it.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are the thing removed
    const name = agentName.replace(/[\u0000-\u001f\u007f]/g, "")
    return `${BELL}${PUSH_TITLE}\u001b]0;${name} needs your answer${BELL}`
}

/** Written when the last question is answered. */
export const RELEASE_ATTENTION = POP_TITLE
