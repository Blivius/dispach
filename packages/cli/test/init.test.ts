/**
 * The init command end to end: write, refuse, validate.
 *
 * The first command-level filesystem test in this package, because this command's entire claim is
 * the files it writes — a unit test of the plan says nothing about whether the generated
 * directory actually loads. Every assertion here goes through the real loader.
 */

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    BRAND,
    checkAuthoring,
    decidePolicy,
    HarnessError,
    loadManifest,
    Runtime,
    resolveWorkspace,
} from "@dispach/core"
import { initCommand } from "#init"
import { inContainer } from "#lib/bootstrap"
import { EXIT_OK } from "#lib/const"
import { BUILT_IN_PLUGINS, TOOL_PROVIDERS } from "#lib/providers"

function scratch(): string {
    return join(mkdtempSync(join(tmpdir(), "init-test-")), "agent")
}

const FLAGS = {
    user: "Moeen",
    name: "Milo",
    purpose: "keeps my week on track",
    preset: "deepseek",
    yes: true,
} as const

// A clean injected env, NOT `process.env`: Bun auto-loads the repo root's .env, whose MODEL_*
// values would override the generated agent's own .env through the real-env-wins layering — the
// documented way a test aimed at one endpoint quietly hits another. The key is stubbed the same
// way init's own validate step stubs it, because the generated .env leaves it empty on purpose.
// The provider names its own variable (21.19): deepseek for the fixture, the generic one for `custom`.
const STUB_ENV = { DEEPSEEK_API_KEY: "(pending)", MODEL_API_KEY: "(pending)" }

