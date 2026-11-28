/**
 * Sign in with ChatGPT, on the models page (decision 18.3).
 *
 * Props only, like every panel. The wording follows OpenAI's guidelines for plan usage: the button
 * reads "Continue with ChatGPT", an account using its plan says "Using ChatGPT plan", and "Manage
 * usage" links to ChatGPT's own settings. Offered only by a loopback host the CLI started; anywhere
 * else the card says why rather than showing a button that would answer 403.
 */

import type { ChatGPTPlanLike } from "@dispach/client"
import type React from "react"

export function ChatGPTPlanCard(props: {
    readonly plan: ChatGPTPlanLike | undefined
    readonly busy: boolean
    readonly note?: string
    readonly onSignIn: () => void
    readonly onSignOut: () => void
    readonly onRefresh: () => void
}): React.ReactElement | null {
    const { plan } = props
    if (plan === undefined) return null
    const active = plan.accounts.find((account) => account.active) ?? plan.accounts[0]
    return (
        <section className="card plan-card" aria-label="ChatGPT plan">
            <h3>ChatGPT plan</h3>
            {!plan.available ? (
                <p className="muted">
                    Sign in with ChatGPT is offered only by a server on this machine (bound to
                    127.0.0.1). Agents here use API keys.
                </p>
            ) : active === undefined ? (
                <>
                    <p className="muted">
                        Let your own agents use your ChatGPT plan for OpenAI models: set a role's{" "}
                        <code>api: openai-responses</code> and{" "}
                        <code>options: {"{ auth: chatgpt }"}</code>. Only your own turns on this
                        machine use it.
                    </p>
                    <button type="button" disabled={props.busy} onClick={props.onSignIn}>
                        Continue with ChatGPT
                    </button>
                </>
            ) : (
                <>
                    <p>
                        <strong>
                            {active.plan ? "Using ChatGPT plan" : "Plan usage not granted"}
                        </strong>
                        {" · "}
                        {active.account}
                        {" · "}
                        <a href={plan.manageUrl} target="_blank" rel="noreferrer">
                            Manage usage
                        </a>
                    </p>
                    <p className="muted">
                        Plan usage is separate from this server: it is your ChatGPT subscription.
                    </p>
                    <button type="button" disabled={props.busy} onClick={props.onSignOut}>
                        Sign out
                    </button>
                </>
            )}
            {props.note === undefined ? null : (
                <p className="note">
                    {props.note}{" "}
                    <button type="button" className="link" onClick={props.onRefresh}>
                        Refresh
                    </button>
                </p>
            )}
        </section>
    )
}
