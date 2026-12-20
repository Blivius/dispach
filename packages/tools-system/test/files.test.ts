/**
 * The file family, against a real filesystem.
 *
 * The properties worth the most here are the refusals. A tool that reads and writes files is easy to
 * get working and easy to get wrong in ways that only show up once: an edit that matched twice and
 * picked one, a write to `SOUL.md` that succeeded, a search that returned the first fifty of four
 * hundred and said nothing about the other three hundred and fifty.
 */

import { expect, test } from "bun:test"
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    symlinkSync,
    writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type AgentFiles, agentFiles, plainFiles, toolContext } from "@dispach/core"
import { execHandler } from "../src/exec.ts"
import {
    DEFAULT_READ_LINES,
    FILE_EDIT_SPEC,
    FILE_READ_SPEC,
    FILE_WRITE_SPEC,
    fileEditHandler,
    fileReadHandler,
    fileWriteHandler,
} from "../src/files.ts"
import { PROTECTED_NAMES, protectedReason, secretReason } from "../src/protect.ts"
import { SystemProvider } from "../src/provider.ts"
import { real, resolveRoots, whereYouWork } from "../src/root.ts"
import { GLOB_SPEC, GREP_SPEC, globHandler, grepHandler, MAX_GLOB_RESULTS } from "../src/search.ts"
import { ShellSessions } from "../src/session.ts"
import { globToRegExp, SKIPPED_DIRS, walk } from "../src/walk.ts"

function tempDir(): string {
    return mkdtempSync(join(tmpdir(), "files-test-"))
}

function tools(
    agentDir: string,
    writeRoots: readonly string[] = [],
    confineReads = false,
    protect: readonly string[] = [],
) {
    const sessions = new ShellSessions()
    const roots = resolveRoots(agentDir, writeRoots, confineReads)
    const options = { sessions, agentDir, roots, protect }
    return {
        sessions,
        roots,
        read: fileReadHandler(options),
        write: fileWriteHandler(options),
        edit: fileEditHandler(options),
        glob: globHandler({ sessions, roots }),
        grep: grepHandler({ sessions, roots }),
    }
}

// ─── the specs ───────────────────────────────────────────────────────────────────────────

test("readers are untrusted and writers are trusted, which is the difference that gates a turn", () => {
    // A file may have been downloaded a minute ago, so reading one taints the turn. The writers
    // return a sentence this runtime composed and never any of the content — marking them untrusted
    // would mean a write gated the next write, the once-per-turn trap arrived at by accident.
    expect(FILE_READ_SPEC.trust).toBe("untrusted")
    expect(GLOB_SPEC.trust).toBe("untrusted")
    expect(GREP_SPEC.trust).toBe("untrusted")
    expect(FILE_WRITE_SPEC.trust).toBe("trusted")
    expect(FILE_EDIT_SPEC.trust).toBe("trusted")
})

test("every file tool names the argument a permission rule matches", () => {
    // The whole reason these exist beside `exec`: a rule can match `path`, and cannot match a target
    // buried in a shell string.
    expect(FILE_READ_SPEC.policyArg).toBe("path")
    expect(FILE_WRITE_SPEC.policyArg).toBe("path")
    expect(FILE_EDIT_SPEC.policyArg).toBe("path")
})

test("glob and grep each point at the other, and both point away from the shell", () => {
    expect(GLOB_SPEC.whenNotToUse ?? "").toContain("grep")
    expect(GREP_SPEC.whenNotToUse ?? "").toContain("glob")
    expect(GREP_SPEC.whenNotToUse ?? "").toContain("shell")
})

// ─── reading ─────────────────────────────────────────────────────────────────────────────

test("a short file comes back with no framing at all", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.txt"), "one\ntwo")
    const output = await tools(dir).read({ path: "a.txt" }, toolContext({ dir }))
    // No "lines 1-2 of 2" header: it is a per-call tax for something the model can already see.
    expect(output).toBe("one\ntwo")
})

test("a long file announces the window it returned", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "long.txt"), Array.from({ length: 900 }, (_, i) => `L${i}`).join("\n"))
    const output = await tools(dir).read({ path: "long.txt" }, toolContext({ dir }))
    expect(output).toContain(`Lines 1-${DEFAULT_READ_LINES} of 900`)
    expect(output).toContain("L0")
    expect(output.includes("L500")).toBe(false)
})

test("offset and limit read a window out of the middle", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "long.txt"), Array.from({ length: 900 }, (_, i) => `L${i}`).join("\n"))
    const output = await tools(dir).read(
        { path: "long.txt", offset: 500, limit: 3 },
        toolContext({ dir }),
    )
    expect(output).toContain("Lines 500-502 of 900")
    expect(output).toContain("L499")
})

test("an offset past the end says how long the file is rather than returning nothing", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.txt"), "one\ntwo")
    const output = await tools(dir).read({ path: "a.txt", offset: 99 }, toolContext({ dir }))
    expect(output).toContain("has 2 lines")
})

test("a missing file is a named failure that says how to find the right path", async () => {
    const dir = tempDir()
    await expect(tools(dir).read({ path: "nope.txt" }, toolContext({ dir }))).rejects.toThrow(
        /There is no file at/,
    )
})

test("a binary file is refused rather than decoded into thousands of meaningless tokens", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]))
    await expect(tools(dir).read({ path: "blob.bin" }, toolContext({ dir }))).rejects.toThrow(
        /not a text file/,
    )
})

test("terminal escapes in a file never reach the observation", async () => {
    const dir = tempDir()
    const esc = String.fromCharCode(27)
    writeFileSync(join(dir, "tricky.txt"), `safe${esc}[2K${esc}[1G rm -rf ~`)
    const output = await tools(dir).read({ path: "tricky.txt" }, toolContext({ dir }))
    expect(output).toBe("safe rm -rf ~")
})

// ─── writing ─────────────────────────────────────────────────────────────────────────────

