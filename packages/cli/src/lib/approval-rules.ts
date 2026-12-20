/**
 * The rule "Yes, don't ask again" writes, and whether rules already given cover a new question.
 *
 * Pure, and the policy question is answered by core's own `decidePolicy`, never re-derived here: a second
 * matcher is a second answer to "does this rule allow that command", and the one place those must agree
 * is between the card that offered a rule and the engine that will later apply it.
 *
 * The shape is decision 21.24: a command prefix per part of the command, `exec(git push:*)`. The exact
 * command asks again the moment an argument changes; the first word alone lets one `git status` allow
 * `git push --force`, so a verb tool with an option before its verb gets no rule at all. A part that redirects or substitutes a command gets no rule at all, because no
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

/**
 * One part's rule pattern, or `undefined` when no honest one exists for it. A verb tool's rule names the
 * verb (`git push:*`), or is the bare tool exactly (`make`) when it has no arguments. When an option or
 * anything else comes first (`git -C r status`) there is no rule: `exec(git:*)` would allow every git
 * command, the one rule 21.24 exists not to write, and `exec(git status:*)` would not match.
 */
function patternOf(fragment: string): string | undefined {
    if (hidesEffect(fragment)) return undefined
    const words = fragment.trim().split(/\s+/)
    const first = words[0]
    if (first === undefined || !PLAIN_WORD.test(first) || first.includes("=")) return undefined
    if (!VERB_TOOLS.has(first)) return `${first}:*`
    const second = words[1]
    if (second === undefined) return first
    if (second.startsWith("-") || !PLAIN_WORD.test(second)) return undefined
    return `${first} ${second}:*`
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
    const patterns: string[] = []
    for (const part of parts) {
        const pattern = patternOf(part)
        if (pattern === undefined) return undefined
        if (!patterns.includes(pattern)) patterns.push(pattern)
    }
    const rules = patterns.map((pattern) => `${slug}(${pattern})`)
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