describe("initCommand runs the whole funnel", () => {
    // The real guard for a flag-only answer, and the one the `planFiles` tests cannot be. Between a
    // flag and the file sit `fromFlags`, `validateAnswer`, `complete`'s object literal and
    // `planFiles`; the literal is not excess-property-checked, so a field it fails to carry is
    // dropped with no type error. `--schedules` has already been lost that way twice, and now that
    // the wizard step is gone there is no second route for the value to arrive by.

    /**
     * The far-end guard for the derived directory.
     *
     * `dir` stops being asked the moment the location answer is `sandbox`, so its value is produced by
     * `complete()` — and a step that stops being asked without its default moving to the funnel is
     * exactly how `apiKeyEnv` once vanished from generated manifests. Asserted by *where the files
     * landed*, never by reading `complete`'s output: the object literal it returns is not
     * excess-property-checked, so a field it fails to carry is dropped with no type error.
     */
    test("no --dir writes into the sandbox, derived from the location answer", async () => {
        const home = mkdtempSync(join(tmpdir(), "init-home-"))
        const before = process.env[`${BRAND.envPrefix}HOME`]
        process.env[`${BRAND.envPrefix}HOME`] = home
        try {
            expect(await initCommand({ ...FLAGS })).toBe(EXIT_OK)
            const expected = join(home, "agents", "milo", "agent.yaml")
            expect(existsSync(expected)).toBe(true)
            expect(readFileSync(expected, "utf8")).toContain("id: milo")
            // And nothing in the working directory. This is not belt-and-braces: a broken derivation
            // resolves `./milo` against `process.cwd()`, which under `bun test` is the repo — a
            // deliberate revert of the funnel during review littered `milo/` into the checkout, and
            // an untracked directory is the one failure mode a green suite will not mention.
            expect(existsSync(join(process.cwd(), "milo"))).toBe(false)
        } finally {
            if (before === undefined) delete process.env[`${BRAND.envPrefix}HOME`]
            else process.env[`${BRAND.envPrefix}HOME`] = before
        }
    })

    test("--schedules daily reaches the written agent.yaml", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir, schedules: "daily" })).toBe(EXIT_OK)
        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        expect(yaml).toContain("id: morning-brief")
        expect(yaml).toMatch(/\nschedules:/)
    })

    describe("how careful a shell agent is (21.26)", () => {
        const decide = (dir: string) => {
            const { manifest } = loadManifest(join(dir, "agent.yaml"), { env: STUB_ENV })
            return {
                manifest,
                effect: (slug: string, match?: string) =>
                    decidePolicy(manifest.tools.policy, {
                        slug,
                        ...(match === undefined ? {} : { match }),
                    }).effect,
            }
        }

        // No `--system` and no `--approvals`: since 21.34 neither is asked, so this is the default every
        // run gets, and it is `complete()`'s fallback that makes it a shell that asks rather than none.
        test("the default asks before a risky command, and runs reads and safe ones", async () => {
            const dir = scratch()
            expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
            const { manifest, effect } = decide(dir)
            expect(manifest.tools.policy.mode).toBe("ask")
            expect(manifest.tools.untrusted.onMutate).toBe("confirm")
            for (const slug of [...manifest.tools.pinned, ...manifest.tools.local]) {
                if (slug === "exec" || slug === "memory_forget") continue
                expect([slug, effect(slug)]).toEqual([slug, "allow"])
            }
            expect(effect("tools_load")).toBe("allow")
            expect(effect("exec", "ls -la && cat notes.md")).toBe("allow")
            expect(effect("exec", "git push origin main")).toBe("ask")
            expect(effect("exec", "cat notes > ~/.profile")).toBe("ask")
            // An option that runs a program or writes a file is inside the arguments a rule covers.
            expect(effect("exec", "rg --pre=/tmp/x secret .")).toBe("ask")
            expect(effect("exec", "git diff --output=/tmp/o")).toBe("ask")
            expect(effect("memory_forget")).toBe("ask")
            expect(effect("exec", "rm -rf /")).toBe("deny")
        })

        // 21.61: file_write is allowed, so it can write `.git/config` with `core.fsmonitor`, and an
        // allowed `git status` would then run that program unasked. Every git command asks.
        test("git status asks, and the reading commands still run unasked", async () => {
            const dir = scratch()
            expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
            const { effect } = decide(dir)
            expect(effect("file_write", "r/.git/config")).toBe("allow")
            for (const command of ["git status", "git status --short", "ls && git status"]) {
                expect([command, effect("exec", command)]).toEqual([command, "ask"])
            }
            for (const command of ["ls -la", "cat notes.md", "head -5 a", "grep -n x a", "pwd"]) {
                expect([command, effect("exec", command)]).toEqual([command, "allow"])
            }
        })

        test("--approvals allow keeps the old shape, and below full nothing asks", async () => {
            const allowing = scratch()
            expect(
                await initCommand({ ...FLAGS, dir: allowing, system: "full", approvals: "allow" }),
            ).toBe(EXIT_OK)
            expect(decide(allowing).manifest.tools.policy.mode).toBe("allow")
            expect(decide(allowing).manifest.tools.untrusted.onMutate).toBe("refuse")

            const reading = scratch()
            expect(await initCommand({ ...FLAGS, dir: reading, system: "read" })).toBe(EXIT_OK)
            expect(decide(reading).manifest.tools.policy.mode).toBe("allow")
        })
    })

    /**
     * The far-end guard for lean init (decision 21.34). Nine questions stopped being asked, and each answer now
     * comes from `complete()` falling back to `INIT_DEFAULTS`. A default that fails to land there is dropped with
     * no type error and no prompt to notice it, so this reads what was actually written: a shell that asks, no web
     * tool (21.36), Composio named with nothing pinned, no channel, and the starter skill.
     */
    test("no capability flag writes the lean defaults into agent.yaml", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
        const { manifest } = loadManifest(join(dir, "agent.yaml"), { env: STUB_ENV })
        const pinned = manifest.tools.pinned
        expect(pinned).toEqual(expect.arrayContaining(["exec", "file_write"]))
        expect(pinned).not.toContain("web_fetch")
        expect(pinned).not.toContain("web_search")
        expect(pinned.some((slug) => slug.startsWith("composio_"))).toBe(false)
        expect(manifest.tools.policy.mode).toBe("ask")
        expect(manifest.tools.untrusted.onMutate).toBe("confirm")
        expect(Object.keys(manifest.tools.providers ?? {})).toEqual(
            expect.arrayContaining(["system", "web", "composio"]),
        )
        expect(manifest.channels).toEqual([])
        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        expect(yaml).toContain("# channels:")
        expect(yaml).not.toMatch(/\nchannels:/)
        expect(existsSync(join(dir, "skills", "starter", "SKILL.md"))).toBe(true)
    })

    test("no flag writes the block commented, and nothing is scheduled", async () => {
        // The default every interactive run and every `--yes` run takes, now that nobody is asked.
        // A switch that is off wants to exist: the field names are in the file for whoever wants
        // them later, and no schedule was invented.
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        expect(yaml).toContain("# schedules:")
        expect(yaml).not.toMatch(/\nschedules:/)

        const loaded = loadManifest(join(dir, "agent.yaml"), {
            env: STUB_ENV,
        })
        expect(loaded.manifest.schedules).toEqual([])
    })

    test("--traces reaches the written agent.yaml as a live plugin entry the runtime loads", async () => {
        // Same far-end shape as `--schedules`, and further: the entry has to *load*, through the
        // binary's own built-in registry, or a flag that writes a correct-looking block is a flag
        // that produces an agent with a plugin warning at every boot.
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir, traces: "http://localhost:6006" })).toBe(EXIT_OK)
        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        expect(yaml).toMatch(/\nplugins:\n {2}- spec: "@[a-z]+\/trace-otlp"/)
        // A bare origin is written as the URL the plugin will use, not as typed.
        expect(yaml).toContain("endpoint: http://localhost:6006/v1/traces")

        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env: STUB_ENV,
            builtInPlugins: BUILT_IN_PLUGINS,
            fetch: async () => new Response("{}"),
        })
        const agent = runtime.agent("milo")
        await runtime.stop()
        expect(agent.warnings.filter((w) => w.field === "plugins")).toEqual([])
    })

    test("--traces refuses what is not an OTLP/HTTP URL, with the plugin's own sentence", async () => {
        const dir = scratch()
        const refused = await initCommand({ ...FLAGS, dir, traces: "grpc://localhost:4317" }).then(
            () => undefined,
            (error: unknown) => error as HarnessError,
        )
        expect(refused?.code).toBe("cli_init_flag_invalid")
        expect(refused?.message).toContain("is not an OTLP/HTTP traces URL")
        expect(refused?.message).toContain("gRPC (port 4317) is not supported")
        expect(existsSync(join(dir, "agent.yaml"))).toBe(false)
    })

    test("no --traces writes the trace entry commented, and loads no plugin", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        expect(yaml).toMatch(/#\s+- spec: "@[a-z]+\/trace-otlp"/)
        expect(loadManifest(join(dir, "agent.yaml"), { env: STUB_ENV }).manifest.plugins).toEqual(
            [],
        )
    })

    test("the commented entry uncomments into one that loads: deleting `# ` is the whole edit", async () => {
        // The generated manifest's premise is that uncommenting works. The entry was written with a
        // bare `#` and came out one column short of valid YAML, and the test above, matching
        // `#\s+- spec`, could not see it. `headersEnv` stays commented: its variable is not set.
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
        const path = join(dir, "agent.yaml")
        const lines = readFileSync(path, "utf8").split("\n")
        const from = lines.indexOf("# plugins:")
        const to = lines.indexOf("", from)
        for (let i = from; i < to; i++) {
            const line = lines[i] ?? ""
            if (!line.includes("headersEnv")) lines[i] = line.replace(/^# /, "")
        }
        writeFileSync(path, lines.join("\n"))

        const specs = loadManifest(path, { env: STUB_ENV }).manifest.plugins.map((ref) =>
            typeof ref === "string" ? ref : ref.spec,
        )
        expect(specs.some((spec) => spec.endsWith("/trace-otlp"))).toBe(true)
        const runtime = await Runtime.create({
            agents: [path],
            env: STUB_ENV,
            builtInPlugins: BUILT_IN_PLUGINS,
            fetch: async () => new Response("{}"),
        })
        const warnings = runtime.agent("milo").warnings.filter((w) => w.field === "plugins")
        await runtime.stop()
        expect(warnings).toEqual([])
    })
})

