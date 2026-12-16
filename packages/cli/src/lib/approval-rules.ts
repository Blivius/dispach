/**
 * The rule "Yes, don't ask again" writes, and whether rules already given cover a new question.
 *
 * Pure, and the policy question is answered by core's own `decidePolicy`, never re-derived here: a second
 * matcher is a second answer to "does this rule allow that command", and the one place those must agree
 * is between the card that offered a rule and the engine that will later apply it.
 *
 * The shape is decision 21.24: a command prefix per part of the command, `exec(git push:*)`. The exact
 * command asks again the moment an argument changes; the first word alone lets one `git status` allow
 * `git push --force`. A part that redirects or substitutes a command gets no rule at all, because no
 * pattern rule can cover it (21.25) — offering one would be offering a rule that does nothing.
 */

import { DEFAULT_POLICY, decidePolicy, hidesEffect, subcommands } from "@dispach/core"

/** The tools whose second word is the verb, so the rule names both: `git push`, not `git`. */
const VERB_TOOLS = new Set([
    "git",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "npx",
    "bunx",
    "docker",
    "podman",
    "kubectl",
    "cargo",
    "go",
    "pip",
    "uv",
    "brew",
    "apt",
    "apt-get",
    "gh",
    "make",
    "systemctl",
    "launchctl",
    "terraform",
    "aws",
    "gcloud",
])

/** A word that can begin a rule: no quoting, no expansion, no assignment, no glob. */
const PLAIN_WORD = /^[A-Za-z0-9_./@+-]+$/

/** One part's prefix, or `undefined` when no honest prefix exists for it. */
function prefixOf(fragment: string): string | undefined {
    if (hidesEffect(fragment)) return undefined
    const words = fragment.trim().split(/\s+/)
    const first = words[0]
    if (first === undefined || !PLAIN_WORD.test(first) || first.includes("=")) return undefined
    const second = words[1]
    if (
        VERB_TOOLS.has(first) &&
        second !== undefined &&
        !second.startsWith("-") &&
        PLAIN_WORD.test(second)
    ) {
        return `${first} ${second}`
    }
    return first
}

/**
 * The rules that would stop this question being asked again, or `undefined` when there are none worth
 * offering. A tool with nothing to match (`memory_forget`) gets its bare name; a shell command gets one
 * prefix rule per part, and nothing at all unless every part gets one — a rule that covers half of
 * `a && b` would be saved and then never apply.
 */
export function alwaysRules(
    slug: string,
    match: string | undefined,
): readonly string[] | undefined {
    // A tool name no rule can spell (a script file with a space in it) gets no offer: the host would
    // refuse to save that rule.
    if (match === undefined) return rulesCover([slug], slug, match) ? [slug] : undefined
    const parts = subcommands(match)
    if (parts.length === 0) return undefined
    const prefixes: string[] = []
    for (const part of parts) {
        const prefix = prefixOf(part)
        if (prefix === undefined) return undefined
        if (!prefixes.includes(prefix)) prefixes.push(prefix)
    }
    const rules = prefixes.map((prefix) => `${slug}(${prefix}:*)`)
    // Checked with the engine rather than trusted: a rule offered for a question it would not answer is
    // the one thing this function must never return.
    return rulesCover(rules, slug, match) ? rules : undefined
}

/** Whether `rules` allow this call, as the policy engine would decide it. */
export function rulesCover(
    rules: readonly string[],
    slug: string,
    match: string | undefined,
): boolean {
    if (rules.length === 0) return false
    return (
        decidePolicy(
            { ...DEFAULT_POLICY, mode: "ask", allow: rules },
            match === undefined ? { slug } : { slug, match },
        ).effect === "allow"
    )
}

/** `existing` with `added` appended, each rule once, order kept. */
export function mergeRules(
    existing: readonly string[],
    added: readonly string[],
): readonly string[] {
    return [...existing, ...added.filter((rule) => !existing.includes(rule))]
}
