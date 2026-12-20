/**
 * The real provisioner: the walk a browser renders, and the writer both front doors share.
 *
 * ## The property that matters
 *
 * An agent created over HTTP must be **byte-identical** to one created at a terminal. There is one
 * way to promise that — one writer — and these tests are what keep it true: the step list is walked
 * from `nextQuestion` rather than written down, and `provisionAgent` reaches `planFiles` through the
 * same `validateAnswer` → `fillDefaults` → `complete` sequence `init --yes` does.
 *
 * The other half is what the API is *not* allowed to decide. `dir` is refused rather than honoured,
 * because a route that wrote wherever it was pointed is a very short step from one that overwrites
 * something — and the loopback gate is not a reason to hand over the filesystem too.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { BRAND, type HarnessError, loadManifest } from "@dispach/core"
import { loadCatalogue } from "#lib/catalogue-store"
import { dirFor, INIT_DEFAULTS, SECRET_STEPS, STEP_ORDER } from "#lib/init-flow"
import {
    FLAG_FOR,
    provisionAgent,
    provisionRole,
    provisionSteps,
    provisionWindow,
    toProvisionStep,
} from "#lib/provision"
// The console's own module, imported rather than copied, so the drift test below compares the value it sends.
import { CONSOLE_DEFAULTS } from "../../web/src/lib/provision-form.ts"

const dirs: string[] = []
afterEach(() => {
    while (dirs.length > 0) {
        const dir = dirs.pop()
        if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
})

function sandbox(): string {
    const dir = mkdtempSync(join(tmpdir(), "provision-test-"))
    dirs.push(dir)
    return dir
}

function defaults(): { agentDirBase: string } {
    return { agentDirBase: sandbox() }
}

describe("every preset writes an endpoint that works", () => {
    /**
     * Read out of the **generated manifest and `.env`**, never off the answers object.
     *
     * A preset is three strings and the transport has no provider branch, so the only things that
     * can be wrong are the strings — and each of them is threaded through `complete`, `planFiles`
     * and `writeAgentFiles` by a conditional spread, which is not excess-property-checked. This
     * repo has lost a field to that shape six times; the guard that works every time is one at the
     * far end that reads the value back out.
     */
    const cases = [
        { preset: "openai", baseUrl: "https://api.openai.com/v1", key: true },
        { preset: "anthropic", baseUrl: "https://api.anthropic.com/v1", key: true },
        { preset: "deepseek", baseUrl: "https://api.deepseek.com/v1", key: true },
        { preset: "openrouter", baseUrl: "https://openrouter.ai/api/v1", key: true },
        { preset: "groq", baseUrl: "https://api.groq.com/openai/v1", key: true },
        { preset: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1", key: true },
        // The pair that made two rows necessary: local needs no key, hosted does.
        { preset: "ollama", baseUrl: "http://localhost:11434/v1", key: false },
        { preset: "ollama-cloud", baseUrl: "https://ollama.com/v1", key: true },
    ] as const

    for (const { preset, baseUrl, key } of cases) {
        test(preset, () => {
            const result = provisionAgent({
                answers: { user: "Ada", name: `p-${preset}`, preset },
                defaults: defaults(),
            })
            const manifest = readFileSync(join(result.dir, "agent.yaml"), "utf8")
            // Comments stripped before asserting: the generated file *explains* that the runtime appends
            // `/chat/completions`, so a naive search finds that sentence and not a defect.
            const active = manifest
                .split("\n")
                .filter((line) => !line.trimStart().startsWith("#"))
                .join("\n")

            expect(active).toContain(`baseUrl: ${baseUrl}`)
            // A base URL carrying the endpoint path is refused three times over — wizard, loader and the
            // generated comment — so a preset shipping one is a preset nobody could use.
            expect(active).not.toContain("/chat/completions")

            // **The keyless case is the point of the pair.** An absent `apiKeyEnv` is what makes the
            // provider send no `authorization` header; a present one is what gives a hosted endpoint a
            // route to a key at all. With one Ollama row, choosing it and editing the URL to the hosted
            // endpoint left a manifest with no way to supply one.
            expect(active.includes("apiKeyEnv:")).toBe(key)
        })
    }

    test("bedrock writes api, options.region and no URL or key — read back through the loader", () => {
        // The one preset that is not three strings. Read out of the generated file through
        // `loadManifest`, because the transport field and its options are checked at load and a
        // manifest the loader refuses is not an agent anybody can run.
        const result = provisionAgent({
            answers: { user: "Ada", name: "p-bedrock", preset: "bedrock", region: "eu-west-2" },
            defaults: defaults(),
        })
        const manifest = readFileSync(join(result.dir, "agent.yaml"), "utf8")
        const active = manifest
            .split("\n")
            .filter((line) => !line.trimStart().startsWith("#"))
            .join("\n")
        expect(active).toContain("api: bedrock-converse")
        expect(active).toContain("region: eu-west-2")
        expect(active.includes("baseUrl:")).toBe(false)
        expect(active.includes("apiKeyEnv:")).toBe(false)
        const loaded = loadManifest(join(result.dir, "agent.yaml"), { env: {} })
        expect(loaded.manifest.model.main.api).toBe("bedrock-converse")
        expect(loaded.manifest.model.main.options).toEqual({ region: "eu-west-2" })
    })

    test("a region that is not one is refused by name", () => {
        expect(() =>
            provisionAgent({
                answers: { user: "Ada", name: "p-bad-region", preset: "bedrock", region: "europe" },
                defaults: defaults(),
            }),
        ).toThrow(/region/)
    })
})

