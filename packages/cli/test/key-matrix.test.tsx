/**
 * The key matrix: every key in each spelling a terminal sends it, through every surface, one action each.
 *
 * The bug this exists for was reported as "pressing once acts twice": under kitty's `reportEventTypes` every
 * key arrived as a press and a release, and only the chat dropped the release, so the wizard, the pickers, the
 * settings editor and the approval card moved two rows per arrow. Every assertion below is therefore "exactly
 * one": a cursor that lands one row further than asked, a letter typed twice, an option answered one below the
 * highlighted one. The spellings are fed through Ink 8's real parser, as separate chunks where a terminal
 * writes them separately (a press and its release are two writes).
 *
 * Spellings, and where each comes from:
 * - `legacy`   what every terminal sends with no protocol: Terminal.app, VS Code, tmux without `extended-keys`.
 * - `ss3`      arrows in application-cursor mode (`ESC O B`), left on by a full-screen program that crashed.
 * - `csi-u`    kitty's `CSI <codepoint> u`, which kitty, Ghostty, WezTerm and foot send for every key once
 *              "report all keys as escape codes" is on (somebody else asked for it, or a multiplexer did).
 * - `release`  a press followed by its release (`:1` then `:3`), which those terminals send under
 *              `reportEventTypes` — we no longer ask for it (decision 21.32), so this is the terminal that
 *              sends it anyway, and the case that broke.
 *
 * The pty half (`key-matrix-pty.test.ts`) runs the same idea against the built binary under Node.
 */

import { describe, expect, test } from "bun:test"
import { createElement as h } from "react"
import { ConfigEditor } from "#components/ConfigEditor"
import { Picker } from "#components/Picker"
import { SessionPicker } from "#components/SessionPicker"
import { SkillBrowser } from "#components/SkillBrowser"
import { WizardApp } from "#components/WizardApp"
import type { BrowseRow } from "#lib/browse"
import type { EditorRow } from "#lib/config-editor"
import { listingKey, type QuestionDefaults, roleFor } from "#lib/init-flow"
import type { SandboxAgent } from "#lib/sandbox"
import { chat } from "./helpers/chat.tsx"
import { mount } from "./helpers/frame.tsx"

type Spelling = readonly [name: string, chunks: readonly string[]]

function spellings(legacy: string, codepoint: number, ss3?: string): readonly Spelling[] {
    const csi = (suffix: string) =>
        codepoint < 0 ? `\u001B[1;${suffix}${legacy.at(-1)}` : `\u001B[${codepoint};${suffix}u`
    return [
        ["legacy", [legacy]],
        ...(ss3 === undefined ? [] : ([["ss3", [ss3]]] as const)),
        ["csi-u", [codepoint < 0 ? csi("1") : `\u001B[${codepoint}u`]],
        ["release", [csi("1:1"), csi("1:3")]],
    ]
}

/** Arrows have no codepoint of their own in kitty's scheme: they keep their legacy final byte. */
const DOWN = spellings("\u001B[B", -1, "\u001BOB")
const ENTER = spellings("\r", 13)
const SPACE = spellings(" ", 32)
const ESC = spellings("\u001B", 27)
const LETTER_Q = spellings("q", 113)

/** A lone ESC is held 20 ms by Ink before it commits; settle past it before reading anything. */
const SETTLE_MS = 40

async function press(harness: ReturnType<typeof mount>, chunks: readonly string[]): Promise<void> {
    for (const chunk of chunks) await harness.press(chunk)
    await harness.settle(SETTLE_MS)
}

function pointed(text: string): string | undefined {
    return text.split("\n").find((line) => line.includes("❯"))
}

const AGENTS: readonly SandboxAgent[] = ["milo", "ada"].map((name) => ({
    ref: name,
    name,
    manifestPath: `/tmp/${name}/agent.yaml`,
    dir: `/tmp/${name}`,
    modelId: "m",
    mtimeMs: 0,
}))