describe("initCommand", () => {
    test("writes a starter agent the real loader accepts", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)

        // Independent of the command's own validate: load it again from here.
        const loaded = loadManifest(join(dir, "agent.yaml"), {
            env: STUB_ENV,
        })
        expect(loaded.manifest.id).toBe("milo")
        expect(loaded.manifest.model.main.id).toBe("deepseek-flash")

        const { workspace, warnings } = resolveWorkspace(loaded, {
            delimiters: "markdown",
            intensity: "neutral",
            examplesIn: "system",
            skillsIn: "system",
        })
        // The preset's window now clears the soul gate's 200k, so the FULL document is the identity
        // that loads and nothing is distilled. The gate's other branch is asserted on the ollama
        // preset below, which is the one with a small window — following the model id rather than
        // restating a number, so a preset bump moves the coverage instead of silently removing it.
        expect(warnings.map((warning) => warning.code)).not.toContain("soul_distilled")
        expect(workspace.files.map((file) => file.name)).toEqual([
            "SOUL.md",
            "AGENTS.md",
            "POLICY.md",
            "USER.md",
            "MEMORY.md",
            "REMINDER.md",
        ])
        expect(workspace.static).toContain("I'm Milo.")

        // The nag contract: only the dialogue-example placeholders survive, and the authoring
        // check reports exactly them, on the identity file that shipped.
        const findings = checkAuthoring(
            workspace.files.map((file) => ({
                name: file.name,
                authored: file.authored,
                tier: file.tier,
                field: file.field,
            })),
        )
        const placeholderFindings = findings.filter(
            (finding) => finding.code === "workspace_unfilled_placeholder",
        )
        // The identity that actually shipped, which is the full document now that the preset clears
        // the gate. Following the file rather than naming one is the point: the nag has to fire on
        // whichever soul the model gets, not on whichever one the test was written against.
        expect(placeholderFindings.map((finding) => finding.field)).toEqual(["SOUL.md"])
        expect(placeholderFindings[0]?.message).toContain("{{INPUT_1}}")
    })

    /**
     * The generated `.env` holds every credential the agent has, and it used to be world-readable
     * at the default 0644. That became load-bearing once a background service existed: launchd
     * hands a job almost no environment and the service definition carries no secrets on purpose,
     * so this file is the only path a credential arrives by.
     */
    test("the .env is created 0600 and nothing else is", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)
        expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600)
        // Deliberately narrow — locking down the manifest or the workspace would break the
        // ordinary case of a person editing them.
        expect(statSync(join(dir, "agent.yaml")).mode & 0o077).not.toBe(0)
    })

    test("a big-window frontier model ships the full SOUL.md, identity leading", async () => {
        const dir = scratch()
        await initCommand({
            ...FLAGS,
            preset: "custom",
            // Unsized id → frontier class; the registry resolves this one's window to 393216,
            // so both halves of `requires` hold and the long document is the identity.
            model: "deepseek-v4-pro",
            baseUrl: "https://api.deepseek.com/v1",
            dir,
        })
        const loaded = loadManifest(join(dir, "agent.yaml"), {
            env: { ...STUB_ENV, MODEL_ID: "deepseek-v4-pro" },
        })
        const { workspace, warnings } = resolveWorkspace(loaded, {
            delimiters: "markdown",
            intensity: "neutral",
            examplesIn: "system",
            skillsIn: "system",
        })
        expect(workspace.files[0]?.name).toBe("SOUL.md")
        expect(warnings.map((warning) => warning.code).includes("soul_distilled")).toBe(false)
    })

    test("refuses to touch existing files, naming them", async () => {
        const dir = scratch()
        await initCommand({ ...FLAGS, dir })
        let error: HarnessError | undefined
        try {
            await initCommand({ ...FLAGS, dir })
        } catch (thrown) {
            if (thrown instanceof HarnessError) error = thrown
        }
        expect(error?.code).toBe("cli_init_target_exists")
        expect(error?.message).toContain("agent.yaml")
    })

    test("ollama generates a keyless manifest that loads without any stub", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, preset: "ollama", dir })).toBe(EXIT_OK)

        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        // No ACTIVE key line; the commented provider examples legitimately mention the field.
        expect(yaml.includes("\n    apiKeyEnv:")).toBe(false)

        const loaded = loadManifest(join(dir, "agent.yaml"), {
            env: {},
        })
        expect(loaded.manifest.model.main.baseUrl).toBe("http://localhost:11434/v1")
        expect(readFileSync(join(dir, ".env"), "utf8")).not.toMatch(/_API_KEY=/)

        // The soul gate's other branch, asserted on the preset that actually has a small window.
        // It used to live on the deepseek test, which stopped exercising it the moment that preset
        // moved to a frontier-class model — a passing test that had quietly stopped testing anything.
        const { workspace, warnings } = resolveWorkspace(loaded, {
            delimiters: "markdown",
            intensity: "neutral",
            examplesIn: "system",
            skillsIn: "system",
        })
        expect(warnings.map((warning) => warning.code)).toContain("soul_distilled")
        expect(workspace.files[0]?.name).toBe("SOUL.compact.md")
    })

    test("non-interactive without names refuses and lists the flags", async () => {
        const dir = scratch()
        let error: HarnessError | undefined
        try {
            await initCommand({ yes: true, dir })
        } catch (thrown) {
            if (thrown instanceof HarnessError) error = thrown
        }
        expect(error?.code).toBe("cli_init_missing_answers")
        expect(error?.hint).toContain("--user")
        expect(error?.hint).toContain("--name")
        expect(existsSync(join(dir, "agent.yaml"))).toBe(false)
    })

    test("custom preset without an endpoint refuses with the endpoint flags", async () => {
        const dir = scratch()
        let error: HarnessError | undefined
        try {
            await initCommand({ ...FLAGS, preset: "custom", dir })
        } catch (thrown) {
            if (thrown instanceof HarnessError) error = thrown
        }
        expect(error?.code).toBe("cli_init_missing_answers")
        expect(error?.hint).toContain("--model")
        expect(error?.hint).toContain("--base-url")
    })

    test("a bad flag value fails by name with the question's own reason", async () => {
        let error: HarnessError | undefined
        try {
            await initCommand({ ...FLAGS, baseUrl: "https://x.example/v1/chat/completions" })
        } catch (thrown) {
            if (thrown instanceof HarnessError) error = thrown
        }
        expect(error?.code).toBe("cli_init_flag_invalid")
        expect(error?.message).toContain("--base-url")
    })

    test("--yes without a dir lands in the home sandbox, and next steps say run <name>", async () => {
        const home = mkdtempSync(join(tmpdir(), "init-sandbox-"))
        const homeVar = `${BRAND.envPrefix}HOME`
        const previous = process.env[homeVar]
        process.env[homeVar] = home
        // The next steps are the one place somebody learns what nobody was asked (21.34): that the agent has a
        // shell that asks first, and that a channel is added by `channels pair`.
        let out = ""
        const write = process.stdout.write.bind(process.stdout)
        process.stdout.write = ((chunk: string) => {
            out += chunk
            return true
        }) as typeof process.stdout.write
        try {
            expect(await initCommand({ ...FLAGS })).toBe(EXIT_OK)
            const manifest = join(home, "agents", "milo", "agent.yaml")
            expect(existsSync(manifest)).toBe(true)
            const loaded = loadManifest(manifest, { env: STUB_ENV })
            expect(loaded.manifest.id).toBe("milo")
        } finally {
            process.stdout.write = write
            if (previous === undefined) delete process.env[homeVar]
            else process.env[homeVar] = previous
        }
        expect(out).toContain(`${BRAND.slug} run milo`)
        expect(out).toContain("asks you before anything risky")
        expect(out).toContain(`${BRAND.slug} channels pair milo telegram`)
        // The service is the default too; a container's supervisor already does its job, so it is not offered there.
        if (!inContainer()) expect(out).toContain(`${BRAND.slug} daemon install`)
    })

    test("--yes says which key variable it found in the environment, and only when it found one", async () => {
        const names = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"]
        const before = names.map((name) => [name, process.env[name]] as const)
        const write = process.stdout.write.bind(process.stdout)
        const printed = async () => {
            let out = ""
            process.stdout.write = ((chunk: string) => {
                out += chunk
                return true
            }) as typeof process.stdout.write
            try {
                const dir = scratch()
                const google = { ...FLAGS, dir, provider: "google", model: "gemini-2.5-pro" }
                expect(await initCommand(google)).toBe(EXIT_OK)
            } finally {
                process.stdout.write = write
            }
            return out
        }
        try {
            for (const name of names) delete process.env[name]
            expect(await printed()).not.toContain("using the key in")
            process.env.GEMINI_API_KEY = "sk-in-the-environment"
            const out = await printed()
            expect(out).toContain("using the key in GEMINI_API_KEY, set in your environment\n")
            expect(out).not.toContain("sk-in-the-environment")
        } finally {
            for (const [name, value] of before)
                if (value === undefined) delete process.env[name]
                else process.env[name] = value
        }
    })

    test("the commented blocks are real config: uncommenting phases now loads", async () => {
        // This test asserted the opposite until Phase 7B — that uncommenting the block was *refused*
        // naming Phase 7 — and it is kept rather than deleted because the property it guards did not
        // change: the generated comments are real configuration, and the only way to know that is to
        // uncomment them and load. What changed is which answer is correct.
        const dir = scratch()
        await initCommand({ ...FLAGS, dir })
        const path = join(dir, "agent.yaml")
        const yaml = readFileSync(path, "utf8")
            .replace("# phases:", "phases:")
            .replace(
                '#   triage: { entry: true, allow: ["now"] }',
                '  triage: { entry: true, allow: ["now"] }',
            )
            .replace('#   act:    { allow: ["*"] }', '  act:    { allow: ["*"] }')
        const { writeFileSync } = await import("node:fs")
        writeFileSync(path, yaml, "utf8")

        const loaded = loadManifest(path, { env: STUB_ENV })
        expect(Object.keys(loaded.manifest.phases ?? {})).toEqual(["triage", "act"])
        expect(loaded.manifest.phases?.triage?.entry).toBe(true)
    })

    test("--composio connected writes a manifest the real loader accepts", async () => {
        // The whole risk of adding a provider to the generated map: the block can look right and
        // still be a document the schema refuses, or one it accepts and the runtime does not. This
        // loads it through the same path `run` uses, with composio in knownProviders.
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir, composio: "connected" })).toBe(EXIT_OK)

        const loaded = loadManifest(join(dir, "agent.yaml"), {
            env: { ...STUB_ENV, COMPOSIO_API_KEY: "(pending)" },
        })
        const providers = loaded.manifest.tools?.providers ?? {}
        expect(Object.keys(providers)).toContain("composio")
        expect(providers.composio).toEqual({ apiKeyEnv: "COMPOSIO_API_KEY", userId: "default" })

        // Nothing pinned from Composio, and this is the property that matters: a slug pinned here
        // would resolve from an empty cache during boot and fail the load. A generated agent that
        // cannot start is worse than one with no apps wired up yet.
        const pinned = loaded.manifest.tools?.pinned ?? []
        expect(pinned.some((slug) => slug.toUpperCase() === slug && slug.includes("_"))).toBe(false)
    })

    test("a Composio agent boots cold, with the setup tools already usable", async () => {
        // The property the whole feature rests on. The meta tools are static specs — no cache read
        // and no request builds them — so a freshly generated agent can search and connect an app
        // before anyone has warmed anything. If these ever came from the cache instead, a new agent
        // would boot with no route to Composio and no way to get one, which is the dead end this
        // replaced: `tools --warm` refreshes the slugs already pinned, so a slug had to be known
        // before it could be warmed and warmed before it could be pinned.
        const dir = scratch()
        await initCommand({ ...FLAGS, dir, composio: "connected" })

        const runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            toolProviders: TOOL_PROVIDERS,
            env: { ...STUB_ENV, COMPOSIO_API_KEY: "(pending)" },
            store: ":memory:",
        })
        try {
            const slugs =
                runtime
                    .list()[0]
                    ?.tools.specs()
                    .map((spec) => spec.slug) ?? []
            // Resolved from a cold cache, by a provider holding no schemas at all.
            expect(slugs).toContain("composio_search")
            expect(slugs).toContain("composio_connect")
            // The system provider answered for both config tools, which is the half a cold
            // Composio could not know when it used to refuse the whole boot over them.
            expect(slugs).toContain("now")
            expect(slugs).toContain("config_read")
            expect(slugs).toContain("config_set")
            // config_set is what writes a discovered slug into pinned, so the loop only closes if
            // it is authorised after a search has tainted the turn.
            expect(slugs).toContain("config_set")
        } finally {
            await runtime.stop()
        }
    })
})