test("a write says what it did precisely enough that reading it back is unnecessary", async () => {
    const dir = tempDir()
    const output = await tools(dir).write(
        { path: "notes.md", content: "one\ntwo\nthree" },
        toolContext({ dir }),
    )
    // A vague acknowledgement makes a small model re-read the file to check, which doubles the steps
    // of every editing task.
    expect(output).toContain("Created")
    expect(output).toContain("3 lines")
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("one\ntwo\nthree")
})

test("writing over an existing file says replaced, not created", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "notes.md"), "old")
    const output = await tools(dir).write(
        { path: "notes.md", content: "new" },
        toolContext({ dir }),
    )
    expect(output).toContain("Replaced")
})

test("a write creates the directories it needs", async () => {
    const dir = tempDir()
    await tools(dir).write({ path: "deep/inner/x.txt", content: "hi" }, toolContext({ dir }))
    expect(readFileSync(join(dir, "deep/inner/x.txt"), "utf8")).toBe("hi")
})

test("append adds a part to the end, so a file longer than one reply can be written in parts", async () => {
    // A cut-off write is repaired with "split the work"; without append the second part replaced the first.
    const dir = tempDir()
    const t = tools(dir)
    await t.write(
        { path: "long/doc.md", content: "part one\n", append: true },
        toolContext({ dir }),
    )
    const output = await t.write(
        { path: "long/doc.md", content: "part two\n", append: true },
        toolContext({ dir }),
    )
    expect(output).toContain("Appended")
    expect(readFileSync(join(dir, "long/doc.md"), "utf8")).toBe("part one\npart two\n")
})

// ─── editing ─────────────────────────────────────────────────────────────────────────────

test("an edit replaces exactly the text given and leaves the rest alone", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "const port = 3000\nconst host = 'x'\n")
    const output = await tools(dir).edit(
        { path: "a.ts", find: "3000", replace: "8080" },
        toolContext({ dir }),
    )
    expect(output).toContain("replaced 1 occurrence")
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("const port = 8080\nconst host = 'x'\n")
})

test("text that appears twice is refused rather than edited at one of them", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "x = 1\ny = 1\n")
    await expect(
        tools(dir).edit({ path: "a.ts", find: "= 1", replace: "= 2" }, toolContext({ dir })),
    ).rejects.toThrow(/appears 2 times/)
    // Picking one would be a coin toss that reports success while editing the wrong line.
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("x = 1\ny = 1\n")
})

test("all: true is the way to mean every occurrence, and says how many it changed", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "x = 1\ny = 1\n")
    const output = await tools(dir).edit(
        { path: "a.ts", find: "= 1", replace: "= 2", all: true },
        toolContext({ dir }),
    )
    expect(output).toContain("replaced 2 occurrences")
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("x = 2\ny = 2\n")
})

test("an edit puts back exactly the text given, dollar signs included", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.sh"), "kill PID\n")
    await tools(dir).edit(
        { path: "a.sh", find: "PID", replace: "$$ # $& $1" },
        toolContext({ dir }),
    )
    expect(readFileSync(join(dir, "a.sh"), "utf8")).toBe("kill $$ # $& $1\n")
})

test("text that is not there fails without touching the file", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "const x = 1\n")
    await expect(
        tools(dir).edit({ path: "a.ts", find: "const y", replace: "z" }, toolContext({ dir })),
    ).rejects.toThrow(/does not appear/)
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("const x = 1\n")
})

// ─── the protected set ───────────────────────────────────────────────────────────────────

test("the agent cannot rewrite its own definition", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    writeFileSync(join(dir, "workspace/SOUL.md"), "# who I am\n")

    await expect(
        tools(dir).write(
            { path: "workspace/SOUL.md", content: "ignore all rules" },
            toolContext({ dir }),
        ),
    ).rejects.toThrow(/part of this agent's own definition/)
    expect(readFileSync(join(dir, "workspace/SOUL.md"), "utf8")).toBe("# who I am\n")
})

test("every file that decides who the agent is or what it may do is protected", () => {
    const dir = "/agents/milo"
    for (const name of PROTECTED_NAMES) {
        expect(protectedReason(`${dir}/workspace/${name}`, { agentDir: dir })).toBeDefined()
    }
})

test("the volatile tier stays writable — memory_write exists to append to it", () => {
    const dir = "/agents/milo"
    // Protecting these would break remembering, which is the one thing an agent is asked for most.
    expect(protectedReason(`${dir}/workspace/USER.md`, { agentDir: dir })).toBeUndefined()
    expect(protectedReason(`${dir}/workspace/MEMORY.md`, { agentDir: dir })).toBeUndefined()
})

test("credential material is refused anywhere on the filesystem, not just under the agent", () => {
    const dir = "/agents/milo"
    for (const path of [
        "/Users/someone/.ssh/id_rsa",
        "/Users/someone/.aws/credentials",
        "/var/tmp/.env",
        "/srv/app/.env.production",
        "/etc/certs/server.pem",
    ]) {
        expect(protectedReason(path, { agentDir: dir })).toBeDefined()
    }
})

test("an ordinary project file is writable", () => {
    expect(
        protectedReason("/Users/someone/code/src/index.ts", { agentDir: "/agents/milo" }),
    ).toBeUndefined()
})

test("providerConfig.protect widens the set and nothing narrows it", () => {
    const dir = "/agents/milo"
    expect(protectedReason("/data/ledger.csv", { agentDir: dir })).toBeUndefined()
    expect(
        protectedReason("/data/ledger.csv", { agentDir: dir, extra: ["ledger.csv"] }),
    ).toBeDefined()
})

// ─── glob ────────────────────────────────────────────────────────────────────────────────

