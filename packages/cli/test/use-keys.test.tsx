/**
 * Every surface reads keys through `useKeys`, and this is what it drops: a kitty key *release*, which made
 * every arrow move two rows and every letter type twice outside the chat, and a mouse report, which a
 * click on a pane typed in as text.
 */

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Text } from "ink"
import { createElement as h, useState } from "react"
import { useKeys } from "#hooks/useKeys"
import { mount } from "./helpers/frame.tsx"

function Probe(props: { readonly mouse?: boolean }) {
    const [seen, setSeen] = useState<string[]>([])
    useKeys(
        (input, key) => setSeen((all) => [...all, key.downArrow ? "down" : JSON.stringify(input)]),
        props.mouse === true ? { mouse: true } : {},
    )
    return h(Text, null, `seen:${seen.join(",")}`)
}

const DOWN_PRESS = "\u001B[1;1:1B"
const DOWN_RELEASE = "\u001B[1;1:3B"
const CLICK = "\u001B[<0;10;5M"

describe("useKeys", () => {
    test("one key, pressed and released, is one key", async () => {
        const app = mount(h(Probe))
        await app.press(DOWN_PRESS, DOWN_RELEASE, "\u001B[114;1:1u", "\u001B[114;1:3u")
        await app.settle(30)
        expect(app.frame().text).toContain('seen:down,"r"')
        expect(app.frame().text).not.toContain('"r","r"')
        app.unmount()
    })

    test("a mouse report is nobody's keystroke, unless asked for", async () => {
        const app = mount(h(Probe))
        await app.press(CLICK, "a")
        await app.settle(30)
        expect(app.frame().text).toContain('seen:"a"')
        app.unmount()

        const chat = mount(h(Probe, { mouse: true }))
        await chat.press(CLICK)
        await chat.settle(30)
        expect(chat.frame().text).toContain("[<0;10;5M")
        chat.unmount()
    })

    test("no component reads Ink's useInput directly, except the key probe that shows releases", () => {
        const dir = join(import.meta.dir, "../src/components")
        const direct = readdirSync(dir).filter((file) =>
            /\buseInput\s*\(/.test(readFileSync(join(dir, file), "utf8")),
        )
        expect(direct).toEqual(["KeyProbe.tsx"])
    })
})