describe("the API key", () => {
    test("the manifest names the variable and the .env holds the value", async () => {
        // The bug this pins: init asked for the *variable name* while asking for every other
        // setting's value outright, then wrote `MODEL_API_KEY=` blank — so a fresh agent only ran
        // where some other .env happened to be in scope. Hard rule 10 is about the manifest, and it
        // still holds: names in agent.yaml, values in the gitignored file beside it.
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, dir })).toBe(EXIT_OK)

        const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
        // Named after the provider (21.19), so a fallback from another provider can have a variable of its own.
        expect(yaml).toContain("apiKeyEnv: DEEPSEEK_API_KEY")

        const env = readFileSync(join(dir, ".env"), "utf8")
        expect(env).toContain("DEEPSEEK_API_KEY=")
    })

    test("the variable is defaulted from the preset, not left to a question nobody answers", async () => {
        // Regression: `apiKeyEnv` stopped being asked when the wizard began asking for the key
        // itself, and nothing defaulted it — so the manifest omitted the field entirely and the
        // generated agent had no key configuration at all. Caught live; pinned here.
        const dir = scratch()
        await initCommand({ ...FLAGS, dir })
        expect(readFileSync(join(dir, "agent.yaml"), "utf8")).toContain("\n    apiKeyEnv:")
    })

    test("a keyless preset still omits the field and the .env line", async () => {
        const dir = scratch()
        expect(await initCommand({ ...FLAGS, preset: "ollama", dir })).toBe(EXIT_OK)

        expect(readFileSync(join(dir, "agent.yaml"), "utf8").includes("\n    apiKeyEnv:")).toBe(
            false,
        )
        expect(readFileSync(join(dir, ".env"), "utf8")).not.toMatch(/_API_KEY=/)
    })
})

