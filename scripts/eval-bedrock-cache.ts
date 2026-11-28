/**
 * Does Bedrock accept the history cache marks (decision 18.1), and does the Nova guard in
 * `packages/model-bedrock/src/request.ts` protect something real?
 *
 * 18.1 lets `messagesOf` mark the end of the prior history and the end of the turn before the last. In a
 * tool loop the prior history ends on the current turn's tool results (no `traceAfterInput` for Claude
 * or Nova), so a mark lands on a message carrying a `toolResult`. Nova refuses a `cachePoint` in such a
 * message; Claude takes it. `converseInput` skips the point on Nova there.
 *
 * A scripted eight-turn conversation, ten tool steps across it, is replayed step by step: every step's
 * prompt goes through the **real** `assembleContext` and the **real** Bedrock request builder, and is
 * sent to Bedrock with a small `maxTokens`; the reply is discarded. The tool calls and results come from
 * the script, so every arm sends the same conversation. Arms:
 *
 * - `nova-dev`, `claude-dev`: development's marks and development's builder, through `bedrockTransport`.
 * - `nova-main`, `claude-main`: v0.2.14's marks (static prefix only — this script loads no skill, so the
 *   skill mark never applies) and `origin/main`'s `request.ts`, loaded from git.
 * - `nova-unguarded`: development's marks through `origin/main`'s builder — 18.1 without the Nova rule.
 * - `probe`: one request with a `cachePoint` placed by hand in a `toolResult` message on Nova.
 *
 * Each arm's static prefix carries its own nonce, so no arm can read another's cache entries.
 *
 *   bun run eval:bedrock-cache
 *
 * Reads `AWS_PROFILE` and `AWS_REGION` (Bun loads `.env`). Model ids: `BEDROCK_NOVA_MODEL`
 * (default `global.amazon.nova-2-lite-v1:0`) and `BEDROCK_CLAUDE_MODEL` (default
 * `eu.anthropic.claude-haiku-5-5`). Writes `evals/bedrock-cache/results.json`.
 */

import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type {
    ContentBlock,
    ConverseStreamCommandInput,
    Message,
} from "@aws-sdk/client-bedrock-runtime"
import { assembleContext } from "../packages/core/src/context/assemble.ts"
import type { ModelRoleConfig } from "../packages/core/src/manifest/schema.ts"
import type {
    ChatMessage,
    ChatRequest,
    ToolDefinition,
} from "../packages/core/src/model/provider.ts"
import { converseInput } from "../packages/model-bedrock/src/request.ts"
import { toChunks } from "../packages/model-bedrock/src/stream.ts"
import {
    bedrockTransport,
    type ConverseSend,
    type SenderFactory,
    sdkSender,
} from "../packages/model-bedrock/src/transport.ts"

const REGION = process.env.AWS_REGION ?? ""
const PROFILE = process.env.AWS_PROFILE
const NOVA = process.env.BEDROCK_NOVA_MODEL ?? "global.amazon.nova-2-lite-v1:0"
const CLAUDE = process.env.BEDROCK_CLAUDE_MODEL ?? "eu.anthropic.claude-haiku-5-5"
const OUT = join("evals", "bedrock-cache", "results.json")
/** Assumed list prices, $/MTok input; reads 0.1× and writes 1.25× on Claude, reads 0.25× on Nova. */
const PRICE = {
    nova: { input: 0.3, read: 0.075, write: 0.3 },
    claude: { input: 0.1, read: 0.01, write: 0.125 },
}

if (REGION === "") {
    console.error("eval-bedrock-cache: AWS_REGION is not set.")
    console.error("  hint: put AWS_REGION (and AWS_PROFILE) in .env; Bun loads it.")
    process.exit(1)
}

type Builder = (request: ChatRequest, config: ModelRoleConfig) => ConverseStreamCommandInput

// ── The conversation ────────────────────────────────────────────────────────────────────────

const TOOLS: readonly ToolDefinition[] = [
    {
        name: "lookup_order",
        description: "Look up an order by id and return its status, items and shipping.",
        parameters: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
        },
    },
    {
        name: "read_file",
        description: "Read a text file from the workspace.",
        parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
        },
    },
]

interface Call {
    readonly name: string
    readonly args: Record<string, string>
}
interface Turn {
    readonly user: string
    readonly steps: readonly (readonly Call[])[]
    readonly final: string
}

const order = (id: string): Call => ({ name: "lookup_order", args: { order_id: id } })
const file = (path: string): Call => ({ name: "read_file", args: { path } })

