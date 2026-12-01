import { DocsLayout } from "fumadocs-ui/layouts/notebook"
import { evidence } from "@/lib/evidence"
import { baseOptions } from "@/lib/layout.shared"
import { docsRoute } from "@/lib/shared"
import { tree } from "@/lib/tree"

/**
 * The notebook layout: a full-width top bar holding the logo, the four sections as tabs, search,
 * the site's own links and GitHub, with the section's sidebar below it. The sections are the tree's
 * root folders, so the tabs come from the same SUMMARY.md files as the sidebar.
 */
export default function Layout({ children }: LayoutProps<"/docs">) {
    const base = baseOptions()
    return (
        <DocsLayout
            tree={tree}
            {...base}
            // The section tabs already lead to the docs and the reference.
            links={base.links?.filter(
                (link) =>
                    !("url" in link) ||
                    !link.url?.startsWith(docsRoute) ||
                    link.text === "Benchmarks",
            )}
            tabMode="navbar"
            nav={{
                ...base.nav,
                mode: "top",
                children: (
                    <span className="ms-2 hidden rounded-md border border-fd-border px-1.5 py-0.5 font-mono text-[11px] text-fd-muted-foreground md:inline">
                        v{evidence.version}
                    </span>
                ),
            }}
        >
            {children}
        </DocsLayout>
    )
}