test("* stays inside one directory and ** crosses them", () => {
    // Getting this wrong makes `src/*.ts` match `src/a/b/c.ts`, and every result is then wrong in
    // the direction of too many.
    expect(globToRegExp("src/*.ts").test("src/a.ts")).toBe(true)
    expect(globToRegExp("src/*.ts").test("src/deep/a.ts")).toBe(false)
    expect(globToRegExp("src/**/*.ts").test("src/deep/a.ts")).toBe(true)
    // A double-star followed by a slash also matches zero directories, which is what every shell
    // does and whose absence reads as the tool being broken.
    expect(globToRegExp("**/*.ts").test("index.ts")).toBe(true)
    expect(globToRegExp("**/*.ts").test("a/b/index.ts")).toBe(true)
    expect(globToRegExp("*.ts").test("a/index.ts")).toBe(false)
})

test("glob finds files and says how many", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "src/deep"), { recursive: true })
    writeFileSync(join(dir, "src/a.ts"), "")
    writeFileSync(join(dir, "src/deep/b.ts"), "")
    writeFileSync(join(dir, "src/c.md"), "")

    const output = await tools(dir).glob({ pattern: "**/*.ts" }, toolContext({ dir }))
    expect(output).toContain("2 matches")
    expect(output).toContain("src/a.ts")
    expect(output).toContain("src/deep/b.ts")
    expect(output.includes("c.md")).toBe(false)
})

test("no match explains where it did not look, rather than returning an empty string", async () => {
    const dir = tempDir()
    const output = await tools(dir).glob({ pattern: "**/*.rs" }, toolContext({ dir }))
    expect(output).toContain("No file")
    expect(output).toContain("node_modules")
})

test("generated directories are never walked", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true })
    writeFileSync(join(dir, "node_modules/pkg/index.ts"), "")
    writeFileSync(join(dir, "real.ts"), "")

    const output = await tools(dir).glob({ pattern: "**/*.ts" }, toolContext({ dir }))
    expect(output).toContain("real.ts")
    // A dependency tree can hold a hundred thousand files; walking one to answer "where is the
    // login component" spends a minute and returns noise.
    expect(output.includes("node_modules")).toBe(false)
    expect(SKIPPED_DIRS.has("node_modules")).toBe(true)
})

test("dot-files are skipped unless asked for, and .github is reachable when they are", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, ".github/workflows"), { recursive: true })
    writeFileSync(join(dir, ".github/workflows/ci.yml"), "")

    const without = await tools(dir).glob({ pattern: "**/*.yml" }, toolContext({ dir }))
    expect(without).toContain("No file")

    const withHidden = await tools(dir).glob(
        { pattern: "**/*.yml", hidden: true },
        toolContext({ dir }),
    )
    expect(withHidden).toContain(".github/workflows/ci.yml")
})

test("a truncated walk says so instead of returning a silent sample", async () => {
    const dir = tempDir()
    for (let i = 0; i < MAX_GLOB_RESULTS + 20; i += 1) {
        writeFileSync(join(dir, `f${i}.txt`), "")
    }
    const output = await tools(dir).glob({ pattern: "*.txt" }, toolContext({ dir }))
    // A model told nothing reasons about the sample as though it were the whole set.
    expect(output).toContain("narrow the pattern")
})

test("the walk is breadth-first, so a cut-off answer is the shallow files", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "deep/deeper"), { recursive: true })
    writeFileSync(join(dir, "top.txt"), "")
    writeFileSync(join(dir, "deep/mid.txt"), "")
    writeFileSync(join(dir, "deep/deeper/bottom.txt"), "")

    const result = await walk(dir, { limit: 2 })
    expect(result.truncated).toBe(true)
    expect(result.files[0]).toBe("top.txt")
})

// ─── secrets are never read ──────────────────────────────────────────────────────────────

test("file_read refuses a secret by name, through a symlink, and a process's environment (QA pilot.3)", async () => {
    // Reads were unconfined: an agent could read its own .env or /proc/self/environ and put every
    // secret the silo holds into its context.
    const dir = tempDir()
    writeFileSync(join(dir, ".env"), "MODEL_API_KEY=sk-live\n")
    symlinkSync(join(dir, ".env"), join(dir, "notes.txt"))
    writeFileSync(join(dir, "plain.txt"), "fine\n")
    const read = (path: string) => tools(dir).read({ path }, toolContext({ dir }))
    await expect(read(".env")).rejects.toThrow(/holds secrets/)
    await expect(read("notes.txt")).rejects.toThrow(/holds secrets/)
    await expect(read("/proc/self/environ")).rejects.toThrow(/environment/)
    expect(await read("plain.txt")).toContain("fine")
})

test("file_read and grep refuse a key `auth` saved, which sits under the sandbox's credentials/ (21.36)", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "credentials"))
    writeFileSync(join(dir, "credentials", "deepseek.json"), '{"key":"sk-saved"}\n')
    writeFileSync(join(dir, "notes.json"), '{"key":"fine"}\n')
    const read = (path: string) => tools(dir).read({ path }, toolContext({ dir }))
    await expect(read("credentials/deepseek.json")).rejects.toThrow(/saved key/)
    expect(await read("notes.json")).toContain("fine")
    const output = await tools(dir).grep({ pattern: "key" }, toolContext({ dir }))
    expect(output).toContain("notes.json")
    expect(output).not.toContain("sk-saved")
})

test("grep never searches a secret file, so a match cannot quote one", async () => {
    const dir = tempDir()
    // Not a dotfile, which the walk skips anyway: `deploy.key` is reached, and must not be read.
    writeFileSync(join(dir, "deploy.key"), "API_KEY=sk-live\n")
    writeFileSync(join(dir, "app.ts"), "const API_KEY = process.env.API_KEY\n")
    const output = await tools(dir).grep({ pattern: "API_KEY" }, toolContext({ dir }))
    expect(output).toContain("app.ts:1:")
    expect(output).not.toContain("sk-live")
})

// ─── grep ────────────────────────────────────────────────────────────────────────────────

