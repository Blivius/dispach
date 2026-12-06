import type { Metadata } from "next"
import { CONTACT_EMAIL, LegalPage } from "@/components/legal-page"
import { brand, parentCompany, siteUrl } from "@/lib/shared"

const PLUGINS_REPO = `https://github.com/blivius/${brand.slug}-plugins`
const VERCEL_NOTICE = "https://vercel.com/docs/analytics/privacy-policy"

export const metadata: Metadata = {
    title: `Privacy · ${brand.name}`,
    description: `The personal data the ${brand.name} plugins, the ${brand.slug}-agent connector and this website collect, why, who receives it, how long it is kept, and your controls.`,
    alternates: { canonical: `${siteUrl}/privacy` },
}

/**
 * Organised by the five points the OpenAI plugin guidelines (4.1) require a policy to state: the
 * categories of personal data, the purposes, the recipients, retention, and the user's controls. An
 * earlier version was organised by component and the portal's review flagged it.
 */
export default function PrivacyPage() {
    return (
        <LegalPage
            title="Privacy"
            updated="2026-12-06"
            intro={
                <>
                    This policy covers the {brand.name} plugin for coding agents (ChatGPT, Codex,
                    Claude Code, Antigravity, Gemini CLI), the optional{" "}
                    <code>{brand.slug}-agent</code> connector, the <code>{brand.slug} mcp</code>{" "}
                    command, and this website. They are published by{" "}
                    <a href={parentCompany.url}>{parentCompany.name}</a>, which you can reach at{" "}
                    <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
                </>
            }
        >
            <section>
                <h2>Personal data we collect</h2>
                <ul>
                    <li>
                        <strong>The plugin:</strong> none. It is Markdown, instructions your coding
                        agent reads, with no code that runs, no server and no analytics. It never
                        asks for or reads a secret; the skills tell the agent to leave{" "}
                        <code>.env</code> files to you.
                    </li>
                    <li>
                        <strong>
                            The <code>{brand.slug}-agent</code> connector and{" "}
                            <code>{brand.slug} mcp</code>:
                        </strong>{" "}
                        none. They send your requests only to the {brand.name} server you point them
                        at, normally on your own machine. <code>{brand.slug} mcp</code> reads that
                        server&apos;s token from your machine, and the token goes nowhere except to
                        that server.
                    </li>
                    <li>
                        <strong>{brand.name} itself:</strong> none. It is open-source software you
                        run, with no telemetry. It connects only to the services you configure.
                    </li>
                    <li>
                        <strong>This website:</strong> page-view records through Vercel Web
                        Analytics: the time, the page, the referring page and the other request
                        details listed in <a href={VERCEL_NOTICE}>Vercel&apos;s notice</a>. Visits
                        are told apart by a hash of the request, with no cookies and no identifier
                        that follows you across sites. Links from the plugin carry{" "}
                        <code>?ref=plugin</code>, which says only where the visit came from.
                    </li>
                    <li>
                        <strong>When you contact us:</strong> your email address and what you write,
                        or, for a GitHub issue, your GitHub username and the issue.
                    </li>
                </ul>
            </section>

            <section>
                <h2>Why we use it</h2>
                <ul>
                    <li>
                        Page-view records: to see which documentation people read and how many
                        visits come from the plugin, so we know what to improve. Never for
                        advertising or to identify you.
                    </li>
                    <li>Your messages and issues: to answer you and fix what you report.</li>
                </ul>
            </section>

            <section>
                <h2>Who receives it</h2>
                <ul>
                    <li>Vercel, which hosts this website and runs its analytics for us.</li>
                    <li>GitHub, for issues you open there. Issues are public.</li>
                    <li>Our email provider, for email you send us.</li>
                    <li>No one else. We do not sell or share personal data.</li>
                </ul>
            </section>

            <section>
                <h2>How long we keep it</h2>
                <ul>
                    <li>
                        The plugin, the connector, <code>{brand.slug} mcp</code> and {brand.name}{" "}
                        itself keep nothing for us, so there is nothing to retain.
                    </li>
                    <li>
                        The hash that tells visits apart is discarded after 24 hours. Page-view
                        records are kept for one month, the reporting window of our Vercel plan.
                    </li>
                    <li>
                        Email: until your question is resolved, then deleted on request. Issues stay
                        on GitHub until you or we delete them.
                    </li>
                </ul>
            </section>

            <section>
                <h2>Your controls</h2>
                <ul>
                    <li>
                        Uninstall the plugin or the connector at any time; nothing stays behind.
                    </li>
                    <li>
                        A browser content blocker stops the analytics script, and the site works
                        without it.
                    </li>
                    <li>
                        Ask us to see or delete anything you sent us:{" "}
                        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. You can edit or
                        delete your own GitHub issues, or ask in{" "}
                        <a href={`${PLUGINS_REPO}/issues`}>an issue</a>.
                    </li>
                </ul>
            </section>

            <section>
                <h2>Changes</h2>
                <ul>
                    <li>
                        Every change to this page is in the{" "}
                        <a href={`https://github.com/blivius/${brand.slug}/commits/main/site`}>
                            repository history
                        </a>
                        , with its date.
                    </li>
                </ul>
            </section>
        </LegalPage>
    )
}
