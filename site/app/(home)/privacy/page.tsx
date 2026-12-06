import type { Metadata } from "next"
import { CONTACT_EMAIL, LegalPage } from "@/components/legal-page"
import { brand, parentCompany, siteUrl } from "@/lib/shared"

const PLUGINS_REPO = `https://github.com/blivius/${brand.slug}-plugins`

export const metadata: Metadata = {
    title: `Privacy · ${brand.name}`,
    description: `What the ${brand.name} plugins, the ${brand.slug}-agent connector and this website collect: no personal data, and page-view counts on the site.`,
    alternates: { canonical: `${siteUrl}/privacy` },
}

export default function PrivacyPage() {
    return (
        <LegalPage
            title="Privacy"
            updated="2026-12-06"
            intro={
                <>
                    This covers the {brand.name} plugin for coding agents, the optional{" "}
                    <code>{brand.slug}-agent</code> connector, and this website. {brand.name} is
                    built by <a href={parentCompany.url}>{parentCompany.name}</a>.
                </>
            }
        >
            <section>
                <h2>The plugin</h2>
                <ul>
                    <li>
                        <strong>What it collects:</strong> nothing. The plugin is Markdown:
                        instructions your coding agent reads. It has no code that runs, no server
                        and no analytics. It never asks for or reads a secret; the skills tell the
                        agent to leave <code>.env</code> files to you.
                    </li>
                    <li>
                        <strong>Who receives data:</strong> no one, from the plugin. The commands
                        the skills suggest run on your machine and talk only to what you configure:
                        your {brand.name} agent, your model provider, your chat apps.
                    </li>
                    <li>
                        <strong>Links:</strong> links to this website carry <code>?ref=plugin</code>
                        , so visits that came from the plugin can be counted. The parameter carries
                        nothing about you.
                    </li>
                    <li>
                        <strong>Retention:</strong> the plugin keeps nothing, so there is nothing to
                        retain or delete.
                    </li>
                </ul>
            </section>

            <section>
                <h2>
                    The <code>{brand.slug}-agent</code> connector and <code>{brand.slug} mcp</code>
                </h2>
                <ul>
                    <li>
                        They talk only to the {brand.name} server you point them at, normally on
                        your own machine, and send nothing to {parentCompany.name} or any third
                        party.
                    </li>
                    <li>
                        <code>{brand.slug} mcp</code> reads the server&apos;s token from your
                        machine so your client&apos;s configuration holds no secret. The token never
                        leaves your machine except in requests to that server.
                    </li>
                    <li>
                        What your agent does with a message is up to that agent&apos;s own
                        configuration and the services you connect it to.
                    </li>
                </ul>
            </section>

            <section>
                <h2>{brand.name} itself</h2>
                <ul>
                    <li>
                        {brand.name} is open-source software you run. It contains no telemetry: it
                        connects only to the services you configure and the sources you ask it to
                        fetch.
                    </li>
                </ul>
            </section>

            <section>
                <h2>This website</h2>
                <ul>
                    <li>
                        It counts page views with Vercel Web Analytics, which uses no third-party
                        cookies, tells visits apart by a hash of the request, and collects no
                        identifiers that follow you across sites. See{" "}
                        <a href="https://vercel.com/docs/analytics/privacy-policy">
                            Vercel&apos;s analytics privacy notice
                        </a>
                        .
                    </li>
                    <li>There are no accounts, forms or sign-ins on this site.</li>
                </ul>
            </section>

            <section>
                <h2>Your controls and questions</h2>
                <ul>
                    <li>
                        Uninstall the plugin or the connector at any time; nothing stays behind.
                    </li>
                    <li>
                        Questions: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> or{" "}
                        <a href={`${PLUGINS_REPO}/issues`}>an issue</a>.
                    </li>
                    <li>
                        Changes to this page are in the{" "}
                        <a href={`https://github.com/blivius/${brand.slug}/commits/main/site`}>
                            repository history
                        </a>
                        .
                    </li>
                </ul>
            </section>
        </LegalPage>
    )
}