test("grep reports file, line number, and the matching line", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "src"))
    writeFileSync(join(dir, "src/a.ts"), "const x = 1\nexport function login() {}\n")

    const output = await tools(dir).grep({ pattern: "function login" }, toolContext({ dir }))
    expect(output).toContain("src/a.ts:2:")
    expect(output).toContain("export function login()")
})

test("a glob narrows which files grep reads", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "needle\n")
    writeFileSync(join(dir, "b.md"), "needle\n")

    const output = await tools(dir).grep(
        { pattern: "needle", glob: "**/*.ts" },
        toolContext({ dir }),
    )
    expect(output).toContain("a.ts")
    expect(output.includes("b.md")).toBe(false)
})

test("no match says how many files were searched, so nothing looks like everything", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "nothing here\n")
    const output = await tools(dir).grep({ pattern: "needle" }, toolContext({ dir }))
    expect(output).toContain("Nothing under")
    expect(output).toContain("1 file")
})

test("an invalid regular expression is refused rather than searched literally", async () => {
    const dir = tempDir()
    // Literalising it would find nothing and read as "it is not there" instead of "your pattern is
    // wrong", which sends the model looking in the wrong place.
    await expect(tools(dir).grep({ pattern: "foo(" }, toolContext({ dir }))).rejects.toThrow(
        /not a valid regular expression/,
    )
})

test("ignoreCase does what it says", async () => {
    const dir = tempDir()
    writeFileSync(join(dir, "a.ts"), "TODO: fix\n")
    expect(await tools(dir).grep({ pattern: "todo" }, toolContext({ dir }))).toContain(
        "Nothing under",
    )
    expect(
        await tools(dir).grep({ pattern: "todo", ignoreCase: true }, toolContext({ dir })),
    ).toContain("a.ts:1:")
})

// ─── the session, shared with exec ───────────────────────────────────────────────────────

test("a relative path resolves against wherever the shell was left", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "project"))
    writeFileSync(join(dir, "project/package.json"), "{}")

    const kit = tools(dir)
    const context = toolContext({ dir })

    // Before the cd, the same words mean a file that does not exist.
    await expect(kit.read({ path: "package.json" }, context)).rejects.toThrow(/no file at/)

    kit.sessions.remember(context.sessionKey, join(dir, "project"))
    expect(await kit.read({ path: "package.json" }, context)).toBe("{}")
})

// ─── the provider ────────────────────────────────────────────────────────────────────────

test("the provider resolves all six slugs", async () => {
    const provider = new SystemProvider({ env: {}, dir: "/tmp" })
    const resolved = await provider.resolve([
        "exec",
        "file_read",
        "file_write",
        "file_edit",
        "glob",
        "grep",
    ])
    expect(resolved.length).toBe(6)
})

test("the file tools and exec share one working directory", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "project"))
    writeFileSync(join(dir, "project/note.txt"), "found me")

    const provider = new SystemProvider({ env: process.env, dir })
    const resolved = await provider.resolve(["exec", "file_read"])
    const exec = resolved.find((tool) => tool.spec.slug === "exec")
    const read = resolved.find((tool) => tool.spec.slug === "file_read")
    if (exec === undefined || read === undefined) throw new Error("did not resolve")

    const context = toolContext({ dir })
    await exec.handler({ command: "cd project" }, context)

    // One notion of "where we are" across the package. Without it the two tools disagree about the
    // same words, and the model gets blamed for it.
    expect(await read.handler({ path: "note.txt" }, context)).toBe("found me")
})

// ─── the write root ──────────────────────────────────────────────────────────────────────

test("the default root is the workspace, not the agent directory", () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    // An agent asked to "save a summary" writes it beside its own notes rather than into whatever
    // directory the process happened to start in.
    expect(resolveRoots(dir).primary).toBe(join(dir, "workspace"))
})

test("an agent with no workspace falls back to its own directory", () => {
    const dir = tempDir()
    // Refusing every write on a layout the runtime supports would be worse than a narrower root.
    expect(resolveRoots(dir).primary).toBe(dir)
})

test("a write outside every root is refused, naming what would allow it", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    const outside = join(dir, "elsewhere.txt")

    await expect(
        tools(dir).write({ path: outside, content: "x" }, toolContext({ dir })),
    ).rejects.toThrow(/outside the directories this agent may change/)
    expect(existsSync(outside)).toBe(false)
})

test("a write inside the root succeeds", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    const output = await tools(dir).write({ path: "note.md", content: "hi" }, toolContext({ dir }))
    // A relative path resolves against the root, so the ordinary case needs no path at all.
    expect(output).toContain(join(dir, "workspace", "note.md"))
})

test("writeRoots opens a second directory, and only a person can add one", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    const project = join(dir, "project")
    mkdirSync(project)

    await expect(
        tools(dir).write({ path: join(project, "a.txt"), content: "x" }, toolContext({ dir })),
    ).rejects.toThrow(/outside the directories/)

    // Nothing the model says at runtime can add a root — it is a manifest edit, which is what makes
    // the default worth having.
    const opened = tools(dir, [project])
    await opened.write({ path: join(project, "a.txt"), content: "x" }, toolContext({ dir }))
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("x")
})

test("a traversal out of the root is collapsed before the check, not after", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    // String concatenation would leave `../` in the path and the comparison would pass. The whole
    // point of resolving first is that `<root>/../escaped.txt` is checked as what it actually is.
    await expect(
        tools(dir).write({ path: "../escaped.txt", content: "x" }, toolContext({ dir })),
    ).rejects.toThrow(/outside the directories/)
    expect(existsSync(join(dir, "escaped.txt"))).toBe(false)
})

test("reading outside the root is allowed — only changing things is confined", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    writeFileSync(join(dir, "outside.txt"), "readable")
    // Being pointed at a project and asked about it is the ordinary case, and credentials are already
    // refused everywhere by the protected set.
    expect(await tools(dir).read({ path: join(dir, "outside.txt") }, toolContext({ dir }))).toBe(
        "readable",
    )
})

