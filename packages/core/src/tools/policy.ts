/**
 * The tool policy: which calls run, which ask, and which are refused.
 *
 * Pure, and deliberately so. Deciding is a function of (config, call); asking a person is a
 * question about the front end. Keeping the decision here means the CLI, the server, and a
 * scheduled run cannot answer it differently — and it means the whole thing is testable without a
 * terminal.
 *
 * ## Why this is `tools.policy` and not `tools.permissions`
 *
 * `permissions` already names the plugin manifest's block, which is advisory, recorded, and
 * deliberately **unenforced**. Giving an enforced security control the same word as the project's
 * one famously unenforced block is the worst available name.
 *
 * ## What a rule can and cannot do
 *
 * `Tool` or `Tool(pattern)`. Evaluation order is **deny → ask → allow, first match wins**, and rule
 * specificity does not reorder it — so a deny rule cannot carry allowlist exceptions, and a broad
 * `deny` beats a narrow `allow` every time. Anything less predictable becomes a rule nobody can
 * reason about at the moment they most need to.
 *
 * A pattern matches against the **match string** the tool supplies: the command for a shell tool,
 * the path for a file tool. A rule naming a *primary content field* — `exec(command:rm *)` — is
 * refused, and so is the manifest carrying it (`policyRuleFailures` in `manifest/validate.ts`),
 * because a compound command defeats it, and a rule that can be defeated is worse than no rule: it
 * reads as protection. A deny rule that can never match (`exec(curl * | sh)`) is refused the same way.
 *
 * ## The parts that hold when everything else is misconfigured
 *
 * - **The hardline floor.** A handful of commands are refused regardless of mode, allow rules, or
 *   any future bypass flag. A floor that can be lowered is not a floor.
 * - **Fail closed.** A command that cannot be parsed, or one long enough that parsing it is
 *   meaningless, asks rather than allows.
 * - **A deny rule gets more readings of a call than an allow rule.** `sudo rm x`, `FOO=1 /bin/rm x` and
 *   `sh -c 'rm x'` are all `rm x` to `exec(rm *)` in `deny` (`denyReadings`), and none of them is in
 *   `allow`. So a reading that is wrong can only refuse.
 * - **Compound commands are matched per subcommand.** `git status && rm -rf ~` must not slip
 *   through on the strength of its first half. Each part must be covered — by one rule, or each by
 *   some rule (decision 21.28) — and a part that redirects or substitutes is covered by no pattern.
 *
 * ## What this does not do, stated plainly
 *
 * Rules that constrain shell *arguments* are fragile, and pretending otherwise would be the
 * dangerous kind of comfort. `exec(curl https://github.com/*)` does not survive a flag before the
 * URL, a different protocol, a redirect, or `U=https://evil.example && curl $U`. Structured tools —
 * a `path` field a rule can match exactly — are the layer where policy actually works; the shell
 * layer is best-effort, and an OS sandbox is the only complete answer. Encoded here as a limit
 * rather than discovered later.
 */

import { posix } from "node:path"
import type { OnMutate } from "./trust.ts"

/** What happens to calls no rule mentions. */
export type PolicyMode = "ask" | "allow" | "deny"

/** What the engine decided. `ask` needs an approver; with none, `onNoApprover` settles it. */
export type PolicyEffect = "allow" | "ask" | "deny"

export interface PolicyConfig {
    readonly mode: PolicyMode
    readonly allow: readonly string[]
    readonly deny: readonly string[]
    /** What `ask` means when nothing can reach a person — an unattended run, a schedule, a pipe. */
    readonly onNoApprover: "deny" | "allow"
}

/**
 * The default, and why it is `allow` rather than `ask`.
 *
 * **Pinning is the primary authorization here.** Unlike a coding agent that starts with a shell and
 * the whole filesystem, a dispach agent has exactly the tools its manifest pinned — an author who
 * wrote `tools.local: [now, memory_write]` has already said what this agent may do. Defaulting to
 * `ask` would re-ask that question on every call, and since most runs are unattended (a schedule, a
 * channel, a pipe) `onNoApprover` would then answer it `deny` and the agent would do nothing at all.
 *
 * So the policy is a *second* layer, for tools too broad to authorize wholesale — `exec` above all.
 * A manifest that pins one narrows it with `deny` rules or flips `mode` outright.
 *
 * The trust gate is unaffected either way: a tainted mutating call still needs a matching `allow`
 * rule or a live approval, and `mode: allow` is the absence of a rule rather than one.
 */
export const DEFAULT_POLICY: PolicyConfig = {
    mode: "allow",
    allow: [],
    deny: [],
    onNoApprover: "deny",
}

export interface PolicyQuery {
    readonly slug: string
    /**
     * What a pattern matches against. The command for a shell tool, the path for a file tool.
     * Absent means the tool offers nothing to match, so only a bare `Tool` rule can name it.
     */
    readonly match?: string
    /**
     * `match` is a file path. It is then matched whole as well, and a deny rule sees the other names of
     * the same file. Without `path` or `text` it is read as a shell command, which allows the least.
     */
    readonly path?: PolicyPath
    /** `match` is a URL or a search pattern: never run, so matched whole as well. */
    readonly text?: true
}

/** What it takes to know a path under its other names. */
export interface PolicyPath {
    /** The argument as the model wrote it. */
    readonly given: string
    readonly home: string
    /** Where a relative path may start, the agent's own directory first. Absolute. */
    readonly dirs: readonly string[]
}

export interface PolicyDecision {
    readonly effect: PolicyEffect
    /** Why, in a line a person can act on. Surfaced in the refusal and in the approval prompt. */
    readonly reason: string
    /** The rule that decided, when a rule did. Absent when the mode decided. */
    readonly rule?: string
}

/** A parsed rule. `pattern` absent means the bare form, which matches every call to that tool. */
interface Rule {
    readonly source: string
    readonly slug: string
    readonly pattern?: string
}

// ─── the hardline floor ──────────────────────────────────────────────────────────────────

/**
 * Refused regardless of mode, of any allow rule, and of any future bypass flag.
 *
 * Short on purpose. Every entry is a command whose *intent* is unambiguous and whose cost is
 * unrecoverable — not a list of things that are merely risky, which is what `deny` rules are for.
 * A floor that grows into a general blocklist becomes one people turn off.
 */