describe("the server is on by default, and nobody is asked", () => {
    /**
     * "Serve the HTTP API?" defaulted to **No**, which is the defect. `fallback: "1"` is a 1-based
     * menu index and element 0 of `SERVER_CHOICES` is `none`, so `--yes`, `fillDefaults` and
     * `GET /v1/provision` all produced an agent with its API switched off — while the product *is*
     * an always-on server and the TUI and web UI are views onto it.
     *
     * Asserted on the **generated manifest and `.env`**, not on the answers object. That is this
     * repo's standing guard for exactly this shape: a value carried correctly by every layer and
     * dropped on the way out, six times over.
     */
    test("the funnel defaults it, and the manifest and .env both show it", () => {
        const base = defaults()
        const result = provisionAgent({ answers: { user: "Ada", name: "sentry" }, defaults: base })
        const manifest = readFileSync(join(result.dir, "agent.yaml"), "utf8")
        expect(manifest).toContain("enabled: true")
        // And the token it needs, which only the `local` branch mints.
        expect(readFileSync(join(result.dir, ".env"), "utf8")).toMatch(/API_TOKEN=.+/)
    })

    test("`--server none` is still the deliberate opt-out", () => {
        const result = provisionAgent({
            answers: { user: "Ada", name: "quiet", server: "none" },
            defaults: defaults(),
        })
        const manifest = readFileSync(join(result.dir, "agent.yaml"), "utf8")
        // The block is written either way — what changes is the switch, so the field somebody would
        // go looking for is there to be flipped.
        expect(manifest).toContain("server:")
        expect(manifest).toContain("enabled: false")
    })
})

describe("the step list a client renders", () => {
    const steps = provisionSteps(defaults())

    test("it is the wizard's own walk, in asking order", () => {
        const names = steps.map((step) => step.step)
        // Walked from `nextQuestion`, not written down. A hand-kept list here would be the "two
        // lists" shape this repo has paid for repeatedly — right when written, wrong at the next
        // addition, with nothing reporting the gap.
        expect(names[0]).toBe("user")
        expect(names).toContain("name")
        expect(names).toContain("preset")
        // **Not** `server`, since 0.1.2. The question was withdrawn — an always-on server is the
        // product, and "Serve the HTTP API?" defaulted to *No* — so the walk no longer produces the
        // step and a browser form no longer offers a control that should never have existed. The
        // default moved to `complete()`, which is what `the funnel defaults it` below asserts.
        expect(names).not.toContain("server")
        // **The directory questions are absent**, because the route refuses them: offering a
        // field that cannot be submitted is worse than not asking. The terminal still asks them.
        expect(names).not.toContain("dirChoice")
        expect(names).not.toContain("dir")
    })

    test("every secret is flagged, and the flag comes from one place", () => {
        for (const step of steps) {
            expect(step.secret).toBe(SECRET_STEPS.has(step.step))
        }
        // And at least one really is, or the assertion above passes by having nothing to check.
        expect(steps.filter((step) => step.secret).length).toBeGreaterThan(0)
    })

    test("a choice question carries its options", () => {
        const preset = steps.find((step) => step.step === "preset")
        expect(preset?.choices?.length).toBeGreaterThan(2)
        expect(preset?.choices?.map((choice) => choice.value)).toContain("openai")
        // Every choice question is forwarded, not just the first — `preset` was the only select for
        // three phases and "is this the preset step" ended up written into three places.
        for (const name of ["preset", "fallback"]) {
            expect(steps.find((step) => step.step === name)?.choices?.length).toBeGreaterThan(1)
        }
    })

    test("a hint is forwarded separately from its label", () => {
        /**
         * Asserted through the mapper rather than the walk, and that is the point: only the
         * location question carries a hint today and it is filtered out of the served list, so a
         * test over the real walk would pass by having no data to check — the "empty result reads
         * like a pass" shape this repo keeps catching.
         */
        const mapped = toProvisionStep({
            step: "preset",
            prompt: "which endpoint?",
            fallback: "openai",
            options: [{ value: "openai", label: "OpenAI", hint: "needs a key" }],
        })
        expect(mapped.choices).toEqual([{ value: "openai", label: "OpenAI", hint: "needs a key" }])
        // A question with no hint carries none, rather than an empty string a client would render.
        const bare = toProvisionStep({
            step: "preset",
            prompt: "p",
            fallback: "",
            options: [{ value: "a", label: "A" }],
        })
        expect(bare.choices).toEqual([{ value: "a", label: "A" }])
        // And the secret flag comes from `SECRET_STEPS`, not from the question.
        expect(toProvisionStep({ step: "apiKey", prompt: "p", fallback: "" }).secret).toBe(true)
    })

    test("a required question is distinguishable from an optional one", () => {
        // They look identical from a fallback alone — an empty default and "no answer needed" mean
        // opposite things to a non-interactive caller.
        const name = steps.find((step) => step.step === "name")
        expect(name?.fallback).toBe("")
        expect(name?.optional).toBe(false)
        expect(steps.find((step) => step.step === "apiKey")?.optional).toBe(true)
    })
})

