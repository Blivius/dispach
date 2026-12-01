#!/usr/bin/env bun
/**
 * Check the developer docs the site publishes: every top-level directory under `developer-docs/` is a
 * section with a `README.md` and a `SUMMARY.md`, every page is in its summary, every local link and
 * anchor resolves, and the site's own section lists name exactly these directories.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, extname, join, relative, resolve } from "node:path"
import { headingSlug, SPECS } from "../site/lib/specs"

const ROOT = resolve(import.meta.dirname, "..")
const DOCS = join(ROOT, "developer-docs")
const failures: string[] = []

const sections = readdirSync(DOCS)
    .filter((name) => statSync(join(DOCS, name)).isDirectory())
    .sort()
const directories = sections.map((name) => join(DOCS, name))
for (const name of sections) {
    if (!existsSync(join(DOCS, name, "README.md")))
        failures.push(`developer-docs/${name} has no README.md`)
}

// The site names its sections twice, as literals its build needs: the sidebar order in `tree.ts` and
// the page globs in `source.ts`. A directory missing from either is a section the site never shows.
const named = (file: string, pattern: RegExp): string[] =>
    [...readFileSync(join(ROOT, file), "utf8").matchAll(pattern)]
        .map((match) => match[1] ?? "")
        .sort()
const sidebar = named("site/lib/tree.ts", /"([\w-]+)"(?=[^\n]*\] as const)/g)
for (const [file, listed] of [
    ["site/lib/tree.ts", sidebar],
    ["site/lib/source.ts", named("site/lib/source.ts", /"([\w-]+)\/\*\*\/\*\.md"/g)],
] as const) {
    if (listed.join(",") !== sections.join(","))
        failures.push(
            `${file} lists sections ${listed.join(", ")}; developer-docs has ${sections.join(", ")}`,
        )
}

const markdownFiles = (directory: string): string[] => {
    const found: string[] = []
    const walk = (current: string): void => {
        for (const name of readdirSync(current)) {
            const path = join(current, name)
            if (statSync(path).isDirectory()) walk(path)
            else if (extname(path) === ".md") found.push(path)
        }
    }
    walk(directory)
    return found
}

// The specs render from `docs/` in place (`site/lib/specs.ts`), so they are pages like any other here.
const specPages = SPECS.map((name) => join(ROOT, "docs", `${name}.md`))
const isSpec = (file: string): boolean => specPages.includes(file)
// `source.ts` must name them as literals for its macro, so that list is checked against SPECS.
const specFiles = [
    ...(
        /const specs = defineDocs\([\s\S]*?files: \[([\s\S]*?)\]/.exec(
            readFileSync(join(ROOT, "site/lib/source.ts"), "utf8"),
        )?.[1] ?? ""
    ).matchAll(/"([\w-]+)\.md"/g),
].map((m) => m[1])
if (specFiles.join(",") !== SPECS.join(","))
    failures.push(
        `site/lib/source.ts renders specs ${specFiles.join(", ")}; site/lib/specs.ts lists ${SPECS.join(", ")}`,
    )

/** Fenced and inline code removed: what a reader sees as prose. */
const prose = (text: string): string =>
    text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1\s*$/gm, "").replace(/`[^`\n]*`/g, "")

// Any Markdown file can be a link target (a guide links `docs/00-DECISIONS.md#…` on GitHub), so its
// headings are read on demand. Code is stripped first: a `# comment` in a fence is no heading.
const headingCache = new Map<string, Set<string>>()
const headingsOf = (file: string): Set<string> => {
    let found = headingCache.get(file)
    if (found === undefined) {
        const text = readFileSync(file, "utf8").replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1\s*$/gm, "")
        found = new Set(
            [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => headingSlug(m[1]?.trim() ?? "")),
        )
        headingCache.set(file, found)
    }
    return found
}

const links = new Map<string, string[]>()
const allPages = [...directories.flatMap(markdownFiles), ...specPages]
for (const file of allPages) {
    const text = readFileSync(file, "utf8")
    // Site prose carries no em dashes, and a rendered spec no private pre-release or consumer names.
    // Quoted program output in code is exempt: it says what the program prints. So is the changelog
    // page, a verbatim copy of CHANGELOG.md: rewriting history would make it wrong (as in facts.ts).
    const visible = prose(text)
    if (visible.includes("\u2014") && !file.endsWith("runtime/changelog.md"))
        failures.push(
            `${relative(ROOT, file)} has an em dash in prose; use a comma, colon or parentheses`,
        )
    if (isSpec(file) && /pilot|velacrew|velaops/i.test(visible))
        failures.push(
            `${relative(ROOT, file)} names a pilot pre-release or a consumer; the site renders it`,
        )
    links.set(
        file,
        [...text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1]?.trim() ?? ""),
    )
}

