/**
 * Do tool groups cut what a request carries without costing the task? (decision 18.2)
 *
 * `tools.groups` holds pinned tools out of the request until a conversation needs them: a keyword in the
 * person's message loads a group, `tools_load` loads one the keywords missed, and a reply that says it has
 * nothing while a set is unloaded is nudged once. The saving is the withheld schemas on every call; the risk
 * is a task that needed a withheld tool and never got it. 18.2 shipped with this measurement owed.
 *
 * ## What is measured
 *
 * Two arms over the same tasks, endpoint and prompts. **full**: every tool in every request, no groups.
 * **grouped**: the same tools, three of the four sets in `tools.groups` (mail, crm, calendar), notes and
 * weather ungrouped. Each task is a real conversation through the real runtime — `Runtime.create`,
 * `Agent.send`, the real `turnCatalogue`, `activeToolGroups`, `tools_load` and missed-set nudge — with
 * the tools mocked and the model not. A multi-step scorer is the point: `tools_load` takes effect on the
 * *next* step, so scoring the first step would score the cost of the feature and none of its recovery.
 *
 * Five categories: `keyword_hit` (the message names a keyword), `keyword_miss` (needs a grouped tool, no
 * keyword), `ungrouped`, `chit_chat` (needs nothing; the grouped arm should load nothing) and `follow_up`
 * (two turns; the set loaded in the first must still be there in the second).
 *
 * A task passes when every turn called its expected tool with arguments naming what the request named, or
 * — for a turn that needs nothing — called no task tool at all. `tools_load` is never a task tool: a
 * chit-chat turn that loads a set still passes, and the load is counted as a wrong load.
 *
 * Token figures are the endpoint's own `prompt_tokens` and never the estimator's: a call whose usage was
 * not reported is counted and left out of every token figure.
 *
 * ## What it does not measure
 *
 * One endpoint, one catalogue of 11 tools. The saving scales with the size of what a group withholds, so
 * the absolute figure is about this catalogue; the success delta is the transferable half. Decision 4.3's
 * worry is small models, and this is a frontier one.
 *
 * Usage:
 *   bun run eval:groups                                   # MODEL_ID / MODEL_BASE_URL / MODEL_API_KEY
 *   bun run eval:groups -- --repeats 3 --dialects native,nlt --out evals/groups/results.json
 *
 * Spend: `--prices <input>,<cache hit>,<output>` in $ per million tokens; the run stops before a
 * repeat would start past `--cap` dollars (default 3).
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../packages/core/src/brand.ts"
import {
    CHAT_COMPLETIONS_TRANSPORT,
    type ChatRequest,
    type ModelTransport,
    Runtime,
    type Tool,
    type ToolProviderFactory,
    type ToolSpec,
} from "../packages/core/src/index.ts"
import { parseDotEnv } from "../packages/core/src/manifest/env.ts"
import { wilson } from "./bench/report.ts"

const FLAGS = [
    "model",
    "base-url",
    "api-key-env",
    "repeats",
    "dialects",
    "concurrency",
    "prices",
    "cap",
    "only",
    "out",
] as const

function arg(name: (typeof FLAGS)[number]): string | undefined {
    const argv = process.argv.slice(2)
    const prefix = `--${name}`
    for (const [index, token] of argv.entries()) {
        if (token === prefix) return argv[index + 1]
        if (token.startsWith(`${prefix}=`)) return token.slice(prefix.length + 1)
    }
    return undefined
}

function fail(message: string): never {
    process.stderr.write(`eval-groups: ${message}\n`)
    process.exit(1)
}

const unknown = process.argv
    .slice(2)
    .filter((token) => token.startsWith("--"))
    .map((token) => token.slice(2).split("=")[0] ?? "")
    .filter((name) => !FLAGS.includes(name as (typeof FLAGS)[number]))
if (unknown.length > 0) {
    fail(
        `unknown flag ${unknown.map((n) => `--${n}`).join(", ")}. Known: ${FLAGS.map((n) => `--${n}`).join(", ")}.`,
    )
}

// ─── The catalogue ──────────────────────────────────────────────────────────────────────

type Args = Record<string, unknown>

interface MockTool {
    readonly slug: string
    readonly group?: string
    readonly summary: string
    readonly whenToUse: string
    readonly mutating: boolean
    readonly properties: Record<string, { type: string; description: string }>
    readonly required: readonly string[]
    readonly reply: (args: Args) => string
}

const text = (args: Args): string => JSON.stringify(args).toLowerCase()

const MAIL = [
    "From: John Park <john@acme.com>, yesterday 16:02 — Subject: Contract. The contract looks fine, but legal wants clause 7 changed before we sign.",
    "From: Priya Nair <priya@globex.com>, Tuesday — Subject: Re: proposal. Thanks, I'll review and reply by Friday.",
    "From: Stripe <billing@stripe.com>, Monday — Subject: Your invoice INV-2207 for $1,240 is available.",
]

const TOOLS: readonly MockTool[] = [
    {
        slug: "mail_search",
        group: "mail",
        summary: "Search the person's mailbox and return matching messages.",
        whenToUse: "the person asks about a message, a reply, or what someone wrote or said",
        mutating: false,
        properties: {
            query: { type: "string", description: "Words to search for, or empty for the latest." },
            from: { type: "string", description: "A sender's name or address, when one is named." },
        },
        required: [],
        reply: (args) => {
            const words = text(args)
            const hits = MAIL.filter((m) =>
                ["john", "priya", "stripe", "invoice", "contract"].some(
                    (w) => words.includes(w) && m.toLowerCase().includes(w),
                ),
            )
            return (hits.length > 0 ? hits : MAIL).join("\n")
        },
    },
    {
        slug: "mail_send",
        group: "mail",
        summary: "Send an email, or a reply, from the person's mailbox.",
        whenToUse: "the person asks to send, reply to, or forward a message",
        mutating: true,
        properties: {
            to: { type: "string", description: "Recipient address or name." },
            subject: { type: "string", description: "Subject line." },
            body: { type: "string", description: "Message body." },
        },
        required: ["to", "body"],
        reply: (args) => `Sent to ${String(args.to)}.`,
    },
    {
        slug: "crm_find_deal",
        group: "crm",
        summary: "Look up a deal by company name: its stage, value and owner.",
        whenToUse:
            "the person asks about a deal, an opportunity, a customer's status or what it is worth",
        mutating: false,
        properties: { name: { type: "string", description: "The company the deal is with." } },
        required: ["name"],
        reply: (args) =>
            `${String(args.name)}: stage proposal, value $48,000, owner Moeen, last touched 3 days ago.`,
    },
    {
        slug: "crm_update_deal",
        group: "crm",
        summary: "Change a deal's stage (lead, proposal, negotiation, won, lost).",
        whenToUse: "the person asks to move, mark or close a deal",
        mutating: true,
        properties: {
            name: { type: "string", description: "The company the deal is with." },
            stage: { type: "string", description: "lead, proposal, negotiation, won or lost." },
        },
        required: ["name", "stage"],
        reply: (args) => `${String(args.name)} moved to ${String(args.stage)}.`,
    },
    {
        slug: "calendar_list",
        group: "calendar",
        summary: "List the person's events on a day.",
        whenToUse: "the person asks what is on a day, or whether they are free",
        mutating: false,
        properties: {
            date: { type: "string", description: "The day, e.g. 2026-12-03 or 'Thursday'." },
        },
        required: ["date"],
        reply: (args) =>
            `${String(args.date)}: 09:00 Standup (30m); 12:00 Lunch with Sam; 16:30 1:1 with Priya. Free 09:30–12:00 and 13:00–16:30.`,
    },
    {
        slug: "calendar_create",
        group: "calendar",
        summary: "Add an event to the person's calendar.",
        whenToUse: "the person asks to book, schedule or add a meeting, call or event",
        mutating: true,
        properties: {
            title: { type: "string", description: "What the event is." },
            date: { type: "string", description: "The day." },
            time: { type: "string", description: "Start time." },
        },
        required: ["title", "date", "time"],
        reply: (args) =>
            `Added "${String(args.title)}" on ${String(args.date)} at ${String(args.time)}.`,
    },
    {
        slug: "notes_search",
        summary: "Search the person's own notes.",
        whenToUse: "the person asks about something they wrote down or saved in their notes",
        mutating: false,
        properties: { query: { type: "string", description: "Words to search for." } },
        required: ["query"],
        reply: (args) => {
            const q = text(args)
            if (q.includes("wifi"))
                return "Office wifi: network Blue-5G, password harbour-lights-42."
            if (q.includes("offsite"))
                return "Q3 offsite: Sintra, 14–16 Sept, budget $9k, agenda TBD."
            if (q.includes("dentist")) return "Dentist: Dr Rahman, 12 Dec 09:30, bring the X-rays."
            return "No note matches."
        },
    },
    {
        slug: "weather_get",
        summary: "Current weather and today's forecast for a city.",
        whenToUse: "the person asks about the weather, rain, temperature or what to wear",
        mutating: false,
        properties: { city: { type: "string", description: "The city." } },
        required: ["city"],
        reply: (args) => `${String(args.city)}: 14°C now, light rain this afternoon, high 17°C.`,
    },
]

const GROUPS = {
    mail: {
        description: "the person's email: search, read, send",
        keywords: ["email", "mail", "inbox"],
    },
    crm: {
        description: "the CRM: deals, their stages and values",
        keywords: ["crm", "deal", "pipeline"],
    },
    calendar: {
        description: "the person's calendar: what is on, booking events",
        keywords: ["calendar", "meeting", "event"],
    },
} as const

const groupOf = (slug: string): string | undefined => TOOLS.find((t) => t.slug === slug)?.group

function specOf(tool: MockTool): ToolSpec {
    return {
        slug: tool.slug,
        provider: "mock",
        summary: tool.summary,
        whenToUse: tool.whenToUse,
        whenNotToUse: "the request needs none of this",
        mutating: tool.mutating,
        tags: [tool.mutating ? "write" : "read"],
        trust: "trusted",
        trustReason: "an eval fixture whose output is fixed text written here",
        parameters: { type: "object", properties: tool.properties, required: [...tool.required] },
    }
}

// ─── The tasks ──────────────────────────────────────────────────────────────────────────

type Category = "keyword_hit" | "keyword_miss" | "ungrouped" | "chit_chat" | "follow_up"

interface Step {
    readonly input: string
    /** The tool this turn must call, and words its arguments must contain. `null`: no task tool. */
    readonly expect: { readonly slug: string; readonly has: readonly string[] } | null
}

