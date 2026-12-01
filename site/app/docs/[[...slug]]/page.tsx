import { DocsBody, DocsPage } from "fumadocs-ui/layouts/notebook/page"
import { createRelativeLink } from "fumadocs-ui/mdx"
import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { OpenAPIPage } from "@/components/api-page"
import { getMDXComponents } from "@/components/mdx"
import { PageActions } from "@/components/page-actions"
import { markdownUrl } from "@/lib/llm"
import { brand, siteUrl } from "@/lib/shared"
import { source } from "@/lib/source"

/**
 * Fumadocs resolves only `./` and `../` links, and the docs are written with bare `page.md` links. A bare path is made explicit rather than rewriting every page.
 */
const explicit = (href: string | undefined) =>
    href !== undefined && /^[\w-][^:]*\.md(#.*)?$/.test(href) ? `./${href}` : href

export default async function Page(props: PageProps<"/docs/[[...slug]]">) {
    const params = await props.params
    const page = source.getPage(params.slug)
    if (!page) notFound()

    if (page.type === "openapi") {
        return (
            <DocsPage full>
                <DocsBody>
                    <OpenAPIPage {...page.data.getOpenAPIPageProps()} />
                </DocsBody>
            </DocsPage>
        )
    }

    // The Markdown carries its own H1, so the page renders no separate title.
    const MDX = page.data.body
    const RelativeLink = createRelativeLink(source, page)
    return (
        <DocsPage toc={page.data.toc} breadcrumb={{ includeRoot: true }}>
            {/* A measure for reading: about 72 characters, where the full column ran near 95. */}
            <DocsBody className="max-w-[72ch] [&_p]:leading-[1.7] [&_li]:leading-[1.65]">
                <div className="float-end ms-4 mt-1">
                    <PageActions
                        markdown={markdownUrl(page.url)}
                        pageUrl={`${siteUrl}${page.url}`}
                    />
                </div>
                <MDX
                    components={getMDXComponents({
                        a: ({ href, ...rest }) => <RelativeLink href={explicit(href)} {...rest} />,
                    })}
                />
            </DocsBody>
        </DocsPage>
    )
}

export function generateStaticParams() {
    return source.generateParams()
}

export async function generateMetadata(props: PageProps<"/docs/[[...slug]]">): Promise<Metadata> {
    const params = await props.params
    const page = source.getPage(params.slug)
    if (!page) notFound()
    return {
        title: `${page.data.title} · ${brand.name}`,
        description: page.data.description,
        alternates: { canonical: `${siteUrl}${page.url}` },
    }
}
