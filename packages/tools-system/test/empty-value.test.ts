/**
 * Empty text reaching a file, through a whole turn: the wire, the dialect, coercion and the handler.
 *
 * `file_write` with no content and `file_edit` with nothing to put back were refused as "not given",
 * because an empty value counts as missing for every field. The other half is what must not change: a
 * bare `content:` under NLT may be a value that was cut short, and taking it as empty would wipe a file.
 */

import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND, type FetchLike, Runtime, type Tool } from "@dispach/core"
import { systemFromConfig } from "../src/provider.ts"

interface Call {
    readonly name: string
    readonly args: Record<string, unknown>
}

/** One step of the scripted model: text, or the calls it makes. */
type Step = string | readonly Call[]

function reply(step: Step): Response {
    const delta =
        typeof step === "string"
            ? { content: step }
            : {
                  tool_calls: step.map(({ name, args }, index) => ({
                      index,
                      id: `c${index}`,
                      function: { name, arguments: JSON.stringify(args) },
                  })),
              }
    const body = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

async function agent(dialect: "native" | "nlt") {
    const dir = mkdtempSync(join(tmpdir(), "empty-value-"))
    const ws = join(dir, "workspace")
    mkdirSync(ws)
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: test
model:
  main: { id: gpt-4o-mini, baseUrl: "https://api.example.com/v1", apiKeyEnv: MODEL_API_KEY }
tools:
  dialect: ${dialect}
  providers: { system: {}, mail: {} }
  pinned: [file_write, file_edit, send_email]
`,
    )
    const sent: unknown[] = []
    const mail: Tool = {
        spec: {
            slug: "send_email",
            provider: "mail",
            summary: "Sends an email.",
            whenToUse: "asked to",
            whenNotToUse: "not asked to",
            mutating: true,
            trust: "trusted",
            trustReason: "a test fixture",
            tags: ["write"],
            parameters: {
                type: "object",
                properties: { subject: { type: "string" } },
                required: ["subject"],
            },
        },
        handler: (args) => {
            sent.push(args)
            return "sent"
        },
    }
    const requests: string[] = []
    let script: Step[] = []
    const fetch: FetchLike = async (_url, init) => {
        requests.push(String(init?.body))
        return reply(script.shift() ?? "Done.")
    }
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: { MODEL_API_KEY: "test-key" },
        fetch,
        toolProviders: {
            system: (context) => systemFromConfig(context),
            mail: () => ({
                id: "mail",
                resolve: async (slugs) => (slugs.includes("send_email") ? [mail] : []),
            }),
        },
    })
    return {
        ws,
        sent,
        requests,
        file: (name: string) => readFileSync(join(ws, name), "utf8"),
        async turn(...steps: Step[]) {
            script = steps
            return runtime.agent("test").send("go")
        },
        stop: () => runtime.stop(),
    }
}

test("native: an empty file is created, text is deleted, and blank text arrives byte for byte", async () => {
    const a = await agent("native")
    writeFileSync(join(a.ws, "log.txt"), "keep\nold line\n")
    writeFileSync(join(a.ws, "full.txt"), "to be emptied")
    const result = await a.turn([
        { name: "file_write", args: { path: "empty.txt", content: "" } },
        { name: "file_write", args: { path: "full.txt", content: "" } },
        { name: "file_write", args: { path: "newline.txt", content: "\n" } },
        { name: "file_write", args: { path: "spaces.txt", content: "  x" } },
        { name: "file_write", args: { path: "quotes.txt", content: '""' } },
        { name: "file_edit", args: { path: "log.txt", find: "old line\n", replace: "" } },
        { name: "file_write", args: { path: "log.txt", content: "", append: true } },
        { name: "file_write", args: { path: "made.txt", content: "", append: true } },
    ])
    expect(result.reason).toBe("final")
    expect(a.file("empty.txt")).toBe("")
    expect(a.file("full.txt")).toBe("")
    expect(a.file("newline.txt")).toBe("\n")
    expect(a.file("spaces.txt")).toBe("  x")
    expect(a.file("quotes.txt")).toBe('""')
    expect(a.file("log.txt")).toBe("keep\n")
    expect(a.file("made.txt")).toBe("")
    expect(a.requests[1]).toContain("0 lines, 0 characters")
    // The declaration stays here: no endpoint is sent a keyword it might refuse.
    expect(a.requests[0]).toContain('"replace"')
    expect(a.requests[0]).not.toContain("mayBeEmpty")
    expect(a.requests[0]).not.toContain("minLength")
    await a.stop()
})

test("native: a missing content is still refused and the file kept, and so is a blank subject", async () => {
    const a = await agent("native")
    writeFileSync(join(a.ws, "kept.txt"), "kept")
    await a.turn([{ name: "file_write", args: { path: "kept.txt" } }])
    expect(a.file("kept.txt")).toBe("kept")
    expect(a.requests[1]).toContain("file_write.content: is required but was not given")

    for (const subject of ["", "  \n"]) {
        a.requests.length = 0
        await a.turn([{ name: "send_email", args: { subject } }])
        expect(a.requests[1]).toContain("send_email.subject: is required but was not given")
    }
    expect(a.sent).toEqual([])
    await a.stop()
})

test("nlt: a bare or cut-off content leaves the file alone, and the repair says how to write empty", async () => {
    const a = await agent("nlt")
    writeFileSync(join(a.ws, "kept.txt"), "kept")
    for (const value of ["", " <<<", " <<<\n\n"]) {
        for (const end of ["", "\nEND"]) {
            a.requests.length = 0
            await a.turn(`ACTION: file_write\npath: kept.txt\ncontent:${value}${end}`)
            expect(a.file("kept.txt")).toBe("kept")
            const { messages } = JSON.parse(a.requests[1] ?? "") as {
                messages: { content: string }[]
            }
            const repair = messages.at(-1)?.content
            expect(repair).toContain("file_write.content: is required but was not given")
            expect(repair).toContain('If it is meant to be empty, write `content: ""`.')
        }
    }
    await a.stop()
})

test("nlt: an empty value written on purpose is used, and a blank subject is still refused", async () => {
    const a = await agent("nlt")
    writeFileSync(join(a.ws, "log.txt"), "keep old keep")
    writeFileSync(join(a.ws, "full.txt"), "to be emptied")
    await a.turn(
        [
            'ACTION: file_write\npath: empty.txt\ncontent: ""\nEND',
            "ACTION: file_write\npath: full.txt\ncontent: <<<\n>>>\nEND",
            'ACTION: file_write\npath: quotes.txt\ncontent: <<<\n""\n>>>\nEND',
            'ACTION: file_edit\npath: log.txt\nfind: <<<\n old\n>>>\nreplace: ""\nEND',
        ].join("\n"),
    )
    expect(existsSync(join(a.ws, "empty.txt"))).toBe(true)
    expect(a.file("empty.txt")).toBe("")
    expect(a.file("full.txt")).toBe("")
    expect(a.file("quotes.txt")).toBe('""')
    expect(a.file("log.txt")).toBe("keep keep")

    for (const value of ["", " <<<\n>>>"]) {
        a.requests.length = 0
        await a.turn(`ACTION: send_email\nsubject:${value}\nEND`)
        expect(a.requests[1]).toContain("send_email.subject: is required but was not given")
    }
    expect(a.sent).toEqual([])
    await a.stop()
})

test("nlt: text after an early >>> is not lost while the file is emptied", async () => {
    const a = await agent("nlt")
    for (const end of ["\n>>>\nEND", "\nEND", "\n>>>"]) {
        writeFileSync(join(a.ws, "kept.txt"), "kept")
        a.requests.length = 0
        await a.turn(`ACTION: file_write\npath: kept.txt\ncontent: <<<\n>>>\nreal content${end}`)
        expect(a.file("kept.txt")).toBe("kept")
        expect(a.requests[1]).toContain("cut short by a blank line or an early >>>")
    }
    await a.stop()
})

test("nlt: two quote marks are still two quote marks for a field that cannot be empty", async () => {
    const a = await agent("nlt")
    writeFileSync(join(a.ws, "config.txt"), 'name = ""')
    await a.turn('ACTION: file_edit\npath: config.txt\nfind: ""\nreplace: "x"\nEND')
    expect(a.file("config.txt")).toBe('name = "x"')
    // The same mark in `replace` deletes, and the observation says so.
    a.requests.length = 0
    await a.turn('ACTION: file_edit\npath: config.txt\nfind: "x"\nreplace: ""\nEND')
    expect(a.file("config.txt")).toBe("name = ")
    expect(a.requests[1]).toContain("deleted 1 occurrence")
    await a.stop()
})

test("nlt: a structured call the endpoint sent anyway arrives exactly as it was sent", async () => {
    // Written out as an ACTION block and read back, every one of these lost something, and the last
    // two emptied the file or cut it at the line that looks like the end of a block.
    const a = await agent("nlt")
    const values = ["", "\n", "a\n", "  x", '""', ">>>\nprint(1)\n", "def a\n  1\nend\nputs a\n"]
    await a.turn(
        values.map((content, i) => ({ name: "file_write", args: { path: `${i}.txt`, content } })),
    )
    expect(values.map((_, i) => a.file(`${i}.txt`))).toEqual(values)
    await a.stop()
})
