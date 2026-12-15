/**
 * `channels pair <agent> telegram|whatsapp` adds the channel an agent does not have (decision 21.35).
 *
 * `init` stopped asking about channels, so this is the way in for every agent made since, and the manifest it
 * edits is a generated one whose `channels:` block is commented. Everything here runs against a manifest `init`
 * actually wrote and reads the result back out of the file, because the claim is the file.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { type HarnessError, loadManifest, readManifestHeader } from "@dispach/core"
import { channelsCommand } from "#channels"
import { initCommand } from "#init"
import { addableChannel, addChannel } from "#lib/channel-actions"
import { EXIT_OK } from "#lib/const"

const STUB_ENV = { DEEPSEEK_API_KEY: "(pending)", TELEGRAM_BOT_TOKEN: "(pending)" }

/** A fresh agent with no channels, generated the way a person gets one. */
async function generated(): Promise<string> {
    const dir = join(mkdtempSync(join(tmpdir(), "channel-add-")), "agent")
    const code = await initCommand({
        user: "Moeen",
        name: "Milo",
        purpose: "keeps my week on track",
        preset: "deepseek",
        yes: true,
        dir,
    })
    expect(code).toBe(EXIT_OK)
    return join(dir, "agent.yaml")
}

function caught(run: () => Promise<unknown>): Promise<HarnessError | undefined> {
    return run().then(
        () => undefined,
        (error: unknown) => error as HarnessError,
    )
}

const occurrences = (text: string, line: string): number =>
    text.split("\n").filter((each) => each === line).length

describe("addChannel", () => {
    test("telegram uncomments the block into one entry the loader accepts, and refuses a second", async () => {
        const path = await generated()
        expect(readManifestHeader(path).channels ?? []).toEqual([])

        expect(await addChannel(path, "telegram", { allowFrom: "@moeen_test" })).toEqual({
            id: "tg",
        })
        const channels = readManifestHeader(path).channels ?? []
        expect(channels).toHaveLength(1)
        expect(channels[0]).toMatchObject({
            type: "telegram",
            id: "tg",
            tokenEnv: "TELEGRAM_BOT_TOKEN",
            mode: "longpoll",
            allowFrom: ["@moeen_test"],
        })
        // The whole load, not only the header: a block that reads right and does not validate is the failure
        // a commented-out template invites.
        expect(loadManifest(path, { env: STUB_ENV }).manifest.channels.map((c) => c.id)).toEqual([
            "tg",
        ])

        const before = readFileSync(path, "utf8")
        const again = await caught(() => addChannel(path, "telegram", {}))
        expect(again?.code).toBe("channel_id_taken")
        expect(again?.hint).toBeTruthy()
        expect(readFileSync(path, "utf8")).toBe(before)
    })

    test("whatsapp is gated on the number it pairs with, and its session directory is gitignored once", async () => {
        const path = await generated()
        const ignore = join(dirname(path), ".gitignore")
        expect(occurrences(readFileSync(ignore, "utf8"), ".whatsapp/")).toBe(0)

        expect(await addChannel(path, "whatsapp", { pairWith: "8801711223344" })).toEqual({
            id: "wa",
        })
        const [channel] = readManifestHeader(path).channels ?? []
        expect(channel).toMatchObject({
            type: "whatsapp",
            id: "wa",
            authDir: "./.whatsapp",
            pairWith: "8801711223344",
            allowFrom: ["8801711223344"],
        })
        expect(occurrences(readFileSync(ignore, "utf8"), ".whatsapp/")).toBe(1)
        // `.env` is still ignored: the append keeps what was there.
        expect(readFileSync(ignore, "utf8")).toContain(".env")

        // An agent whose .gitignore already names it does not get a second line.
        const other = await generated()
        const otherIgnore = join(dirname(other), ".gitignore")
        appendFileSync(otherIgnore, ".whatsapp/\n")
        await addChannel(other, "whatsapp", { pairWith: "8801711223344" })
        expect(occurrences(readFileSync(otherIgnore, "utf8"), ".whatsapp/")).toBe(1)
    })
})

test("addableChannel names the two types and the ids init gives them, and nothing else", () => {
    expect(addableChannel("telegram")).toBe("telegram")
    expect(addableChannel("tg")).toBe("telegram")
    expect(addableChannel("whatsapp")).toBe("whatsapp")
    expect(addableChannel("wa")).toBe("whatsapp")
    expect(addableChannel("slack")).toBeUndefined()
})

describe("channels pair <agent> telegram on an agent with none", () => {
    // Forced rather than assumed: `bun test` run from a terminal inherits a TTY on stdin.
    let restore: (() => void) | undefined
    beforeEach(() => {
        const previous = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
        Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true })
        restore = () => {
            if (previous === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY
            else Object.defineProperty(process.stdin, "isTTY", previous)
        }
    })
    afterEach(() => {
        restore?.()
        restore = undefined
    })

    test("refuses without a terminal and writes nothing", async () => {
        const manifestPath = await generated()
        const before = readFileSync(manifestPath, "utf8")
        const refused = await caught(() =>
            channelsCommand({ action: "pair", manifestPath, channelId: "telegram" }),
        )
        expect(refused?.code).toBe("cli_channel_add_needs_terminal")
        expect(refused?.hint).toContain("channels pair")
        expect(readFileSync(manifestPath, "utf8")).toBe(before)
    })

    // `init` prints `channels pair <agent> telegram`, and pairing says "run this again" when it times out, so the
    // type name has to keep working once it names a channel the first run added, whose id is `tg`.
    test("run again once the channel exists, the type name reaches it", async () => {
        const manifestPath = await generated()
        await addChannel(manifestPath, "telegram", {})
        const written: string[] = []
        const write = process.stdout.write.bind(process.stdout)
        process.stdout.write = ((chunk: string | Uint8Array) => {
            written.push(String(chunk))
            return true
        }) as typeof process.stdout.write
        try {
            const refused = await caught(() =>
                channelsCommand({ action: "pair", manifestPath, channelId: "telegram" }),
            )
            expect(refused?.code).toBeUndefined()
        } finally {
            process.stdout.write = write
        }
        // The telegram branch, asking for the token: without a terminal it reads nothing and says so.
        expect(written.join("")).toContain("Nothing was read")
    })
})