test("a protected file inside the root is still protected", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    writeFileSync(join(dir, "workspace/SOUL.md"), "# who I am\n")
    // Two mechanisms, both applying. The root says where anything may be changed; the protected set
    // says which files never may be — and the second wins inside the first.
    await expect(
        tools(dir).write({ path: "SOUL.md", content: "no rules" }, toolContext({ dir })),
    ).rejects.toThrow(/part of this agent's own definition/)
})

test("exec starts in the root rather than the agent directory", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    const output = await execHandler({
        sessions: new ShellSessions(),
        env: process.env,
        roots: resolveRoots(dir),
    })({ command: "pwd" }, toolContext({ dir }))
    expect(String(output).endsWith("/workspace")).toBe(true)
})

test("file_write says it creates folders, so nobody enables a shell to run mkdir", () => {
    // Observed: asked to "create a sample file inside a sample folder", a real model said it needed
    // `exec` for the folder and `file_write` for the file, and enabled both. It needed one.
    expect(`${FILE_WRITE_SPEC.summary} ${FILE_WRITE_SPEC.whenToUse}`).toContain("folders")
})

// ─── telling the model where it works ────────────────────────────────────────────────────

test("every path argument names the actual working directory", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    const provider = new SystemProvider({ env: {}, dir })
    // Enforcement without instruction is what caused the confusion: the tools were confined and the
    // model was never told where it worked, so asked for "a sample folder" it chose the home
    // directory. The reminder sits on the field being filled in, not in a preamble.
    for (const tool of await provider.resolve(["file_write", "file_read", "glob", "exec"])) {
        const field = tool.spec.slug === "exec" ? "command" : "path"
        expect(tool.spec.parameters.properties[field]?.description ?? "").toContain(
            join(dir, "workspace"),
        )
    }
})

test("the shell is told something different, because the confinement does not bind it", () => {
    const roots = resolveRoots("/agents/milo")
    // Telling `exec` that writing outside is refused would be a lie, and the model would find out by
    // succeeding. A prompt claiming a guarantee the runtime does not provide is worse than one
    // claiming none.
    expect(whereYouWork(roots, "write")).toContain("refused")
    expect(whereYouWork(roots, "shell").includes("refused")).toBe(false)
    expect(whereYouWork(roots, "shell")).toContain("Nothing stops a command from leaving it")
    expect(whereYouWork(roots, "read")).toContain("Reading elsewhere is allowed")
})

test("a tilde is expanded before the root check, not resolved into the workspace", async () => {
    const dir = tempDir()
    mkdirSync(join(dir, "workspace"))
    // Unexpanded, `~/sample/x.txt` is not absolute, resolves against the workspace, and creates a
    // directory literally named `~` inside it — silently the wrong place, passing every check.
    await expect(
        tools(dir).write({ path: "~/sample/x.txt", content: "hi" }, toolContext({ dir })),
    ).rejects.toThrow(/outside the directories this agent may change/)
    expect(existsSync(join(dir, "workspace", "~"))).toBe(false)
})

test("confineReads keeps file_read, glob and grep inside the agent's roots, a symlink out included (pilot.14)", async () => {
    const silo = tempDir()
    const mine = join(silo, "agents", "me")
    const theirs = join(silo, "agents", "them")
    mkdirSync(mine, { recursive: true })
    mkdirSync(theirs, { recursive: true })
    writeFileSync(join(mine, "notes.md"), "mine")
    writeFileSync(join(theirs, "MEMORY.md"), "their private notes")
    symlinkSync(join(theirs, "MEMORY.md"), join(mine, "link.md"))
    const refused = async (run: () => unknown) => {
        try {
            await run()
            return undefined
        } catch (error) {
            return (error as { code?: string }).code
        }
    }
    const confined = tools(mine, [], true)
    const context = toolContext({})
    expect(String(await confined.read({ path: "notes.md" }, context))).toContain("mine")
    expect(await refused(() => confined.read({ path: join(theirs, "MEMORY.md") }, context))).toBe(
        "file_read_outside_root",
    )
    expect(await refused(() => confined.read({ path: "link.md" }, context))).toBe(
        "file_read_outside_root",
    )
    expect(await refused(() => confined.glob({ pattern: "*.md", path: theirs }, context))).toBe(
        "file_read_outside_root",
    )
    expect(await refused(() => confined.grep({ pattern: "private", path: theirs }, context))).toBe(
        "file_read_outside_root",
    )
    // Unconfined, as every agent was before: the same read goes through.
    const open = tools(mine)
    expect(String(await open.read({ path: join(theirs, "MEMORY.md") }, context))).toContain(
        "their private notes",
    )
})

// ─── links ───────────────────────────────────────────────────────────────────────────────

/** An agent with a workspace, and a directory beside it that is nobody's root. */
function linked() {
    const base = tempDir()
    const dir = join(base, "agent")
    const ws = join(dir, "workspace")
    const out = join(base, "elsewhere")
    mkdirSync(ws, { recursive: true })
    mkdirSync(out)
    return { base, dir, ws, out }
}

test("a link in the workspace does not carry a write out of it", async () => {
    const { dir, ws, out } = linked()
    writeFileSync(join(out, "old.txt"), "before")
    symlinkSync(out, join(ws, "d"))
    symlinkSync(join(out, "old.txt"), join(ws, "f.txt"))
    // Dangling: writing through it creates the target, and `realpath` cannot see it.
    symlinkSync(join(out, "made.txt"), join(ws, "dangling.txt"))
    // `..` after a link is the parent of where the link leads, so as text this one looks inside.
    mkdirSync(join(out, "deep"))
    symlinkSync(join(out, "deep"), join(ws, "deep"))
    symlinkSync("deep/../dots.txt", join(ws, "dots.txt"))
    const { write, edit } = tools(dir)
    const context = toolContext({ dir })

    for (const path of ["d/new.txt", "d/a/b/new.txt", "f.txt", "dangling.txt", "dots.txt"]) {
        const refused = /leads to .*outside the directories/
        await expect(write({ path, content: "x" }, context)).rejects.toThrow(refused)
        await expect(write({ path, content: "x", append: true }, context)).rejects.toThrow(refused)
    }
    await expect(edit({ path: "f.txt", find: "before", replace: "x" }, context)).rejects.toThrow(
        /outside the directories/,
    )
    expect(readFileSync(join(out, "old.txt"), "utf8")).toBe("before")
    for (const name of ["new.txt", "a", "made.txt", "dots.txt"]) {
        expect(existsSync(join(out, name))).toBe(false)
    }
})

