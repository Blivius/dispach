#!/usr/bin/env bun
/**
 * Runs one harness × one roster model over the task suite and appends one JSONL row per run.
 *
 *   bun --env-file=.env scripts/bench/run.ts --harness dispach-nlt --model gpt-6-luna --repeats 5 \
 *       --out evals/harness/runs/dispach-nlt.gpt-6-luna.jsonl [--tasks single-now,chain-edit-json]
 *
 * The tool server and the recording proxy run in this process, so every row carries the world's
 * final state, the grade, and the proxy's own count of model calls, tokens and cost for that run.
 * A run that hit an upstream 429 and did not pass is re-run after a backoff, and the row says how
 * many times: rate limiting is the provider's noise, never the harness's failure. Any other error
 * scores 0 and stays in the denominator.
 */
import { appendFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadRoster, type RosterModel } from "../lib/roster.ts"
import { HARNESSES } from "./adapters.ts"
import { ITERATE_TASKS } from "./iterate.ts"
import { createProxy, type ProxyRecord } from "./proxy.ts"
import { TASKS, type Task } from "./tasks.ts"
import { createToolServer } from "./tools-server.ts"

const ALL_TASKS: readonly Task[] = [...TASKS, ...ITERATE_TASKS]

export interface RunRow {
    readonly harness: string
    readonly model: string
    readonly provider?: string
    readonly task: string
    readonly category: string
    readonly repeat: number
    readonly pass: boolean
    readonly reason?: string
    readonly reply: string
    /** The harness exited non-zero or timed out on some turn. */
    readonly errored: boolean
    readonly retries: number
    /** Still rate-limited after every retry, so the failure is the provider's and not a measurement. */
    readonly throttled?: boolean
    readonly wallMs: number
    readonly toolCalls: number
    readonly modelCalls: number
    readonly promptTokens: number
    readonly completionTokens: number
    readonly cost: number
    readonly generationIds: readonly string[]
    readonly at: string
}

/** What a harness adapter does: set itself up once, then answer one turn of a conversation. */
export interface Harness {
    readonly name: string
    prepare(context: HarnessContext): Promise<void>
    turn(text: string, session: string): Promise<{ reply: string; ok: boolean; detail: string }>
    /**
     * Put the harness back exactly as `prepare` left it: memory, sessions, notes. Called before every
     * attempt, so a repeat never recalls itself. In the `309fdf8` head-to-head one agent served all 125
     * runs of an arm, and repeat 3 of a task was handed repeats 1 and 2 of the same question as memory.
     */
    reset(): Promise<void>
    /** Tear down what `prepare` started, such as a container. */
    close?(): Promise<void>
}

export interface HarnessContext {
    readonly model: RosterModel
    /** OpenAI-compatible base URL of the recording proxy, ending at /v1. */
    readonly modelBaseUrl: string
    /** Streamable HTTP MCP endpoint of the tool server. */
    readonly mcpUrl: string
    /** A fresh scratch directory this harness may own. */
    readonly dir: string
    /** The run includes iterate tasks, so the tool server lists `run_check` and a harness that pins tools pins it too. */
    readonly checks: boolean
}

/**
 * Eight, with the backoff capped at 120 s: about twelve minutes of patience per attempt. Four (150 s in
 * all) ran out on 24 of 125 qwen3.5-9b rows with nine qwen shards sharing one upstream, and every one of
 * them was scored as the model's failure.
 */
export const MAX_RETRIES = 8
const BACKOFF_CAP_MS = 120_000
/** Before the one re-run an arm gives a row still throttled at the end of its retries. */
export const COOLDOWN_MS = 300_000

/**
 * The provider throttled this run: a 429, or OpenRouter's 402 for too many requests in flight at
 * once (`in_flight_budget_exhausted`, measured with eight arms in parallel). Both are the provider's
 * noise, never the harness's failure. A 402 for an actual lack of credit is not this, and is scored.
 */
export function rateLimited(records: readonly ProxyRecord[]): boolean {
    return records.some(
        (r) =>
            r.status === 429 ||
            // The proxy could not reach the upstream at all (status 0): the network's noise, not the harness's.
            r.status === 0 ||
            (r.status === 402 && (r.responseTail ?? "").includes("in_flight_budget_exhausted")) ||
            // Google's own API overloaded ("This model is currently experiencing high demand"),
            // measured on gemini-4-hydrogen 2026-11-28. Matched on its wording so another upstream's
            // 503 is still scored, as it always was.
            (r.status === 503 && (r.responseTail ?? "").includes("high demand")),
    )
}

/**
 * A provider refusing for money: any 402 but OpenRouter's in-flight one (which `rateLimited` re-runs),
 * and Anthropic's low-balance 400. Says nothing about the harness, and every later call is refused the
 * same way, so it ends the arm rather than being scored. Matched on the status, not the wording:
 * OpenRouter words it at least two ways ("Key limit exceeded", "requires more credits, or fewer
 * max_tokens"), and a check on one wording scored a ZeroClaw arm's last 75 rows as empty replies.
 */
