/**
 * Tool groups: pinned tools held out of the request until a conversation needs them (decision 18.2).
 *
 * A catalogue's schemas ride on every model call of every conversation, chit-chat included, and an agent
 * with a CRM and a mail account connected carries both whether the turn touches them or not. A group
 * moves those out of the request without moving them out of the agent:
 *
 * - **It is not tool search.** Decision 4.3 refuses search-then-execute because it is two hops. Every
 *   slug in a group is already pinned, so the working set is still fixed at load; the group only
 *   decides *when* it is in the request.
 * - **The harness chooses first, the way it chooses skills and knowledge.** A group loads when the
 *   person's message mentions one of its keywords, so the common case never asks the model to notice
 *   that it lacks something.
 * - **Once loaded, a group stays for the session.** Its activation is read back from the session
 *   itself — a person's message with a keyword, a call to one of its tools, a `tools_load` result — so
 *   the catalogue changes at most once per group per conversation, which is the prompt cache's price,
 *   and survives a restart with nothing stored.
 * - **`tools_load` is the backstop, not the mechanism.** Its description names every set that is not
 *   loaded and that this turn could load, so a request the keywords missed ("what did John say
 *   yesterday?") can still reach the mail tools in the same turn, one step later.
 * - **A set can wait for the thing it needs to exist (decision 18.9).** `loadAfter` names tools whose
 *   successful call loads it, from the next step of the same turn: the CRM's tools after the call that
 *   creates the CRM. Such a set loads no other way, because before that call its tools have nothing to
 *   act on — no keywords, and `tools_load` and the nudge never offer it. The load is read back from the
 *   runtime's own line at the start of that call's result, never from the call: a call that failed set
 *   nothing up, and counted, it left a session with tools that only refuse (live, 2026-12-05).
 *
 * Keywords match at the **start** of a word, where knowledge matches whole words. The two want
 * opposite errors: a knowledge entry that activates wrongly displaces a better one under a budget, while
 * a group that loads wrongly costs only its tokens — and one that fails to load costs a task.
 *
 * Every slug comparison goes through `normaliseSlug`, the registry's own rule, so a group spelled
 * `gmail_fetch_emails` holds back the tool the registry resolved as `GMAIL_FETCH_EMAILS`.
 */

import { isPersonAuthored } from "../context/compaction/stages.ts"
import { toolGroupEmpty, toolGroupNotAvailable, toolGroupUnknown } from "../errors.ts"
import { TOOLS_LOAD } from "../loop/phases.ts"
import type { ChatMessage } from "../model/provider.ts"
import { LOCAL_PROVIDER_ID } from "./local.ts"
import { normaliseSlug } from "./slug.ts"
import type { Tool } from "./types.ts"

export { TOOLS_LOAD }

export interface ToolGroup {
    readonly name: string
    readonly description: string
    readonly tools: readonly string[]
    readonly keywords: readonly string[]
    /** Tools whose successful call loads the set; empty for a set that loads on demand. */
    readonly loadAfter: readonly string[]
}

/** The manifest's `tools.groups`, in declared order. */
export function toolGroupsOf(
    config:
        | Readonly<
              Record<
                  string,
                  {
                      readonly description: string
                      readonly tools: readonly string[]
                      readonly keywords: readonly string[]
                      readonly loadAfter: readonly string[]
                  }
              >
          >
        | undefined,
): readonly ToolGroup[] {
    return Object.entries(config ?? {}).map(([name, group]) => ({
        name,
        description: group.description,
        tools: group.tools,
        keywords: group.keywords,
        loadAfter: group.loadAfter,
    }))
}

/** Whether `text` mentions `keyword` at the start of a word, ignoring case. */
export function mentionsKeyword(text: string, keyword: string): boolean {
    const haystack = text.toLowerCase()
    const needle = keyword.trim().toLowerCase()
    if (needle === "") return false
    let from = 0
    while (true) {
        const at = haystack.indexOf(needle, from)
        if (at === -1) return false
        const before = at === 0 ? "" : (haystack[at - 1] ?? "")
        if (!isWordChar(before)) return true
        from = at + 1
    }
}

