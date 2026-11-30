import { markdownUrl } from "@/lib/llm"
import { brand, siteUrl } from "@/lib/shared"
import { source } from "@/lib/source"

export const dynamic = "force-static"

/** The llms.txt convention: a title, one line, then every page as a Markdown link with a summary. */
export function GET() {
    const lines = [
        `# ${brand.name}`,
        "",
        "> A self-hosted agent runtime your product calls over HTTP.",
        "",
        "## Docs",
        "",
    ]
    for (const page of source.getPages()) {
        if (page.type === "openapi") continue
        const summary = page.data.description === undefined ? "" : `: ${page.data.description}`
        lines.push(`- [${page.data.title}](${siteUrl}${markdownUrl(page.url)})${summary}`)
    }
    lines.push(
        "",
        `The HTTP API is described by ${siteUrl}/docs/reference and the OpenAPI document every server serves at /v1/openapi.json.`,
    )
    return new Response(`${lines.join("\n")}\n`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
    })
}
