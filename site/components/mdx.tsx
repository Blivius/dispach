import defaultMdxComponents from "fumadocs-ui/mdx"
import type { MDXComponents } from "mdx/types"
import { ReferenceDocsHub, RuntimeDocsHub } from "./docs-hub"
import { Mermaid } from "./mermaid"

export function getMDXComponents(components?: MDXComponents) {
    return {
        ...defaultMdxComponents,
        Mermaid,
        RuntimeDocsHub,
        ReferenceDocsHub,
        ...components,
    } satisfies MDXComponents
}

export const useMDXComponents = getMDXComponents

declare global {
    type MDXProvidedComponents = ReturnType<typeof getMDXComponents>
}
