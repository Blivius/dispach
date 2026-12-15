/**
 * Ink's `useInput` without key *releases*, for every surface.
 *
 * Under kitty's `reportEventTypes`, kitty, Ghostty and WezTerm send a release for every key and Ink passes it
 * through, so only the chat (whose keymap dropped it) acted once per key: the wizard, the pickers, the
 * settings editor and the approval card moved two rows per arrow and typed each letter twice. We no longer
 * ask for releases (`lib/keyboard.ts`, decision 21.32); this drop stays for a terminal that sends them
 * anyway. Mouse reports need no guard here: Ink 8 drops them before any `useInput` (the chat reads them off
 * stdin itself). `use-keys.test.tsx` holds every component to this hook, except the `keys` probe, which shows
 * releases on purpose.
 */

import { type Key, useInput } from "ink"

export function useKeys(
    handler: (input: string, key: Key) => void,
    options: { readonly isActive?: boolean } = {},
): void {
    useInput(
        (input, key) => {
            if (key.eventType === "release") return
            handler(input, key)
        },
        options.isActive === undefined ? {} : { isActive: options.isActive },
    )
}