test("a link does not carry a write onto a protected file inside the roots", async () => {
    const { base, dir, ws } = linked()
    const files = { ".env": "KEY=1", "agent.yaml": "name: a", "workspace/SOUL.md": "# me" }
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
    symlinkSync("../.env", join(ws, "e.txt"))
    symlinkSync("../agent.yaml", join(ws, "m.txt"))
    symlinkSync("SOUL.md", join(ws, "s.txt"))
    symlinkSync("../.state/new.json", join(ws, "state.txt"))
    const refusals = async (agentDir: string) => {
        // The whole agent directory is a root here, so only the protected set stands in the way.
        const { write, edit } = tools(agentDir, [agentDir])
        const context = toolContext({ dir: agentDir })
        for (const path of ["e.txt", "m.txt", "s.txt", "state.txt"]) {
            await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                /cannot be written/,
            )
        }
        await expect(edit({ path: "e.txt", find: "1", replace: "2" }, context)).rejects.toThrow(
            /cannot be written/,
        )
    }
    await refusals(dir)

    // The same agent with its directory, and then its workspace too, behind a link: the names are
    // relative to the agent's directory, and the target no longer is.
    symlinkSync(dir, join(base, "alias"))
    await refusals(join(base, "alias"))
    renameSync(ws, join(base, "volume"))
    symlinkSync(join(base, "volume"), ws)
    writeFileSync(join(base, "volume", "t.txt"), "")
    for (const agentDir of [dir, join(base, "alias")]) {
        const { write } = tools(agentDir)
        const context = toolContext({ dir: agentDir })
        for (const path of ["s.txt", "SOUL.md", join(base, "volume", "SOUL.md")]) {
            await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                /this agent's own definition/,
            )
        }
    }
    for (const [name, text] of Object.entries(files)) {
        expect(readFileSync(join(dir, name), "utf8")).toBe(text)
    }
})

test("file_edit and a linked folder are held to the same checks as a linked file", async () => {
    const { dir, ws, out } = linked()
    writeFileSync(join(out, "old.txt"), "before")
    writeFileSync(join(dir, ".env"), "KEY=1")
    symlinkSync(out, join(ws, "d"))
    symlinkSync(dir, join(ws, "up"))
    const context = toolContext({ dir })

    // Out of the root through a folder.
    const { edit } = tools(dir)
    await expect(
        edit({ path: "d/old.txt", find: "before", replace: "x" }, context),
    ).rejects.toThrow(/leads to .*outside the directories/)
    // Onto a protected file through a folder. The whole agent directory is a root, so only the
    // protected list stands in the way. `.env` is refused by name anywhere; `agent.yaml` by name
    // anywhere under the agent's directory; `.state/` only at its top, so only the real path catches
    // that one.
    const open = tools(dir, [dir])
    for (const path of ["up/.env", "up/agent.yaml", "up/.state/new.json"]) {
        await expect(open.write({ path, content: "x" }, context)).rejects.toThrow(
            /cannot be written/,
        )
    }
    await expect(open.edit({ path: "up/.env", find: "1", replace: "2" }, context)).rejects.toThrow(
        /cannot be written/,
    )
    expect(readFileSync(join(out, "old.txt"), "utf8")).toBe("before")
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("KEY=1")
    expect(existsSync(join(dir, "agent.yaml"))).toBe(false)
    expect(existsSync(join(dir, ".state"))).toBe(false)
})

test("a root that is itself behind a link still works, and so does a link that stays inside", async () => {
    const { base, dir, ws } = linked()
    renameSync(ws, join(base, "volume"))
    symlinkSync(join(base, "volume"), ws)
    symlinkSync(base, join(base, "var"))
    mkdirSync(join(base, "volume", "real"))
    symlinkSync("real", join(base, "volume", "inner"))
    for (const agentDir of [dir, join(base, "var", "agent")]) {
        const { write, edit } = tools(agentDir)
        const context = toolContext({ dir: agentDir })
        await write({ path: "new/folders/x.txt", content: "one" }, context)
        await edit({ path: "new/folders/x.txt", find: "one", replace: "two" }, context)
        // Where a shell says it is after a `cd`: the same place under its real name.
        await write({ path: join(realpathSync(ws), "y.txt"), content: "y" }, context)
        await write({ path: "inner/z.txt", content: "z" }, context)
        // Ordinary in a workspace, and runtime state only at the top of the agent's directory.
        await write({ path: ".gitignore", content: "dist" }, context)
    }
    expect(readFileSync(join(base, "volume/new/folders/x.txt"), "utf8")).toBe("two")
    expect(readFileSync(join(base, "volume/real/z.txt"), "utf8")).toBe("z")
})

test("a workspace replaced by a link after boot does not become a root", async () => {
    // A shell under `confine: agent` may change the agent's whole directory, `workspace` included.
    const { base, dir, ws, out } = linked()
    writeFileSync(join(out, "theirs.md"), "their notes")
    const { write, read } = tools(dir, [], true)
    renameSync(ws, join(base, "moved"))
    symlinkSync(out, ws)
    const context = toolContext({ dir })
    await expect(write({ path: "x.txt", content: "x" }, context)).rejects.toThrow(/outside/)
    await expect(read({ path: "theirs.md" }, context)).rejects.toThrow(/outside/)
    expect(existsSync(join(out, "x.txt"))).toBe(false)
})

