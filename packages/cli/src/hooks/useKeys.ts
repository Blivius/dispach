/**
 * Ink's `useInput` with the two things no surface wants: a key *release*, and a mouse report.
 *
 * Every surface negotiates kitty's `reportEventTypes` (`lib/keyboard.ts`) so `super` survives on an arrow,
 * and Ink hands the event type through unfiltered, so an enhanced key arrives down *and* up. Only the
 * chat's keymap dropped the release; the wizard, the pickers, the settings editor and the approval card
 * moved two rows per arrow and typed every letter twice. And while the chat tracks the mouse, a click on
 * any pane above the composer arrived as text. So every `useInput` goes through here, which a boundaries
 * test holds. `mouse: true` hands reports through, for the one handler that decodes them (the chat's).
 */

import { type Key, useInput } from "ink"
import { mouseInput } from "#lib/mouse"

export function useKeys(
    handler: (input: string, key: Key) => void,
    options: { readonly isActive?: boolean; readonly mouse?: boolean } = {},
): void {
    useInput(
        (input, key) => {
            if (key.eventType === "release") return
            if (options.mouse !== true && mouseInput(input) !== undefined) return
            handler(input, key)
        },
        options.isActive === undefined ? {} : { isActive: options.isActive },
    )
}
