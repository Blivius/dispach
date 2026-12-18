/**
 * The endpoint's own window, asked once by `init` (decision 14.124), and the generated dialect (14.125).
 *
 * The far-end guards read the generated `agent.yaml`, because a value between a flag and the file passes
 * through object literals that are not excess-property-checked: the shape this repo has lost six fields to.
 */

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { BRAND, loadManifest } from "@dispach/core"
import { initCommand } from "#init"
import { LOCAL_PROVIDERS } from "#lib/catalogue"
import { EXIT_OK } from "#lib/const"
import { CUSTOM_PROVIDER } from "#lib/init-flow"
import {
    type MeasuredWindow,
    measuredWindow,
    SMALL_WINDOW,
    smallWindowWarning,
} from "#lib/measure-window"
import { saveKey } from "#lib/saved-keys"

const json = (body: unknown) => Response.json(body)

describe("measuredWindow", () => {
    test("OpenRouter's endpoint list gives the smallest window, since routing can land on any", async () => {
        const fetch = (async (url: unknown) =>
            String(url).endsWith("/models/qwen/qwen3.5-9b/endpoints")
                ? json({
                      data: {
                          endpoints: [{ context_length: 262_144 }, { context_length: 131_072 }],
                      },
                  })
                : new Response("", { status: 404 })) as typeof globalThis.fetch
        expect(
            await measuredWindow("https://openrouter.ai/api/v1", "qwen/qwen3.5-9b", { fetch }),
        ).toEqual({
            tokens: 131_072,
            source: "the smallest of 2 published endpoints at https://openrouter.ai/api/v1",
        })
    })

    test("a vLLM-style listing gives max_model_len", async () => {
        const fetch = (async (url: unknown) =>
            String(url).endsWith("/v1/models")
                ? json({ data: [{ id: "my-model", max_model_len: 65_536 }] })
                : new Response("", { status: 404 })) as typeof globalThis.fetch
        expect((await measuredWindow("http://gpu:8000/v1", "my-model", { fetch }))?.tokens).toBe(
            65_536,
        )
    })

    test("an endpoint that says nothing, or cannot be reached, is unknown", async () => {
        const silent = (async (_url: unknown, _init?: RequestInit): Promise<Response> =>
            json({ data: [{ id: "qwen3.5:9b" }] })) as typeof globalThis.fetch
        expect(
            await measuredWindow("http://localhost:11434/v1", "qwen3.5:9b", { fetch: silent }),
        ).toBeUndefined()
        const down = (async (_url: unknown, _init?: RequestInit): Promise<Response> => {
            throw new Error("ECONNREFUSED")
        }) as typeof globalThis.fetch
        expect(await measuredWindow("http://localhost:1/v1", "x", { fetch: down })).toBeUndefined()
    })
})

describe("what a local server loaded, never what the model could take", () => {
    const answering = (bodies: Readonly<Record<string, unknown>>) =>
        (async (url: unknown) => {
            const found = Object.entries(bodies).find(([path]) => String(url).endsWith(path))
            return found === undefined ? new Response("", { status: 404 }) : json(found[1])
        }) as typeof globalThis.fetch

    test("llama.cpp's n_ctx and LM Studio's loaded length are read", async () => {
        const llama = answering({
            "/v1/models": { data: [{ id: "m" }] },
            "/props": { default_generation_settings: { n_ctx: 4096 } },
        })
        expect(await measuredWindow("http://gpu:8080/v1", "m", { fetch: llama })).toEqual({
            tokens: 4096,
            source: "http://gpu:8080/props",
            server: "llamacpp",
        })
        const studio = (row: Record<string, unknown>) =>
            answering({ "/api/v0/models": { data: [{ id: "m", ...row }] } })
        const loaded = studio({ loaded_context_length: 8000, max_context_length: 262_144 })
        expect((await measuredWindow("http://gpu:1234/v1", "m", { fetch: loaded }))?.tokens).toBe(
            8000,
        )
        // Not loaded yet, so only the maximum is known, and the maximum is never written.
        const idle = studio({ max_context_length: 262_144 })
        expect(await measuredWindow("http://gpu:1234/v1", "m", { fetch: idle })).toBeUndefined()
    })

    test("Ollama's loaded size is read by name, with or without the tag", async () => {
        const ps = (rows: unknown) => answering({ "/api/ps": { models: rows } })
        const ask = async (model: string, rows: unknown) =>
            (await measuredWindow("http://gpu:11434/v1", model, { fetch: ps(rows) }))?.tokens
        const rows = [
            { name: "gemma4:12b", context_length: 8192 },
            { name: "qwen3.5:latest", context_length: 4096 },
            { name: "hub:5000/team/m:latest", context_length: 2048 },
        ]
        expect(await ask("qwen3.5", rows)).toBe(4096)
        expect(await ask("qwen3.5:latest", rows)).toBe(4096)
        expect(await ask("hub:5000/team/m", rows)).toBe(2048)
        // Ollama takes these spellings too, and lists the stored, short one.
        expect(await ask("Qwen3.5:Latest", rows)).toBe(4096)
        expect(await ask("library/qwen3.5", rows)).toBe(4096)
        expect(await ask("registry.ollama.ai/library/gemma4:12B", rows)).toBe(8192)
        expect(
            await ask("hf.co/org/m-gguf:q4_k_m", [
                { name: "hf.co/Org/M-GGUF:Q4_K_M", context_length: 4096 },
            ]),
        ).toBe(4096)
        // Another tag is another model, and an Ollama from before the field says nothing.
        expect(await ask("gemma4", rows)).toBeUndefined()
        expect(await ask("gemma4:12b", [{ name: "gemma4:12b" }])).toBeUndefined()
        expect(await ask("gemma4:12b", "nonsense")).toBeUndefined()
    })
})