describe("the branches a single walk cannot reach", () => {
    const steps = provisionSteps(defaults())
    const named = (name: string) => steps.find((step) => step.step === name)

    test("a conditional step is served, and declares what opens it", () => {
        /**
         * Following the default path alone **omits every branch** — `nextQuestion` skips a question
         * whose opening answer was not given, so `region` is never reached from `preset: openai`. A
         * browser built on that could choose Bedrock and never ask for a region, and would write an
         * agent that cannot load.
         */
        expect(named("region")?.requires).toEqual({ step: "preset", value: "amazon-bedrock" })
        expect(named("profile")?.requires).toEqual({ step: "auth", value: "profile" })
        // The first provider whose endpoint is asked: a local one, whose address is only a guess. A form re-walks
        // when the choice changes, so `custom` and every other local server open it there.
        expect(named("fallbackBaseUrl")?.requires).toEqual({ step: "fallback", value: "ollama" })
        for (const fallback of ["custom", "ollama"]) {
            const rewalked = provisionSteps(defaults(), { fallback })
            expect(
                rewalked.find((step) => step.step === "fallbackBaseUrl")?.requires,
            ).toBeUndefined()
        }
        expect(named("fallbackModel")?.requires).toEqual({ step: "fallback", value: "openai" })
    })

    test("the follow-ups of a withdrawn question are not served (21.34)", () => {
        // Their parents left the walk, so nothing a form can answer opens them; serving one would be
        // a field behind a condition no control can satisfy. Red if `telegram`, `web` or `composio`
        // goes back into `STEP_ORDER`, because the branch walk would reach its follow-ups again.
        const names = steps.map((step) => step.step)
        for (const name of [
            "telegram",
            "whatsapp",
            "web",
            "composio",
            ...FOLLOW_UP_OF_FLAG_ONLY.keys(),
        ]) {
            expect(names).not.toContain(name)
        }
    })

    test("a step on the default path declares no requirement", () => {
        // Or a client would hide the whole form waiting for a condition nothing can satisfy.
        for (const name of ["user", "name", "preset", "model", "apiKey"]) {
            expect(named(name)?.requires).toBeUndefined()
        }
    })

    test("every secret a served question opens is reachable", () => {
        /**
         * The fallback's key is conditional, so the single-path walk never served it — and the one
         * thing that stops a provisioned agent working is an empty credential. The web, Composio and
         * Telegram secrets are no longer served because their parents are not (21.34); a caller that
         * sends them still gets them written, which `the withdrawn answers are still accepted` asserts.
         */
        expect(
            steps
                .filter((step) => step.secret)
                .map((step) => step.step)
                .sort(),
        ).toEqual(["apiKey", "fallbackApiKey"])
    })

    test("asking order survives being discovered out of order", () => {
        // A branch's finds are discovered after the default path has run past them, and "in asking
        // order" is what the wire promises. Restored from `STEP_ORDER`, which is the authority.
        const names = steps.map((step) => step.step)
        // Each found on a branch after the default path had passed it, and each compared against a
        // step that really is later in `STEP_ORDER`, or this asserts nothing.
        expect(names.indexOf("region")).toBeGreaterThan(names.indexOf("preset"))
        expect(names.indexOf("region")).toBeLessThan(names.indexOf("apiKey"))
        expect(names.indexOf("fallbackModel")).toBeGreaterThan(names.indexOf("fallback"))
        expect(names.indexOf("fallbackBaseUrl")).toBeLessThan(names.indexOf("fallbackModel"))
    })

    test("the default a client is given is a value it may send back", () => {
        /**
         * **Found by building the form.** A `Question` for a menu carries `"1"` — a 1-based index
         * that `validateAnswer` accepts from a terminal and that matches no `choices[].value` at
         * all, so a `<select>` built from the served choices had no selectable default.
         *
         * The deeper half: the walk fed that index back to *itself*, `presetById("1")` answered
         * `undefined`, and `model` and `baseUrl` were therefore served with **empty** defaults
         * where the terminal offers a real model id and endpoint.
         */
        for (const step of steps) {
            if (step.choices === undefined) continue
            expect(step.choices.map((choice) => choice.value)).toContain(step.fallback)
        }
        expect(named("model")?.fallback).not.toBe("")
        expect(named("baseUrl")?.fallback).toMatch(/^https:\/\//)
        // The Bedrock branch is served too, attributed to the preset that opens it: a form that
        // could choose bedrock and then never ask for a region would write an agent that cannot load.
        const region = named("region")
        // The catalogue's id, which the old `bedrock` maps onto (21.21).
        expect(region?.requires).toEqual({ step: "preset", value: "amazon-bedrock" })
        expect(region?.fallback).toMatch(/^[a-z]{2}-/)
    })

    test("what the API cannot do is not offered", () => {
        const names = steps.map((step) => step.step)
        // `daemon` was in `FLAG_FOR`, so it validated and landed in `answers` — and only `init.ts`
        // ever reads it, so the route answered 201 and installed nothing.
        expect(names).not.toContain("daemon")
        expect(names).not.toContain("dir")
        expect(names).not.toContain("dirChoice")
        // Not served at all since 21.34. `skills: find` is still refused when sent, which
        // `a choice only a terminal can honour` below asserts.
        expect(names).not.toContain("skills")
    })
})

describe("creating an agent from a partial answer set", () => {
    test("two agents in one sandbox share its host token (QA 0.2.0)", () => {
        // One host serves every sandbox agent with one token. Each got its own random one, so a
        // client for any but the first sent a token the host had never heard of.
        const base = defaults()
        const tokenOf = (dir: string) =>
            /API_TOKEN=(\S+)/.exec(readFileSync(join(dir, ".env"), "utf8"))?.[1]
        const first = provisionAgent({ answers: { user: "Ada", name: "Ann" }, defaults: base })
        const second = provisionAgent({ answers: { user: "Ada", name: "Bob" }, defaults: base })
        expect(tokenOf(first.dir)).toMatch(/^[0-9a-f]{64}$/)
        expect(tokenOf(second.dir)).toBe(tokenOf(first.dir))
        expect(readFileSync(join(base.agentDirBase, ".api-token"), "utf8").trim()).toBe(
            tokenOf(first.dir) ?? "missing",
        )
        expect(statSync(join(base.agentDirBase, ".api-token")).mode & 0o777).toBe(0o600)
    })

    test("defaults fill the rest, and the files land in the sandbox", () => {
        const base = defaults()
        const result = provisionAgent({ answers: { user: "Ada", name: "Milo" }, defaults: base })

        /**
         * **The slug, which is the id the manifest declares.** This line read `toBe("Milo")` — the
         * typed name — three lines above an assertion that the manifest says `id: milo`. The two
         * contradicted each other in one test, and the test passed, because nothing joined them up.
         *
         * What it cost: `POST /v1/agents` answered `{ id: "Milo", adopted: ["milo"] }`, so the
         * browser's `adopted.includes(id)` was false and it reported a running agent as "written,
         * and not running" with no error text — there had been no error. The directory landed at
         * `agents/Milo` while every route keys on `milo`, so `dispach validate milo` was refused
         * with "Known agents: Milo. Did you mean Milo?". 17.4's acceptance run missed all of it by
         * using the name `vela`, which is already a slug.
         */
        expect(result.agentId).toBe("milo")
        expect(result.manifestPath).toBe(join(result.dir, "agent.yaml"))
        /**
         * **Inside the base this call was handed**, which is the assertion that was missing.
         *
         * The first version of `provisionAgent` called `agentsDir()` directly and wrote three
         * agents into the author's real `~/.dispach`. These tests did not fail — the *second* run
         * did, on a collision, which is a day later and in a different file. `lib/sandbox.ts`'s own
         * rule is that sandbox paths come from there and nowhere else so a test can redirect them;
         * a caller that computes one itself has bypassed exactly that.
         */
        expect(result.dir.startsWith(base.agentDirBase)).toBe(true)
        expect(existsSync(result.manifestPath)).toBe(true)
        // The real loader's own check is `validate`'s job; what matters here is that a one-answer
        // request produced a complete agent, exactly as `init --yes --name Milo` does.
        expect(result.files).toContain("agent.yaml")
        expect(result.files).toContain("workspace/SOUL.md")
        expect(readFileSync(result.manifestPath, "utf8")).toContain("id: milo")
    })

    /**
     * **One identity per agent, read out of the generated file rather than from the return value.**
     *
     * The guard this repo has needed six times for this exact shape (`apiKeyEnv`,
     * `ChatMessage.toolCalls`, `TurnInput.skills`, `ToolContext.readArtifact`,
     * `ToolContext.memoryDir`, `init --schedules daily`): a test at the **far end** that reads the
     * value back out, not one at the layer that sets it.
     *
     * A name with a space and a capital is the case that broke — every surface agreed while the
     * name happened to be a slug already, so the divergence was invisible to a whole phase's
     * acceptance run.
     */
    test("a name that is not already a slug still has one identity everywhere", () => {
        const base = defaults()
        const result = provisionAgent({
            answers: { user: "Ada", name: "My Bot" },
            defaults: base,
        })

        // The manifest is the authority: whatever it declares is what `Runtime.adopt` returns and
        // what every route addresses.
        const manifest = readFileSync(result.manifestPath, "utf8")
        expect(manifest).toContain("id: my-bot")
        expect(manifest).toContain("name: My Bot")

        // And all three agree with it. `agentId` is what the HTTP route reports as `id` and
        // compares against `adopted`; the directory is what `resolveAgentRef` looks the agent up by.
        expect(result.agentId).toBe("my-bot")
        expect(result.dir).toBe(join(base.agentDirBase, "my-bot"))
        expect(result.dir.endsWith("My Bot")).toBe(false)
    })

    test("the terminal and the wire derive the same directory from one name", () => {
        // Two front doors, one question. `provisionAgent` recomputed the path from the raw name
        // while the wizard derived it through `dirFor`, so the same answers produced
        // `agents/My Bot` over HTTP and `agents/my-bot` at a terminal. `dirFor` is now the single
        // derivation, which is the rule this module's own header is a monument to.
        const base = defaults()
        const result = provisionAgent({
            answers: { user: "Ada", name: "Milo The Cat" },
            defaults: base,
        })
        // Named and asserted defined before the comparison: `dirFor` answers `undefined` when it
        // cannot resolve a base, and `expect(aString).toBe(undefined)` would fail for the wrong
        // reason — reporting a slug bug where the fixture is what is wrong. It is also what makes
        // this typecheck, which `bun run typecheck` had been red on since this test landed.
        const expected = dirFor("sandbox", "Milo The Cat", base)
        expect(expected).toBeDefined()
        expect(result.dir).toBe(expected as string)
    })

    test("the .env is 0600 and nothing reads it back", () => {
        const result = provisionAgent({
            answers: { user: "Ada", name: "keeper" },
            defaults: defaults(),
        })
        const envPath = join(result.dir, ".env")
        expect(existsSync(envPath)).toBe(true)
        // Under a service manager this file is the *only* path credentials arrive by — a unit
        // carries none on purpose, because its manager echoes the environment in plaintext.
        expect(statSync(envPath).mode & 0o777).toBe(0o600)
        // The result names the file and never its contents. A route that returned a secret it had
        // just written would make the 0600 pointless.
        expect(JSON.stringify(result)).not.toContain("MODEL_API_KEY=")
    })

    test("an existing agent is refused rather than overwritten", () => {
        const base = defaults()
        provisionAgent({ answers: { user: "Ada", name: "twice" }, defaults: base })
        // Replacing a personalised workspace is exactly the loss this refusal exists to prevent,
        // and there is no --force anywhere near it.
        expect(() =>
            provisionAgent({ answers: { user: "Ada", name: "twice" }, defaults: base }),
        ).toThrow(/already exist/)
    })
})

describe("what an API caller may not decide", () => {
    test("the directory is refused, not ignored", () => {
        for (const key of ["dir", "dirChoice"]) {
            let error: unknown
            try {
                provisionAgent({
                    answers: { user: "Ada", name: "elsewhere", [key]: "/tmp/anywhere" },
                    defaults: defaults(),
                })
            } catch (caught) {
                error = caught
            }
            // Refused rather than silently ignored: writing somewhere other than where a request
            // asked is the class of surprise this repo writes decisions about, and honouring it
            // would write wherever it was pointed.
            expect((error as HarnessError).code).toBe("provision_directory_refused")
        }
    })

    test("a step nothing acts on is refused rather than reported as done", () => {
        /**
         * `daemon` validated, landed in `answers`, and was read by **nobody** —
         * `POST /v1/agents {"answers":{"daemon":"service"}}` answered `201` and installed no
         * service. Hard rule 8's shape from inside a route: a caller that asked for a background
         * process was told it had one.
         *
         * It is also the question a running host has already answered. The response's `adopted`
         * field *is* "yes, it is running in the background".
         */
        let error: unknown
        try {
            provisionAgent({
                answers: { user: "Ada", name: "svc", telegram: "connected", daemon: "service" },
                defaults: defaults(),
            })
        } catch (caught) {
            error = caught
        }
        expect((error as HarnessError).code).toBe("provision_daemon_refused")
        expect((error as HarnessError).field).toBe("daemon")
        expect((error as HarnessError).hint).toContain("adopted")
    })

    test("a choice only a terminal can honour is refused, and says which", () => {
        /**
         * `skills: find` mounts a catalogue picker and writes the chosen refs into `skillsPick`.
         * Over the wire it produced `skills/.keep` — indistinguishable from `none` — and reported
         * success, while the choice's own label promises a search of 440+ skills.
         *
         * Refused **before** `validateAnswer`, which accepts it: it is a real answer to a real
         * question, and reporting it as an invalid value would be a lie about why.
         */
        let error: unknown
        try {
            provisionAgent({
                answers: { user: "Ada", name: "finder", skills: "find" },
                defaults: defaults(),
            })
        } catch (caught) {
            error = caught
        }
        expect((error as HarnessError).code).toBe("provision_skills_search_refused")
        expect((error as HarnessError).field).toBe("skills")
        // And the two answers it *can* honour still work, or the refusal above is a regression
        // rather than a fix.
        for (const skills of ["starter", "none"]) {
            expect(
                provisionAgent({
                    answers: { user: "Ada", name: `ok-${skills}`, skills },
                    defaults: defaults(),
                }).agentId,
            ).toBe(`ok-${skills}`)
        }
    })

    test("a step that does not exist is named", () => {
        let error: unknown
        try {
            provisionAgent({
                answers: { user: "Ada", name: "x", favourite: "blue" },
                defaults: defaults(),
            })
        } catch (caught) {
            error = caught
        }
        expect((error as HarnessError).code).toBe("provision_unknown_answer")
        expect((error as HarnessError).field).toBe("favourite")
    })

    test("a bad answer carries the step and the reason", () => {
        let error: unknown
        try {
            provisionAgent({
                answers: { user: "Ada", name: "x", preset: "nonesuch" },
                defaults: defaults(),
            })
        } catch (caught) {
            error = caught
        }
        expect((error as HarnessError).code).toBe("provision_answer_invalid")
        expect((error as HarnessError).message).toContain("nonesuch")
    })

    test("an answer with no default and no value is refused by name", () => {
        let error: unknown
        try {
            // Two questions have no fallback: who you are and what the agent is called. Neither
            // is something to guess, which is the same sentence `init --yes` gives — and the
            // refusal names both at once rather than one per round trip.
            provisionAgent({ answers: {}, defaults: defaults() })
        } catch (caught) {
            error = caught
        }
        expect((error as HarnessError).message).toContain("user")
        expect((error as HarnessError).message).toContain("name")
    })

    test("over the provisioning API the refusal names answer keys, not flags", () => {
        let error: unknown
        try {
            // The issue's own example: a name is supplied, no user answer is. An HTTP caller
            // has no flag to pass, so the hint must name the answer key it can supply and
            // point at the step list, while the code stays the one callers match on.
            provisionAgent({ answers: { name: "milo" }, defaults: defaults() })
        } catch (caught) {
            error = caught
        }
        expect((error as HarnessError).code).toBe("cli_init_missing_answers")
        expect((error as HarnessError).hint).toContain("answers.user")
        expect((error as HarnessError).hint).not.toContain("--user")
        expect((error as HarnessError).hint).toContain("GET /v1/provision")
    })
})

describe("every answer the wizard has is reachable at the terminal", () => {
    /**
     * **A step declared in `InitAnswers` and absent from `STEP_ORDER` is a question nobody is ever
     * asked** — and it is silent in both directions that matter: the flag still works, so a
     * scripted run and every test using one passes, while the interactive wizard skips it and
     * `GET /v1/provision` omits it from the browser's form.
     *
     * That is exactly what happened to `whatsapp`, and it survived a manifest that generated
     * correctly, a validate that said ok, and a container run — because all of them went through
     * `--whatsapp`. What caught it was asking the *served* list, one layer further out. This test
     * is that question, asked structurally: `boundaries.test.ts` already walks every `CommandSpec`
     * flag into `index.ts`, and nothing walked the wizard's own steps.
     *
     * These steps are **deliberately** flag-only, and each is here by name with the reason rather
     * than by a rule that would let another in silently.
     */
    const FLAG_ONLY: ReadonlyMap<string, string> = new Map([
        // Withdrawn after use (9.17): nobody knows they want a schedule at minute two.
        ["schedules", "withdrawn as a question, kept as a flag"],
        // 16.4: tracing is wanted once an agent does real work; the commented entry carries it.
        ["traces", "never a question; --traces or the commented plugins entry"],
        // Withdrawn in 0.1.2: asking whether you want the product is not a question.
        ["server", "the server is on by default; --server none is the opt-out"],
        // A picker cannot run in CI, so the interactive and scripted paths differ by design.
        ["skillsSearch", "the catalogue picker's scripted twin"],
        ["skillsPick", "the catalogue picker's scripted twin"],
        // Derived from the chosen preset — asking twice for something a preset already decided.
        // Its comment in `complete()` is the origin of this whole class of defect.
        ["apiKeyEnv", "derived from the preset, overridable with --api-key-env"],
        // The wizard's `saved` answer derives it; the flag names a labelled one (`openrouter@work`).
        ["credential", "--credential names a saved key; the wizard asks `auth` instead"],
        // Minted, never answered: a token somebody typed is a token in shell history.
        ["serverToken", "generated by complete(), which is why FLAG_FOR says (generated)"],
        // Withdrawn in 21.34: each takes `INIT_DEFAULTS` in complete(), and its flag still answers it.
        ["system", "a shell that asks first by default; --system none|read|write|full"],
        ["approvals", "ask by default; --approvals allow"],
        ["web", "none by default (21.36); --web fetch|search"],
        ["composio", "off by default; --composio connected"],
        ["telegram", "added later by `channels pair <agent> telegram`; --telegram connected"],
        ["whatsapp", "added later by `channels pair <agent> whatsapp`; --whatsapp connected"],
        ["skills", "the starter skill by default; --skills none or a search phrase"],
        ["daemon", "a service by default; --daemon none"],
        ["dirChoice", "the sandbox by default; --dir names anywhere else"],
        ["dir", "derived from dirChoice through dirFor; --dir names it"],
    ])

    test("every InitAnswers key is either asked or knowingly flag-only", () => {
        const asked = new Set<string>(STEP_ORDER)
        const orphans = Object.keys(FLAG_FOR).filter(
            (step) => !asked.has(step) && !FLAG_ONLY.has(step),
        )
        expect(orphans).toEqual([])
    })

    test("and the flag-only list names nothing that is actually asked", () => {
        // The other direction, which is what stops this test rotting into a rubber stamp: a step
        // listed as flag-only *and* asked means the reason written beside it is no longer true.
        const asked = new Set<string>(STEP_ORDER)
        expect([...FLAG_ONLY.keys()].filter((step) => asked.has(step))).toEqual([])
    })

    test("the browser is offered every step the terminal asks, minus the refused ones", () => {
        // `provisionSteps` is walked from `nextQuestion`, so this cannot drift by itself — what it
        // catches is the case above, where a step is missing from the order both of them read.
        const served = new Set(
            provisionSteps({ agentDirBase: "/tmp/provision-order" }).map((s) => s.step),
        )
        const missing = STEP_ORDER.filter(
            (step) =>
                !served.has(step) &&
                !REFUSED_FROM_THE_WIRE.has(step) &&
                !FOLLOW_UP_OF_FLAG_ONLY.has(step),
        )
        expect(missing).toEqual([])
    })

    test("a follow-up of a flag-only step is still asked, or it does not belong in the list", () => {
        // The exemption above is by name, so it rots the same way `FLAG_ONLY` would: a follow-up that
        // leaves `STEP_ORDER` must leave this list too.
        const asked = new Set<string>(STEP_ORDER)
        expect([...FOLLOW_UP_OF_FLAG_ONLY.keys()].filter((step) => !asked.has(step))).toEqual([])
    })

    test("whatsapp in particular: not served, and still accepted", () => {
        /**
         * This is the one that got away once — a step in `InitAnswers` and in no walk. Withdrawn on
         * purpose now (21.34), so the property worth holding is the other half: an answer the
         * browser is no longer offered still writes the channel when a caller sends it.
         */
        const served = provisionSteps({ agentDirBase: "/tmp/provision-wa" }).map((s) => s.step)
        expect(served).not.toContain("whatsapp")
        expect(served).not.toContain("whatsappNumber")
        const result = provisionAgent({
            answers: { user: "Ada", name: "wa", whatsapp: "connected" },
            defaults: defaults(),
        })
        expect(activeLines(readFileSync(result.manifestPath, "utf8"))).toMatch(
            /channels:\n\s+- type: whatsapp/,
        )
    })
})

/**
 * What `REFUSED_STEPS` holds: a provisioned agent's directory, installing a service unit, and a saved credential. None of
 * them is in `STEP_ORDER` since 21.34, so the exemption is moot for the walk; kept so putting one back
 * reads as refused rather than missing.
 */
const REFUSED_FROM_THE_WIRE = new Set(["dir", "dirChoice", "daemon"])

/**
 * Asked only after a flag-only answer opens them (`--telegram connected` asks for the token), so a
 * walk from the defaults never reaches them and the browser is not offered them.
 */
const FOLLOW_UP_OF_FLAG_ONLY: ReadonlyMap<string, string> = new Map([
    ["webBackend", "opened by --web search"],
    ["webKey", "opened by --web search"],
    ["composioKey", "opened by --composio connected"],
    ["telegramAllow", "opened by --telegram connected"],
    ["telegramToken", "opened by --telegram connected"],
    ["whatsappNumber", "opened by --whatsapp connected"],
])

/** A manifest with its comments removed, so a commented example block is not mistaken for a live one. */
function activeLines(manifest: string): string {
    return manifest
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n")
}

describe("what init no longer asks, over the wire (21.34)", () => {
    /**
     * Read back through `loadManifest` from the written file, not off the answers: the value a
     * runtime will act on is the only one that matters, and a spread order is invisible anywhere else.
     */
    function loaded(answers: Record<string, string>) {
        const result = provisionAgent({ answers, defaults: defaults() })
        // Every variable the .env names, filled, so the load checks the manifest and not the key.
        const env = Object.fromEntries(
            readFileSync(join(result.dir, ".env"), "utf8")
                .split("\n")
                .filter((line) => /^[A-Z_]+=/.test(line))
                .map((line) => [line.slice(0, line.indexOf("=")), "x"]),
        )
        return { result, manifest: loadManifest(result.manifestPath, { env }).manifest }
    }
    const POST = { user: "Ada", name: "embedded", preset: "openai", model: "gpt-4.1" }

    test("an embedder that sends no system or web answer gets no shell and no web", () => {
        // An embedder provisions somebody else's agent, so `init`'s new defaults must not reach it.
        const { result, manifest } = loaded(POST)
        expect(manifest.tools?.pinned).not.toContain("exec")
        expect(manifest.tools?.pinned).not.toContain("web_fetch")
        // The rest of `INIT_DEFAULTS` does reach it: the starter skill is written.
        expect(result.files).toContain("skills/starter/SKILL.md")
    })

    test("the console's defaults write a shell that asks first, and no web (21.36)", () => {
        const { manifest } = loaded({ ...CONSOLE_DEFAULTS, ...POST })
        expect(manifest.tools?.pinned).toContain("exec")
        expect(manifest.tools?.pinned).not.toContain("web_fetch")
        // `approvals` is not sent by the console; `ask` comes from `INIT_DEFAULTS` in complete().
        expect(manifest.tools?.policy?.mode).toBe("ask")
    })

    test("the console and init cannot drift", () => {
        expect(CONSOLE_DEFAULTS).toEqual({ system: INIT_DEFAULTS.system, web: INIT_DEFAULTS.web })
    })

    test("the withdrawn answers are still accepted over the wire", () => {
        // `GET /v1/provision` no longer offers them; `POST /v1/agents` must still honour them, or an
        // embedder that sent them yesterday is refused today.
        const result = provisionAgent({
            answers: {
                user: "Ada",
                name: "everything",
                telegram: "connected",
                telegramToken: "1:abc",
                web: "search",
                webKey: "k",
                composio: "connected",
                composioKey: "c",
            },
            defaults: defaults(),
        })
        expect(activeLines(readFileSync(result.manifestPath, "utf8"))).toMatch(
            /channels:\n\s+- type: telegram/,
        )
        const env = readFileSync(join(result.dir, ".env"), "utf8")
        expect(env).toContain("TELEGRAM_BOT_TOKEN=1:abc")
        expect(env).toMatch(/^[A-Z_]+_API_KEY=k$/m)
        expect(env).toContain("COMPOSIO_API_KEY=c")
    })
})

describe("what the server's own machine already knows", () => {
    const answers = { user: "M", name: "Milo", purpose: "x", preset: "deepseek" }

    test("a key left empty that the server's environment sets is named, and only then", () => {
        // Found live: the console said "needed before this works" about an agent that was answering.
        const envKeys = new Set(["DEEPSEEK_API_KEY"])
        const created = (extra: Record<string, string>, env?: ReadonlySet<string>) =>
            provisionAgent({
                answers: { ...answers, ...extra },
                defaults: { ...defaults(), ...(env === undefined ? {} : { envKeys: env }) },
            }).secretsFromEnv
        expect(created({}, envKeys)).toEqual(["apiKey"])
        // A form sends the field it left empty rather than leaving it out.
        expect(created({ apiKey: "" }, envKeys)).toEqual(["apiKey"])
        expect(created({})).toBeUndefined()
        // Typed, so it was not left empty; and a switched-off search has no key to want.
        expect(created({ apiKey: "sk-x" }, envKeys)).toBeUndefined()
        expect(created({ apiKey: "sk-x" }, new Set(["TAVILY_API_KEY"]))).toBeUndefined()
        expect(created({ apiKey: "sk-x", web: "search" }, new Set(["TAVILY_API_KEY"]))).toEqual([
            "webKey",
        ])
    })

    test("a local server is asked what it loaded, and the file says it; a hosted one is not asked", async () => {
        const real = globalThis.fetch
        const urls: string[] = []
        globalThis.fetch = (async (url: unknown) => {
            urls.push(String(url))
            return String(url).endsWith("/props")
                ? Response.json({ default_generation_settings: { n_ctx: 4096 } })
                : new Response("", { status: 404 })
        }) as typeof globalThis.fetch
        try {
            const base = defaults()
            const local = {
                ...answers,
                preset: "ollama",
                baseUrl: "http://gpu:8080/v1",
                model: "nobody-knows-this-model",
            }
            const window = await provisionWindow(local, base)
            const written = provisionAgent({ answers: local, defaults: base, window })
            const { context } = loadManifest(written.manifestPath).manifest
            expect([context.window, context.reserveOutput]).toEqual([4096, 1024])
            expect(written.warnings?.map((warning) => warning.code)).toEqual(["model_window_small"])
            const unknown = provisionAgent({
                answers: { ...local, name: "quiet" },
                defaults: base,
            })
            expect(unknown).not.toHaveProperty("warnings")

            urls.length = 0
            expect(await provisionWindow({ ...answers, model: "m" }, base)).toBeUndefined()
            // Nothing named yet: refusing or defaulting that is `provisionAgent`'s job.
            expect(await provisionWindow({ name: "x" }, base)).toBeUndefined()
            expect(urls).toEqual([])
        } finally {
            globalThis.fetch = real
        }
    })
})

/** The end of the pipe: what `serve` hands the route. Every layer above can be right with one of them unconnected. */
test("a served create knows the server's keys, region and local window", async () => {
    const entry = resolve(import.meta.dirname, "..", "dist", "index.js")
    if (!existsSync(entry)) {
        console.warn(`skipped: ${entry} is missing; run \`bun run build\` first`)
        return
    }
    const home = sandbox()
    const local = { user: "M", name: "Host", purpose: "x", preset: "ollama", model: "weird" }
    const host = provisionAgent({
        answers: local,
        defaults: { agentDirBase: join(home, "agents") },
    })
    const models = Bun.serve({
        port: 0,
        fetch: (request) =>
            new URL(request.url).pathname === "/props"
                ? Response.json({ default_generation_settings: { n_ctx: 4096 } })
                : new Response("", { status: 404 }),
    })
    // An Ollama with room for one model: it lists only the last one asked.
    let loaded: string | undefined
    const ollama = Bun.serve({
        port: 0,
        fetch: async (request) => {
            const { pathname } = new URL(request.url)
            if (pathname === "/api/ps")
                return Response.json({
                    models: loaded === undefined ? [] : [{ name: loaded, context_length: 4096 }],
                })
            if (pathname !== "/v1/chat/completions") return new Response("", { status: 404 })
            loaded = ((await request.json()) as { model: string }).model
            const chunk = {
                choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
            }
            return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
                headers: { "content-type": "text/event-stream" },
            })
        },
    })
    const child = spawn(process.execPath, [entry, "serve", host.manifestPath, "--port", "0"], {
        cwd: home,
        env: {
            ...process.env,
            HOME: home,
            [`${BRAND.envPrefix}HOME`]: home,
            [`${BRAND.envPrefix}NO_BOOTSTRAP`]: "1",
            DEEPSEEK_API_KEY: "never-shown",
            AWS_REGION: "us-west-2",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    try {
        let out = ""
        const claim = await new Promise<{ url: string; token: string }>((done, fail) => {
            const timer = setTimeout(() => fail(new Error(`never served:\n${out}`)), 20_000)
            const read = (chunk: Buffer) => {
                out += chunk.toString()
                const found = /(http:\/\/127\.0\.0\.1:\d+)\/\?claim=(\S+)/.exec(out)
                if (found?.[1] === undefined || found[2] === undefined) return
                clearTimeout(timer)
                done({ url: found[1], token: found[2] })
            }
            child.stdout.on("data", read)
            child.stderr.on("data", read)
        })
        const post = async (path: string, body: unknown, token: string) => {
            const response = await fetch(`${claim.url}${path}`, {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${token}`,
                },
                body: JSON.stringify(body),
            })
            return (await response.json()) as Record<string, unknown>
        }
        const { secret } = await post("/v1/keys", { label: "test" }, claim.token)
        const key = String(secret)

        const deep = { user: "M", name: "Deep", purpose: "x", preset: "deepseek" }
        const created = await post("/v1/agents", { answers: deep }, key)
        expect(created.secretsFromEnv).toEqual(["apiKey"])
        expect(created.adopted).toEqual(["deep"])
        expect(JSON.stringify(created)).not.toContain("never-shown")

        const here = { ...local, name: "Local", baseUrl: `http://127.0.0.1:${models.port}/v1` }
        const written = await post("/v1/agents", { answers: here }, key)
        expect(readFileSync(join(String(written.dir), "agent.yaml"), "utf8")).toMatch(
            /^ {2}window: 4096$/m,
        )
        expect(written.warnings).toMatchObject([{ code: "model_window_small" }])
        expect(created).not.toHaveProperty("warnings")

        // What the console does: check the main model, check the fallback (which unloads it), create. A custom
        // endpoint is never asked by the create, so there the check's answer is the only one.
        const base = `http://127.0.0.1:${ollama.port}/v1`
        for (const preset of ["ollama", "custom"]) {
            const answers = {
                ...local,
                ...{ name: `Two ${preset}`, preset, baseUrl: base, model: `${preset}-main:1b` },
                ...{ fallback: "ollama", fallbackBaseUrl: base, fallbackModel: "spare:1b" },
                ...(preset === "custom" ? { apiKey: "sk-x" } : {}),
            }
            for (const slot of ["main", "fallback"])
                expect(await post("/v1/provision/verify", { answers, slot }, key)).toMatchObject({
                    ok: true,
                })
            expect(loaded).toBe("spare:1b")
            const two = await post("/v1/agents", { answers }, key)
            expect(two.warnings).toMatchObject([
                { message: expect.stringContaining(`Ollama loaded ${preset}-main:1b`) },
            ])
            expect(readFileSync(join(String(two.dir), "agent.yaml"), "utf8")).toMatch(
                /^ {2}window: 4096$/m,
            )
        }

        const walk = async (preset: string) =>
            (await post("/v1/provision/steps", { answers: { preset } }, key)).steps as {
                step: string
                prompt: string
                fallback: string
            }[]
        const region = (await walk("amazon-bedrock")).find((step) => step.step === "region")
        expect(region?.fallback).toBe("us-west-2")
        // A `read` caller gets this walk, so it names no variable this host has set.
        expect(JSON.stringify(await walk("deepseek"))).not.toContain("is set here")
    } finally {
        child.kill()
        await models.stop(true)
        await ollama.stop(true)
    }
}, 40_000)

describe("a form's answers re-walk the questions (42b)", () => {
    /**
     * `GET /v1/provision` is walked from the defaults, so a form that picked DeepSeek was still offered
     * OpenAI's endpoint, key prompt and gpt-5-6-sol — and sent them, because the form pre-fills every
     * answer. The re-walk serves the defaults that follow the answers given.
     */
    async function withCatalogue(): Promise<Parameters<typeof provisionSteps>[0]> {
        const { catalogue } = await loadCatalogue({
            refresh: false,
            cachePath: join(sandbox(), "c.json"),
        })
        return { agentDirBase: sandbox(), catalogue, keysTo: "agent" }
    }
    const fallbackOf = (steps: ReturnType<typeof provisionSteps>, step: string) =>
        steps.find((entry) => entry.step === step)

    test("what follows the provider is that provider's", async () => {
        const steps = provisionSteps(await withCatalogue(), { preset: "deepseek" })
        expect(fallbackOf(steps, "baseUrl")?.fallback).toBe("https://api.deepseek.com")
        expect(fallbackOf(steps, "model")?.fallback).toBe("deepseek-flash")
        expect(fallbackOf(steps, "apiKey")?.prompt).toBe("DeepSeek API key")
        // The answer stays on the step it answers; the step's fallback is still the default.
        expect(fallbackOf(steps, "preset")?.fallback).toBe("openai")
    })

    test("a choice the question asks for and does not offer takes the default", async () => {
        // OpenAI's walk asks how to reach it and offers no AWS profile; taken as given, `auth: profile`
        // put the profile step on OpenAI's path, unconditionally visible.
        const steps = provisionSteps(await withCatalogue(), { preset: "openai", auth: "profile" })
        expect(fallbackOf(steps, "profile")?.requires).toEqual({
            step: "preset",
            value: "amazon-bedrock",
        })
    })

    test("a choice the question does not offer is passed over", async () => {
        // `profile` is a Bedrock way in; left over after switching to DeepSeek it must not open the profile step.
        const steps = provisionSteps(await withCatalogue(), {
            preset: "deepseek",
            auth: "profile",
        })
        // DeepSeek has one way in, so its walk asks no auth question and reaches no profile step:
        // both are served only behind the provider that opens them, and a form for DeepSeek hides them.
        expect(fallbackOf(steps, "auth")?.requires?.step).toBe("preset")
        expect(fallbackOf(steps, "profile")?.requires).toEqual({
            step: "preset",
            value: "amazon-bedrock",
        })
    })

    test("an answer the API refuses is refused here too", async () => {
        const defaults = await withCatalogue()
        expect(() => provisionSteps(defaults, { dir: "/tmp/x" })).toThrow(
            expect.objectContaining({ code: "provision_directory_refused" }),
        )
    })

    test("the key prompt does not promise the machine store over the API", async () => {
        const { keysTo: _, ...machine } = await withCatalogue()
        expect(fallbackOf(provisionSteps(machine, { preset: "deepseek" }), "apiKey")?.prompt).toBe(
            "DeepSeek API key — saved on this machine for every agent",
        )
    })

    test("the fallback's role is its own provider, endpoint and key", async () => {
        const defaults = await withCatalogue()
        const answers = {
            preset: "deepseek",
            apiKey: "sk-main",
            model: "deepseek-v4-flash",
            fallback: "anthropic",
            fallbackApiKey: "sk-fallback",
            fallbackModel: "claude-haiku-4-5",
        }
        const fallback = provisionRole(answers, defaults, "fallback")
        expect(fallback.provider).toBe("anthropic")
        expect(fallback.api).toBe("anthropic-messages")
        expect(fallback.apiKey).toBe("sk-fallback")
        expect(fallback.id).toBe("claude-haiku-4-5")
        expect(provisionRole(answers, defaults, "main").apiKey).toBe("sk-main")
        expect(() =>
            provisionRole({ preset: "deepseek", fallback: "none" }, defaults, "fallback"),
        ).toThrow(expect.objectContaining({ code: "provision_role_unknown" }))
    })

    test("a key sent over the API lands in the agent's .env under the provider's name", async () => {
        const defaults = await withCatalogue()
        const result = provisionAgent({
            answers: {
                user: "M",
                name: "Deep",
                purpose: "x",
                preset: "deepseek",
                apiKey: "sk-deep",
                model: "deepseek-v4-flash",
                fallback: "anthropic",
                fallbackApiKey: "sk-anth",
                fallbackModel: "claude-haiku-4-5",
            },
            defaults,
        })
        const env = readFileSync(join(result.dir, ".env"), "utf8")
        expect(env).toContain("DEEPSEEK_API_KEY=sk-deep")
        expect(env).toContain("ANTHROPIC_API_KEY=sk-anth")
        const manifest = readFileSync(result.manifestPath, "utf8")
        expect(manifest).toContain("baseUrl: https://api.deepseek.com")
        expect(manifest).not.toContain("credential:")
    })
})