function isWordChar(char: string): boolean {
    return char !== "" && /[\p{L}\p{N}]/u.test(char)
}

/**
 * The line a load leaves: what `tools_load` returns, and what the runtime writes first in the result of
 * a call that loaded a `loadAfter` set (`loadedAfterNote`). Read only off the result answering such a
 * call: native, the `tool` message answering its call id, opening with the sentence; NLT, an `ok` block
 * headed with that tool's slug in the observation after a step that called it. Read off any observation,
 * a fetched page or an email quoting the sentence would load a set for the session.
 */
const LOADED = /^Loaded the "([a-z][a-z0-9_-]*)" tools/
const NLT_OK = /^OBSERVATION (\S+) — ok\n/gm

/** The sets named by the lines a result opens with, one per line: a trigger may load more than one. */
function leadingLoads(text: string): readonly string[] {
    const names: string[] = []
    for (const line of text.split("\n")) {
        const match = LOADED.exec(line)
        if (match?.[1] === undefined) break
        names.push(match[1])
    }
    return names
}

/** NLT puts a call in the assistant's text; native in `toolCalls`. Both count. */
const NLT_ACTION = /^ACTION:\s*(\S+)/gm

/** Which sets a tool's result may report loading: `tools_load` any of them, a trigger only its own. */
type Reports = (name: string) => boolean

/**
 * The groups a turn starts with: those whose keywords the input mentions, and those the session has
 * already loaded — read from what it said and did, so it holds across turns and restarts.
 *
 * A `loadAfter` set counts only on the runtime's line at the start of its tool's result, never on the
 * call: a stored tool message has no success flag, and a call that failed set nothing up. Counted on the
 * call, a `crm_connect` refused over a taken name left every later turn of that conversation with the
 * CRM's tools, each of them refusing "There is no CRM yet" (live, 2026-12-05).
 */
export function activeToolGroups(
    groups: readonly ToolGroup[],
    input: string,
    history: readonly ChatMessage[],
): ReadonlySet<string> {
    if (groups.length === 0) return new Set()
    const said = [input]
    const called = new Set<string>()
    const loaded = new Set<string>()
    const reports = (slug: string): Reports | undefined => {
        const tool = normaliseSlug(slug)
        if (tool === normaliseSlug(TOOLS_LOAD)) return () => true
        const own = groups
            .filter((group) => group.loadAfter.some((after) => normaliseSlug(after) === tool))
            .map((group) => group.name)
        return own.length === 0 ? undefined : (name) => own.includes(name)
    }
    /** Native call ids whose answer may carry the line, so only those answers are read for it. */
    const loadCalls = new Map<string, Reports>()
    /** The tools the last NLT step called whose observation block may carry the line. */
    let nltLoads = new Map<string, Reports>()
    for (const message of history) {
        // The person's words only. A runtime note is `user`-role too, and the missed-set nudge names
        // every unloaded set with its description — counted here, one nudge loaded them all for good.
        if (isPersonAuthored(message)) said.push(message.content)
        for (const call of message.toolCalls ?? []) {
            called.add(normaliseSlug(call.name))
            const may = reports(call.name)
            if (may !== undefined) loadCalls.set(call.id, may)
        }
        if (message.role === "assistant" && message.origin === "call") {
            nltLoads = new Map()
            for (const match of message.content.matchAll(NLT_ACTION)) {
                if (match[1] === undefined) continue
                called.add(normaliseSlug(match[1]))
                const may = reports(match[1])
                if (may !== undefined) nltLoads.set(normaliseSlug(match[1]), may)
            }
        }
        if (message.role === "tool") {
            const may =
                message.toolCallId === undefined ? undefined : loadCalls.get(message.toolCallId)
            for (const name of may === undefined ? [] : leadingLoads(message.content)) {
                if (may?.(name) === true) loaded.add(name)
            }
        } else if (message.origin === "observation" && nltLoads.size > 0) {
            // ponytail: a fenced page in the same observation as a real load could still forge a block
            // at line start; closing that needs the observation stored per result.
            for (const match of message.content.matchAll(NLT_OK)) {
                const may =
                    match[1] === undefined ? undefined : nltLoads.get(normaliseSlug(match[1]))
                if (may === undefined) continue
                for (const name of leadingLoads(
                    message.content.slice(match.index + match[0].length),
                )) {
                    if (may(name)) loaded.add(name)
                }
            }
            nltLoads = new Map()
        }
    }
    const active = new Set<string>()
    for (const group of groups) {
        if (
            loaded.has(group.name) ||
            group.tools.some((tool) => called.has(normaliseSlug(tool))) ||
            said.some((text) => group.keywords.some((keyword) => mentionsKeyword(text, keyword)))
        ) {
            active.add(group.name)
        }
    }
    return active
}