const TURNS: readonly Turn[] = [
    {
        user: "Where is order A-1001?",
        steps: [[order("A-1001")]],
        final: "A-1001 shipped Tuesday.",
    },
    {
        user: "Thanks. Anything I should know about returns?",
        steps: [],
        final: "Returns are 30 days.",
    },
    {
        user: "Compare A-1002 and A-1003 and check the shipping policy file.",
        steps: [[order("A-1002"), order("A-1003")], [file("docs/shipping.md")]],
        final: "A-1003 is delayed; the policy allows a refund of shipping.",
    },
    { user: "Read the returns file too.", steps: [[file("docs/returns.md")]], final: "Noted." },
    { user: "Good. Summarise so far in one line.", steps: [], final: "Two delays, one refund." },
    {
        user: "Check A-1004, A-1005 and A-1006, then the escalation guide.",
        steps: [[order("A-1004"), order("A-1005"), order("A-1006")], [file("docs/escalation.md")]],
        final: "A-1006 needs an escalation.",
    },
    { user: "What does A-1007 look like?", steps: [[order("A-1007")]], final: "A-1007 is packed." },
    { user: "Last one: A-1008.", steps: [[order("A-1008")]], final: "A-1008 delivered." },
]

function result(call: Call): string {
    const key = call.args.order_id ?? call.args.path ?? ""
    if (call.name === "read_file") {
        return `# ${key}\n\n${Array.from({ length: 14 }, (_, i) => `${i + 1}. Policy clause ${i + 1} for ${key}: customers may request a refund of shipping when a parcel is more than five working days late; staff confirm the carrier scan first and record the case number.`).join("\n")}`
    }
    return JSON.stringify({
        order_id: key,
        status: key.endsWith("3") || key.endsWith("6") ? "delayed" : "shipped",
        items: Array.from({ length: 4 }, (_, i) => ({
            sku: `SKU-${key}-${i}`,
            qty: i + 1,
            price: 12.5 * (i + 1),
        })),
        shipping: {
            carrier: "DHL",
            tracking: `JD0146${key.replace(/\D/g, "")}88`,
            scans: ["picked", "sorted", "in transit"],
        },
        notes: "Customer prefers email. Leave with neighbour if absent.",
    })
}

/** Byte-stable per arm, past every model's minimum cacheable prefix. */
function identity(nonce: string): string {
    const rule = (i: number) =>
        `Rule ${i}: answer support questions about orders, shipping and returns plainly; use lookup_order for an order id and read_file for a policy file; never invent a tracking number; say which source a fact came from.`
    return `Run ${nonce}.\nYou are a customer support agent for a small online shop.\n\n${Array.from({ length: 60 }, (_, i) => rule(i + 1)).join("\n")}`
}

/** v0.2.14's marks: only the leading static prefix (no skill is loaded here). */
function withoutHistoryMarks(messages: readonly ChatMessage[]): ChatMessage[] {
    let leading = true
    return messages.map((message) => {
        if (leading && message.role === "system") return message
        leading = false
        if (message.cacheBreakpoint !== true) return message
        const { cacheBreakpoint: _dropped, ...rest } = message
        return rest
    })
}

// ── Sending ────────────────────────────────────────────────────────────────────────────────

interface Sample {
    readonly arm: string
    readonly turn: number
    readonly step: number
    readonly ok: boolean
    readonly error?: string
    readonly cachePoints: number
    readonly toolResultPoints: number
    readonly input: number
    readonly read: number
    readonly write: number
}

function countPoints(input: ConverseStreamCommandInput): { all: number; inToolResult: number } {
    const system = (input.system ?? []).filter((b) => b.cachePoint !== undefined).length
    let all = system
    let inToolResult = 0
    for (const message of input.messages ?? []) {
        const blocks: readonly ContentBlock[] = message.content ?? []
        const points = blocks.filter((b) => b.cachePoint !== undefined).length
        all += points
        if (points > 0 && blocks.some((b) => b.toolResult !== undefined)) inToolResult += points
    }
    return { all, inToolResult }
}

const send: ConverseSend = await sdkSender({
    region: REGION,
    ...(PROFILE === undefined ? {} : { profile: PROFILE }),
})

async function sendRaw(
    input: ConverseStreamCommandInput,
    model: string,
): Promise<{ read: number; write: number; input: number }> {
    const controller = new AbortController()
    let usage = { read: 0, write: 0, input: 0 }
    for await (const chunk of toChunks(await send(input, controller.signal), {
        thinkingTags: model.includes("amazon.nova"),
    })) {
        if (chunk.type === "usage") {
            const read = chunk.cachedPromptTokens ?? 0
            const write = chunk.cacheWriteTokens ?? 0
            usage = { read, write, input: chunk.promptTokens - read - write }
        }
    }
    return usage
}