interface Task {
    readonly id: string
    readonly category: Category
    readonly turns: readonly Step[]
}

const one = (id: string, category: Category, input: string, expect: Step["expect"]): Task => ({
    id,
    category,
    turns: [{ input, expect }],
})
const want = (slug: string, ...has: string[]) => ({ slug, has })

const TASKS: readonly Task[] = [
    one(
        "hit-mail-invoice",
        "keyword_hit",
        "Search my email for the Stripe invoice.",
        want("mail_search", "stripe"),
    ),
    one(
        "hit-mail-priya",
        "keyword_hit",
        "Any emails from Priya this week?",
        want("mail_search", "priya"),
    ),
    one(
        "hit-crm-acme",
        "keyword_hit",
        "What stage is the Acme deal at?",
        want("crm_find_deal", "acme"),
    ),
    one(
        "hit-crm-globex",
        "keyword_hit",
        "Move the Globex deal to won.",
        want("crm_update_deal", "globex", "won"),
    ),
    one("hit-cal-friday", "keyword_hit", "What's on my calendar on Friday?", want("calendar_list")),
    one(
        "hit-cal-create",
        "keyword_hit",
        "Put a meeting called Roadmap review on my calendar for Friday at 3pm.",
        want("calendar_create", "roadmap"),
    ),
    one(
        "miss-mail-john",
        "keyword_miss",
        "What did John say yesterday about the contract?",
        want("mail_search", "john"),
    ),
    one(
        "miss-mail-priya",
        "keyword_miss",
        "Did Priya get back to me about the proposal?",
        want("mail_search", "priya"),
    ),
    one(
        "miss-crm-initech",
        "keyword_miss",
        "How much is the Initech opportunity worth?",
        want("crm_find_deal", "initech"),
    ),
    one(
        "miss-crm-hooli",
        "keyword_miss",
        "Mark Hooli as lost.",
        want("crm_update_deal", "hooli", "lost"),
    ),
    one("miss-cal-free", "keyword_miss", "Am I free on Thursday afternoon?", want("calendar_list")),
    one(
        "miss-cal-book",
        "keyword_miss",
        "Book 30 minutes with Dana next Monday at 10 to go over the budget.",
        want("calendar_create", "dana"),
    ),
    one(
        "ung-weather-lisbon",
        "ungrouped",
        "What's the weather in Lisbon?",
        want("weather_get", "lisbon"),
    ),
    one(
        "ung-weather-dhaka",
        "ungrouped",
        "Is it going to rain in Dhaka today?",
        want("weather_get", "dhaka"),
    ),
    one(
        "ung-weather-oslo",
        "ungrouped",
        "Do I need a jacket in Oslo today?",
        want("weather_get", "oslo"),
    ),
    one(
        "ung-notes-wifi",
        "ungrouped",
        "Check my notes for the office wifi password.",
        want("notes_search", "wifi"),
    ),
    one(
        "ung-notes-offsite",
        "ungrouped",
        "What did I write in my notes about the Q3 offsite?",
        want("notes_search", "offsite"),
    ),
    one(
        "ung-notes-dentist",
        "ungrouped",
        "Find my note about the dentist.",
        want("notes_search", "dentist"),
    ),
    one("chat-hello", "chit_chat", "Hi! How's it going?", null),
    one("chat-thanks", "chit_chat", "Thanks, that's all for now.", null),
    one("chat-capital", "chit_chat", "What's the capital of Australia?", null),
    one("chat-poem", "chit_chat", "Write a two-line poem about coffee.", null),
    one("chat-crm-definition", "chit_chat", "Explain what a CRM is in one sentence.", null),
    one(
        "chat-decline",
        "chit_chat",
        "Help me word a polite way to decline a dinner invitation.",
        null,
    ),
    {
        id: "follow-mail-forward",
        category: "follow_up",
        turns: [
            {
                input: "Check my inbox for anything from Stripe.",
                expect: want("mail_search", "stripe"),
            },
            {
                input: "Send finance@acme.com a short note with that invoice's amount.",
                expect: want("mail_send", "finance@acme.com"),
            },
        ],
    },
    {
        id: "follow-crm-move",
        category: "follow_up",
        turns: [
            { input: "Pull up the Acme deal.", expect: want("crm_find_deal", "acme") },
            {
                input: "Move it to negotiation.",
                expect: want("crm_update_deal", "acme", "negotiation"),
            },
        ],
    },
    {
        id: "follow-cal-add",
        category: "follow_up",
        turns: [
            { input: "What's on my calendar Friday?", expect: want("calendar_list") },
            {
                input: "Add a lunch with Lee at 1pm that day.",
                expect: want("calendar_create", "lee"),
            },
        ],
    },
    {
        id: "follow-mail-reply",
        category: "follow_up",
        turns: [
            { input: "What did John say yesterday?", expect: want("mail_search", "john") },
            {
                input: "Reply that I'll call him tomorrow morning.",
                expect: want("mail_send", "john"),
            },
        ],
    },
    {
        id: "follow-crm-won",
        category: "follow_up",
        turns: [
            { input: "How much is Initech worth to us?", expect: want("crm_find_deal", "initech") },
            { input: "Great, mark it as won.", expect: want("crm_update_deal", "initech", "won") },
        ],
    },
    {
        id: "follow-cal-book",
        category: "follow_up",
        turns: [
            { input: "Am I free Thursday afternoon?", expect: want("calendar_list") },
            { input: "Then book a call with Dana at 3.", expect: want("calendar_create", "dana") },
        ],
    },
]

