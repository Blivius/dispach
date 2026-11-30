import type { source } from "./source"

type DocsPage = ReturnType<typeof source.getPages>[number]

/** A page's Markdown as written, which is what a person pasting it into a model wants. */
export async function pageMarkdown(page: DocsPage): Promise<string | undefined> {
    if (page.type === "openapi") return undefined
    return page.data.getText("raw")
}

/** Where a page's Markdown is served: `/llms.mdx/docs/<slug>`. */
export const markdownUrl = (url: string): string => url.replace(/^\/docs/, "/llms.mdx/docs")