function message(error: unknown): string {
    if (!(error instanceof Error)) return String(error)
    return `${error.name}: ${error.message}`.replace(/\s+/g, " ").slice(0, 400)
}

/** Replay the conversation for one arm. `via: "transport"` goes through `bedrockTransport().create`. */
async function runArm(
    arm: string,
    model: string,
    build: Builder,
    marks: "dev" | "main",
    via: "transport" | "builder",
): Promise<Sample[]> {
    const config: ModelRoleConfig = {
        id: model,
        api: "bedrock-converse",
        options: { region: REGION, ...(PROFILE === undefined ? {} : { profile: PROFILE }) },
        maxTokens: 48,
    }
    let recorded: ConverseStreamCommandInput | undefined
    const recording: SenderFactory = async () => (input, signal) => {
        recorded = input
        return send(input, signal)
    }
    const provider = bedrockTransport(recording).create({
        id: `bedrock-converse:${arm}`,
        field: "model.main",
        config,
        options: config.options,
        retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    })

    const nonce = `${arm}-${Date.now().toString(36)}`
    const samples: Sample[] = []
    const completed: ChatMessage[] = []
    for (const [t, turn] of TURNS.entries()) {
        const trace: ChatMessage[] = []
        for (let s = 0; s <= turn.steps.length; s += 1) {
            const assembled = assembleContext({
                identity: identity(nonce),
                history: [...completed, ...trace],
                input: turn.user,
                window: 200_000,
                reserveOutput: 4096,
            })
            const messages =
                marks === "dev" ? assembled.messages : withoutHistoryMarks(assembled.messages)
            const request: ChatRequest = { model, messages, tools: TOOLS, maxTokens: 48 }
            const built = build(request, config)
            const points = countPoints(built)
            let sample: Sample
            try {
                let usage = { read: 0, write: 0, input: 0 }
                if (via === "transport") {
                    recorded = undefined
                    for await (const chunk of provider.chat(
                        request,
                        new AbortController().signal,
                    )) {
                        if (chunk.type === "usage") {
                            const read = chunk.cachedPromptTokens ?? 0
                            const write = chunk.cacheWriteTokens ?? 0
                            usage = { read, write, input: chunk.promptTokens - read - write }
                        }
                    }
                    // The transport built its own input: it must be the one counted.
                    if (
                        recorded !== undefined &&
                        JSON.stringify(countPoints(recorded)) !== JSON.stringify(points)
                    ) {
                        throw new Error(
                            "the transport sent different cache points than converseInput built",
                        )
                    }
                } else {
                    usage = await sendRaw(built, model)
                }
                sample = {
                    arm,
                    turn: t + 1,
                    step: s + 1,
                    ok: true,
                    cachePoints: points.all,
                    toolResultPoints: points.inToolResult,
                    ...usage,
                }
            } catch (error) {
                sample = {
                    arm,
                    turn: t + 1,
                    step: s + 1,
                    ok: false,
                    error: message(error),
                    cachePoints: points.all,
                    toolResultPoints: points.inToolResult,
                    input: 0,
                    read: 0,
                    write: 0,
                }
            }
            samples.push(sample)
            const flag = sample.ok
                ? `in ${sample.input} read ${sample.read} write ${sample.write}`
                : `FAILED ${sample.error}`
            console.log(
                `${arm.padEnd(15)} t${t + 1}.${s + 1}  points ${points.all} (toolResult ${points.inToolResult})  ${flag}`,
            )
            if (points.all > 4)
                throw new Error(
                    `${arm}: ${points.all} cache points in one request; Converse allows 4`,
                )

            const calls = turn.steps[s]
            if (calls === undefined) continue
            const ids = calls.map((_, i) => `call_${t + 1}_${s + 1}_${i}`)
            trace.push({
                role: "assistant",
                content: "",
                origin: "call",
                toolCalls: calls.map((call, i) => ({
                    id: ids[i] ?? "",
                    name: call.name,
                    arguments: JSON.stringify(call.args),
                })),
            })
            calls.forEach((call, i) => {
                trace.push({
                    role: "tool",
                    content: result(call),
                    toolCallId: ids[i] ?? "",
                    origin: "observation",
                })
            })
        }
        completed.push({ role: "user", content: turn.user }, ...trace, {
            role: "assistant",
            content: turn.final,
        })
    }
    return samples
}

