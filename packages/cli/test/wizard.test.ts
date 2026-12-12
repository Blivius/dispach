/**
 * The wizard reducer: forward flow, esc-back over the answer log, and the honest step count.
 *
 * Driven exactly the way `WizardApp` drives it, so a passing test here is the wizard working —
 * the component adds only pixels.
 */

import { describe, expect, test } from "bun:test"
import { providersOf } from "#lib/init-flow"
import {
    currentQuestion,
    isSelectStep,
    partialOf,
    reduceWizard,
    startWizard,
    stepCounts,
    summaryRows,
    type WizardState,
} from "#lib/wizard"

/**
 * `agentDirBase` is required, so every wizard test has to state it. That is the guard working: the
 * field used to be optional and its absence silently produced a cwd-relative `./<slug>` default,
 * which is how agents ended up in whatever checkout the command was run from.
 */
const DEFAULTS = { agentDirBase: "/home/x/.brand/agents" }

function type(state: WizardState, text: string): WizardState {
    return [...text].reduce(
        (current, char) =>
            reduceWizard(current, { kind: "edit", intent: { kind: "insert", text: char } }),
        state,
    )
}

function commit(state: WizardState): WizardState {
    return reduceWizard(state, { kind: "commit" })
}

function answer(state: WizardState, text: string): WizardState {
    return commit(type(state, text))
}

/**
 * Take the default for every remaining question until the wizard leaves `asking`.
 *
 * **Derived rather than counted, and that is the point.** These walks used to be a run of
 * `commit(state)` calls with a comment naming the step each answered — a positional fixture over a
 * list that grows. Withdrawing `server` in 0.1.2 left those comments naming the wrong steps while
 * the count still happened to land, and adding `whatsapp` broke five tests at once with a failure
 * that says only "expected confirm, received asking".
 *
 * The bound keeps this a test rather than a hang: `nextQuestion` is a pure walk over a fixed order,
 * so a bug there would loop, and a test that loops is worse than one that fails.
 */
function commitRest(state: WizardState): WizardState {
    let current = state
    for (let guard = 0; guard < 40 && current.phase === "asking"; guard += 1) {
        current = commit(current)
    }
    expect(current.phase).not.toBe("asking")
    return current
}

describe("the happy path", () => {
    test("answers every step, reaches confirm, and yields the collected answers", () => {
        let state = startWizard({}, DEFAULTS)
        state = answer(state, "Moeen") // user
        state = answer(state, "Milo") // name
        state = commit(state) // purpose: empty commit takes the fallback
        // preset: select step; move to deepseek (index 2) and choose
        expect(isSelectStep(state)).toBe(true)
        state = reduceWizard(state, {
            kind: "list",
            intent: { kind: "move", move: { kind: "jump", index: 2 } },
        })
        state = commit(state)
        state = commit(state) // baseUrl: preset default
        state = commit(state) // apiKey: empty is a real answer — supply it later
        state = commit(state) // model: preset default
        // fallback, the last question; everything after it was withdrawn in 21.34.
        state = commitRest(state)
        expect(state.phase).toBe("confirm")

        const partial = partialOf(state)
        expect(partial.user).toBe("Moeen")
        expect(partial.preset).toBe("deepseek")
        expect(partial.model).toBe("deepseek-v4-flash")
        // Nobody chose a directory, so the confirm screen has to derive the one `complete()` will write:
        // an empty row here is the last thing read before the files land.
        expect(partial.dirChoice).toBe(undefined)
        expect(summaryRows(state).find((row) => row.label === "directory")?.value).toBe(
            "/home/x/.brand/agents/milo",
        )

        // Confirm: index 0 is yes.
        state = commit(state)
        expect(state.phase).toBe("done")
    })

    test("a keyless preset skips the key question and the step total shrinks", () => {
        let state = startWizard({ user: "M", name: "Pip", purpose: "x" }, DEFAULTS)
        const totalBefore = stepCounts(state).total
        // The index is **derived**, because a literal `3` meant `ollama` until four presets were
        // inserted above it in 0.1.2 and then meant `openrouter` — which has a key, so the question
        // was not skipped and this test failed for a reason that had nothing to do with it.
        const ollamaAt = providersOf(DEFAULTS).findIndex((provider) => provider.id === "ollama")
        expect(ollamaAt).toBeGreaterThan(-1)
        state = reduceWizard(state, {
            kind: "list",
            intent: { kind: "move", move: { kind: "jump", index: ollamaAt } },
        })
        state = commit(state)
        // The default provider, openai, asks how to reach it and for a key; a local server asks neither.
        expect(stepCounts(state).total).toBe(totalBefore - 2)
        state = commit(state) // baseUrl default
        state = commit(state) // model default
        // Everything after the endpoint takes its default. apiKeyEnv is skipped by the keyless
        // preset, which is what this test is about.
        state = commitRest(state)
        expect(state.phase).toBe("confirm")
        expect(partialOf(state).apiKeyEnv).toBe(undefined)
    })
})

