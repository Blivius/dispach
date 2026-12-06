import type { Metadata } from "next"
import { CONTACT_EMAIL, LegalPage } from "@/components/legal-page"
import { brand, parentCompany, repoUrl, siteUrl } from "@/lib/shared"

const PLUGINS_REPO = `https://github.com/blivius/${brand.slug}-plugins`

export const metadata: Metadata = {
    title: `Terms · ${brand.name}`,
    description: `Terms for the ${brand.name} plugin and the ${brand.slug}-agent connector.`,
    alternates: { canonical: `${siteUrl}/terms` },
}

export default function TermsPage() {
    return (
        <LegalPage
            title="Terms"
            updated="2026-12-06"
            intro={
                <>
                    These terms cover the {brand.name} plugin and the{" "}
                    <code>{brand.slug}-agent</code> connector in{" "}
                    <a href={PLUGINS_REPO}>blivius/{brand.slug}-plugins</a>, published by{" "}
                    <a href={parentCompany.url}>{parentCompany.name}</a>.
                </>
            }
        >
            <section>
                <ul>
                    <li>
                        <strong>License.</strong> The plugin is open source under the{" "}
                        <a href={`${PLUGINS_REPO}/blob/main/LICENSE`}>Apache-2.0 license</a>. You
                        may use, copy, change and share it under that license.
                    </li>
                    <li>
                        <strong>As is.</strong> It is provided as is, without warranty of any kind,
                        as the license says. {parentCompany.name} is not liable for losses arising
                        from its use, to the extent the law allows.
                    </li>
                    <li>
                        <strong>What it does.</strong> The skills are instructions for your coding
                        agent. Your agent decides what to run, on your machine and under your
                        permissions, and you remain responsible for reviewing the commands it runs,
                        the agents you create and the data you give them.
                    </li>
                    <li>
                        <strong>Other services.</strong> {brand.name} itself is governed by{" "}
                        <a href={`${repoUrl}#license`}>its own licenses</a>. The model providers,
                        chat apps and other services you connect an agent to are governed by their
                        own terms.
                    </li>
                    <li>
                        <strong>No affiliation.</strong> Naming OpenAI, Anthropic, Google, Codex,
                        Claude Code, Antigravity, Gemini CLI, Telegram, WhatsApp, Slack or Microsoft
                        Teams does not mean they endorse this plugin.
                    </li>
                    <li>
                        <strong>Changes.</strong> These terms may change; the{" "}
                        <a href={`${repoUrl}/commits/main/site`}>repository history</a> shows every
                        change and when it was made.
                    </li>
                </ul>
            </section>
            <p>
                Questions: <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
            </p>
        </LegalPage>
    )
}