const HARDLINE: readonly { readonly pattern: RegExp; readonly what: string }[] = [
    {
        pattern: /\brm\s+(?:-[\w-]+\s+)*-[\w]*[rR][\w]*f|\brm\s+(?:-[\w-]+\s+)*-[\w]*f[\w]*[rR]/i,
        what: "a recursive forced delete",
    },
    { pattern: /--no-preserve-root/i, what: "a delete that disables the root guard" },
    { pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, what: "a fork bomb" },
    { pattern: /\bmkfs(\.\w+)?\b/i, what: "a filesystem format" },
    { pattern: /\bdd\b[^\n]*\bof=\/dev\//i, what: "a raw write to a block device" },
]

/** Only the truly unrecoverable half of a recursive delete: one aimed at `/` or `~`. */
const HARDLINE_TARGET = /\s(?:\/|~|\$HOME|\/\*|~\/\*)\s*$/

function hardlineFailure(command: string): string | undefined {
    for (const entry of HARDLINE) {
        if (!entry.pattern.test(command)) continue
        // A recursive delete of a project directory is ordinary work; one aimed at the filesystem
        // root or the home directory is not. Only the second is floor material — the first is what
        // `deny` rules and approval are for.
        if (entry.what.includes("recursive") && !HARDLINE_TARGET.test(command)) continue
        return entry.what
    }
    return undefined
}

// ─── parsing ─────────────────────────────────────────────────────────────────────────────

/** Dots too: a skill's script is the tool `skill.<skill>.<script>`, and "don't ask again" writes its name. */
const RULE = /^([A-Za-z_][\w.-]*)(?:\((.*)\)\s*)?$/

/**
 * Fields whose value is the whole point of the call, and which a rule therefore may not address
 * by name. `exec(command:rm *)` looks like a constraint and is defeated by `ls && rm -rf ~`.
 */
const CONTENT_FIELDS = new Set(["command", "path", "file_path", "url", "content"])

/** The other arguments a built-in tool's pattern is matched against. `query` may also be a program, so not for `exec`. */
const OTHER_FIELDS = new Set(["pattern", "query", "peer", "member", "toolkit"])

/** A rule nobody can honour: which list it is in, where, why, and the form to write instead. */
export interface RejectedRule {
    readonly list: "allow" | "deny"
    readonly index: number
    readonly source: string
    readonly why: string
    readonly instead: string
}

export interface ParsedPolicy {
    readonly deny: readonly Rule[]
    readonly ask: readonly Rule[]
    readonly allow: readonly Rule[]
    /** Rules that were refused. `policyRuleFailures` turns each into a load failure, so none is dropped. */
    readonly rejected: readonly RejectedRule[]
}

function parseRule(source: string): { rule: Rule } | { why: string; instead: string } {
    const trimmed = source.trim()
    const match = RULE.exec(trimmed)
    if (match === null) {
        return {
            why: "it is not of the form Tool or Tool(pattern)",
            instead:
                "Write the tool's name alone, such as exec, or with a pattern, such as exec(rm *). A name holds letters, digits, _, - and dots.",
        }
    }
    const slug = match[1] ?? ""
    const pattern = match[2]

    if (pattern !== undefined) {
        // `exec()`, and `exec(:*)`: neither can match a call, so a deny written so denies nothing.
        if (/^\s*(?::\*)?\s*$/.test(pattern)) {
            return {
                why: "its pattern is empty, so it matches no call",
                instead: `Write ${slug} alone for every call, or put a pattern between the parentheses, such as exec(rm *).`,
            }
        }
        // Matching ignores case, so this does too: `exec(Command:rm *)` is the same mistake.
        const [prefix, name = ""] = /^\s*([A-Za-z_]\w*)\s*:\s*/.exec(pattern) ?? []
        const field = name.toLowerCase()
        if (
            prefix !== undefined &&
            (CONTENT_FIELDS.has(field) ||
                (OTHER_FIELDS.has(field) && slug.toLowerCase() !== "exec"))
        ) {
            return {
                why: `it addresses "${field}", which carries the whole call — a compound command or a renamed path defeats such a rule, so it would read as protection without being any`,
                instead: `Write ${slug}(${pattern.slice(prefix.length).trim() || "*"}). The pattern already matches the tool's ${field}, and for a shell command every part of a compound.`,
            }
        }
        return { rule: { source: trimmed, slug, pattern: pattern.trim() } }
    }
    return { rule: { source: trimmed, slug } }
}

export function parsePolicy(config: PolicyConfig): ParsedPolicy {
    const rejected: RejectedRule[] = []
    const take = (list: "allow" | "deny"): Rule[] => {
        const kept: Rule[] = []
        for (const [index, source] of config[list].entries()) {
            const parsed = parseRule(source)
            // Deny only: an allow rule that matches nothing just leaves the call asking.
            const read =
                (list === "deny" && "rule" in parsed && neverMatches(parsed.rule)) || parsed
            if ("rule" in read) kept.push(read.rule)
            else rejected.push({ list, index, source, ...read })
        }
        return kept
    }

    return { deny: take("deny"), ask: [], allow: take("allow"), rejected }
}

// ─── matching ────────────────────────────────────────────────────────────────────────────

/**
 * `*` matches any run of characters. `:*` at the very end is the same as ` *`, which is the form
 * Claude Code popularised; anywhere else the colon is a literal, because `git:* push` means nothing.
 */
function patternToRegex(pattern: string): RegExp {
    const trailing = pattern.endsWith(":*") ? `${pattern.slice(0, -2)} *` : pattern
    const escaped = trailing.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    // A pattern ending in ` *` should also match the bare command with no arguments at all.
    // Stars in a row are one star, and fewer of them backtrack far less on a long path.
    const body = escaped
        .replace(/\\?\*/g, ".*")
        .replace(/(?<!\\)(?:\.\*){2,}/g, ".*")
        .replace(/ \.\*$/, "(?: .*)?")
    return new RegExp(`^${body}$`, "i")
}

/**
 * `patternToRegex` for a deny rule: `\\*` is a real star, and `*` crosses a line break too. Matched piece by
 * piece with `indexOf`, because a regex of several stars backtracks: a path rule with two of them took
 * seconds on one long path, with every agent in the process waiting.
 */
function denyRegex(pattern: string): { test(text: string): boolean } {
    const trailing = pattern.replace(/:\*$/, " *")
    // Literal pieces between the stars that match anything. `\*` stays in its piece as a star.
    const pieces = trailing
        .split(/(?<!\\)\*/)
        .map((piece) => piece.replaceAll("\\*", "*").toLowerCase())
    const literal = /\\\*/.test(trailing)
    // A pattern ending in ` *` also matches the bare command with no arguments at all.
    const bare = trailing.endsWith(" *") && !trailing.endsWith("\\ *") && pieces.length > 1
    const short = [...pieces.slice(0, -2), (pieces.at(-2) ?? "").slice(0, -1)]
    return {
        test(text: string): boolean {
            const lower = (literal ? text.replaceAll("\\*", "*") : text).toLowerCase()
            return inOrder(pieces, lower) || (bare && inOrder(short, lower))
        },
    }
}

/** Whether `text` is `pieces` joined by runs of anything. Linear in `text` for each piece. */
function inOrder(pieces: readonly string[], text: string): boolean {
    const first = pieces[0] ?? ""
    if (pieces.length === 1) return text === first
    const last = pieces.at(-1) ?? ""
    const end = text.length - last.length
    if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false
    let at = first.length
    for (const piece of pieces.slice(1, -1)) {
        const found = text.indexOf(piece, at)
        if (found === -1 || found + piece.length > end) return false
        at = found + piece.length
    }
    return true
}

/**
 * Wrappers that do not change *what* runs, only how. Stripped before matching.
 *
 * The shell's own keywords are here too, and `!`, `{` and `(`: in `if x; then rm -rf ~; fi` the split
 * below yields `then rm -rf ~`, and with the keyword left on, "don't ask again" saved `exec(then:*)`,
 * which then allowed any command written after a `then` — past every deny rule, since `exec(rm *)`
 * never matched a part beginning with `then`. Stripped, the part is `rm -rf ~` and both rules see it.
 */
const WRAPPERS =
    /^(?:(?:timeout\s+\S+|time|nice(?:\s+-n\s+\S+)?|stdbuf(?:\s+-\S+)*|command|builtin|if|then|elif|else|do|while|until|!|\{)\s+|\(\s*)/i

/** A part that runs nothing: the keyword closing a block, alone after the split. */
const CLOSER = /^(?:fi|done|esac|then|else|do|\}|\))$/i

/**
 * Wrappers that DO change what runs, listed so nobody adds them to the set above by analogy.
 * `docker exec` runs elsewhere; `npx` fetches; `devbox run` enters another environment. Stripping
 * any of them would let `exec(docker *)` authorise a shell inside a container.
 */
export const NEVER_STRIPPED: readonly string[] = [
    "npx",
    "docker",
    "podman",
    "devbox",
    "mise",
    "uvx",
]

function stripWrappers(command: string): string {
    let current = command.trim()
    for (let i = 0; i < 4 && WRAPPERS.test(current); i += 1) {
        current = current.replace(WRAPPERS, "").trim()
    }
    return current
}

/** Above this, the parse is meaningless and the call asks instead. */
const MAX_MATCHABLE = 10_000

// No `\s*` either side: `stripWrappers` trims each part, and the padding made the split quadratic.
const SEPARATORS = /&&|\|\||;|\||&|\n/

/**
 * Split a shell string into the commands it actually runs.
 *
 * A rule must match every one of them: `git status && rm -rf ~` is not a `git status` call with a
 * footnote. Quoting is not honoured — a separator inside quotes splits too — which errs toward more
 * fragments and therefore toward asking, the safe direction.
 */
export function subcommands(command: string): readonly string[] {
    return command
        .split(SEPARATORS)
        .map((part) => stripWrappers(part))
        .filter((part) => part !== "" && !CLOSER.test(part))
}

/** What every string a pattern matches begins with. */
function literalStart(pattern: string): string {
    return pattern.replace(/:\*$/, " *").split("*")[0] ?? ""
}

/**
 * Why no command can match this deny rule, or `undefined` when one can. A command is split before rules
 * see it, so `exec(curl * | sh)` read as protection and gave none. Other tools' text is also tried whole
 * against such a pattern (`denied`), and which tool takes a path is not known here, so only `exec`.
 */
function neverMatches({ slug, pattern }: Rule): { why: string; instead: string } | undefined {
    if (pattern === undefined || slug.toLowerCase() !== "exec") return undefined
    const separator = SEPARATORS.exec(pattern)?.[0]
    if (separator === undefined) return undefined

    const plain = pattern.replace(HARMLESS_REDIRECT, "")
    // What this rule was meant to refuse, as calls are read: each `*` filled in with a word.
    const meant = subcommands(pattern).map((part) => part.replace(/:\*$/, " *").replace(/\*/g, "x"))
    const suggested = plain.split(SEPARATORS).flatMap((piece) => {
        const [part = ""] = subcommands(piece)
        if (!/\w/.test(part) || /^[->]/.test(part)) return []
        // `timeout -s KILL 5 rm *` is read as running `KILL`, so what follows an option is not named.
        if (/\s-/.test(piece.slice(0, piece.lastIndexOf(part)))) return []
        const text = part.includes("(") ? part : part.replace(/[\s)]+$/, "")
        // Only a rule that works is offered. A call keeps the `2>` of `2>&1` and the `)` of `(make test)`,
        // so there the text alone would not match.
        const works = [text, `${text} *`, `${text}*`].find((candidate) => {
            const read = parseRule(`${slug}(${candidate})`)
            return "rule" in read && meant.some((call) => matches(read.rule, { slug }, call))
        })
        return works === undefined ? [] : [`${slug}(${works})`]
    })
    const rules = [...new Set(suggested)].join(" or ")
    const inRedirect = SEPARATORS.test(plain) ? "" : ", even in 2>&1,"
    return {
        why: `a command is split at "${separator}"${inRedirect} and each part is checked alone, so no part holds it`,
        instead: `Write one rule per command, each on its own line: ${rules === "" ? "exec(rm *), for example" : rules}. One matching part refuses the whole command.`,
    }
}