/**
 * The provider flags (21.19–21.21), read back out of the written files: between a flag and the file sit
 * `fromFlags`, `complete()`'s object literal and `manifestFor`, and a literal drops a field with no type error.
 * The sandbox points at a temp directory, so nothing saved on this machine changes what the run sees.
 */
describe("init's provider flags", () => {
    async function inSandbox(run: (home: string) => Promise<void>): Promise<void> {
        const home = mkdtempSync(join(tmpdir(), "init-provider-"))
        const before = process.env[`${BRAND.envPrefix}HOME`]
        process.env[`${BRAND.envPrefix}HOME`] = home
        try {
            await run(home)
        } finally {
            if (before === undefined) delete process.env[`${BRAND.envPrefix}HOME`]
            else process.env[`${BRAND.envPrefix}HOME`] = before
        }
    }

    test("--provider anthropic writes the Messages API and the provider's own key name", async () => {
        await inSandbox(async () => {
            const dir = scratch()
            const { preset: _preset, ...flags } = FLAGS
            expect(await initCommand({ ...flags, dir, provider: "anthropic" })).toBe(EXIT_OK)
            const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
            expect(yaml).toContain("api: anthropic-messages")
            expect(yaml).toContain("apiKeyEnv: ANTHROPIC_API_KEY")
            expect(readFileSync(join(dir, ".env"), "utf8")).toContain("ANTHROPIC_API_KEY=")
        })
    })

    test("--fallback-provider and --fallback-model write a live fallback the manifest loads", async () => {
        await inSandbox(async () => {
            const dir = scratch()
            const { preset: _preset, ...flags } = FLAGS
            expect(
                await initCommand({
                    ...flags,
                    dir,
                    provider: "openai",
                    fallbackProvider: "deepseek",
                    fallbackModel: "deepseek-v4-flash",
                }),
            ).toBe(EXIT_OK)
            const loaded = loadManifest(join(dir, "agent.yaml"), {
                env: { OPENAI_API_KEY: "(pending)", DEEPSEEK_API_KEY: "(pending)" },
            })
            const fallback = loaded.manifest.model.main.fallbacks?.[0]
            expect(fallback?.id).toBe("deepseek-v4-flash")
            expect(fallback?.apiKeyEnv).toBe("DEEPSEEK_API_KEY")
            const env = readFileSync(join(dir, ".env"), "utf8")
            expect(env).toContain("OPENAI_API_KEY=")
            expect(env).toContain("DEEPSEEK_API_KEY=")
        })
    })

    test("--credential names a saved key in the manifest, and no variable", async () => {
        await inSandbox(async (home) => {
            const { saveKey } = await import("#lib/saved-keys")
            await saveKey(
                "openrouter",
                { key: "sk-or-0000000001", keyEnv: "OPENROUTER_API_KEY" },
                { [`${BRAND.envPrefix}HOME`]: home },
            )
            const dir = scratch()
            const { preset: _preset, ...flags } = FLAGS
            expect(
                await initCommand({
                    ...flags,
                    dir,
                    provider: "openrouter",
                    credential: "openrouter",
                    model: "openai/gpt-5-mini",
                }),
            ).toBe(EXIT_OK)
            const yaml = readFileSync(join(dir, "agent.yaml"), "utf8")
            expect(yaml).toContain("credential: openrouter")
            expect(yaml).not.toContain("apiKeyEnv: OPENROUTER_API_KEY")
        })
    })

    test("a sign-in or a saved key that this machine does not have is refused by name", async () => {
        await inSandbox(async () => {
            const { preset: _preset, ...flags } = FLAGS
            await expect(
                initCommand({ ...flags, dir: scratch(), provider: "openai", auth: "signin" }),
            ).rejects.toMatchObject({ code: "cli_init_not_signed_in" })
            await expect(
                initCommand({
                    ...flags,
                    dir: scratch(),
                    provider: "deepseek",
                    credential: "deepseek@nope",
                }),
            ).rejects.toMatchObject({ code: "cli_init_not_signed_in" })
        })
    })
})