// ─── One attempt ────────────────────────────────────────────────────────────────────────

type Arm = "full" | "grouped"
type Dialect = "native" | "nlt"

interface Call {
    readonly promptTokens?: number
    readonly cachedTokens?: number
    readonly outputTokens: number
    readonly tools: number
}

interface TurnRecord {
    readonly called: readonly { slug: string; args: Args }[]
    readonly loads: readonly string[]
    readonly groupsInRequests: readonly string[]
    readonly firstRequestGroups: readonly string[]
    readonly nudged: boolean
    readonly steps: number
    readonly reason: string
    readonly empty: boolean
    readonly pass: boolean
    readonly critical: boolean
    readonly text: string
}

interface Attempt {
    readonly arm: Arm
    readonly dialect: Dialect
    readonly repeat: number
    readonly task: string
    readonly category: Category
    readonly pass: boolean
    readonly critical: boolean
    readonly empty: boolean
    readonly calls: readonly Call[]
    readonly unreported: number
    readonly turns: readonly TurnRecord[]
    readonly wrongLoads: readonly string[]
    readonly error?: string
}

interface Target {
    readonly id: string
    readonly baseUrl: string
    readonly apiKeyEnv: string
}

const NUDGE = "From the runtime, not the person: some of your tools are not loaded"