function matches(rule: Rule, query: PolicyQuery, fragment: string | undefined): boolean {
    if (rule.slug.toLowerCase() !== query.slug.toLowerCase()) return false
    if (rule.pattern === undefined) return true
    if (fragment === undefined) return false
    return patternToRegex(rule.pattern).test(fragment)
}

/** Redirects that write nothing: to `/dev/null`, and one stream onto another. */
const HARMLESS_REDIRECT = /\d*>>?\s*\/dev\/null\b|\d*>&\d/g

/**
 * An output redirect, or a command run inside this one: `$(…)`, a backtick, `<(…)`, `>(…)`. Or a part
 * that carries a command after its first word: a `case` arm, `coproc`, a function body (`f() { … }`).
 */
const HIDDEN_EFFECT = />|\$\(|`|<\(|^(?:case|coproc|function)\s|\(\s*\)/

/**
 * An option that makes a reader run a program or write a file (decision 21.29): `rg --pre`, `git diff
 * --output` and `--ext-diff`, `find -exec`, `-delete` and `-fprint`, `--in-place`. These names mean it
 * wherever they appear. One that means something else elsewhere (`grep -o`) is in `OPTIONS` below.
 */
const HIDDEN_OPTION =
    /(?:^|\s)(?:--pre|--output|--ext-diff|--in-place|--upload-pack|--receive-pack|-exec|-execdir|-ok|-okdir|-delete|-fprint0?|-fprintf|-fls)(?:[=\s]|$)/

/** The options of one command that write a file or start a program. */
interface Hiding {
    /** One-letter options, found inside a cluster too: `sort -uo out`. */
    readonly short?: string
    /** One-letter options whose value may be attached, where a cluster ends: `sort -to` sorts on "o". */
    readonly takes?: string
    /** Found by an unfinished name too, which GNU programs and git accept: `sort --outp=x`. */
    readonly long?: readonly string[]
    /** What no option says: a second file to `uniq`, a command inside a script. `words` follow the name. */
    readonly args?: (words: readonly string[], fragment: string) => boolean
}

/** Real options that begin a dangerous one's name and are harmless themselves. */
const HARMLESS_LONG = new Set(["--cookie", "--checkpoint"])

/**
 * Read from each program's own `--help`, and the writes and starts confirmed by running them (Debian 13,
 * 2026-12-16): the commands `init` allows and the readers people add. `ls`, `cat`, `grep`, `wc`, `git status` and the rest have
 * no such option.
 * ponytail: a list, not a model of every tool. A program it does not name, a variable holding an option,
 * a `git -c` setting, an environment variable that names a program, or an option `xargs` reads from its
 * input still runs under its rule; an OS sandbox (`confine`) is the complete answer.
 */
const OPTIONS: Readonly<Record<string, Hiding>> = {
    sort: { short: "o", takes: "kStT", long: ["--output", "--compress-program"] },
    tree: { short: "oR" },
    uniq: { args: uniqWrites },
    file: { short: "C", takes: "eFfmP", long: ["--compile"] },
    date: { short: "s", takes: "dfIrvz", long: ["--set"], args: dateSets },
    "git grep": { short: "O", takes: "ABCefm", long: ["--open-files-in-pager"] },
    "git branch": { long: ["--edit-description"] },
    rg: { long: ["--hostname-bin"] },
    fd: { short: "xX", takes: "cdEejoSt", long: ["--exec", "--exec-batch"] },
    // A script in a file is out of sight, so `-f` asks for both.
    sed: { short: "iIf", takes: "el", long: ["--in-place", "--file"], args: sedWrites },
    awk: {
        short: "dDEfilopW",
        takes: "eFv",
        long: [
            "--debug",
            "--dump-variables",
            "--exec",
            "--file",
            "--include",
            "--load",
            "--pretty-print",
            "--profile",
        ],
        // `@include` is `-f` written inside the program.
        args: (_words, fragment) => /\bsystem\s*\(|@\w+\s*\(|@\w*include\b|@load\b/.test(fragment),
    },
    // Extracting writes files because that is what tar says it does. These start a program.
    tar: {
        short: "IF",
        takes: "bCfgHKLNTVX",
        long: [
            "--checkpoint-action",
            "--info-script",
            "--new-volume-script",
            "--remove-files",
            "--rmt-command",
            "--rsh-command",
            "--to-command",
            "--use-compress-program",
        ],
        // `tar tfI x.tar ./prog`: the first word is a cluster with or without its dash.
        args: (words) => /^[^-]*[IF]/.test(words[0] ?? ""),
    },
    curl: {
        short: "cDKoO",
        takes: "AbCdeEFHhmPQrTtUuwXxYyz",
        long: [
            "--alt-svc",
            "--config",
            "--cookie-jar",
            "--dump-header",
            "--etag-save",
            "--hsts",
            "--libcurl",
            "--output",
            "--output-dir",
            "--remote-name",
            "--remote-name-all",
            "--ssl-sessions",
            "--stderr",
            "--trace",
            "--trace-ascii",
        ],
        // `-w` writes a file from inside its format (`%output{x}`), or takes the format from one.
        args: (words) => /%output|(?:^|\s)(?:-\w*w|--wr[\w-]*)[\s=]?@/.test(words.join(" ")),
    },
}

/** `uniq in out` writes its second file. */
function uniqWrites(words: readonly string[]): boolean {
    const files = words.filter(
        (word, i) =>
            !/^-./.test(word) &&
            !word.startsWith("<") &&
            !/^(?:<|-[fsw])$/.test(words[i - 1] ?? ""),
    )
    return files.length > 1
}

/**
 * `fragment` split as a shell splits it, quotes removed: a sed script's spaces are its own. A variable
 * becomes `0`, which is what it holds in `sed -n "${from},${to}p"`.
 */
function shellWords(fragment: string): readonly string[] {
    return (fragment.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+/g) ?? []).map((word) =>
        word.replace(
            /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|\$\{\w+\}/g,
            (_, single?: string, double?: string, escaped?: string) =>
                single ?? double?.replace(/\$(?:\{\w+\}|\w+)/g, "0") ?? escaped ?? "0",
        ),
    )
}

/** The words after `program`, wherever it stands: `LC_ALL=C sed …`, `xargs sed …`. */
function argsOf(program: RegExp, fragment: string): readonly string[] {
    const words = shellWords(fragment)
    return words.slice(words.findIndex((word) => program.test(word)) + 1)
}

/** `date 12160000` sets the clock: any operand but a `+format` does, unless `-j` (macOS) says not to. */
function dateSets(_words: readonly string[], fragment: string): boolean {
    const args = argsOf(/(?:^|\/)g?date$/i, fragment)
    return (
        !args.some((arg) => /^-[a-zA-Z]*j/.test(arg)) &&
        args.some(
            (arg, i) =>
                !/^[-+)]/.test(arg) &&
                !/^(?:-[jnRu]*[dfrvz]|--(?:da|f|ref|rfc-3)[\w-]*)$/.test(args[i - 1] ?? ""),
        )
    )
}

/**
 * A `sed` script of one command (`;` and a newline split the fragment) that is known to only read: none
 * of `w`, `W`, `e`, and neither as a flag of `s///`. Known-safe rather than known-bad, because there are
 * too many ways to write the others: `sxaxbxw out`, `/[/]/w out`. A `[…]` holding the delimiter asks,
 * as sed versions disagree on where it ends.
 */
const SED_READS = (() => {
    const part = (end: string) => String.raw`(?:\\.|(?!${end})[^\\])*`
    const inside = (end: string) => String.raw`(?:\[:\w+:\]|\\[^\]]|(?!${end})[^\]\\[])`
    const regex = (end: string) =>
        String.raw`(?:\\.|\[\^?(?!\^)${inside(end)}+\]|(?!${end})[^\\[])*`
    const address = String.raw`(?:[\s\d,~+$!{]|\/${regex("/")}\/[IM]*)*`
    const edit = String.raw`s([^\w\s\\])${regex("\\1")}\1${part("\\1")}\1[gpiIMm\d]*`
    const map = String.raw`y([^\w\s\\])${part("\\2")}\2${part("\\2")}\2`
    const rest = String.raw`[=dDgGhHnNpPxzF]|[lLqQ]\s*\d*|[btT:]\s*[\w.-]*|[aicrR].*`
    return new RegExp(`^${address}(?:${edit}|${map}|${rest})?[\\s})]*$`)
})()

function sedWrites(_words: readonly string[], fragment: string): boolean {
    const args = argsOf(/(?:^|\/)g?sed$/i, fragment)
    // The script is what follows `-e`, or else the first argument that is no option. GNU's `-l` takes a
    // number and the Mac's takes nothing, so after it the script may be the second.
    const given = args.some((arg) => /^(?:--e|-[abEnrsuz]*e)/.test(arg))
    const plain = args.filter((arg) => !arg.startsWith("-"))
    const spare = args.some((arg) => /^-(?:[a-zA-Z]*l|-l[a-z-]*)$/.test(arg))
    const scripts = given ? [] : plain.slice(0, spare ? 2 : 1)
    for (const [i, arg] of args.entries()) {
        const attached = /^(?:--e[a-z]*=|-[a-zA-Z]*?e(?=.))/.exec(arg)?.[0]
        if (attached !== undefined) scripts.push(arg.slice(attached.length))
        else if (/^(?:--e[a-z]*|-[a-zA-Z]*e)$/.test(arg)) scripts.push(args[i + 1] ?? "")
    }
    return scripts.some((script) => !SED_READS.test(script))
}

/** A program that starts the one named after its options. */
interface Launcher {
    /** A short option, or a cluster of them, that takes the next word. */
    readonly takes: RegExp
    /** Long options that take the next word. */
    readonly long: readonly string[]
    /** Words of its own before the program: the duration of `timeout`. */
    readonly operands?: number
}

/** The launchers an allow rule has to name the program of (GNU and macOS options). */
const LAUNCHERS: Readonly<Record<string, Launcher>> = {
    env: { takes: /^-[0iv]*[uCaPLU]$/, long: ["--unset", "--chdir", "--argv0"] },
    xargs: {
        takes: /^-[0oprtx]*[aEdILnPsJRS]$/,
        long: [
            "--arg-file",
            "--delimiter",
            "--max-args",
            "--max-chars",
            "--max-procs",
            "--process-slot-var",
        ],
    },
}

const NO_OPTIONS: Launcher = { takes: /(?!)/, long: [] }
const SHELL: Launcher = { takes: /^-[a-zA-Z]*[oO]$/, long: ["--rcfile", "--init-file"] }

/**
 * Everything a deny rule looks behind, the shell's own keywords among them.
 * ponytail: a list. What it leaves out (`su -c`, `ssh`, `docker exec`, `parallel`, `python -c`) runs past
 * a deny rule; an OS sandbox (`confine`) is the complete answer.
 */
const STARTERS: Readonly<Record<string, Launcher>> = {
    ...LAUNCHERS,
    ...Object.fromEntries(
        "if then elif else do while until ! { builtin coproc command nohup setsid busybox toybox eval"
            .split(" ")
            .map((name) => [name, NO_OPTIONS]),
    ),
    ...Object.fromEntries("sh bash zsh dash ash ksh fish".split(" ").map((name) => [name, SHELL])),
    timeout: { takes: /^-[fpv]*[ks]$/, long: ["--kill-after", "--signal"], operands: 1 },
    time: { takes: /^-[ahlpqv]*[fo]$/, long: ["--format", "--output"] },
    nice: { takes: /^-n$/, long: ["--adjustment"] },
    ionice: { takes: /^-t?[cnpPu]$/, long: ["--class", "--classdata"] },
    stdbuf: { takes: /^-[ioe]$/, long: ["--input", "--output", "--error"] },
    exec: { takes: /^-[cl]*a$/, long: [] },
    caffeinate: { takes: /^-[dimsu]*[tw]$/, long: [] },
    sudo: {
        takes: /^-[AbBEeHiKklnPSsVv]*[CDghpRrTtUu]$/,
        long: [
            "--chdir",
            "--chroot",
            "--close-from",
            "--command-timeout",
            "--group",
            "--host",
            "--other-user",
            "--prompt",
            "--role",
            "--type",
            "--user",
        ],
    },
    doas: { takes: /^-[Lns]*[aCu]$/, long: [] },
    pkexec: { takes: /(?!)/, long: ["--user"] },
}

/** `env -S`, whose value is a whole command. */
const SPLIT_STRING = /^(?:-[0iv]*S|--s[a-z-]*=?)/

/** A program's name without its folder, as the tables above spell it. */
function programName(word: string): string {
    return (
        word
            .replace(/^.*\//, "")
            .toLowerCase()
            // `gsed` and `gsort` are the GNU programs on a Mac, `fdfind` is Debian's name for fd.
            .replace(/^g(?=(?:awk|date|env|sed|sort|tar|uniq|xargs)$)|^[mn](?=awk$)/, "")
            .replace(/^fdfind$/, "fd")
    )
}

/** Where `launcher`'s own options end, from `at` on. Stops at `env -S`. */
function pastOptions(
    name: string,
    launcher: Launcher,
    words: readonly string[],
    from: number,
): number {
    let at = from
    for (let word = words[at]; word !== undefined; word = words[at]) {
        const option = word
        if (name === "env" && SPLIT_STRING.test(option)) break
        if (option.startsWith("-")) {
            const taken =
                launcher.takes.test(option) ||
                (/^--./.test(option) && launcher.long.some((long) => long.startsWith(option)))
            at += taken ? 2 : 1
        } else if (name === "env" && /^[^=]+=/.test(option)) at += 1
        else break
    }
    return at
}

/**
 * Where the program stands that an `env` or `xargs` starts: 2 in `xargs -0 rm`. Undefined for any other
 * command and for a launcher that names none. `env -S` holds a whole command in one word, which no rule
 * can have named.
 */
function launchedAt(fragment: string): number | undefined {
    const words = shellWords(fragment.replace(/\$\{?IFS\}?/g, " "))
    let at = 0
    let launched: number | undefined
    while (at < words.length) {
        while (/^\w+=/.test(words[at] ?? "")) at += 1
        const name = programName(words[at] ?? "")
        const launcher = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name] : undefined
        if (launcher === undefined) return launched
        at = pastOptions(name, launcher, words, at + 1)
        if (name === "env" && SPLIT_STRING.test(words[at] ?? "")) return Number.POSITIVE_INFINITY
        if (at < words.length) launched = at
    }
    return launched
}

/** git's own options that take the next word, before its subcommand. */
const GIT_TAKES = /^(?:-[cC]|--(?:git-dir|work-tree|namespace|config-env|attr-source))$/

/** Where git's subcommand is: `git -C app grep …`. */
function gitCommand(words: readonly string[]): number {
    let at = 0
    while (words[at]?.startsWith("-") === true) at += GIT_TAKES.test(words[at] ?? "") ? 2 : 1
    return at
}

/** `fragment` as the shell passes it on, near enough to read option names from. */
function unquoted(fragment: string): string {
    return (
        fragment
            .replace(/['"\\]/g, "")
            .replace(/\$(?:\{\w+\}|\d|\w+|[@*#?!$])/g, "")
            // `${x:---output=y}` and `{--output=y,HEAD}` both become the option they hold.
            .replace(/\$\{\w*(?::?[-+=])?|[{},]/g, " ")
            // Writing to /dev/null writes nothing: `curl -so /dev/null -w '%{http_code}' …`.
            .replace(/(\s-\w*)o\s*\/dev\/null(?=\s|$)/g, "$1")
            .replace(/\s--output[=\s]\s*\/dev\/null(?=\s|$)/g, " ")
    )
}

function hidesOption(command: string): boolean {
    // An option spelled in codes (`$'\x2do'`) or letter by letter (`-{o,u}`): nobody writes one by accident.
    if (/\$'[^']*\\[xuUc0-7]|(?:^|\s)-[\w-]*\{(?!\})/.test(command)) return true
    // `$'-o'` and `$"-o"` are `-o` to bash, which is `/bin/sh` on macOS.
    const fragment = command.replace(/\$(?=['"])/g, "").replace(/\$(?:IFS\b|\{IFS\})/g, " ")
    const text = unquoted(fragment)
    if (HIDDEN_OPTION.test(text)) return true

    const words = text.trim().split(/\s+/)
    while (/^\w+=/.test(words[0] ?? "")) words.shift()
    if (!Object.hasOwn(LAUNCHERS, programName(words[0] ?? ""))) return programHides(words, fragment)
    // A launcher's options are not read here: whichever later word is a program of the list is checked.
    // The first place it stands covers the later ones. Except git, whose subcommand is the next word.
    return words.some(
        (word, i) =>
            i > 0 &&
            (words.indexOf(word) === i || programName(word) === "git") &&
            programHides(words.slice(i), fragment),
    )
}

/** Whether the first of `words` is a program of the list, used in a way that writes or starts something. */
function programHides([first = "", ...words]: readonly string[], fragment: string): boolean {
    const program = programName(first)
    const name =
        program === "git" ? `git ${words.splice(0, gitCommand(words) + 1).at(-1)}` : program
    const hiding = Object.hasOwn(OPTIONS, name) ? OPTIONS[name] : undefined
    if (hiding === undefined) return false

    const { short, takes = "", long = [], args } = hiding
    const cluster = short === undefined ? undefined : new RegExp(`^-[^-${takes}]*[${short}]`)
    return (
        words.some((word) => {
            if (!word.startsWith("--")) return cluster?.test(word) === true
            // curl's `--expand-output` is `--output` with variables filled in.
            const option = (word.split("=")[0] ?? word).replace(/^--expand-(?=.)/, "--")
            return (
                option !== "--" &&
                !HARMLESS_LONG.has(option) &&
                long.some((hidden) => hidden.startsWith(option))
            )
        }) || args?.(words, fragment) === true
    )
}

/**
 * Whether a fragment does something its first words do not say (decision 21.25).
 *
 * `exec(cat:*)` reads as "may read files" and matched `cat x > ~/.bashrc` and `cat $(rm -rf ~/x)`,
 * because the split above stops at `&&`, `||`, `;` and `|` and not at these. So a *pattern* never
 * covers such a fragment and the call asks; a bare `exec` rule still does, because it never claimed
 * to know what the command was. Deny rules are unaffected — they use `touches`, and a forbidden
 * command stays forbidden however it writes its output. Like the quoting rule, this errs toward
 * asking: a `>` inside quotes counts. An option that runs a program or writes a file is the same
 * thing spelled as an argument (21.29): `exec(rg:*)` matched `rg --pre=./x secret .`.
 */
export function hidesEffect(fragment: string): boolean {
    return (
        HIDDEN_EFFECT.test(fragment.replace(HARMLESS_REDIRECT, "")) ||
        hidesOption(fragment.replace(HARMLESS_REDIRECT, ""))
    )
}

/**
 * Whether `pattern` is literal up to the program an `env` or `xargs` starts. `exec(xargs:*)` would allow
 * `xargs rm`, past `exec(rm *)` too, and `exec(xargs -n1:*)` the same with an option in it, so either
 * covers only a launcher that starts nothing; `exec(xargs grep:*)` says which program it means.
 */
function namesLaunched(pattern: string, fragment: string): boolean {
    const at = launchedAt(fragment)
    if (at === undefined) return true
    const literal = literalStart(pattern)
    // A rule that begins with `*` names no program at all and says so.
    return literal.trim() === "" || shellWords(literal).length > at
}

/** A rule covers a call only when it covers every fragment of it. */
function covers(rule: Rule, query: PolicyQuery, fragments: readonly string[]): boolean {
    if (rule.pattern === undefined) return rule.slug.toLowerCase() === query.slug.toLowerCase()
    if (fragments.length === 0) return matches(rule, query, query.match)
    const { pattern } = rule
    return fragments.every(
        (fragment) =>
            matches(rule, query, fragment) &&
            !hidesEffect(fragment) &&
            namesLaunched(pattern, fragment),
    )
}

/** True when any fragment matches — the right test for a rule that forbids. */
function touches(rule: Rule, query: PolicyQuery, fragments: readonly string[]): boolean {
    if (rule.pattern === undefined) return rule.slug.toLowerCase() === query.slug.toLowerCase()
    if (fragments.length === 0) return matches(rule, query, query.match)
    return fragments.some((fragment) => matches(rule, query, fragment))
}

/** Opens a command inside another one, `$(…)`, a backtick, `<(…)`, `>(…)`, or closes one. */
const SUBSTITUTION = /\$\(|`|[<>]\(|\)/

/** What `find` and `fd` run on each file. */
const RUN_ON_EACH = /^(?:-exec(?:dir)?|-ok(?:dir)?|-[xX]|--exec(?:-batch)?)$/

/**
 * Every command a deny rule should see in `command`: each part as it stands, as an allow rule sees it, and
 * with its quotes, assignments, folder and launchers taken off, one at a time, so that `exec(sudo *)` and
 * `exec(rm *)` both match `sudo env A=1 /bin/rm x`.
 */
export function denyReadings(command: string): readonly string[] {
    const found = new Set(subcommands(command))
    // The shell joins a line ended by a backslash to the next one.
    const joined = command.replace(/\\\n/g, "").replace(/\$\{?IFS\}?/g, " ")
    const parts = joined.split(SEPARATORS)
    for (const part of parts) if (part.trim() !== "") found.add(part.trim())
    const pieces = commandsIn(joined) ?? parts.flatMap((part) => part.split(SUBSTITUTION))
    for (const piece of pieces) {
        const whole = piece.trim()
        if (whole !== "") found.add(whole)
        // The `)` that closes `(rm x)` and `$(rm x)`. Not `/[\s)]+$/`, which is quadratic.
        let end = piece.length
        while (end > 0 && /[\s)]/.test(piece.charAt(end - 1))) end -= 1
        readWords(shellWords(piece.slice(0, end).replace(/\$(?=['"])/g, "")), found)
    }
    return [...found]
}

/**
 * `command` cut at its separators and substitutions, the ones inside quotes left alone, so that `grep -E
 * 'a|rm'` is one command and `A="a;b" rm x` is `rm x`. A piece cut inside double quotes is closed there and
 * reopened after, so each still reads as words. `undefined` when the quotes do not pair up.
 */
function commandsIn(command: string): string[] | undefined {
    const pieces: string[] = []
    const open: string[] = []
    let piece = ""
    const cut = () => {
        const quoted = open.at(-1) === '"'
        pieces.push(quoted ? `${piece}"` : piece)
        piece = quoted ? '"' : ""
    }
    for (let at = 0; at < command.length; at += 1) {
        const char = command.charAt(at)
        const next = command.charAt(at + 1)
        const inside = open.at(-1)
        if (inside === "'") {
            piece += char
            if (char === "'") open.pop()
        } else if (char === "\\") {
            piece += char + next
            at += 1
        } else if (char === "`" && inside === "`") {
            cut()
            open.pop()
            if (open.at(-1) === '"') piece = '"'
        } else if (char === "`" || (char === "$" && next === "(")) {
            cut()
            piece = ""
            open.push(char === "`" ? "`" : "(")
            if (char === "$") at += 1
        } else if (inside === '"') {
            piece += char
            if (char === '"') open.pop()
        } else if (char === "'" || char === '"') {
            piece += char
            open.push(char)
        } else if ((char === "<" || char === ">") && next === "(") {
            cut()
            open.push("(")
            at += 1
        } else if (char === "(") {
            piece += char
            open.push("(")
        } else if (char === ")") {
            cut()
            if (inside === "(") open.pop()
            if (open.at(-1) === '"') piece = '"'
        } else if (/[;|\n]/.test(char) || (char === "&" && !/[<>]$/.test(piece))) {
            cut()
        } else {
            piece += char
        }
    }
    if (open.length > 0) return undefined
    pieces.push(piece)
    return pieces
}

function readWords(given: readonly string[], found: Set<string>): void {
    const words = [...given]
    let at = 0
    // Only the first `env` of `env env env …`: with one reading for each, a long chain is quadratic.
    const seen = new Set<string>()
    while (at < words.length) {
        const word = (words[at] ?? "").replace(/^\(+/, "")
        // A part that begins with `-exec` is the second one of a `find`, cut off at the first one's `;`.
        if (word === "" || /^\w+=/.test(word) || RUN_ON_EACH.test(word)) {
            at += 1
            continue
        }
        const name = programName(word)
        if (!seen.has(name)) {
            seen.add(name)
            const rest = words.slice(at + 1)
            found.add([word, ...rest].join(" "))
            found.add([name, ...rest].join(" "))
        }
        if (name === "find" || name === "fd") {
            const starts = words.flatMap((arg, i) => (i > at && RUN_ON_EACH.test(arg) ? [i] : []))
            for (const [i, start] of starts.entries()) {
                readWords(words.slice(start + 1, starts[i + 1]), found)
            }
            return
        }
        const launcher = Object.hasOwn(STARTERS, name) ? STARTERS[name] : undefined
        if (launcher === undefined) return
        const from = at + 1
        at = pastOptions(name, launcher, words, from)
        const options = words.slice(from, at)
        // `command -v rm` only says where `rm` is.
        if (name === "command" && options.some((option) => /^-p*[vV]/.test(option))) return
        // A shell without `-c` runs a file.
        if (launcher === SHELL && !options.some((option) => /^-[a-zA-Z]*c/.test(option))) return
        at += launcher.operands ?? 0

        const split = name === "env" && SPLIT_STRING.test(words[at] ?? "")
        if (split || launcher === SHELL || name === "eval") {
            // One word holds a whole command. A part cut at a separator lost a quote, and is words already.
            if (split) {
                const attached = (words[at] ?? "").replace(SPLIT_STRING, "")
                if (attached === "") at += 1
                else words[at] = attached
            }
            // Read as a command of its own too, separators and all.
            for (const reading of denyReadings(words[at] ?? "")) found.add(reading)
            const inner = shellWords(words[at] ?? "")
            if (inner.length > 1 || inner[0] !== words[at]) words.splice(at, 1, ...inner)
        }
    }
}

/** Where a relative path of the file tools starts, inside the agent's directory. */
const WORKSPACE = "workspace"

/** A path or a path rule with `.`, `..`, `//`, `~` and a closing slash resolved, as text. */
function tidyPath(path: string, home: string): string {
    const full = path === "~" || path.startsWith("~/") ? home + path.slice(1) : path
    const plain = posix.normalize(full)
    return plain.length > 1 && plain.endsWith("/") ? plain.slice(0, -1) : plain
}

/**
 * Whether a deny pattern names the file under any of its names: relative to the agent's directory or to
 * its workspace, absolute, with `~` or without. Where a relative path starts is not known for certain
 * here, so both are tried.
 */
function deniesPath(pattern: string, match: string, { given, home, dirs }: PolicyPath): boolean {
    const path = tidyPath(given.trim(), home)
    const patterns = [...new Set([pattern, tidyPath(pattern, home)])].map((text) => ({
        literal: literalStart(text),
        regex: denyRegex(text),
        leaving: leaves(text),
    }))
    // Its name from each place a path may start. One that climbs out only counts when no place holds the
    // file, as a linked directory and its real one would each call the other's files `../…`, and only for
    // a rule about climbing out: `file_write(.*)` means dotfiles.
    const from = dirs.map((dir) => posix.relative(dir, posix.resolve(dir, path)))
    const held = from.filter((name) => !leaves(name))
    const relative = held.length > 0 ? held : from
    const named = ({ regex, leaving }: (typeof patterns)[number]) =>
        [match, path].some((name) => regex.test(name)) ||
        relative.some((name) => (leaving || !leaves(name)) && regex.test(name))
    if (patterns.some(named)) return true
    if (posix.isAbsolute(path)) return false

    // A name that is longer than what was written. `file_read(/*)` and `file_read(*work*)` match the folder
    // in front of every relative path and never meant those, so a pattern has to say more than the folder.
    const placed = [
        { folder: `${WORKSPACE}/`, name: posix.join(WORKSPACE, path) },
        ...dirs.map((dir) => ({ folder: `${dir}/`, name: posix.join(dir, path) })),
    ]
    return patterns.some(({ literal, regex }) => {
        const named = [`${WORKSPACE}/`, ...dirs].some((own) => literal.startsWith(own))
        return placed.some(({ folder, name }) => regex.test(name) && (named || !regex.test(folder)))
    })
}

/** A relative path that begins outside the folder it is relative to. */
function leaves(path: string): boolean {
    return path === ".." || path.startsWith("../")
}

/** Whether a deny rule names this call under any reading. Never less than `touches`. */
function denied(
    rule: Rule,
    query: PolicyQuery,
    fragments: readonly string[],
    readings: readonly string[],
): boolean {
    if (touches(rule, query, fragments)) return true
    const { pattern } = rule
    const { match } = query
    if (pattern === undefined || match === undefined) return false
    if (rule.slug.toLowerCase() !== query.slug.toLowerCase()) return false
    if (query.path !== undefined) return deniesPath(pattern, match, query.path)
    const regex = denyRegex(pattern)
    // No part holds a separator, so a pattern with one can only mean the whole.
    if ((query.text === true || SEPARATORS.test(pattern)) && regex.test(match)) return true
    return readings.some((reading) => regex.test(reading))
}

// ─── the decision ────────────────────────────────────────────────────────────────────────

export function decidePolicy(config: PolicyConfig, query: PolicyQuery): PolicyDecision {
    const parsed = parsePolicy(config)
    const command = query.match

    if (command !== undefined) {
        const floor = hardlineFailure(command)
        if (floor !== undefined) {
            return {
                effect: "deny",
                reason: `${query.slug} was refused: this is ${floor}, which is never permitted — not by an allow rule, not by any mode.`,
            }
        }
        if (command.length > MAX_MATCHABLE) {
            return {
                effect: "ask",
                reason: `${query.slug} was too long to analyse (${command.length} characters), so it is being asked rather than matched.`,
            }
        }
    }

    const fragments = command === undefined ? [] : subcommands(command)

    const whole = query.path !== undefined || query.text === true
    const readings =
        command === undefined || whole || parsed.deny.length === 0 ? [] : denyReadings(command)

    // Deny first, and a deny that touches ANY fragment wins. Specificity never reorders this, so a
    // narrow allow cannot carve an exception out of a broad deny.
    for (const rule of parsed.deny) {
        if (denied(rule, query, fragments, readings)) {
            return {
                effect: "deny",
                reason: `${query.slug} is denied by the rule ${rule.source}.`,
                rule: rule.source,
            }
        }
    }

    // An allow must cover EVERY fragment. Half an allowlisted compound is not allowlisted.
    for (const rule of parsed.allow) {
        // A path or a URL is one thing, so a rule may cover it whole. Its parts still count: "don't ask
        // again" saves one rule for each.
        if (
            covers(rule, query, fragments) ||
            (whole && command !== undefined && covers(rule, query, [command]))
        ) {
            return {
                effect: "allow",
                reason: `${query.slug} is allowed by the rule ${rule.source}.`,
                rule: rule.source,
            }
        }
    }

    // Or every fragment by *some* rule (decision 21.28). `cd app && npm test` under `exec(cd:*)` and
    // `exec(npm test:*)` runs nothing either rule would not have run alone, and "don't ask again" saves
    // one rule per part — which this is what makes take effect. Still every fragment: one uncovered
    // part, or one that hides a redirect, and the whole call asks.
    if (fragments.length > 1) {
        const used: string[] = []
        const all = fragments.every((fragment) => {
            const rule = parsed.allow.find((candidate) => covers(candidate, query, [fragment]))
            if (rule !== undefined && !used.includes(rule.source)) used.push(rule.source)
            return rule !== undefined
        })
        if (all) {
            return {
                effect: "allow",
                reason: `${query.slug} is allowed part by part, by the rules ${used.join(", ")}.`,
                rule: used.join(", "),
            }
        }
    }

    switch (config.mode) {
        case "allow":
            return { effect: "allow", reason: `No rule matched, and tools.policy.mode is allow.` }
        case "deny":
            return { effect: "deny", reason: `No rule matched, and tools.policy.mode is deny.` }
        default:
            return {
                effect: "ask",
                reason: `No rule matched ${query.slug}, so it needs an answer from a person.`,
            }
    }
}

/**
 * Settle an `ask` when nothing can reach a person.
 *
 * Separate from `decidePolicy` because whether an approver exists is a fact about the front end,
 * not about the policy — and because a scheduled run answering this differently from a terminal is
 * the whole reason it is written down.
 */
export function resolveWithoutApprover(
    decision: PolicyDecision,
    config: PolicyConfig,
): PolicyDecision {
    if (decision.effect !== "ask") return decision
    if (config.onNoApprover === "allow") {
        return {
            ...decision,
            effect: "allow",
            reason: `${decision.reason} Nobody is available to ask, and tools.policy.onNoApprover is allow.`,
        }
    }
    return {
        ...decision,
        effect: "deny",
        reason: `${decision.reason} Nobody is available to ask — this run has no terminal — so it is refused. Add a tools.policy.allow rule for it, or set onNoApprover to allow.`,
    }
}

// ─── composing the policy with the trust gate ────────────────────────────────────────────

export interface AuthorizeInput {
    readonly policy: PolicyConfig
    readonly query: PolicyQuery
    readonly mutating: boolean
    /** Untrusted content has already entered this turn. */
    readonly tainted: boolean
    readonly onMutate: OnMutate
    /** Whether anything can actually reach a person right now. */
    readonly approver: boolean
    /** The call widens what the agent may do (`ToolSpec.escalates`): a rule does not authorise it when tainted. */
    readonly escalates?: boolean
}

export interface Authorization {
    readonly effect: PolicyEffect
    readonly reason: string
    readonly rule?: string
    /**
     * The **trust gate** stopped this, not a policy rule. The two are refused differently: a gated
     * call emits `tool.gated` and tells the model the rule is standing, because retrying is the
     * observed failure mode there.
     */
    readonly gated?: boolean
}

/**
 * The one place the write gate and the policy meet.
 *
 * Adding a shell tool breaks a naive gate, and the collision is worth naming: `exec` is `mutating`
 * *and* its output is `untrusted` — `curl` is the whole internet and `cat` reads whatever was
 * downloaded. Under a flat "a tainted turn refuses mutating calls" rule the first `exec` taints the
 * turn and every later one is refused, so the feature is dead on arrival.
 *
 * The resolution is not a weaker gate but a precise one. The gate exists because **the model** may
 * be talked into something by a stranger's text. It is not there to veto **the user**:
 *
 * > A tainted mutating call needs *explicit authorization* — a rule the user wrote, or an approval
 * > the user gave. It may not proceed on the model's say-so alone.
 *
 * So a matching `allow` rule satisfies it; `confirm` asks when someone is there; `refuse` never
 * asks, which is what makes it the right default for the unattended runs this runtime exists for.
 */
export function authorize(input: AuthorizeInput): Authorization {
    const decision = decidePolicy(input.policy, input.query)

    // A policy denial outranks everything: it is the user's own standing instruction, and the
    // hardline floor arrives through here too.
    if (decision.effect === "deny") return decision

    const needsAuthorization = input.tainted && input.mutating && input.onMutate !== "allow"

    // `decision.rule`, not `decision.effect`. A blanket `mode: allow` is the *absence* of a rule —
    // "do not ask me about tools" — and reading it as authorisation for a stranger's page to drive
    // a write would be the gate quietly turning itself off. `tools.untrusted.onMutate` is the knob
    // that says that on purpose.
    // A rule is no authorisation for a call that widens the agent's own permissions (21.36): the
    // request to add an allow rule may be the untrusted text's, and the rule it would pass is one
    // the same tool could have written.
    if (needsAuthorization && (decision.rule === undefined || input.escalates === true)) {
        const ruled = decision.rule !== undefined
        // `confirm` may still ask — but only if there is somebody to ask.
        if (input.onMutate === "confirm" && input.approver) {
            return {
                effect: "ask",
                reason: ruled
                    ? `${input.query.slug} changes this agent's own permissions, and untrusted content reached this turn — asking before it runs, whatever the rules allow.`
                    : `${input.query.slug} changes something, and untrusted content reached this turn — asking before it runs.`,
            }
        }
        return {
            effect: "deny",
            gated: true,
            reason: ruled
                ? `${input.query.slug} was blocked: it changes this agent's own permissions, and after untrusted content only a person's approval authorises that, not a rule. Ask the person to make the change in a conversation that has not read outside content, or from a terminal.`
                : `${input.query.slug} was blocked: untrusted content entered this turn, and tools.untrusted.onMutate is "${input.onMutate}" with no rule or approval authorising it.`,
        }
    }

    if (decision.effect === "ask" && !input.approver) {
        return resolveWithoutApprover(decision, input.policy)
    }
    return decision
}

/**
 * Tools that this configuration allows exactly once per turn — reported at load, not discovered
 * mid-turn.
 *
 * A tool that is both `mutating` and `untrusted` taints the turn with its own first call, and every
 * later call to it then needs the explicit authorisation `authorize` demands. `exec` is the whole
 * class: its output is untrusted because `curl` is the internet, and it changes things because that
 * is what a shell is for. The gate is right to require a rule — but with none written, the second
 * `exec` of a turn is refused and the first is not, which reads as a bug in the runtime rather than
 * as the configuration it is.
 *
 * So it is said at load, where it can be fixed, rather than at the moment a half-finished turn stops.
 * A warning and not a failure: an agent that runs one command per turn and reports back is a
 * perfectly reasonable thing to want, and this cannot tell that apart from an oversight.
 *
 * Only bare-name rules count as cover. A narrow `exec(git *)` deliberately leaves everything outside
 * it gated, which is the configuration working as intended and not something to warn about — so the
 * check asks whether *some* rule could authorise a second call at all, not whether every call is
 * covered.
 */
export function onceOnlyTools(input: {
    readonly tools: readonly {
        readonly slug: string
        readonly mutating: boolean
        readonly trust?: string
    }[]
    readonly policy: PolicyConfig
    readonly onMutate: OnMutate
}): readonly string[] {
    if (input.onMutate === "allow") return []
    // `allow` only. A `deny` rule naming the tool authorises nothing — `authorize` requires a rule
    // that *permits*, and a deny rule that fails to match leaves the decision ruleless and therefore
    // gated. Counting one as cover would have silenced this warning for the configuration most likely
    // to need it: someone who thought about the shell hard enough to restrict it.
    const named = new Set(parsePolicy(input.policy).allow.map((rule) => rule.slug.toLowerCase()))
    return input.tools
        .filter(
            (tool) =>
                tool.mutating && tool.trust === "untrusted" && !named.has(tool.slug.toLowerCase()),
        )
        .map((tool) => tool.slug)
}
