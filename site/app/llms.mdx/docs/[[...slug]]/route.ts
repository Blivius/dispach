import { notFound } from "next/navigation"
import { pageMarkdown } from "@/lib/llm"
import { source } from "@/lib/source"

// Rendered at build: the Markdown files are not traced into a deployed function.
export const dynamic = "force-static"

export async function GET(_request: Request, context: { params: Promise<{ slug?: string[] }> }) {
    const { slug } = await context.params
    const page = source.getPage(slug)
    const text = page === undefined ? undefined : await pageMarkdown(page)
    if (text === undefined) notFound()
    return new Response(text, { headers: { "Content-Type": "text/markdown; charset=utf-8" } })
}

export function generateStaticParams() {
    return source
        .getPages()
        .filter((page) => page.type !== "openapi")
        .map((page) => ({ slug: page.slugs }))
}