describe("Picker: ↓ moves one row, enter chooses it", () => {
    for (const [name, chunks] of DOWN) {
        test(`↓ ${name}`, async () => {
            const chosen: unknown[] = []
            const harness = mount(
                h(Picker, {
                    title: "Agents",
                    agents: AGENTS,
                    onDone: (r: unknown) => chosen.push(r),
                }),
                { columns: 80 },
            )
            await harness.settle(SETTLE_MS)
            await press(harness, chunks)
            await press(harness, ["\r"])
            harness.unmount()
            expect(chosen).toEqual([
                expect.objectContaining({ manifestPath: "/tmp/ada/agent.yaml" }),
            ])
        })
    }
    for (const [name, chunks] of ENTER) {
        test(`enter ${name}`, async () => {
            const chosen: unknown[] = []
            const harness = mount(
                h(Picker, {
                    title: "Agents",
                    agents: AGENTS,
                    onDone: (r: unknown) => chosen.push(r),
                }),
                { columns: 80 },
            )
            await harness.settle(SETTLE_MS)
            await press(harness, ["\u001B[B"])
            await press(harness, chunks)
            harness.unmount()
            expect(chosen).toHaveLength(1)
            expect(chosen[0]).toMatchObject({ manifestPath: "/tmp/ada/agent.yaml" })
        })
    }
})

describe("SessionPicker: ↓ moves one row, enter and esc answer once", () => {
    const SESSIONS = ["local:aaaaaa", "local:bbbbbb", "local:cccccc"].map((sessionKey) => ({
        sessionKey,
        messages: 1,
        turns: 1,
        lastActivityAt: "2026-12-01T00:00:00Z",
    }))
    function picker(onDone: (key: string | undefined) => void) {
        return mount(
            h(SessionPicker, { sessions: SESSIONS, now: 0, columns: 80, maxRows: 12, onDone }),
            {
                columns: 80,
            },
        )
    }
    for (const [name, chunks] of DOWN) {
        test(`↓ ${name}`, async () => {
            const chosen: (string | undefined)[] = []
            const harness = picker((key) => chosen.push(key))
            await harness.settle(SETTLE_MS)
            await press(harness, chunks)
            await press(harness, ["\r"])
            harness.unmount()
            expect(chosen).toEqual(["local:bbbbbb"])
        })
    }
    for (const [name, chunks] of ESC) {
        test(`esc ${name}`, async () => {
            const chosen: (string | undefined)[] = []
            const harness = picker((key) => chosen.push(key))
            await harness.settle(SETTLE_MS)
            await press(harness, chunks)
            harness.unmount()
            expect(chosen).toEqual([undefined])
        })
    }
})

describe("ConfigEditor: ↓ moves to the next setting, not the one after", () => {
    const ROWS: readonly EditorRow[] = [
        { kind: "heading", label: "tools" },
        ...["tools.dialect", "tools.pinned", "tools.policy.mode"].map(
            (path): EditorRow => ({
                kind: "setting",
                setting: { path, means: "x", agentListed: true },
                value: "v",
            }),
        ),
    ]
    for (const [name, chunks] of DOWN) {
        test(`↓ ${name}`, async () => {
            const harness = mount(
                h(ConfigEditor, {
                    rows: ROWS,
                    apply: async () => "written",
                    reload: () => ROWS,
                    columns: 80,
                    window: 12,
                    onDone: () => {},
                }),
                { columns: 80, rows: 30 },
            )
            await harness.settle(SETTLE_MS)
            await press(harness, chunks)
            const line = pointed(harness.frame().text)
            harness.unmount()
            expect(line).toContain("tools.pinned")
        })
    }
})

describe("SkillBrowser: space ticks once", () => {
    const ROWS: readonly BrowseRow[] = [
        { kind: "source", label: "anthropic  1 skill" },
        {
            kind: "item",
            label: "pdf",
            meta: "2.3k",
            description: "PDFs.",
            entry: {
                source: "anthropic",
                skill: "pdf",
                dir: "/cache/pdf",
                repoPath: "skills/pdf",
                description: "PDFs.",
                tokens: 2300,
                scripts: [],
            },
        },
    ]
    for (const [name, chunks] of SPACE) {
        test(`space ${name}`, async () => {
            const harness = mount(
                h(SkillBrowser, {
                    title: "Skills",
                    load: async () => ROWS,
                    install: async () => ({
                        installed: [],
                        failed: [],
                        runnable: 0,
                        withCode: 0,
                        total: 0,
                    }),
                    agents: AGENTS,
                    onDone: () => {},
                }),
                { columns: 100, rows: 30 },
            )
            await harness.settle(SETTLE_MS)
            await press(harness, chunks)
            const text = harness.frame().text
            harness.unmount()
            // Twice would toggle it back off: "nothing ticked yet".
            expect(text).toContain("1 ticked")
        })
    }
})

