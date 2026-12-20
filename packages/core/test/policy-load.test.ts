/**
 * A `tools.policy` rule that cannot be read refuses the load, everywhere a manifest is loaded or edited.
 *
 * `parsePolicy` always collected such a rule and nothing read the list, so `deny: ["exec(command:rm *)"]`
 * loaded, `rm` ran, and the generated `agent.yaml` said the rule was refused.
 */

import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    BRAND,
    defineAgent,
    editManifestChanges,
    HarnessError,
    parsePolicy,
    prepareManifestEdit,
} from "../src/index.ts"
import { describe, expect, test } from "./_harness.ts"

const manifest = (policy: Record<string, unknown>): Record<string, unknown> => ({
    apiVersion: BRAND.apiVersion,
    id: "ruled",
    model: { main: { id: "m", baseUrl: "https://example.invalid/v1" } },
    tools: { local: ["now"], policy },
})
const load = (policy: Record<string, unknown>, env: Record<string, string> = {}) =>
    defineAgent(manifest(policy), { env, skipEnvFile: true })

/** The rule failures inside the load's `manifest_validation_failed`. */
function refusals(run: () => unknown) {
    try {
        run()
    } catch (error) {
        if (!(error instanceof HarnessError)) throw error
        return error.details ?? []
    }
    return []
}

describe("a rule that cannot be read refuses the load", () => {
    for (const list of ["deny", "allow"] as const) {
        test(`in ${list}, naming the rule and the form to write`, () => {
            const found = refusals(() => load({ [list]: ["exec(git *)", "exec(command:rm *)"] }))
            expect(found.length).toBe(1)
            expect(found[0]?.code).toBe("policy_rule_unreadable")
            expect(found[0]?.field).toBe(`tools.policy.${list}[1]`)
            expect(found[0]?.message).toContain(`tools.policy.${list}[1] is "exec(command:rm *)"`)
            expect(found[0]?.message).toContain("a compound command")
            expect(found[0]?.hint).toContain("Write exec(rm *).")
        })
    }

    test("every bad rule is reported at once, whatever is wrong with it", () => {
        const found = refusals(() =>
            load({ deny: ["rm -rf", "file_read( path: .env)"], allow: ["exec(git *", "tag:read"] }),
        )
        expect(found.map((detail) => detail.field)).toEqual([
            "tools.policy.deny[0]",
            "tools.policy.deny[1]",
            "tools.policy.allow[0]",
            "tools.policy.allow[1]",
        ])
        expect(found[1]?.hint).toContain("Write file_read(.env).")
    })

    test("a deny rule no call can match is refused, and the same rule in allow loads", () => {
        const rules = ["exec(curl * | sh)", "exec(rm *;)"]
        const found = refusals(() => load({ deny: rules }))
        expect(found.map((detail) => detail.field)).toEqual([
            "tools.policy.deny[0]",
            "tools.policy.deny[1]",
        ])
        expect(found[0]?.hint).toContain("exec(curl *) or exec(sh)")
        expect(refusals(() => load({ allow: rules }))).toEqual([])
        // These name a wrapper or a path with a separator in it, and calls match them.
        expect(refusals(() => load({ deny: ["exec(timeout *)", "file_read(R&D/*)"] }))).toEqual([])
    })

    test("readable rules load, a skill's script among them", () => {
        const { manifest: loaded } = load({
            allow: ["now", "exec(git status:*)", "skill.pdf-tools.extract", "GMAIL_FETCH_EMAILS"],
            deny: ["exec(*dangerously*)", "config_set(tools.policy*)", "exec(rm #)"],
        })
        expect(parsePolicy(loaded.tools.policy).rejected).toEqual([])
    })
})

