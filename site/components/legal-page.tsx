import type { ReactNode } from "react"
import { SiteFooter } from "@/components/site-footer"

/** One page of plain policy text. The privacy and terms pages share it, so they read as a pair. */
export function LegalPage({
    title,
    updated,
    intro,
    children,
}: {
    title: string
    /** ISO date of the last change; the repository history has every earlier one. */
    updated: string
    intro: ReactNode
    children: ReactNode
}) {
    return (
        <main className="flex flex-1 flex-col">
            <div className="mx-auto w-full max-w-3xl px-5 py-12 sm:px-8">
                <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h1>
                <p className="mt-2 font-mono text-xs text-fd-muted-foreground">
                    Last updated {updated}
                </p>
                <p className="mt-5 text-sm leading-relaxed text-fd-muted-foreground sm:text-base">
                    {intro}
                </p>
                <div className="mt-8 space-y-8 text-sm leading-relaxed sm:text-base [&_a]:underline [&_a]:underline-offset-4 [&_a:hover]:text-term-accent [&_code]:font-mono [&_code]:text-[0.9em] [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:tracking-tight [&_li]:mt-2 [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:pl-5">
                    {children}
                </div>
            </div>
            <SiteFooter />
        </main>
    )
}

export const CONTACT_EMAIL = "hello@blivius.com"