// fumadocs-openapi's route for an operation: the path lowercased without braces, then the method.
const operationRoutes = new Set<string>()
for (const [path, methods] of Object.entries(
    (
        JSON.parse(readFileSync(join(DOCS, "reference", "openapi.json"), "utf8")) as {
            paths: Record<string, Record<string, unknown>>
        }
    ).paths,
))
    for (const method of Object.keys(methods))
        operationRoutes.add(
            `/docs/reference/http${path.toLowerCase().replace(/[{}]/g, "")}/${method}`,
        )

const navigated = new Set<string>()
for (const [source, targets] of links) {
    for (const raw of targets) {
        if (raw === "" || /^(?:https?:|mailto:)/.test(raw)) continue
        // A generated API page is a route, not a file: it must name an operation in openapi.json.
        if (raw.startsWith("/docs/reference/http/")) {
            if (!operationRoutes.has(raw.split("#")[0] as string))
                failures.push(
                    `${relative(ROOT, source)} links ${raw}, which is no operation in openapi.json`,
                )
            continue
        }
        const [encodedPath, anchor] = raw.split("#", 2)
        const localPath = decodeURIComponent(encodedPath ?? "")
        let target = localPath === "" ? source : resolve(dirname(source), localPath)
        if (existsSync(target) && statSync(target).isDirectory()) target = join(target, "README.md")
        if (!existsSync(target)) {
            failures.push(`${relative(ROOT, source)} links to missing ${raw}`)
            continue
        }
        const outside = relative(DOCS, target).startsWith("..")
        if (source.endsWith("SUMMARY.md") && outside && !isSpec(target)) {
            failures.push(
                `${relative(ROOT, source)} links ${raw}, which is not a rendered spec (site/lib/specs.ts)`,
            )
            continue
        }
        // A Markdown page and an image become site routes; any other file under developer-docs is dead
        // on the site even though it exists on disk (`openapi.json` was linked like this and 404'd).
        // A file elsewhere in the repository renders as its GitHub view (`siteHref`).
        if (
            !outside &&
            extname(target) !== ".md" &&
            !/\.(?:png|jpe?g|gif|svg|webp)$/i.test(target)
        ) {
            failures.push(
                `${relative(ROOT, source)} links to ${raw}, which is not a page on the site; link a page, or the file on GitHub`,
            )
            continue
        }
        if (extname(target) === ".md") {
            if (source.endsWith("SUMMARY.md")) navigated.add(target)
            if (anchor !== undefined && anchor !== "" && !headingsOf(target).has(anchor)) {
                failures.push(`${relative(ROOT, source)} links to missing heading ${raw}`)
            }
        }
    }
}

for (const directory of directories) {
    const summary = join(directory, "SUMMARY.md")
    if (!existsSync(summary)) failures.push(`${relative(ROOT, directory)} has no SUMMARY.md`)
}
for (const page of allPages) {
    if (page.endsWith("SUMMARY.md")) continue
    if (!navigated.has(page)) failures.push(`${relative(ROOT, page)} is absent from its SUMMARY.md`)
}