/**
 * A reply that says the agent has nothing, cannot see or check something, or offers to go and look.
 *
 * The shape of a miss: the keywords did not load the set that held the answer and the model did not load
 * it either, so it answered from what it had. Matched on the reply because that is the only place a miss
 * shows — the model never says "I lack the Gmail tools", it says "I don't have anything from John" or
 * "want me to search your mailbox?". Broad on purpose: a false match costs one extra step, a missed one
 * leaves a wrong answer standing.
 */
const MISSED =
    /\b(?:i\s+(?:do\s+not|don['’]t|didn['’]t|did\s+not)\s+(?:have|see|find|know)|i\s+(?:can['’]t|cannot|can\s+not|couldn['’]t|could\s+not|was\s+not\s+able\s+to|wasn['’]t\s+able\s+to|am\s+unable\s+to|['’]m\s+unable\s+to|am\s+not\s+able\s+to|['’]m\s+not\s+able\s+to)\s+(?:find|see|access|check|search|look|read|open|get|reach|tell)|(?:no|don['’]t\s+have)\s+access|nothing\s+(?:from|about|on|in|for|matching)|no\s+(?:record|mention|sign|trace|information|details?|messages?|emails?|mail|results?)\s+(?:of|from|about|on|for|matching)|(?:i\s+can|i\s+could|want\s+me\s+to|shall\s+i|should\s+i|would\s+you\s+like\s+me\s+to)\s+(?:search|check|look|pull|fetch|go\s+through))/i

/** Whether a reply reads as a miss (see `MISSED`). An empty reply is the silence nudge's, not this. */
export function readsAsMissed(text: string): boolean {
    const visible = text.trim()
    return visible !== "" && MISSED.test(visible)
}

/** The note sent once when a reply reads as a miss while sets are still unloaded. */
export function missedSetNote(notLoaded: readonly ToolGroup[]): string {
    const listed = notLoaded.map((group) => `${group.name} (${group.description})`).join("; ")
    return `From the runtime, not the person: that reply was held, so the person has not seen it. Some of your tools are not loaded — ${listed}. If the answer could be in one of these, load it with ${TOOLS_LOAD} and look before you reply. If none of them could hold it, give the person your answer. Either way, write your whole answer as the first reply they will read, and never refer to the held one.`
}

/** The slugs held back while `active` is all that is loaded, normalised (see `normaliseSlug`). */
export function withheldSlugs(
    groups: readonly ToolGroup[],
    active: ReadonlySet<string>,
): ReadonlySet<string> {
    return new Set(
        groups
            .filter((group) => !active.has(group.name))
            .flatMap((group) => group.tools.map(normaliseSlug)),
    )
}

/**
 * The groups this turn could actually load: at least one of the group's tools is in `available`, the
 * catalogue the turn is allowed before any group is withheld (normalised slugs).
 *
 * A set whose every tool the turn's allowlist removed — the owner's own mail in a turn that is not the
 * owner's — is not offered by `tools_load` and not named by the nudge: offering it sent the model to load
 * it, nothing came back, and the load was still recorded.
 */