describe("validation", () => {
    test("an invalid answer sets the error and stays on the question", () => {
        let state = startWizard(
            { user: "M", name: "Pip", purpose: "x", preset: "custom" },
            DEFAULTS,
        )
        state = answer(state, "https://x.example/v1/chat/completions") // baseUrl — the classic mistake
        expect(state.error).toContain("version segment")
        expect(currentQuestion(state)?.step).toBe("baseUrl")
        // Editing clears the error.
        state = reduceWizard(state, { kind: "edit", intent: { kind: "killToStart" } })
        expect(state.error).toBe(undefined)
    })
})

describe("back navigation", () => {
    test("esc pops the last wizard answer; flag-given answers are never poppable", () => {
        let state = startWizard({ user: "Moeen" }, DEFAULTS)
        state = answer(state, "Milo") // name (wizard-asked)
        expect(currentQuestion(state)?.step).toBe("purpose")
        state = reduceWizard(state, { kind: "back" })
        expect(currentQuestion(state)?.step).toBe("name")
        // Backing again does nothing: `user` came from a flag and stays answered.
        state = reduceWizard(state, { kind: "back" })
        expect(currentQuestion(state)?.step).toBe("name")
        expect(partialOf(state).user).toBe("Moeen")
    })

    test("re-answering the provider re-derives the downstream defaults", () => {
        let state = startWizard({ user: "M", name: "Pip", purpose: "x" }, DEFAULTS)
        state = commit(state) // provider: index 0 = openai
        expect(currentQuestion(state)?.step).toBe("auth")
        state = reduceWizard(state, { kind: "back" }) // back onto the provider
        const deepseekAt = providersOf(DEFAULTS).findIndex((provider) => provider.id === "deepseek")
        state = reduceWizard(state, {
            kind: "list",
            intent: { kind: "move", move: { kind: "jump", index: deepseekAt } },
        })
        state = commit(state) // deepseek now
        expect(currentQuestion(state)?.fallback).toBe("https://api.deepseek.com/v1")
        state = commit(state) // its endpoint
        state = answer(state, "") // no key yet
        expect(currentQuestion(state)?.fallback).toBe("deepseek-v4-flash")
    })

    test("declining the confirm screen reopens the last question", () => {
        let state = startWizard(
            { user: "M", name: "Pip", purpose: "x", preset: "ollama" },
            DEFAULTS,
        )
        state = commitRest(state)
        expect(state.phase).toBe("confirm")
        state = reduceWizard(state, {
            kind: "list",
            intent: { kind: "move", move: { kind: "down" } },
        })
        state = commit(state) // "no, go back"
        expect(state.phase).toBe("asking")
        // The last question an ollama run is asked since 21.34.
        expect(currentQuestion(state)?.step).toBe("fallback")
    })
})

describe("abort", () => {
    test("abort works from any phase and is terminal", () => {
        let state = startWizard({}, DEFAULTS)
        state = reduceWizard(state, { kind: "abort" })
        expect(state.phase).toBe("aborted")
        expect(reduceWizard(state, { kind: "commit" }).phase).toBe("aborted")
    })
})