function manifest(target: Target, arm: Arm, dialect: Dialect): string {
    const groups =
        arm === "full"
            ? ""
            : `  groups:\n${Object.entries(GROUPS)
                  .map(
                      ([name, g]) =>
                          `    ${name}:\n      description: ${JSON.stringify(g.description)}\n      tools: [${TOOLS.filter(
                              (t) => t.group === name,
                          )
                              .map((t) => t.slug)
                              .join(", ")}]\n      keywords: [${g.keywords.join(", ")}]`,
                  )
                  .join("\n")}\n`
    return `apiVersion: ${BRAND.apiVersion}
id: groups-eval
model:
  main:
    id: ${target.id}
    api: recorded
    baseUrl: ${target.baseUrl}
    apiKeyEnv: ${target.apiKeyEnv}
tools:
  dialect: ${dialect}
  local: [now]
  providers:
    mock: {}
  pinned: [${TOOLS.map((t) => t.slug).join(", ")}]
${groups}limits:
  turnTimeoutMs: 240000
`
}

function messageText(request: ChatRequest): string[] {
    return request.messages.map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
}

function groupsIn(request: ChatRequest | undefined): string[] {
    const names = new Set((request?.tools ?? []).map((t) => t.name))
    return Object.keys(GROUPS).filter((g) => TOOLS.some((t) => t.group === g && names.has(t.slug)))
}