export function reachableGroups(
    groups: readonly ToolGroup[],
    available: ReadonlySet<string>,
): readonly ToolGroup[] {
    // A `loadAfter` set is never offered: loaded before its tool ran, its tools have nothing to act on.
    return groups.filter(
        (group) =>
            group.loadAfter.length === 0 &&
            group.tools.some((tool) => available.has(normaliseSlug(tool))),
    )
}

/**
 * The sets that `slugs` — the tools whose calls just succeeded — load (decision 18.9), among those
 * not loaded yet. Compared the registry's way, as every slug in a group is.
 */
export function setsLoadedAfter(
    groups: readonly ToolGroup[],
    loaded: ReadonlySet<string>,
    slugs: readonly string[],
): readonly ToolGroup[] {
    const ran = new Set(slugs.map(normaliseSlug))
    return groups.filter(
        (group) =>
            !loaded.has(group.name) && group.loadAfter.some((tool) => ran.has(normaliseSlug(tool))),
    )
}

/**
 * The line the runtime puts at the start of the call that loaded `name` (decision 18.9). It opens the
 * way `tools_load`'s result does, so `activeToolGroups` reads both with one pattern — and it is the
 * only evidence of the load a later turn has, since a stored tool message carries no success flag.
 */
export function loadedAfterNote(name: string): string {
    return `Loaded the "${name}" tools after this call. They are in your tool list from your next step in this turn.`
}

/**
 * The backstop: loads a set the keywords missed, for the rest of this turn and the session.
 *
 * Its description is the only place the model learns the withheld sets exist, so it names each one
 * with what it is for. "When not to" comes first and concretely, for the reason `phase_set`'s does: a
 * model told that more tools exist elsewhere reads it as an instruction to fetch them, and a greeting
 * that loads the CRM spends exactly what the group exists to save.
 */
export function toolsLoadTool(notLoaded: readonly ToolGroup[]): Tool {
    const names = notLoaded.map((group) => group.name)
    const listed = notLoaded.map((group) => `${group.name} (${group.description})`).join("; ")
    return {
        spec: {
            slug: TOOLS_LOAD,
            provider: LOCAL_PROVIDER_ID,
            // The second sentence is written against a measured miss (2026-11-26): asked "what did John
            // say yesterday?" with Gmail not loaded, the model answered from memory that it had nothing
            // and offered to search, where with every tool loaded it searched. Saying "I have nothing"
            // without looking is the one outcome that is a wrong answer rather than a slower one.
            summary: `Loads a set of your tools that is not in your list yet. Not loaded: ${listed}. Before telling the person you have nothing, cannot see something or cannot check it, load the set where the answer could be and look.`,
            whenToUse:
                "the request needs a tool from one of the sets named here, or asks about something that could be in one of them (a message, a deal, an event) — load that set, then use its tools in your next step of this turn",
            whenNotToUse:
                "the tools you already have can do it, or the person only wants an answer, an opinion or a draft that needs nothing from these sets",
            mutating: false,
            tags: ["read", "control"],
            parameters: {
                type: "object",
                properties: {
                    group: {
                        type: "string",
                        description: "The set to load.",
                        enum: names,
                    },
                },
                required: ["group"],
            },
        },
        async handler(args, context) {
            const name = typeof args.group === "string" ? args.group.trim() : ""
            if (!names.includes(name)) throw toolGroupUnknown(name, names)
            if (context.loadToolGroup === undefined) throw toolGroupNotAvailable()
            const slugs = await context.loadToolGroup(name)
            // Nothing reachable: an error, never the marker. A "Loaded" line for an empty load would
            // be read back next turn as a set this session has, and offered as loaded for good.
            if (slugs.length === 0) throw toolGroupEmpty(name)
            // Carries the marker `activeToolGroups` reads, so the set stays loaded next turn.
            return `Loaded the "${name}" tools: ${slugs.join(", ")}. They are in your tool list from your next step in this turn.`
        },
    }
}