export function outOfCredit(records: readonly ProxyRecord[]): string | undefined {
    const refused = records.find(
        (r) =>
            (r.status === 402 && !(r.responseTail ?? "").includes("in_flight_budget_exhausted")) ||
            (r.status === 400 && (r.responseTail ?? "").includes("credit balance is too low")),
    )
    return refused?.responseTail?.slice(0, 200)
}

/** One task, start to finish, with 429 re-runs. `reset` and `records` are the run's world and log. */
export async function runTask(options: {
    readonly harness: Harness
    readonly model: RosterModel
    readonly task: Task
    readonly repeat: number
    readonly server: ReturnType<typeof createToolServer>
    /** Drains the proxy records made since the last call. */
    readonly takeRecords: () => ProxyRecord[]
    readonly sleep?: (ms: number) => Promise<void>
}): Promise<RunRow> {
    const { harness, model, task, repeat, server } = options
    const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    let retries = 0
    for (;;) {
        await harness.reset()
        server.reset(task.world)
        options.takeRecords()
        const session = `t${ALL_TASKS.indexOf(task)}r${repeat}a${retries}`
        const started = Date.now()
        let reply = ""
        let errored = false
        let detail = ""
        for (const text of task.turns) {
            const answer = await harness.turn(text, session)
            reply = answer.reply
            if (!answer.ok) {
                errored = true
                detail = answer.detail
                break
            }
        }
        const wallMs = Date.now() - started
        const records = options.takeRecords()
        const refused = outOfCredit(records)
        if (refused !== undefined)
            throw new Error(
                `${model.key}: the provider refused for credit, so ${task.id} r${repeat} is not scored and the arm stops:\n${refused}\n  hint: top up or raise the key's limit, then rerun the arm; its rows so far are kept.`,
            )
        const state = server.state()
        const failure = errored
            ? `harness error: ${detail.slice(0, 300)}`
            : task.grade(state, reply)
        if (failure !== undefined && rateLimited(records) && retries < MAX_RETRIES) {
            retries += 1
            // OpenRouter asks for 120 s after an in-flight 402; the 429 backoff is shorter.
            await sleep(
                Math.max(
                    Math.min(5_000 * 2 ** retries, BACKOFF_CAP_MS),
                    records.some((r) => r.status === 402) ? 120_000 : 0,
                ),
            )
            continue
        }
        const throttled = failure !== undefined && rateLimited(records)
        const sum = (pick: (r: ProxyRecord) => number | undefined) =>
            records.reduce((total, r) => total + (pick(r) ?? 0), 0)
        return {
            harness: harness.name,
            model: model.key,
            ...(model.provider === undefined ? {} : { provider: model.provider }),
            task: task.id,
            category: task.category,
            repeat,
            pass: failure === undefined,
            ...(failure === undefined ? {} : { reason: failure }),
            reply,
            errored,
            retries,
            ...(throttled ? { throttled } : {}),
            wallMs,
            toolCalls: state.calls.length,
            modelCalls: records.length,
            promptTokens: sum((r) => r.usage?.prompt),
            completionTokens: sum((r) => r.usage?.completion),
            // Cached tokens at the cache-read rate when the roster gives one, else as fresh input.
            cost: sum((r) => {
                if (r.usage?.cost !== undefined) return r.usage.cost
                if (model.price === undefined) return undefined
                const cached = r.usage?.cached ?? 0
                const written = r.usage?.cacheWrite ?? 0
                return (
                    (((r.usage?.prompt ?? 0) - cached - written) * model.price.input +
                        cached * (model.price.cachedInput ?? model.price.input) +
                        written * (model.price.cacheWrite ?? model.price.input) +
                        (r.usage?.completion ?? 0) * model.price.output) /
                    1e6
                )
            }),
            generationIds: records.flatMap((r) =>
                r.generationId === undefined ? [] : [r.generationId],
            ),
            at: new Date(started).toISOString(),
        }
    }
}