describe("an edit that writes one is refused before the file changes", () => {
    const source = `apiVersion: ${BRAND.apiVersion}
id: ruled
model:
  main:
    id: m
    baseUrl: https://example.invalid/v1
tools:
  policy:
    allow: []
    deny: ["exec(rm *)"]
`
    const edit = (path: string, value: unknown, from = source) =>
        prepareManifestEdit(from, { path: path.split("."), value })

    test("as an allow rule, as a deny rule, and inside the whole block", () => {
        const refused = /rule cannot be used.*Write exec\(rm \*\)/
        expect(() => edit("tools.policy.allow", ["exec(command:rm *)"])).toThrow(refused)
        expect(() => edit("tools.policy.deny", ["exec(command:rm *)"])).toThrow(refused)
        expect(() => edit("tools.policy", { deny: ["exec(command:rm *)"] })).toThrow(refused)
    })

    test("a batch writes nothing", async () => {
        const file = join(mkdtempSync(join(tmpdir(), "policy-load-")), "agent.yaml")
        writeFileSync(file, source)
        await expect(
            editManifestChanges(file, [
                { path: ["limits", "maxSteps"], value: 9 },
                { path: ["tools", "policy", "allow"], value: ["not a rule"] },
            ]),
        ).rejects.toThrow("cannot be used")
        expect(readFileSync(file, "utf8")).toBe(source)
    })

    test("a deny rule no call can match", () => {
        expect(() => edit("tools.policy.deny", ["exec(curl * | sh)"])).toThrow(
            "exec(curl *) or exec(sh)",
        )
    })

    test("the script rule 'do not ask again' saves is accepted, and fixing a bad file is too", () => {
        expect(edit("tools.policy.allow", ["skill.pdf.extract"]).next).toContain(
            "skill.pdf.extract",
        )
        const broken = source.replace("exec(rm *)", "exec(command:rm *)")
        expect(edit("tools.policy.deny", ["exec(rm *)"], broken).next).toContain("exec(rm *)")
    })

    test("a bad rule in the other list is named as the one to fix, not the setting being changed", () => {
        const broken = source
            .replace("allow: []", 'allow: ["exec(command:ls)"]')
            .replace("exec(rm *)", "exec()")
        let hint: string | undefined
        try {
            edit("tools.policy.deny", ["exec(rm *)"], broken)
        } catch (error) {
            hint = error instanceof HarnessError ? error.hint : undefined
        }
        expect(hint).toContain("tools.policy.allow[0], not the setting you changed")
    })

    test("a rule that is a variable is left to the load, which can read it", () => {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the manifest's own expansion syntax
        const rule = "${EXTRA_DENY}"
        const varied = source.replace("exec(rm *)", rule)
        expect(edit("limits.maxSteps", 9, varied).next).toContain(rule)
        expect(refusals(() => load({ deny: [rule] }, { EXTRA_DENY: "exec(sudo *)" }))).toEqual([])
        expect(
            refusals(() => load({ deny: [rule] }, { EXTRA_DENY: "exec(command:sudo)" })).length,
        ).toBe(1)
    })
})

test("no manifest this repository ships or documents has a rule the load refuses", () => {
    const root = join(import.meta.dirname, "../../..")
    const files = [
        "README.md",
        "examples",
        "docs",
        "developer-docs",
        "packages/tools-system/README.md",
    ]
        .flatMap((at) =>
            at.endsWith(".md")
                ? [at]
                : readdirSync(join(root, at), { recursive: true, encoding: "utf8" }).map(
                      (name) => `${at}/${name}`,
                  ),
        )
        .filter((name) => /\.(?:ya?ml|md)$/.test(name) && !name.includes("node_modules"))
    let seen = 0
    for (const name of files) {
        const text = readFileSync(join(root, name), "utf8")
        for (const [, list = "", inline = "", block = ""] of text.matchAll(
            /^ *#? *(allow|deny): *(?:\[([^\]\n]*)\]|((?:\n *#? *(?:- .*|#.*))+))/gm,
        )) {
            const rules = [...`${inline}${block}`.matchAll(/(?:^|[\s[])"([\w.-]+\([^"]*\))"/g)].map(
                ([, rule = ""]) => rule,
            )
            seen += rules.length
            const parsed = parsePolicy({
                mode: "allow",
                onNoApprover: "deny",
                allow: list === "allow" ? rules : [],
                deny: list === "deny" ? rules : [],
            })
            expect({ name, rejected: parsed.rejected }).toEqual({ name, rejected: [] })
        }
    }
    expect(seen).toBeGreaterThan(10)
})