describe("smallWindowWarning", () => {
    const local = (id: string) => LOCAL_PROVIDERS.find((provider) => provider.id === id)
    const size = (tokens: number, server?: MeasuredWindow["server"]): MeasuredWindow => ({
        tokens,
        source: "x",
        ...(server === undefined ? {} : { server }),
    })

    test("every local server under the limit gets its own way to raise it, and what it does meanwhile", () => {
        const expected = {
            ollama: ["OLLAMA_CONTEXT_LENGTH=32768", "cuts a longer prompt with no error"],
            llamacpp: ["llama-server -c 32768, multiplied by --parallel", "refuses a longer"],
            lmstudio: ["lms load --context-length 32768", "refuses or cuts a longer"],
            vllm: ["--max-model-len 32768", "refuses a longer"],
            localai: ["LocalAI's settings", "refuses or cuts a longer"],
            jan: ["Jan's settings", "refuses or cuts a longer"],
        }
        expect(Object.keys(expected).sort()).toEqual(LOCAL_PROVIDERS.map(({ id }) => id).sort())
        for (const [id, [how = "", meanwhile = ""]] of Object.entries(expected)) {
            const warning = smallWindowWarning(local(id), "m", size(4096))
            expect(warning?.message).toContain("4,096 tokens")
            expect(warning?.message).toContain("about 4,300")
            expect(warning?.message).toContain(meanwhile)
            expect(warning?.hint).toContain(how)
            // Why the file has to follow the server: a window left small costs the conversation.
            expect(warning?.hint).toContain("drops earlier messages")
        }
    })

    test("nothing for enough room, an unknown size, or a hosted provider", () => {
        expect(smallWindowWarning(local("ollama"), "m", size(SMALL_WINDOW - 1))).toBeDefined()
        expect(smallWindowWarning(local("ollama"), "m", size(SMALL_WINDOW))).toBeUndefined()
        expect(smallWindowWarning(local("ollama"), "m", undefined)).toBeUndefined()
        const hosted = { ...LOCAL_PROVIDERS[0], group: "cloud" } as (typeof LOCAL_PROVIDERS)[number]
        expect(smallWindowWarning(hosted, "m", size(4096, "ollama"))).toBeUndefined()
        expect(smallWindowWarning(undefined, "m", size(4096, "ollama"))).toBeUndefined()
    })

    test("a custom endpoint is named by the local server that answered, and is hosted otherwise", () => {
        const warning = smallWindowWarning(CUSTOM_PROVIDER, "m", size(4096, "ollama"))
        expect(warning?.message).toContain("Ollama loaded m")
        expect(warning?.hint).toContain("OLLAMA_CONTEXT_LENGTH=32768")
        expect(smallWindowWarning(CUSTOM_PROVIDER, "m", size(4096))).toBeUndefined()
    })
})