// The site's own pages link into the docs by route. A route that names no page is a 404 on the
// landing page, which nothing above reads.
const pageFor = (route: string): string | undefined => {
    const path = route.replace(/^\/docs\/?/, "").replace(/[#?].*$/, "")
    for (const candidate of [`${path}.md`, join(path, "README.md")]) {
        const file = join(DOCS, candidate)
        if (existsSync(file)) return file
    }
    return undefined
}
const siteFiles = [
    ...new Bun.Glob("site/{app,lib,components}/**/*.{ts,tsx}").scanSync({ cwd: ROOT }),
]
for (const file of siteFiles) {
    const text = readFileSync(join(ROOT, file), "utf8")
    for (const match of text.matchAll(/["`](\/docs\/[\w/.-]+)["`]/g)) {
        const route = match[1] ?? ""
        // Generated API pages and the redirecting `/docs` root are routes, not files.
        if (route.startsWith("/docs/reference/http")) continue
        if (pageFor(route) === undefined)
            failures.push(`${file} links ${route}, which is no docs page`)
    }
}

// The search index ids each page's headings `<page url>-<n>`, so a page whose path is another's plus
// `-<number>` (`whats-new-0-2` beside `whats-new-0-2-0`) makes `/api/search` throw
// DOCUMENT_ALREADY_EXISTS in production — every query, while every page still renders.
const routes = allPages
    .filter((page) => !page.endsWith("SUMMARY.md"))
    .map((page) => relative(DOCS, page).replace(/(?:\/README)?\.md$/, ""))
for (const route of routes) {
    const clash = routes.find(
        (other) => other !== route && new RegExp(`^${route}-\\d+$`).test(other),
    )
    if (clash !== undefined)
        failures.push(
            `developer-docs/${route} and developer-docs/${clash} collide in the search index (heading ids are <url>-<n>); rename one`,
        )
}

// "What's new since 0.2.0" claims to cover every release after 0.2.0, and the landing page's version chip
// links to it. It stopped at 0.2.3 for ten releases, including 0.2.12's breaking Node floor, because
// nothing compared it with the changelog. Every stable release after 0.2.0 needs a `## <version>` there.
{
    const whatsNew = readFileSync(join(DOCS, "runtime", "whats-new-since-0-2-0.md"), "utf8")
    const released = [
        ...readFileSync(join(ROOT, "CHANGELOG.md"), "utf8").matchAll(/^## (\d+\.\d+\.\d+) /gm),
    ]
        .map((m) => m[1] as string)
        .filter((v) => v !== "0.2.0" && !v.startsWith("0.1."))
    for (const version of released) {
        if (!new RegExp(`^## ${version.replaceAll(".", "\\.")}$`, "m").test(whatsNew))
            failures.push(
                `developer-docs/runtime/whats-new-since-0-2-0.md has no "## ${version}" section, and CHANGELOG.md released it`,
            )
    }
}

// The landing page's primary button must lead to the page that installs what the hero shows.
const landing = readFileSync(join(ROOT, "site/app/(home)/page.tsx"), "utf8")
const quickstart = /const QUICKSTART = "([^"]+)"/.exec(landing)?.[1]
const quickstartPage = quickstart === undefined ? undefined : pageFor(quickstart)
if (quickstartPage === undefined) failures.push("site/app/(home)/page.tsx has no QUICKSTART page")
else if (!readFileSync(quickstartPage, "utf8").includes("npm install"))
    failures.push(
        `${relative(ROOT, quickstartPage)} is the landing page's quickstart and never shows \`npm install\`, which the hero prints`,
    )

// The runtime section must reach the HTTP reference without the section switcher (site/lib/tree.ts
// puts it first in this group).
if (!/^- Runtime reference$/m.test(readFileSync(join(DOCS, "runtime", "SUMMARY.md"), "utf8")))
    failures.push(
        'developer-docs/runtime/SUMMARY.md has no "Runtime reference" group for the HTTP API link',
    )

// Every operation in the generated reference says what it answers: a success body (or a status that
// has none) and the error shape. An omitted body renders as "Empty", which reads as a fact.
const openapi = JSON.parse(readFileSync(join(DOCS, "reference", "openapi.json"), "utf8")) as {
    paths: Record<string, Record<string, { responses?: Record<string, { content?: unknown }> }>>
}
const bodiless = new Set(["101", "204", "301", "302", "304"])
for (const [path, operations] of Object.entries(openapi.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
        const responses = Object.entries(operation.responses ?? {})
        const success = responses.filter(([code]) => /^[123]/.test(code))
        if (
            success.length === 0 ||
            success.some(([code, r]) => !bodiless.has(code) && r.content === undefined)
        )
            failures.push(
                `openapi.json ${method.toUpperCase()} ${path} has a success status with no body`,
            )
        if (responses.some(([code, r]) => /^[45]/.test(code) && r.content === undefined))
            failures.push(
                `openapi.json ${method.toUpperCase()} ${path} has an error status with no error body`,
            )
    }
}

// Vercel builds only what `.vercelignore` lets through, so a file the site reads from outside `site/`
// and `developer-docs/` builds locally and fails the deploy (the specs and `evals/models.json` did).
// Every such file needs its own `!path` line: the relative imports in the site's source, the specs,
// and the decisions log `specs.ts` reads.
const allowed = new Set(
    readFileSync(join(ROOT, ".vercelignore"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("!"))
        .map((line) => line.slice(1).trim()),
)
const siteSources = (directory: string): string[] =>
    readdirSync(directory, { recursive: true, encoding: "utf8" })
        .filter(
            (name) => /\.tsx?$/.test(name) && !/(^|\/)(node_modules|\.next|\.source)\//.test(name),
        )
        .map((name) => join(directory, name))
const needed = new Set(["docs/00-DECISIONS.md", ...SPECS.map((name) => `docs/${name}.md`)])
for (const file of ["lib", "app", "components"].flatMap((d) =>
    siteSources(join(ROOT, "site", d)),
)) {
    for (const match of readFileSync(file, "utf8").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
        const target = relative(ROOT, resolve(dirname(file), match[1] ?? ""))
        if (target.startsWith("site/") || target.startsWith("developer-docs/")) continue
        needed.add(extname(target) === "" ? `${target}.ts` : target)
    }
}
for (const path of needed)
    if (!allowed.has(path))
        failures.push(
            `the site reads ${path}, which .vercelignore keeps out of the deploy: add !${path}`,
        )

if (failures.length > 0) {
    process.stderr.write(
        `developer documentation failed ${failures.length} check(s):\n${failures
            .map((failure) => `  - ${failure}`)
            .join("\n")}\n`,
    )
    process.exit(1)
}

process.stdout.write(
    `developer documentation: ${sections.length} sections, ${allPages.length} Markdown files\n`,
)