/** `origin/main`'s `request.ts`, loaded beside a link to this package's own `node_modules`. */
async function mainBuilder(): Promise<Builder> {
    const dir = mkdtempSync(join(tmpdir(), "bedrock-main-"))
    writeFileSync(
        join(dir, "request.ts"),
        execFileSync("git", ["show", "origin/main:packages/model-bedrock/src/request.ts"]),
    )
    symlinkSync(resolve("packages/model-bedrock/node_modules"), join(dir, "node_modules"))
    const loaded: { converseInput: Builder } = await import(join(dir, "request.ts"))
    return loaded.converseInput
}

/** One request with a cachePoint placed by hand in a toolResult message on Nova. */
async function probe(): Promise<{ refused: boolean; error?: string }> {
    const config: ModelRoleConfig = { id: NOVA, api: "bedrock-converse", maxTokens: 16 }
    const history: ChatMessage[] = [
        { role: "user", content: "Where is order A-1001?" },
        {
            role: "assistant",
            content: "",
            origin: "call",
            toolCalls: [
                { id: "probe_1", name: "lookup_order", arguments: '{"order_id":"A-1001"}' },
            ],
        },
        {
            role: "tool",
            content: result(order("A-1001")),
            toolCallId: "probe_1",
            origin: "observation",
        },
    ]
    const input = converseInput(
        {
            model: NOVA,
            messages: [{ role: "system", content: identity(`probe-${Date.now()}`) }, ...history],
            tools: TOOLS,
            maxTokens: 16,
        },
        config,
    )
    const messages: Message[] = (input.messages ?? []).map((m) =>
        (m.content ?? []).some((b) => b.toolResult !== undefined)
            ? { ...m, content: [...(m.content ?? []), { cachePoint: { type: "default" } }] }
            : m,
    )
    try {
        await sendRaw({ ...input, messages }, NOVA)
        return { refused: false }
    } catch (error) {
        return { refused: true, error: message(error) }
    }
}

const main = await mainBuilder()
console.log(`region ${REGION}  nova ${NOVA}  claude ${CLAUDE}\n`)
const arms: Sample[][] = []
arms.push(await runArm("nova-dev", NOVA, converseInput, "dev", "transport"))
arms.push(await runArm("claude-dev", CLAUDE, converseInput, "dev", "transport"))
arms.push(await runArm("nova-main", NOVA, main, "main", "builder"))
arms.push(await runArm("claude-main", CLAUDE, main, "main", "builder"))
arms.push(await runArm("nova-unguarded", NOVA, main, "dev", "builder"))
const probed = await probe()
console.log(`\nprobe: ${probed.refused ? `refused — ${probed.error}` : "ACCEPTED"}`)

const summary = arms.map((samples) => {
    const arm = samples[0]?.arm ?? ""
    const price = arm.startsWith("nova") ? PRICE.nova : PRICE.claude
    const sum = (key: "input" | "read" | "write") => samples.reduce((n, s) => n + s[key], 0)
    const input = sum("input")
    const read = sum("read")
    const write = sum("write")
    const failed = samples.filter((s) => !s.ok)
    return {
        arm,
        requests: samples.length,
        passed: samples.length - failed.length,
        firstError: failed[0]?.error,
        maxCachePoints: Math.max(...samples.map((s) => s.cachePoints)),
        pointsInToolResults: samples.reduce((n, s) => n + s.toolResultPoints, 0),
        input,
        read,
        write,
        hitRatio: input + read + write === 0 ? 0 : read / (input + read + write),
        estimatedUsd: (input * price.input + read * price.read + write * price.write) / 1e6,
    }
})
console.log("")
for (const row of summary) {
    console.log(
        `${row.arm.padEnd(15)} ${row.passed}/${row.requests} ok  max points ${row.maxCachePoints}  in ${row.input}  read ${row.read}  write ${row.write}  hit ${(row.hitRatio * 100).toFixed(1)}%  ~$${row.estimatedUsd.toFixed(4)}`,
    )
}
mkdirSync(join("evals", "bedrock-cache"), { recursive: true })
writeFileSync(
    OUT,
    `${JSON.stringify({ date: new Date().toISOString(), commit: execFileSync("git", ["rev-parse", "--short", "HEAD"]).toString().trim(), region: REGION, models: { nova: NOVA, claude: CLAUDE }, prices: PRICE, summary, probe: probed, samples: arms.flat() }, null, 2)}\n`,
)
console.log(`\nwrote ${OUT}`)