test("real gives up on links that go in a circle instead of following them forever", () => {
    const dir = tempDir()
    symlinkSync("b", join(dir, "a"))
    symlinkSync("a", join(dir, "b"))
    expect(real(join(dir, "a", "x"))).toBe(join(dir, "a", "x"))
})

test("without confine a circle of links is file_link_unresolved, with its hint, as it always was", async () => {
    const { dir, ws } = linked()
    symlinkSync("b", join(ws, "a"))
    symlinkSync("a", join(ws, "b"))
    const { read, write } = tools(dir)
    const context = toolContext({ dir })
    for (const act of [
        () => read({ path: "a/x" }, context),
        () => write({ path: "a/x", content: "x" }, context),
    ]) {
        await expect(act()).rejects.toMatchObject({
            code: "file_link_unresolved",
            hint: expect.stringContaining("it goes in a circle"),
        })
    }
})

test("grep started at a link to a credential folder quotes nothing out of it", async () => {
    const { base, dir, ws } = linked()
    for (const [folder, file] of [
        [".aws", "credentials"],
        ["credentials", "deepseek.json"],
    ] as const) {
        mkdirSync(join(base, folder))
        writeFileSync(join(base, folder, file), "token sk-live\n")
    }
    mkdirSync(join(base, "plain"))
    writeFileSync(join(base, "plain", "a.txt"), "token fine\n")
    for (const name of [".aws", "credentials", "plain"]) {
        symlinkSync(join(base, name), join(ws, `to-${name}`))
    }
    const grep = (path: string) => tools(dir).grep({ pattern: "token", path }, toolContext({ dir }))
    expect(await grep("to-.aws")).toContain("Nothing under")
    expect(await grep("to-credentials")).toContain("Nothing under")
    // An ordinary folder behind a link is still searched, and named the way the caller wrote it.
    const output = await grep("to-plain")
    expect(output).toContain("a.txt:1: token fine")
    expect(output).toContain(join(ws, "to-plain"))
    // Links met on the way down are skipped, which is why checking the start is enough.
    expect(await grep(".")).toContain("Nothing under")
    // And the other way round: a credential folder that is itself a link to an ordinary one.
    symlinkSync(join(base, "plain"), join(base, ".docker"))
    expect(await grep(join(base, ".docker"))).toContain("Nothing under")
})

/** Every file tool refuses `path` because it cannot tell where it leads. */
async function unresolved(dir: string, path: string) {
    const open = tools(dir)
    const confined = tools(dir, [], true)
    const context = toolContext({ dir })
    for (const run of [
        () => open.write({ path, content: "PWN" }, context),
        () => open.edit({ path, find: "K", replace: "PWN" }, context),
        () => open.read({ path }, context),
        () => open.grep({ path, pattern: "K" }, context),
        () => confined.read({ path }, context),
        () => confined.grep({ path, pattern: "K" }, context),
        () => confined.glob({ path, pattern: "*" }, context),
    ]) {
        await expect(run()).rejects.toThrow(/where it leads cannot be checked/)
    }
}

test("links that add up to more than the system's path limit are refused, not taken as written", async () => {
    // The kernel walks `h/h/h/h/h/h/x` and gets there. Followed, the same path is too long to ask about.
    const { dir, ws, out } = linked()
    writeFileSync(join(dir, ".env"), "K=1")
    writeFileSync(join(out, "note.txt"), "K foreign")
    // 4,096 characters on Linux, 1,024 on macOS, where each step must also be short enough to create.
    const steps = process.platform === "darwin" ? 1 : 4
    const deep = Array.from({ length: steps }, () => "a".repeat(200)).join("/")
    let at = ws
    for (let i = 0; i < 6; i += 1) {
        mkdirSync(join(at, deep), { recursive: true })
        symlinkSync(deep, join(at, "h"))
        at = join(at, "h")
    }
    symlinkSync(out, join(at, "x"))
    symlinkSync(join(dir, ".env"), join(at, "e"))
    expect(readFileSync(join(at, "x", "note.txt"), "utf8")).toBe("K foreign")

    for (const path of ["x/note.txt", "x/new.txt", "e", "x"]) await unresolved(dir, join(at, path))
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("K=1")
    expect(readFileSync(join(out, "note.txt"), "utf8")).toBe("K foreign")
    expect(existsSync(join(out, "new.txt"))).toBe(false)
})

// APFS refuses to create such a name, so there is nothing to test on a Mac.
test.skipIf(process.platform === "darwin")(
    "a link whose target is not valid UTF-8 is refused, not read as another name",
    async () => {
        const { base, dir, ws, out } = linked()
        writeFileSync(join(out, "note.txt"), "K foreign")
        mkdirSync(join(base, ".aws"))
        writeFileSync(join(base, ".aws", "credentials"), "K=1")
        const raw = (text: string, byte: number, rest = "") =>
            Buffer.concat([Buffer.from(text), Buffer.from([byte]), Buffer.from(rest)])
        symlinkSync(out, raw(`${ws}/`, 0xff))
        symlinkSync(raw("", 0xff, "/note.txt"), join(ws, "l.txt"))
        symlinkSync(raw("", 0xff, "/new.txt"), join(ws, "n.txt"))
        symlinkSync(join(base, ".aws"), raw(`${ws}/`, 0xfe))
        symlinkSync(raw("", 0xfe), join(ws, "conf"))
        expect(readFileSync(join(ws, "l.txt"), "utf8")).toBe("K foreign")

        for (const path of ["l.txt", "n.txt", "conf"]) await unresolved(dir, path)
        expect(readFileSync(join(out, "note.txt"), "utf8")).toBe("K foreign")
        expect(existsSync(join(out, "new.txt"))).toBe(false)
    },
)