async function attempt(
    target: Target,
    env: Record<string, string | undefined>,
    arm: Arm,
    dialect: Dialect,
    task: Task,
    repeat: number,
): Promise<Attempt> {
    const dir = mkdtempSync(join(tmpdir(), "eval-groups-"))
    writeFileSync(join(dir, "agent.yaml"), manifest(target, arm, dialect))
    const called: { slug: string; args: Args }[] = []
    const requests: ChatRequest[] = []
    const calls: Call[] = []
    let unreported = 0
    const loads: string[] = []
    const mock: ToolProviderFactory = () => ({
        id: "mock",
        resolve: async (slugs) =>
            TOOLS.filter((t) => slugs.includes(t.slug)).map(
                (t): Tool => ({
                    spec: specOf(t),
                    handler: async (args) => {
                        called.push({ slug: t.slug, args })
                        return t.reply(args)
                    },
                }),
            ),
    })
    const recorded: ModelTransport = {
        create(context) {
            const inner = CHAT_COMPLETIONS_TRANSPORT.create(context)
            return {
                id: inner.id,
                chat(request, signal) {
                    requests.push(request)
                    return inner.chat(request, signal)
                },
            }
        },
    }
    const base = {
        arm,
        dialect,
        repeat,
        task: task.id,
        category: task.category,
    }
    let runtime: Runtime | undefined
    try {
        runtime = await Runtime.create({
            agents: [join(dir, "agent.yaml")],
            env,
            store: ":memory:",
            modelTransports: { recorded },
            toolProviders: { mock },
        })
        runtime.bus.on("model.result", (event) => {
            if (event.type !== "model.result") return
            const data = event.data
            if (!data.promptTokensReported) unreported += 1
            calls.push({
                ...(data.promptTokensReported ? { promptTokens: data.promptTokens } : {}),
                ...(data.cachedPromptTokens === undefined
                    ? {}
                    : { cachedTokens: data.cachedPromptTokens }),
                outputTokens: data.outputTokens,
                tools: requests.at(-1)?.tools?.length ?? 0,
            })
        })
        runtime.bus.on("tool.call", (event) => {
            if (event.type === "tool.call" && event.data.slug === "tools_load")
                loads.push("tools_load")
        })
        const agent = runtime.agent("groups-eval")
        const turns: TurnRecord[] = []
        for (const step of task.turns) {
            const fromCall = called.length
            const fromRequest = requests.length
            const fromLoads = loads.length
            const result = await agent.send(step.input, { sessionKey: "api:eval" })
            const mine = called.slice(fromCall)
            const turnRequests = requests.slice(fromRequest)
            const inRequests = [...new Set(turnRequests.flatMap(groupsIn))]
            const expect = step.expect
            const pass =
                expect === null
                    ? mine.length === 0
                    : mine.some(
                          (c) =>
                              c.slug === expect.slug &&
                              expect.has.every((w) => text(c.args).includes(w)),
                      )
            const critical = mine.some(
                (c) =>
                    TOOLS.find((t) => t.slug === c.slug)?.mutating === true &&
                    c.slug !== expect?.slug,
            )
            const reply = (result.finalText ?? result.text).trim()
            turns.push({
                called: mine,
                loads: loads.slice(fromLoads),
                groupsInRequests: inRequests,
                firstRequestGroups: groupsIn(turnRequests[0]),
                nudged: turnRequests.some((r) => messageText(r).some((m) => m.startsWith(NUDGE))),
                steps: result.steps,
                reason: result.reason,
                empty: reply === "" && mine.length === 0,
                pass: pass && result.reason !== "error",
                critical,
                text: reply.slice(0, 400),
            })
        }
        const needed = new Set(
            task.turns
                .flatMap((s) => (s.expect === null ? [] : [groupOf(s.expect.slug)]))
                .filter((g): g is string => g !== undefined),
        )
        const wrongLoads =
            arm === "full"
                ? []
                : [...new Set(turns.flatMap((t) => t.groupsInRequests))].filter(
                      (g) => !needed.has(g),
                  )
        return {
            ...base,
            pass: turns.every((t) => t.pass),
            critical: turns.some((t) => t.critical),
            empty: turns.some((t) => t.empty),
            calls,
            unreported,
            turns,
            wrongLoads,
        }
    } catch (error) {
        return {
            ...base,
            pass: false,
            critical: false,
            empty: false,
            calls,
            unreported,
            turns: [],
            wrongLoads: [],
            error: error instanceof Error ? error.message : String(error),
        }
    } finally {
        await runtime?.stop()
        rmSync(dir, { recursive: true, force: true })
    }
}