describe("init and the endpoint", () => {
    const real = globalThis.fetch
    afterEach(() => {
        globalThis.fetch = real
    })
    const FLAGS = {
        user: "Moeen",
        name: "Milo",
        purpose: "keeps my week on track",
        yes: true,
    } as const
    const dir = () => join(mkdtempSync(join(tmpdir(), "measure-window-")), "agent")

    test("init --yes reaches no network, and asked to, writes the window it was told", async () => {
        const urls: string[] = []
        globalThis.fetch = (async (url: unknown) => {
            urls.push(String(url))
            return json({ data: { endpoints: [{ context_length: 262_144 }] } })
        }) as typeof globalThis.fetch
        const flags = {
            ...FLAGS,
            model: "qwen/qwen3.5-9b",
            baseUrl: "https://openrouter.ai/api/v1",
        }

        const quiet = dir()
        expect(await initCommand({ ...flags, dir: quiet })).toBe(EXIT_OK)
        expect(urls).toEqual([])
        expect(readFileSync(join(quiet, "agent.yaml"), "utf8")).not.toMatch(/^ {2}window:/m)

        const measured = dir()
        expect(await initCommand({ ...flags, dir: measured, measureWindow: true })).toBe(EXIT_OK)
        expect(urls[0]).toBe("https://openrouter.ai/api/v1/models/qwen/qwen3.5-9b/endpoints")
        expect(readFileSync(join(measured, "agent.yaml"), "utf8")).toMatch(/^ {2}window: 262144$/m)
    })

    /**
     * The failure this replaced: `init` wrote a fixed `reserveOutput: 8192`, a model the registry does not know
     * resolves to an 8,192 window, and the real loader refused the thirteen files just written. `initCommand` runs
     * that loader, so `EXIT_OK` is the assertion that matters.
     */
    describe("the reserve fits the window", () => {
        const LOCAL = {
            ...FLAGS,
            preset: "ollama",
            model: "nobody-knows-this-model",
            baseUrl: "http://gpu:8080/v1",
        } as const
        const written = async (flags: Parameters<typeof initCommand>[0]) => {
            const target = dir()
            expect(await initCommand({ ...flags, dir: target })).toBe(EXIT_OK)
            const path = join(target, "agent.yaml")
            const { context } = loadManifest(path, {
                env: { DEEPSEEK_API_KEY: "(pending)", MODEL_API_KEY: "(pending)" },
            }).manifest
            const yaml = readFileSync(path, "utf8")
            // From the text: the loader fills an omitted window in with the registry's.
            const window = /^ {2}window: (\d+)/m.exec(yaml)?.[1]
            return {
                window: window === undefined ? undefined : Number(window),
                reserve: context.reserveOutput,
                yaml,
            }
        }
        const serving = (n_ctx: number) => {
            globalThis.fetch = (async (url: unknown) =>
                String(url).endsWith("/props")
                    ? json({ default_generation_settings: { n_ctx } })
                    : new Response("", { status: 404 })) as typeof globalThis.fetch
        }

        test("an unknown local model, with no network", async () => {
            const { window, reserve, yaml } = await written(LOCAL)
            expect([window, reserve]).toEqual([undefined, 2048])
            expect(yaml).toContain("A quarter of the 8192-token window")
        })

        test("a server that loaded 4096, and one that loaded 2048", async () => {
            serving(4096)
            const small = await written({ ...LOCAL, measureWindow: true })
            expect([small.window, small.reserve]).toEqual([4096, 1024])
            serving(2048)
            const smaller = await written({ ...LOCAL, measureWindow: true })
            expect([smaller.window, smaller.reserve]).toEqual([2048, 512])
        })

        test("a saved key is asked with, at its provider's own address and nowhere else", async () => {
            const variable = `${BRAND.envPrefix}HOME`
            const before = process.env[variable]
            process.env[variable] = mkdtempSync(join(tmpdir(), "measure-window-home-"))
            try {
                await saveKey("llamacpp", { key: "sk-saved", keyEnv: "MODEL_API_KEY" })
                const sent: (string | null)[] = []
                globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
                    const auth = new Headers(init?.headers).get("authorization")
                    sent.push(auth)
                    if (auth !== "Bearer sk-saved") return new Response("", { status: 401 })
                    return String(url).endsWith("/props")
                        ? json({ default_generation_settings: { n_ctx: 4096 } })
                        : new Response("", { status: 404 })
                }) as typeof globalThis.fetch
                const init = async (flags: { readonly baseUrl?: string }) => {
                    const target = dir()
                    await initCommand({
                        ...FLAGS,
                        ...flags,
                        dir: target,
                        provider: "llamacpp",
                        credential: "llamacpp",
                        model: "weird",
                        measureWindow: true,
                    })
                    return readFileSync(join(target, "agent.yaml"), "utf8")
                }
                expect(await init({})).toMatch(/^ {2}window: 4096$/m)
                sent.length = 0
                expect(await init({ baseUrl: "http://gpu:8080/v1" })).not.toMatch(/^ {2}window:/m)
                expect(sent.length).toBeGreaterThan(0)
                expect(sent.filter((auth) => auth !== null)).toEqual([])
            } finally {
                if (before === undefined) delete process.env[variable]
                else process.env[variable] = before
            }
        })

        test("Ollama's maximum is not written, so the reserve is the cap alone", async () => {
            globalThis.fetch = (async (url: unknown) =>
                String(url).endsWith("/api/show")
                    ? json({ model_info: { "gemma4.context_length": 262_144 } })
                    : String(url).endsWith("/v1/models")
                      ? json({ data: [{ id: "gemma4:12b" }] })
                      : new Response("", { status: 404 })) as typeof globalThis.fetch
            const { window, yaml } = await written({
                ...LOCAL,
                model: "gemma4:12b",
                measureWindow: true,
            })
            expect(window).toBeUndefined()
            expect(yaml).not.toContain("262144")
        })

        test("a small loaded size is warned about once, for the main model and the fallback", async () => {
            const printed: string[] = []
            const write = process.stderr.write
            process.stderr.write = ((text: string) => {
                printed.push(String(text))
                return true
            }) as typeof process.stderr.write
            const warned = async (flags: Parameters<typeof initCommand>[0]) => {
                printed.length = 0
                const result = await written(flags)
                return { ...result, lines: printed.filter((line) => line.startsWith("warning:")) }
            }
            const ollama = (context_length: number) => {
                globalThis.fetch = (async (url: unknown) =>
                    String(url).endsWith("/api/ps")
                        ? json({
                              models: [
                                  { name: `${LOCAL.model}:latest`, context_length },
                                  { name: "spare:latest", context_length: 2048 },
                              ],
                          })
                        : new Response("", { status: 404 })) as typeof globalThis.fetch
            }
            try {
                ollama(4096)
                const small = await warned({
                    ...LOCAL,
                    fallbackProvider: "ollama",
                    fallbackModel: "spare",
                    measureWindow: true,
                })
                expect([small.window, small.reserve]).toEqual([4096, 1024])
                expect(small.lines).toHaveLength(2)
                expect(small.lines[0]).toContain("4,096 tokens")
                expect(small.lines[0]).toContain("set context.window")
                expect(small.lines[1]).toContain("loaded spare with a context of 2,048 tokens")
                // `--yes` alone asks nobody, so there is nothing to warn about.
                expect((await warned(LOCAL)).lines).toEqual([])
                // The same server, typed in as a custom endpoint.
                const custom = await warned({
                    ...LOCAL,
                    preset: "custom",
                    fallbackProvider: "custom",
                    fallbackModel: "spare",
                    fallbackBaseUrl: LOCAL.baseUrl,
                    measureWindow: true,
                })
                expect(custom.window).toBe(4096)
                expect(custom.lines).toHaveLength(2)
                expect(custom.lines[0]).toContain("Ollama loaded nobody-knows-this-model")
                expect(custom.lines[1]).toContain("loaded spare with a context of 2,048 tokens")
                ollama(32_768)
                const roomy = await warned({ ...LOCAL, measureWindow: true })
                expect([roomy.window, roomy.reserve, roomy.lines]).toEqual([32_768, 8192, []])
            } finally {
                process.stderr.write = write
            }
        })

        test("a model with room keeps 8192 and the comment it had", async () => {
            const { window, reserve, yaml } = await written({ ...FLAGS, preset: "deepseek" })
            expect([window, reserve]).toEqual([undefined, 8192])
            expect(yaml).toContain("Generous because a reasoning model thinks here too.")
            expect(yaml).not.toContain("A quarter of")
        })
    })

    test("the dialect is native for a model the registry knows to call tools, nlt otherwise", async () => {
        const known = dir()
        expect(await initCommand({ ...FLAGS, dir: known, preset: "deepseek" })).toBe(EXIT_OK)
        expect(readFileSync(join(known, "agent.yaml"), "utf8")).toMatch(/^ {2}dialect: native$/m)

        const unknown = dir()
        const flags = {
            ...FLAGS,
            dir: unknown,
            model: "nobody-knows-this-model",
            baseUrl: "http://localhost:9/v1",
        }
        await initCommand(flags)
        expect(readFileSync(join(unknown, "agent.yaml"), "utf8")).toMatch(/^ {2}dialect: nlt$/m)
    })
})