describe("flags answering everything", () => {
    const ALL_FLAGS = {
        user: "Moeen",
        name: "Milo",
        purpose: "x",
        preset: "deepseek",
        model: "deepseek-v4-pro",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeyEnv: "MODEL_API_KEY",
        fallback: "none",
        system: "none",
        web: "none",
        composio: "none",
        telegram: "none",
        server: "none",
        // No longer questions (21.34), still flags: a fixture called ALL_FLAGS that stops answering
        // everything is a fixture that lies.
        daemon: "none",
        schedules: "none",
        skills: "starter",
        whatsapp: "none",
        dir: "./milo",
    }

    test("still asks for the key, which is the one thing no flag carries", () => {
        // Deliberate: a key passed on the command line lands in shell history, so at a terminal it
        // is asked for even when every other answer arrived as a flag. The alternative was writing
        // an empty MODEL_API_KEY= and producing an agent that cannot run.
        const state = startWizard(ALL_FLAGS, DEFAULTS)
        expect(state.phase).toBe("asking")
        expect(currentQuestion(state)?.step).toBe("apiKey")
    })

    test("answering it reaches confirm, and the key is never shown back", () => {
        let state = startWizard(ALL_FLAGS, DEFAULTS)
        state = reduceWizard(state, { kind: "edit", intent: { kind: "insert", text: "sk-secret" } })
        state = reduceWizard(state, { kind: "commit" })

        expect(state.phase).toBe("confirm")
        const model = summaryRows(state).find((row) => row.label === "model")?.value ?? ""
        expect(model.includes("sk-secret")).toBe(false)
        expect(model).toContain("MODEL_API_KEY: sk-••••••et, saved on this machine")
    })

    test("an exported key reads as in use, and the catalogue's own endpoint as the provider", () => {
        // `init` used the exported key for the listing and the check, and an export beats the agent's .env at run
        // time: "not set yet" sent somebody to fill in a key that was already working.
        const state = startWizard(
            {
                ...ALL_FLAGS,
                preset: "deepseek",
                model: "deepseek-v4-flash",
                apiKey: "",
                apiKeyEnv: "DEEPSEEK_API_KEY",
            },
            { ...DEFAULTS, envKeys: new Set(["DEEPSEEK_API_KEY"]) },
        )
        expect(state.phase).toBe("confirm")
        const model = summaryRows(state).find((row) => row.label === "model")?.value ?? ""
        expect(model).toBe("deepseek-v4-flash at deepseek (DEEPSEEK_API_KEY from your environment)")
        const unset = startWizard(
            {
                ...ALL_FLAGS,
                preset: "deepseek",
                model: "deepseek-v4-flash",
                apiKey: "",
                apiKeyEnv: "DEEPSEEK_API_KEY",
            },
            DEFAULTS,
        )
        expect(summaryRows(unset).find((row) => row.label === "model")?.value).toContain(
            "DEEPSEEK_API_KEY: not set yet",
        )
    })

    test("a keyless preset asks nothing and opens on confirm", () => {
        const state = startWizard({ ...ALL_FLAGS, preset: "ollama" }, DEFAULTS)
        expect(state.phase).toBe("confirm")
        expect(summaryRows(state).map((row) => row.label)).toEqual([
            "agent",
            "for",
            "model",
            "fallback",
            "directory",
            "computer",
            "internet",
            "skills",
            "running",
        ])
    })
})

describe("the skills question never becomes a text box", () => {
    /**
     * The regression guard for a real complaint. `find` was implemented as a wizard *question* — "What
     * does it do often? Words a skill's own description would use" — in a tree that already had a
     * catalogue picker, so init asked somebody to describe a skill instead of showing them the skills.
     * `skills` is a flag only since 21.34; `--skills find` must still add no question of its own.
     */
    test("choosing `find` asks no follow-up question", () => {
        const state = commitRest(
            startWizard(
                { user: "M", name: "Pip", purpose: "x", preset: "ollama", skills: "find" },
                DEFAULTS,
            ),
        )
        expect(state.phase).toBe("confirm")
        expect(partialOf(state).skills).toBe("find")
        expect(partialOf(state).skillsSearch).toBe(undefined)
        expect(summaryRows(state).find((row) => row.label === "skills")?.value).toBe(
            "from the catalogue",
        )
    })

    test("`find` and `starter` ask the same number of questions", () => {
        // If one answer added a step, the step counter would jump mid-flow — and the reason it used to was
        // that the expensive answer asked for words it did not need.
        const base = { user: "M", name: "Pip", purpose: "x", preset: "ollama" } as const
        const withFind = stepCounts(startWizard({ ...base, skills: "find" }, DEFAULTS)).total
        const withStarter = stepCounts(startWizard({ ...base, skills: "starter" }, DEFAULTS)).total
        expect(withFind).toBe(withStarter)
    })
})

