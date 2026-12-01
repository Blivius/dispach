import { join } from "node:path"
import { remarkMdxMermaid, remarkSteps } from "fumadocs-core/mdx-plugins"
import { type LoaderOutput, loader, type Page } from "fumadocs-core/source"
import { metaSchema, pageSchema } from "fumadocs-core/source/schema"
import { applyMdxPreset } from "fumadocs-mdx/config"
import { defineDocs } from "fumadocs-mdx/macro"
import { z } from "zod"
import { openapi } from "./openapi"
import { remarkSite } from "./remark-site"
import { docsRoute } from "./shared"
import { remarkRepoLinks, SPECS_DIR, specSlug } from "./specs"

/** The docs are plain Markdown with an H1 title, so the title comes from the body, not frontmatter. */
function firstHeading(source: string): string {
    return source.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "Untitled"
}

/** The repository root: the developer docs and the specs both sit above `site/`. */
const root = join(process.cwd(), "..")

/** Each page's title from its body, and its links mapped to site routes or GitHub (`specs.ts`). */
const markdown = {
    // ```mermaid blocks become <Mermaid />, ahead of the defaults so code highlighting never sees
    // them. A collection's mdxOptions replace the defaults, so they are re-applied through the preset.
    mdxOptions: applyMdxPreset({
        remarkPlugins: (defaults) => [
            remarkMdxMermaid,
            remarkSite,
            remarkSteps,
            [remarkRepoLinks, { root }],
            ...defaults,
        ],
    }),
    schema: ({ source }: { source: string }) => {
        const defaultTitle = firstHeading(source)
        return pageSchema.extend({
            title: z.string().default(defaultTitle),
        }) as unknown as typeof pageSchema
    },
}

const docs = defineDocs({
    dir: "../developer-docs",
    docs: {
        files: [
            "runtime/**/*.md",
            "contributing/**/*.md",
            "control-plane/**/*.md",
            "reference/**/*.md",
            "!**/SUMMARY.md",
        ],
        ...markdown,
    },
    meta: { schema: metaSchema },
})

/**
 * The binding specs, rendered from `docs/` in place under `reference/specifications`. The macro takes
 * only literals here; `docs:check` fails when this list and `SPECS` disagree.
 */
const specs = defineDocs({
    dir: "../docs",
    docs: {
        files: [
            "02-SPEC-MANIFEST.md",
            "03-SPEC-PLUGIN-API.md",
            "04-SPEC-WIRE.md",
            "07-SPEC-WORKSPACE.md",
            "08-MEMORY.md",
            "23-SPEC-SESSIONS.md",
            "24-SPEC-PEER-ASK.md",
            "25-SPEC-FAN-OUT.md",
            "26-SPEC-TRACES.md",
        ],
        ...markdown,
    },
    meta: { schema: metaSchema },
})

const sources = {
    docs: docs.toFumadocsSource(),
    specs: specs.toFumadocsSource({ baseDir: SPECS_DIR }),
    openapi: await openapi.staticSource({ baseDir: "reference/http" }),
} as const

const loaded = loader<typeof sources>(sources, {
    baseUrl: docsRoute,
    // `README.md` is each folder's index.
    slugs: (_file, next) => {
        const slugs = next()
        if (slugs.join("/").startsWith(`${SPECS_DIR}/`))
            return [...slugs.slice(0, -1), specSlug(slugs.at(-1) ?? "")]
        return slugs.at(-1) === "README" ? slugs.slice(0, -1) : slugs
    },
    plugins: [openapi.loaderPlugin()],
})

// TypeScript 7 widens macro-generated page data through loader(); preserve its emitted MDX fields.
export const source = loaded as LoaderOutput<{
    page:
        | Page<"docs", (typeof docs.docs)[number]>
        | Page<"specs", (typeof specs.docs)[number]>
        | Extract<(typeof loaded)["$inferPage"], { type: "openapi" }>
    meta: (typeof loaded)["$inferMeta"]
    i18n: undefined
}>