/** One short reply, the way an OpenAI-compatible server streams it. */
const reply = () => {
    const chunk = { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
    })
}

interface Screen {
    /** Wait for this text, anywhere in what was drawn since the last `shows`. */
    readonly shows: (text: string) => Promise<void>
    readonly type: (keys: string) => Promise<void>
}

/**
 * The built binary's wizard in a pty, against a local server. `fetch` is stubbed for anything but loopback: no
 * network. After `script`, enter takes each remaining screen's default. Returns the manifest it wrote and everything
 * drawn, or undefined where this cannot run.
 */
async function wizard(
    serve: (request: Request, file: string) => Response | Promise<Response>,
    flags: (url: string) => readonly string[],
    script: (screen: Screen) => Promise<void>,
): Promise<{ readonly yaml: string; readonly out: string } | undefined> {
    const entry = resolve(import.meta.dirname, "..", "dist", "index.js")
    if (!existsSync(entry) || process.platform === "win32") {
        console.warn("skipped: needs `bun run build` and a pty")
        return undefined
    }
    const home = mkdtempSync(join(tmpdir(), "measure-window-pty-"))
    const stub = join(home, "stub.mjs")
    writeFileSync(
        stub,
        `const real = globalThis.fetch
globalThis.fetch = (url, init) => String(url?.url ?? url).startsWith("http://127.0.0.1:")
    ? real(url, init) : Promise.reject(new Error("no network in this test"))\n`,
    )
    const target = join(home, "agent")
    const file = join(target, "agent.yaml")
    const server = Bun.serve({ port: 0, fetch: (request) => serve(request, file) })
    let out = ""
    const proc = Bun.spawn(
        [
            "node",
            entry,
            "init",
            ...["--user", "M", "--name", "Milo", "--purpose", "x", "--daemon", "none"],
            ...["--dir", target, ...flags(`http://127.0.0.1:${server.port}/v1`)],
        ],
        {
            cwd: home,
            env: {
                ...process.env,
                HOME: home,
                [`${BRAND.envPrefix}HOME`]: home,
                [`${BRAND.envPrefix}NO_BOOTSTRAP`]: "1",
                CI: "false",
                TERM: "xterm-256color",
                NODE_OPTIONS: `--import=${stub}`,
            },
            terminal: {
                cols: 100,
                rows: 34,
                data(_terminal: unknown, bytes: Uint8Array) {
                    out += new TextDecoder().decode(bytes)
                },
            },
        } as Parameters<typeof Bun.spawn>[1],
    )
    const pty = (proc as unknown as { terminal: { write(data: string): void; close(): void } })
        .terminal
    const until = async (done: () => boolean) => {
        const end = Date.now() + 15_000
        while (!done() && Date.now() < end) await Bun.sleep(50)
        if (!done()) throw new Error(`stuck at:\n${out.slice(-3000)}`)
    }
    try {
        let seen = 0
        await script({
            shows: async (text) => {
                await until(() => out.includes(text, seen))
                seen = out.length
            },
            // Apart, because two keys in one read are one key to the keymap, and after a pause, because a key typed
            // before the screen has taken the keyboard belongs to the one before it.
            type: async (keys) => {
                for (const key of keys.startsWith("sk-") ? [keys] : keys.split(" ")) {
                    await Bun.sleep(200)
                    pty.write(key)
                }
            },
        })
        await Bun.sleep(200)
        await until(() => {
            pty.write("\r")
            return existsSync(file)
        })
        await Promise.race([proc.exited, Bun.sleep(10_000)])
        return { yaml: readFileSync(file, "utf8"), out }
    } finally {
        proc.kill()
        pty.close()
        await server.stop(true)
    }
}