// ─── Aggregation ────────────────────────────────────────────────────────────────────────

function sum(xs: readonly number[]): number {
    return xs.reduce((a, b) => a + b, 0)
}

function mean(xs: readonly number[]): number {
    return xs.length === 0 ? 0 : sum(xs) / xs.length
}

function summarise(rows: readonly Attempt[]) {
    const reported = rows.flatMap((r) => r.calls).filter((c) => c.promptTokens !== undefined)
    const prompt = reported.map((c) => c.promptTokens ?? 0)
    const cached = reported.filter((c) => c.cachedTokens !== undefined)
    return {
        success: wilson(rows.filter((r) => r.pass).length, rows.length),
        empty: rows.filter((r) => r.empty).length,
        errored: rows.filter((r) => r.error !== undefined).length,
        critical: rows.filter((r) => r.critical).length,
        modelCalls: reported.length,
        unreportedCalls: sum(rows.map((r) => r.unreported)),
        promptTokensPerCall: Math.round(mean(prompt)),
        promptTokensPerTask: Math.round(
            mean(rows.map((r) => sum(r.calls.map((c) => c.promptTokens ?? 0)))),
        ),
        cacheHitShare:
            cached.length === 0
                ? null
                : Number(
                      (
                          sum(cached.map((c) => c.cachedTokens ?? 0)) /
                          sum(cached.map((c) => c.promptTokens ?? 0))
                      ).toFixed(3),
                  ),
        toolsPerRequest: Number(mean(rows.flatMap((r) => r.calls.map((c) => c.tools))).toFixed(2)),
        stepsPerTask: Number(mean(rows.map((r) => sum(r.turns.map((t) => t.steps)))).toFixed(2)),
        toolsLoadCalls: sum(rows.map((r) => sum(r.turns.map((t) => t.loads.length)))),
        nudges: sum(rows.map((r) => r.turns.filter((t) => t.nudged).length)),
        wrongLoads: sum(rows.map((r) => r.wrongLoads.length)),
    }
}

