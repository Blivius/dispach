/**
 * Type-to-filter ranking for the wizard's long lists: 325 providers, a few hundred models on a gateway.
 *
 * Pure, and no dependency: fzf's package is 71 KB for what four tiers do here. An exact id wins, then a prefix, then a
 * substring, then the letters in order (`gpt5m` finds `gpt-5-mini`); ties keep the list's own order, which already
 * puts what most people pick first. A query that matches nothing returns nothing, so the caller can offer the typed
 * text itself as the answer.
 */

export interface FilterOption {
    readonly value: string
    readonly label: string
    readonly hint?: string
}

function rank(query: string, text: string): number | undefined {
    const haystack = text.toLowerCase()
    if (haystack === query) return 0
    if (haystack.startsWith(query)) return 1
    const at = haystack.indexOf(query)
    if (at >= 0) return 2 + at / 1000
    let from = 0
    for (const letter of query) {
        const found = haystack.indexOf(letter, from)
        if (found < 0) return undefined
        from = found + 1
    }
    return 3
}

export function filterOptions<T extends FilterOption>(options: readonly T[], query: string): T[] {
    const wanted = query.trim().toLowerCase()
    if (wanted === "") return [...options]
    const scored: { readonly option: T; readonly score: number; readonly at: number }[] = []
    options.forEach((option, at) => {
        const scores = [rank(wanted, option.value), rank(wanted, option.label)].filter(
            (score): score is number => score !== undefined,
        )
        if (scores.length > 0) scored.push({ option, score: Math.min(...scores), at })
    })
    return scored.sort((a, b) => a.score - b.score || a.at - b.at).map((entry) => entry.option)
}