/**
 * Decision 21.34: init asks only what a default cannot answer. The rest is defaulted in `complete()` and
 * named on the confirm screen, which is where a person learns the agent has a shell.
 */
describe("the lean wizard", () => {
    const WITHDRAWN = [
        "system",
        "approvals",
        "web",
        "composio",
        "telegram",
        "whatsapp",
        "skills",
        "daemon",
        "dirChoice",
        "dir",
    ]
    const MODEL = {
        user: "Moeen",
        name: "Milo",
        purpose: "x",
        preset: "ollama",
        baseUrl: "http://localhost:11434/v1",
        model: "llama3",
        fallback: "none",
    }

    test("with the model answered, it opens on confirm and never asks a withdrawn step", () => {
        expect(startWizard(MODEL, DEFAULTS).phase).toBe("confirm")
        // And from the start, every question it does ask is a kept one.
        let state = startWizard({}, DEFAULTS)
        const asked: string[] = []
        state = answer(state, "Moeen")
        state = answer(state, "Milo")
        for (let guard = 0; guard < 40 && state.phase === "asking"; guard += 1) {
            asked.push(currentQuestion(state)?.step ?? "")
            state = commit(state)
        }
        expect(state.phase).toBe("confirm")
        expect(asked.filter((step) => WITHDRAWN.includes(step))).toEqual([])
    })

    /** A flag sets the parent; the terminal still asks the follow-up the flag cannot carry. */
    test.each([
        [{ telegram: "connected" }, ["telegramAllow", "telegramToken"]],
        [{ web: "search" }, ["webBackend", "webKey"]],
        [{ composio: "connected" }, ["composioKey"]],
        [{ whatsapp: "connected" }, ["whatsappNumber"]],
    ] as [Record<string, string>, string[]][])("%p opens %p", (flag, expected) => {
        let state = startWizard({ ...MODEL, ...flag }, DEFAULTS)
        const asked: string[] = []
        for (let guard = 0; guard < 40 && state.phase === "asking"; guard += 1) {
            const step = currentQuestion(state)?.step ?? ""
            asked.push(step)
            // A token or a key has no default, so it is typed; the rest take theirs.
            state =
                step === "telegramToken" || step.endsWith("Key")
                    ? answer(state, "k")
                    : commit(state)
        }
        expect(state.phase).toBe("confirm")
        expect(asked).toEqual(expected)
    })

    test("the confirm screen names what the defaults grant", () => {
        const rows = (given: Record<string, string>): Record<string, string> =>
            Object.fromEntries(
                summaryRows(commitRest(startWizard({ ...MODEL, ...given }, DEFAULTS))).map(
                    (row) => [row.label, row.value],
                ),
            )
        const defaults = rows({})
        expect(defaults.computer).toBe("files and commands, asks if risky")
        // Off since 21.36: a page read with no card beside a shell that reads `.env` was a way out.
        expect(defaults.internet).toBe("off until you ask for it")
        expect(defaults.skills).toBe("one worked example")
        expect(defaults.running).toBe("in the background, from login")
        // "none" twice is two rows saying nothing.
        expect(defaults.channels).toBe(undefined)
        expect(defaults.apps).toBe(undefined)

        // A flag reads as itself, not as the default.
        const flagged = rows({ system: "read", telegram: "connected", telegramToken: "1:abc" })
        expect(flagged.computer).toBe("reads files, changes nothing")
        expect(flagged.channels).toBe("Telegram")
        expect(flagged.apps).toBe(undefined)

        const everything = rows({
            telegram: "connected",
            telegramToken: "1:abc",
            whatsapp: "connected",
            composio: "connected",
            composioKey: "c",
        })
        expect(everything.channels).toBe("Telegram, WhatsApp")
        expect(everything.apps).toBe("Composio")
    })
})