describe("a plan main model with a key fallback", () => {
    /**
     * The acceptance shape for 42 (a plan-only agent answering through its fallback): written by the same
     * `planFiles` both the wizard and the flags reach, and loaded, so a block that reads right and does not parse
     * (the fallback item was once two spaces short) fails here rather than at somebody's first turn.
     */
    test("loads, with the plan's transport on main and the whole key role as its fallback", async () => {
        const { planFiles } = await import("#lib/init-flow")
        const dir = scratch()
        const files = planFiles({
            user: "Moeen",
            name: "Milo",
            purpose: "x",
            preset: "openai",
            auth: "signin",
            model: "gpt-5-mini",
            baseUrl: "",
            fallback: "deepseek",
            fallbackModel: "deepseek-v4-flash",
            system: "none",
            approvals: "ask",
            web: "none",
            composio: "none",
            telegram: "none",
            whatsapp: "none",
            schedules: "none",
            traces: "",
            server: "none",
            skills: "starter",
            daemon: "none",
            dirChoice: "custom",
            dir,
            roles: {
                main: { provider: "openai", id: "gpt-5-mini", api: "openai-responses", plan: true },
                fallback: {
                    provider: "deepseek",
                    id: "deepseek-v4-flash",
                    baseUrl: "https://api.deepseek.com",
                    apiKeyEnv: "DEEPSEEK_API_KEY",
                },
            },
        })
        const { mkdirSync } = await import("node:fs")
        const { dirname } = await import("node:path")
        for (const file of files) {
            mkdirSync(dirname(join(dir, file.relPath)), { recursive: true })
            writeFileSync(join(dir, file.relPath), file.contents)
        }
        const main = loadManifest(join(dir, "agent.yaml"), {
            env: { DEEPSEEK_API_KEY: "(pending)" },
        }).manifest.model.main
        expect(main.api).toBe("openai-responses")
        expect(main.options).toEqual({ auth: "openai" })
        expect(main.apiKeyEnv).toBeUndefined()
        expect(main.fallbacks?.[0]).toMatchObject({
            id: "deepseek-v4-flash",
            baseUrl: "https://api.deepseek.com",
            apiKeyEnv: "DEEPSEEK_API_KEY",
        })
    })
})