/** The server answers nothing without `sk-typed`, which is typed once `prompt` is on screen. */
async function typeKey(
    prompt: string,
    flags: (url: string) => readonly string[],
): Promise<string | undefined> {
    const done = await wizard(
        (request) => {
            if (request.headers.get("authorization") !== "Bearer sk-typed")
                return new Response("", { status: 401 })
            switch (new URL(request.url).pathname) {
                case "/props":
                    return json({ default_generation_settings: { n_ctx: 4096 } })
                case "/v1/models":
                    return json({ data: [{ id: "weird" }] })
                case "/v1/chat/completions":
                    return reply()
                default:
                    return new Response("", { status: 404 })
            }
        },
        flags,
        async (screen) => {
            await screen.shows(prompt)
            await screen.type("sk-typed")
        },
    )
    return done?.yaml
}

/**
 * Ollama lists a model only while it is loaded, and checking the fallback here unloads the main one, as it does on a
 * machine with room for one. So the size is read right after each check, and before the file is written. The main
 * model is raised from the warning's own screen; the fallback is kept as it is.
 */
test("the wizard warns after the check, checks again, and writes what Ollama then loaded", async () => {
    let loaded: { name: string; context_length: number } | undefined
    const checks: { model: string; written: boolean }[] = []
    const done = await wizard(
        async (request, file) => {
            switch (new URL(request.url).pathname) {
                case "/api/tags":
                    return json({ models: [{ name: "brisk:1b" }, { name: "spare:1b" }] })
                case "/api/ps":
                    return json({ models: loaded === undefined ? [] : [loaded] })
                case "/v1/chat/completions": {
                    const { model } = (await request.json()) as { model: string }
                    const again = checks.some((check) => check.model === model)
                    checks.push({ model, written: existsSync(file) })
                    loaded = { name: model, context_length: again ? 32_768 : 4096 }
                    return reply()
                }
                default:
                    return new Response("", { status: 404 })
            }
        },
        (url) => ["--provider", "ollama", "--base-url", url, "--fallback-provider", "ollama"],
        async (screen) => {
            await screen.shows("brisk:1b")
            await screen.type("\r")
            await screen.shows("check again")
            await screen.type("\u001b[B \u001b[B \r")
            await screen.shows("spare:1b")
            await screen.type("\r")
            await screen.shows("check again")
        },
    )
    if (done === undefined) return
    expect(checks).toEqual([
        { model: "brisk:1b", written: false },
        { model: "brisk:1b", written: false },
        { model: "spare:1b", written: false },
    ])
    expect(done.yaml).toMatch(/^ {2}window: 32768$/m)
    expect(done.yaml).toMatch(/^ {2}reserveOutput: 8192$/m)
    // Only the one that is still small is left on the terminal.
    expect(done.out.match(/warning: /g)).toHaveLength(1)
    expect(done.out).toContain("warning: Ollama loaded spare:1b with a context of 4,096 tokens")
}, 60_000)