if (import.meta.main) {
    const args = process.argv.slice(2)
    const flag = (name: string) => {
        const at = args.indexOf(`--${name}`)
        return at === -1 ? undefined : args[at + 1]
    }
    const harnessName = flag("harness") ?? ""
    const harness = HARNESSES[harnessName]
    const modelKey = flag("model")
    const out = flag("out")
    if (harness === undefined || modelKey === undefined || out === undefined) {
        console.error(
            `usage: run.ts --harness <${Object.keys(HARNESSES).join("|")}> --model <roster key> --out <file.jsonl> [--log <raw.jsonl>] [--repeats n | --repeat n] [--tasks a,b]`,
        )
        process.exit(1)
    }
    const [rostered] = loadRoster([modelKey])
    if (rostered === undefined) process.exit(1)
    // `--endpoint <baseUrl>,<KEY_ENV>,<model id>[,<input $/M>,<output $/M>]` calls a model's own API instead
    // of its OpenRouter pin, e.g. https://api.anthropic.com/v1,ANTHROPIC_API_KEY,claude-haiku-5-5,0.10,0.50.
    // Rows say so in the model key. A vendor's API reports no cost, so the prices are how a run is costed.
    const endpoint = flag("endpoint")?.split(",")
    const prices = endpoint?.slice(3).map(Number) ?? []
    if (
        (endpoint !== undefined && ![3, 5].includes(endpoint.length)) ||
        prices.some((p) => !Number.isFinite(p) || p < 0)
    ) {
        console.error(
            "--endpoint takes <baseUrl>,<KEY_ENV>,<model id>[,<input $/M>,<output $/M>].\n  hint: https://api.anthropic.com/v1,ANTHROPIC_API_KEY,claude-haiku-5-5,0.10,0.50",
        )
        process.exit(1)
    }
    const model: RosterModel =
        endpoint === undefined
            ? rostered
            : {
                  key: `${rostered.key}@direct`,
                  tier: rostered.tier,
                  openWeight: rostered.openWeight,
                  baseUrl: endpoint[0] ?? "",
                  apiKeyEnv: endpoint[1] ?? "",
                  id: endpoint[2] ?? "",
                  ...(prices.length === 2
                      ? { price: { input: prices[0] ?? 0, output: prices[1] ?? 0 } }
                      : {}),
              }
    const apiKey = model.apiKeyEnv === undefined ? undefined : process.env[model.apiKeyEnv]
    if (model.apiKeyEnv !== undefined && !apiKey) {
        console.error(`${model.apiKeyEnv} is not set.\n  hint: run with bun --env-file=.env.`)
        process.exit(1)
    }
    const only = flag("tasks")?.split(",")
    // The iterate family runs only when named: `--tasks` with its ids, or `--tasks iterate` for all of it.
    const tasks =
        only === undefined
            ? TASKS
            : ALL_TASKS.filter((t) => only.includes(t.id) || only.includes(t.category))
    const repeats = Number(flag("repeats") ?? 1)
    // One repeat only, so a slow model's repeats can run as separate processes, each with its own world.
    // Rows carry the same repeat number either way, so shards merge into the arm they came from.
    const only1 = flag("repeat") === undefined ? undefined : Number(flag("repeat"))
    const log = flag("log")
    let current = ""

    const checks = tasks.some((t) => t.world.check !== undefined)
    const server = createToolServer({}, { checks })
    let records: ProxyRecord[] = []
    const proxy = createProxy({
        label: harness.name,
        model,
        ...(apiKey === undefined ? {} : { apiKey }),
        record: (r) => {
            records.push(r)
            // The raw evidence: every request and response tail, tagged with the run it belongs to.
            if (log !== undefined)
                appendFileSync(log, `${JSON.stringify({ run: current, ...r })}\n`)
        },
    })
    const tools = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: server.fetch })
    const models = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: proxy })
    const dir = mkdtempSync(join(tmpdir(), `bench-${harness.name}-`))
    // A setup that throws after `docker run` left its container running: the `finally` below only
    // covers the task loop. Three were left behind by one failed smoke run.
    try {
        await harness.prepare({
            model,
            modelBaseUrl: `http://127.0.0.1:${models.port}/v1`,
            mcpUrl: `http://127.0.0.1:${tools.port}/mcp`,
            dir,
            checks,
        })
    } catch (error) {
        await harness.close?.()
        throw error
    }

    // ponytail: sequential, because the tool server holds one world; parallel runs need a world per session.
    let passed = 0
    let total = 0
    const attempt = (task: Task, repeat: number) => {
        current = `${task.id}#${repeat}`
        return runTask({
            harness,
            model,
            task,
            repeat,
            server,
            takeRecords: () => {
                const taken = records
                records = []
                return taken
            },
        })
    }
    const write = (row: RunRow) => {
        appendFileSync(out, `${JSON.stringify(row)}\n`)
        total += 1
        if (row.pass) passed += 1
        console.log(
            `${row.pass ? "pass" : "FAIL"}  ${row.task.padEnd(24)} r${row.repeat}  ${row.modelCalls} calls  ${row.wallMs} ms  $${row.cost.toFixed(5)}${row.retries > 0 ? `  (${row.retries} 429 retries)` : ""}${row.throttled ? "  [throttled]" : ""}${row.reason === undefined ? "" : `  — ${row.reason}`}`,
        )
    }
    // A row still throttled after its retries is held back and run once more after a cooldown, so a
    // throttled stretch of the upstream is never written down as the model failing.
    const deferred: [Task, number][] = []
    try {
        for (let repeat = only1 ?? 1; repeat <= (only1 ?? repeats); repeat += 1) {
            for (const task of tasks) {
                const row = await attempt(task, repeat)
                if (row.throttled) deferred.push([task, repeat])
                else write(row)
            }
        }
        if (deferred.length > 0) {
            console.log(`${deferred.length} throttled; re-running after ${COOLDOWN_MS / 1000} s`)
            await new Promise((r) => setTimeout(r, COOLDOWN_MS))
            for (const [task, repeat] of deferred) write(await attempt(task, repeat))
        }
    } finally {
        await harness.close?.()
    }
    console.log(`${harness.name} · ${model.key}: ${passed}/${total} passed → ${out}`)
    tools.stop(true)
    models.stop(true)
}