describe("WizardApp: the model list filters on one letter and moves one row", () => {
    function wizard() {
        const given = {
            user: "Moeen",
            name: "milo",
            purpose: "x",
            preset: "ollama",
            baseUrl: "http://localhost:11434/v1",
        }
        const base: QuestionDefaults = { agentDirBase: "/home/x/.brand/agents" }
        const role = roleFor(given, base, "main")
        if (role === undefined) throw new Error("no role for ollama")
        // The registry-known model first, because the list opens on it and ↓ from the last row clamps.
        const models = [
            { id: "qwen3.5:9b" },
            ...["model-00", "model-01", "model-02"].map((id) => ({ id })),
        ]
        return mount(
            h(WizardApp, {
                title: "Setup",
                given,
                defaults: {
                    ...base,
                    listings: { [listingKey(role)]: { ok: true, models, hidden: 0 } },
                },
                onDone: () => {},
            }),
            { columns: 80, rows: 24 },
        )
    }
    for (const [name, chunks] of LETTER_Q) {
        test(`q ${name}`, async () => {
            const harness = wizard()
            await harness.settle(SETTLE_MS)
            await press(harness, chunks)
            const text = harness.frame().text
            harness.unmount()
            // "qq" matches nothing, so a doubled letter shows 0.
            expect(text).toContain("1 of 4")
        })
    }
    for (const [name, chunks] of DOWN) {
        test(`↓ ${name}`, async () => {
            const harness = wizard()
            await harness.settle(SETTLE_MS)
            // It opens on the model the registry knows, wherever that sits, so the claim is one line down.
            const at = (text: string) => text.split("\n").findIndex((line) => line.includes("❯"))
            const opened = at(harness.frame().text)
            await press(harness, chunks)
            const moved = at(harness.frame().text)
            harness.unmount()
            expect(opened).toBeGreaterThan(-1)
            expect(moved).toBe(opened + 1)
        })
    }
})

describe("the approval card: ↓ then enter answers the second option, esc refuses once", () => {
    async function asked() {
        const harness = chat()
        await harness.app.settle(SETTLE_MS)
        harness.ask("ap_1", "git push origin main")
        await harness.app.settle(SETTLE_MS)
        return harness
    }
    for (const [name, chunks] of DOWN) {
        test(`↓ ${name}`, async () => {
            const { app, answers, saved } = await asked()
            await press(app, chunks)
            await press(app, ["\r"])
            app.unmount()
            // Option 2 is "yes, and don't ask again"; a doubled arrow answers option 3, "no".
            expect(answers).toEqual(["ap_1:true"])
            expect(saved).toEqual([["exec(git push:*)"]])
        })
    }
    for (const [name, chunks] of ENTER) {
        test(`enter ${name}`, async () => {
            const { app, answers } = await asked()
            await press(app, chunks)
            app.unmount()
            expect(answers).toEqual(["ap_1:true"])
        })
    }
    for (const [name, chunks] of ESC) {
        test(`esc ${name}`, async () => {
            const { app, answers } = await asked()
            await press(app, chunks)
            app.unmount()
            expect(answers).toEqual(["ap_1:false"])
        })
    }
})

describe("the composer: a letter types once", () => {
    for (const [name, chunks] of LETTER_Q) {
        test(`q ${name}`, async () => {
            const { app } = chat()
            await app.settle(SETTLE_MS)
            await press(app, ["x"])
            await press(app, chunks)
            await press(app, ["y"])
            const text = app.frame().text
            app.unmount()
            expect(text).toContain("xqy")
        })
    }
})
