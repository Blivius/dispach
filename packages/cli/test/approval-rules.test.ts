/**
 * The rule "Yes, don't ask again" writes (decision 21.24). Every expectation is also checked against the
 * policy engine, because the one thing this must never produce is a rule that would not answer the
 * question it was offered for.
 */

import { describe, expect, test } from "bun:test"
import { alwaysRules, mergeRules, rulesCover } from "#lib/approval-rules"

describe("the prefix a rule names", () => {
    test("a verb tool names its verb, anything else its first word", () => {
        expect(alwaysRules("exec", "git push origin main")).toEqual(["exec(git push:*)"])
        expect(alwaysRules("exec", "npm run build -- --watch")).toEqual(["exec(npm run:*)"])
        expect(alwaysRules("exec", "make")).toEqual(["exec(make)"])
        expect(alwaysRules("exec", "python3 script.py")).toEqual(["exec(python3:*)"])
    })

    test("a verb tool with no verb first gets no rule, never one for the whole tool", () => {
        // `exec(git:*)` would allow `git push --force`, and through a planted config every git command
        // runs a program (21.61), so one answer to `git -C r status` must not grant them all.
        for (const command of [
            "git --no-pager log",
            "git -C repo status",
            "git -c core.pager=cat log",
            "npm --prefix app publish",
            "docker -H tcp://x run alpine",
            "git $SUB",
            "ls && git -C repo status",
        ]) {
            expect(alwaysRules("exec", command)).toBeUndefined()
        }
    })

    test("a bare verb tool gets the exact command, which allows no verb", () => {
        const rules = alwaysRules("exec", "make") ?? []
        expect(rulesCover(rules, "exec", "make")).toBe(true)
        expect(rulesCover(rules, "exec", "make install")).toBe(false)
        expect(rulesCover(alwaysRules("exec", "git") ?? [], "exec", "git push --force")).toBe(false)
    })

    test("one rule per part of a compound, each once", () => {
        expect(alwaysRules("exec", "cd app && npm test && npm test -- --ci")).toEqual([
            "exec(cd:*)",
            "exec(npm test:*)",
        ])
    })

    test("no rule when any part hides what it does, because no pattern could cover it", () => {
        expect(alwaysRules("exec", "cat notes > ~/.bashrc")).toBeUndefined()
        expect(alwaysRules("exec", "sort -o notes notes")).toBeUndefined()
        expect(alwaysRules("exec", "find . -name x | xargs rm")).toBeUndefined()
        expect(alwaysRules("exec", "ls && echo $(whoami)")).toBeUndefined()
        expect(alwaysRules("exec", "FOO=1 make")).toBeUndefined()
        expect(alwaysRules("exec", "'quoted' thing")).toBeUndefined()
    })

    test("never a rule for a shell keyword, which would cover whatever follows it", () => {
        expect(alwaysRules("exec", "if true; then ls; fi")).toEqual(["exec(true:*)", "exec(ls:*)"])
        expect(alwaysRules("exec", 'if [ -n "$X" ]; then echo set; fi')).toBeUndefined()
        expect(alwaysRules("exec", "case $x in a) ls ;; esac")).toBeUndefined()
    })

    test("a tool with nothing to match gets its bare name", () => {
        expect(alwaysRules("memory_forget", undefined)).toEqual(["memory_forget"])
        expect(alwaysRules("skill.pdf.extract", undefined)).toEqual(["skill.pdf.extract"])
        // Saving this one would be refused: a rule cannot name a tool with a space in it.
        expect(alwaysRules("skill.pdf.my script", undefined)).toBeUndefined()
    })

    test("every rule offered covers the command it was offered for", () => {
        for (const command of ["git push origin main", "cd app && npm test", "ls -la | wc -l"]) {
            const rules = alwaysRules("exec", command)
            expect(rules).toBeDefined()
            expect(rulesCover(rules ?? [], "exec", command)).toBe(true)
        }
    })
})

describe("what a saved rule then answers", () => {
    test("the same verb with other arguments, and not a different verb", () => {
        const rules = alwaysRules("exec", "git push origin main") ?? []
        expect(rulesCover(rules, "exec", "git push --tags")).toBe(true)
        expect(rulesCover(rules, "exec", "git reset --hard")).toBe(false)
        expect(rulesCover(rules, "exec", "git push origin main && rm -rf build")).toBe(false)
    })

    test("merging keeps what was there and adds each rule once", () => {
        expect(
            mergeRules(["memory_write", "exec(ls:*)"], ["exec(ls:*)", "exec(git push:*)"]),
        ).toEqual(["memory_write", "exec(ls:*)", "exec(git push:*)"])
    })
})