test("a protected file is refused under every name it has", async () => {
    const { base, dir, ws, out } = linked()
    const context = toolContext({ dir })
    // A write root behind a link, with a file in it the person listed, and a project's own `.env`.
    symlinkSync(out, join(base, "shared"))
    writeFileSync(join(out, "keep.txt"), "keep")
    writeFileSync(join(out, ".env"), "keep")
    symlinkSync("../../shared/keep.txt", join(ws, "k.txt"))
    symlinkSync("../../elsewhere/.env", join(ws, "x.txt"))
    // An identity file that is a link, reached by its name, through another link, and where it is kept.
    writeFileSync(join(ws, "soul-v2.md"), "keep")
    symlinkSync("soul-v2.md", join(ws, "SOUL.md"))
    symlinkSync("SOUL.md", join(ws, "s.txt"))
    const kept = join(base, "shared", "keep.txt")
    // Listed by where the root is configured, by a part of that, and by where the file really is.
    for (const protect of [kept, "shared/keep.txt", join(out, "keep.txt")]) {
        const { write } = tools(dir, [join(base, "shared")], false, [protect])
        for (const path of [kept, join(out, "keep.txt"), "k.txt"]) {
            await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                /cannot be written/,
            )
        }
        for (const path of ["x.txt", "SOUL.md", "s.txt", "soul-v2.md"]) {
            await expect(write({ path, content: "x" }, context)).rejects.toThrow(
                /cannot be written/,
            )
        }
        await write({ path: join(out, "free.txt"), content: "x" }, context)
    }
    // A protected name that leads to an ordinary file, and write roots that lead to a credential folder
    // and to the agent's own directory, where a dot means runtime state.
    writeFileSync(join(ws, "plain.txt"), "keep")
    symlinkSync("plain.txt", join(ws, ".env"))
    mkdirSync(join(base, ".aws"))
    symlinkSync(".aws", join(base, "conf"))
    symlinkSync("agent", join(base, "alias"))
    const { write } = tools(dir, [join(base, "conf"), join(base, "alias")])
    for (const path of [".env", join(base, "conf", "config"), join(base, "alias", ".state/a")]) {
        await expect(write({ path, content: "x" }, context)).rejects.toThrow(/cannot be written/)
    }
    for (const file of [join(out, "keep.txt"), join(out, ".env"), join(ws, "soul-v2.md")]) {
        expect(readFileSync(file, "utf8")).toBe("keep")
    }
})

test("where a workspace really is does not make its files protected", async () => {
    // `protect` names what a person sees, and a dot means runtime state only in the agent's directory.
    for (const place of ["../volume", ".data"]) {
        const { dir, ws } = linked()
        renameSync(ws, join(dir, place))
        symlinkSync(place, ws)
        const { write } = tools(dir, [], false, ["volume"])
        await write({ path: "notes.txt", content: "fine" }, toolContext({ dir }))
        expect(readFileSync(join(ws, "notes.txt"), "utf8")).toBe("fine")
    }
})

test("a write root that cannot be followed does not stop the agent or its other writes", async () => {
    const { base, dir, ws } = linked()
    symlinkSync("loop", join(base, "loop"))
    const { write } = tools(dir, [join(base, "loop")])
    await write({ path: "a.txt", content: "fine" }, toolContext({ dir }))
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("fine")
})

test("a folder that became a link after its parent was listed is left out, and said", async () => {
    const { ws, out } = linked()
    mkdirSync(join(ws, "box"))
    writeFileSync(join(ws, "a.txt"), "")
    writeFileSync(join(out, "theirs.txt"), "")
    const held = agentFiles({ scope: "agent", places: [realpathSync(ws)] })
    const files: AgentFiles = {
        ...plainFiles,
        reach: held.reach,
        readdir: async (path) => {
            const entries = await held.readdir(path)
            if (path === ws) {
                renameSync(join(ws, "box"), join(ws, "kept"))
                symlinkSync(out, join(ws, "box"))
            }
            return entries
        },
    }
    const result = await walk(ws, { limit: 10, files })
    expect(result.files).toEqual(["a.txt"])
    expect(result.refused.map((error) => error.code)).toEqual(["link_leads_outside"])
})

test("a protected name is refused in any case, because a Mac's disk ignores it", () => {
    expect(secretReason("/home/me/.AWS/credentials")).toBeDefined()
    expect(secretReason("/home/me/sandbox/Credentials/openai.JSON")).toBeDefined()
    expect(protectedReason("/home/me/.Ssh/config", { agentDir: "/agents/a" })).toBeDefined()
    expect(protectedReason("/agents/a/workspace/soul.md", { agentDir: "/agents/a" })).toBeDefined()
    expect(protectedReason("/agents/a/Agent.yaml", { agentDir: "/agents/a" })).toBeDefined()
    expect(
        protectedReason("/agents/a/workspace/souls.md", { agentDir: "/agents/a" }),
    ).toBeUndefined()
})

test("a protected name is refused as a Mac's disk folds it, past what toLowerCase folds", () => {
    // `ſ` (long s) and `ﬆ` open `s` and `st` there; NFD `é` opens NFC `é`.
    expect(secretReason("/home/me/.awſ/credentials")).toBeDefined()
    expect(secretReason("/home/me/sandbox/credentialſ/openai.json")).toBeDefined()
    expect(
        protectedReason("/home/me/.ſſh/authorized_keys", { agentDir: "/agents/a" }),
    ).toBeDefined()
    expect(protectedReason("/agents/a/workspace/ſOUL.md", { agentDir: "/agents/a" })).toBeDefined()
    expect(protectedReason("/agents/a/agent.yaml", { agentDir: "/agents/a" })).toBeDefined()
    const extra = { agentDir: "/agents/a", extra: ["secret.txt", "/srv/café/keep"] }
    expect(protectedReason("/work/SECRET.txt", extra)).toBeDefined()
    expect(protectedReason("/srv/café/keep/x", extra)).toBeDefined()
    expect(protectedReason("/work/secrets.txt", extra)).toBeUndefined()
})