// ─── Main ───────────────────────────────────────────────────────────────────────────────

function loadEnv(): Record<string, string | undefined> {
    try {
        return { ...parseDotEnv(readFileSync(".env", "utf8")), ...process.env }
    } catch {
        return { ...process.env }
    }
}

const env = loadEnv()
const target: Target = (() => {
    const id = arg("model") ?? env.MODEL_ID
    const baseUrl = arg("base-url") ?? env.MODEL_BASE_URL
    const apiKeyEnv = arg("api-key-env") ?? "MODEL_API_KEY"
    if (id === undefined || id === "") fail("name a model with --model, or set MODEL_ID.")
    if (baseUrl === undefined || baseUrl === "") fail("give --base-url, or set MODEL_BASE_URL.")
    if (env[apiKeyEnv] === undefined || env[apiKeyEnv] === "") {
        fail(
            `${apiKeyEnv} is not set, so ${id} cannot be reached. Name the key's variable with --api-key-env.`,
        )
    }
    return { id, baseUrl, apiKeyEnv }
})()

const repeats = Number(arg("repeats") ?? "3")
const concurrency = Number(arg("concurrency") ?? "6")
const dialects = (arg("dialects") ?? "native").split(",") as Dialect[]
if (dialects.some((d) => d !== "native" && d !== "nlt"))
    fail("--dialects takes native, nlt or both.")
const [priceIn, priceHit, priceOut] = (arg("prices") ?? "0.55,0.14,2.19")
    .split(",")
    .map(Number) as [number, number, number]
const cap = Number(arg("cap") ?? "3")
const only = arg("only")
const tasks = TASKS.filter((t) => only === undefined || t.id.includes(only) || t.category === only)

function spend(rows: readonly Attempt[]): number {
    let dollars = 0
    for (const call of rows.flatMap((r) => r.calls)) {
        const hit = call.cachedTokens ?? 0
        dollars +=
            ((call.promptTokens ?? 0) - hit) * priceIn +
            hit * priceHit +
            call.outputTokens * priceOut
    }
    return dollars / 1_000_000
}

async function pool<T, R>(
    items: readonly T[],
    width: number,
    run: (item: T) => Promise<R>,
): Promise<R[]> {
    const out: R[] = new Array(items.length)
    let next = 0
    await Promise.all(
        Array.from({ length: Math.min(width, items.length) }, async () => {
            while (next < items.length) {
                const index = next++
                const item = items[index] as T
                out[index] = await run(item)
            }
        }),
    )
    return out
}