/**
 * A key typed in the wizard is saved to the machine store and dropped from the answers before the probe ran, so a
 * local server started with `--api-key` was asked with no key, refused, and its window went unwritten.
 */
test("a typed key reaches the probe of a local server that wants one", async () => {
    const yaml = await typeKey("API key", (url) => [
        ...["--provider", "custom", "--base-url", url, "--model", "weird"],
        ...["--fallback-provider", "none"],
    ])
    if (yaml !== undefined) expect(yaml).toMatch(/^ {2}window: 4096$/m)
}, 40_000)

/**
 * A fallback server on another host is never probed, so only its refused listing says it wants a key. Written through
 * `init` itself, which resolved the answers against the defaults from before that listing and dropped the key.
 */
test("a local fallback that refuses its listing is asked its key, and the key is kept", async () => {
    const yaml = await typeKey("llama.cpp (llama-server) API key", (url) => [
        ...["--provider", "ollama", "--base-url", url, "--model", "weird"],
        ...["--fallback-provider", "llamacpp", "--fallback-base-url", url],
    ])
    if (yaml === undefined) return
    const fallbacks = yaml.slice(yaml.search(/^ {4}fallbacks:/m))
    expect(fallbacks).toMatch(/^ +(- )?id: weird$/m)
    expect(fallbacks).toMatch(/^ +credential: llamacpp$/m)
}, 40_000)