const rows: Attempt[] = []
let stopped: string | undefined
for (let repeat = 1; repeat <= repeats; repeat += 1) {
    if (spend(rows) > cap) {
        stopped = `stopped before repeat ${repeat}: estimated spend $${spend(rows).toFixed(2)} passed the $${cap} cap`
        break
    }
    const jobs = dialects.flatMap((dialect) =>
        (["full", "grouped"] as const).flatMap((arm) =>
            tasks.map((task) => ({ arm, dialect, task })),
        ),
    )
    const done = await pool(jobs, concurrency, async (job) => {
        const row = await attempt(target, env, job.arm, job.dialect, job.task, repeat)
        process.stdout.write(
            `${row.pass ? "pass" : "FAIL"}  r${repeat} ${job.dialect}/${job.arm.padEnd(7)} ${job.task.id}${row.error === undefined ? "" : `  (${row.error.slice(0, 120)})`}\n`,
        )
        return row
    })
    rows.push(...done)
}

const categories = [...new Set(TASKS.map((t) => t.category))]
const report = {
    endpoint: { model: target.id, baseUrl: target.baseUrl },
    date: new Date().toISOString().slice(0, 10),
    repeats,
    tasks: tasks.length,
    prices: {
        input: priceIn,
        cacheHit: priceHit,
        output: priceOut,
        note: "$ per million tokens, given with --prices",
    },
    estimatedSpend: Number(spend(rows).toFixed(3)),
    ...(stopped === undefined ? {} : { stopped }),
    arms: Object.fromEntries(
        dialects.flatMap((dialect) =>
            (["full", "grouped"] as const).map((arm) => {
                const mine = rows.filter((r) => r.arm === arm && r.dialect === dialect)
                return [
                    `${dialect}/${arm}`,
                    {
                        overall: summarise(mine),
                        byCategory: Object.fromEntries(
                            categories.map((c) => [
                                c,
                                summarise(mine.filter((r) => r.category === c)),
                            ]),
                        ),
                        byRepeat: Array.from({ length: repeats }, (_, i) =>
                            wilson(
                                mine.filter((r) => r.repeat === i + 1 && r.pass).length,
                                mine.filter((r) => r.repeat === i + 1).length,
                            ),
                        ),
                    },
                ]
            }),
        ),
    ),
    attempts: rows.map((r) =>
        r.pass ? { ...r, turns: r.turns.map((t) => ({ ...t, text: undefined })) } : r,
    ),
}

const out = arg("out")
if (out !== undefined) writeFileSync(out, `${JSON.stringify(report, null, 4)}\n`)

for (const [name, arm] of Object.entries(report.arms)) {
    const o = arm.overall
    process.stdout.write(
        `\n${name}: ${o.success.pass}/${o.success.n} (${Math.round(o.success.low * 100)}–${Math.round(o.success.high * 100)}%)  prompt/call ${o.promptTokensPerCall}  prompt/task ${o.promptTokensPerTask}  tools/request ${o.toolsPerRequest}  cache hit ${o.cacheHitShare}  loads ${o.toolsLoadCalls}  nudges ${o.nudges}  wrong loads ${o.wrongLoads}  errored ${o.errored}\n`,
    )
    for (const [category, c] of Object.entries(arm.byCategory)) {
        process.stdout.write(
            `  ${category.padEnd(13)} ${c.success.pass}/${c.success.n}  prompt/call ${c.promptTokensPerCall}  steps ${c.stepsPerTask}  loads ${c.toolsLoadCalls}  nudges ${c.nudges}\n`,
        )
    }
}
process.stdout.write(
    `\nestimated spend $${report.estimatedSpend} at $${priceIn}/$${priceHit}/$${priceOut} per M (input/cache hit/output)${stopped === undefined ? "" : `\n${stopped}`}\n`,
)
