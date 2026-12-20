/**
 * Creating an agent from the browser — the form, and what it says afterwards.
 *
 * Props only, and it fetches nothing, for the reason every component in `panels.tsx` is built that
 * way: `renderToStaticMarkup` then asserts the markup with no DOM and no new dependency. The shell
 * owns the client and the state; this owns the fields.
 *
 * ## The whole point of the stage
 *
 * `POST /v1/agents` ends in `Runtime.adopt`, not in a restart — so the agent is served, its
 * channels are up and its schedules are armed before the response returns. That is what makes a
 * browser a real front door rather than a way to write a file somebody then has to go and start.
 *
 * ## The three things that are easy to get wrong here
 *
 * **A hidden field is not sent.** Visibility is `lib/provision-form.ts`'s job, computed from the
 * `requires` the wire declares. An answer to a question that was never asked is the
 * "accepted and acted on by nobody" shape the route was just corrected for.
 *
 * **A secret is masked, never round-tripped, and never stored.** It lives in the shell's React
 * state, is sent once, is written into the agent's `.env` at `0600`, and no route reads it back.
 * `autoComplete="off"` because a browser offering to save it puts a copy where nothing here can
 * reach, and `spellCheck={false}` because a red underline under a key reads as a typo.
 *
 * **A blank secret is reported after the fact.** `.env` is a **protected path**: neither the agent
 * nor any route can fill it in later, so an agent provisioned with an empty token is one that needs
 * a terminal visit — and saying so beside the directory is the difference between a working agent
 * and a silent one.
 */

import type {
    ModelCheckLike,
    ModelListingLike,
    ProvisionedAgentLike,
    ProvisionOfferLike,
    ProvisionStepLike,
} from "@dispach/client"
import { DEFAULT_BRAND } from "@dispach/core/wire"
import type React from "react"
import { type Answers, blankSecrets, missingAnswers, visibleSteps } from "./lib/provision-form.ts"

/**
 * Why this server will not create an agent, or `undefined` when it will.
 *
 * `GET /v1/provision` answers even when it cannot provision, and reports the two reasons
 * separately, precisely so a page can say which — a `501` and a `403` would each only say "no".
 * Rendered rather than hidden for the same reason a stopped agent is listed: somebody following a
 * link to this panel needs to know why it is empty.
 */
function refusal(offer: ProvisionOfferLike): React.ReactElement | undefined {
    if (!offer.available) {
        return (
            <p className="empty">
                This server has no provisioner, so it cannot create an agent — the case for an
                embedder mounting the API over its own agent store. Run{" "}
                <code>{DEFAULT_BRAND.slug} init</code> where the sandbox is, or mount an agent
                directory.
            </p>
        )
    }
    /**
     * `allowed`, never `local` — the field about *this caller* rather than about the bind.
     *
     * Branching on `local` put this refusal in front of every container operator, who had just
     * exchanged a claim for an admin credential and could in fact create an agent. The panel that
     * exists to make onboarding possible was the one panel that refused it, in the only deployment
     * that ships it.
     */
    if (!offer.allowed) {
        return (
            <p className="empty">
                Creating an agent needs a loopback bind or a credential with the <code>admin</code>{" "}
                capability, and this request has neither. On a server reachable from elsewhere, set{" "}
                <code>server.tokenEnv</code> or present an operator key minted with{" "}
                <code>can: [admin]</code> — or mount a written agent at <code>/agent</code>.
            </p>
        )
    }
    return undefined
}

/** Which of the two models a field is, by its step. */
export type ModelSlot = "main" | "fallback"
const SLOT_OF: Readonly<Record<string, ModelSlot>> = { model: "main", fallbackModel: "fallback" }

/**
 * What the page knows about one model field: its live listing and its check (42b). `key` is the
 * `roleKey` the listing was made for, so a changed provider or key lists again.
 */
export interface ModelState {
    readonly key?: string
    readonly listing?: ModelListingLike | "loading"
    /** `undefined` as well as absent, so an answer that changes the role can clear it. */
    readonly check?: ModelCheckLike | "checking" | undefined
}

/** The line under a model field: what the listing found, then what the check said. */
function ModelNote(props: { readonly state: ModelState | undefined }): React.ReactElement | null {
    const { listing, check } = props.state ?? {}
    const listed =
        listing === undefined ? null : listing === "loading" ? (
            <div className="sub">listing models…</div>
        ) : listing.ok ? (
            <div className="sub">
                {listing.models.length} models from the provider · type to filter
                {listing.hidden > 0
                    ? ` · ${listing.hidden} hidden that cannot be an agent's model`
                    : ""}
            </div>
        ) : (
            <div className="sub error">
                could not list: {listing.reason} {listing.hint} Type the model id.
            </div>
        )
    const checked =
        check === undefined ? null : check === "checking" ? (
            <div className="sub">checking: one short turn with a tool…</div>
        ) : check.ok ? (
            <div className="sub ok">
                ✓ answered in {check.elapsedMs} ms
                {check.toolCall ? " and called the tool" : ", without calling the tool"}
            </div>
        ) : (
            <div className="sub error">
                ✗ {check.error?.message ?? "the check failed"}
                {check.error?.hint === undefined ? null : ` ${check.error.hint}`}
            </div>
        )
    return listed === null && checked === null ? null : (
        <>
            {listed}
            {checked}
        </>
    )
}

/** One field, drawn from what the wire said about it. */
function Field(props: {
    readonly step: ProvisionStepLike
    readonly value: string
    readonly invalid: boolean
    readonly disabled: boolean
    readonly model?: ModelState
    readonly onChange: (value: string) => void
    readonly onFocus?: () => void
}): React.ReactElement {
    const { step, value } = props
    const id = `provision-${step.step}`
    const listing = props.model?.listing
    const listed =
        listing !== undefined && listing !== "loading" && listing.ok ? listing : undefined
    return (
        <div className={props.invalid ? "field invalid" : "field"}>
            <label htmlFor={id}>
                {step.prompt}
                {step.optional ? <span className="sub"> optional</span> : null}
                {step.secret ? (
                    <span className="sub"> · written to .env, never read back</span>
                ) : null}
            </label>
            {step.choices === undefined ? (
                <input
                    id={id}
                    name={step.step}
                    // `password` is what masks it and what keeps it out of a browser's form history.
                    type={step.secret ? "password" : "text"}
                    value={value}
                    disabled={props.disabled}
                    autoComplete={step.secret ? "new-password" : "off"}
                    spellCheck={false}
                    {...(listed === undefined ? {} : { list: `${id}-models` })}
                    {...(props.onFocus === undefined ? {} : { onFocus: props.onFocus })}
                    onChange={(event) => props.onChange(event.target.value)}
                />
            ) : (
                <select
                    id={id}
                    name={step.step}
                    value={value}
                    disabled={props.disabled}
                    onChange={(event) => props.onChange(event.target.value)}
                >
                    {step.choices.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                            {choice.hint === undefined
                                ? choice.label
                                : `${choice.label} — ${choice.hint}`}
                        </option>
                    ))}
                </select>
            )}
            {/* A native datalist: the browser filters it as you type, and any other id is still accepted. */}
            {listed === undefined ? null : (
                <datalist id={`${id}-models`}>
                    {listed.models.map((model) => (
                        <option key={model.id} value={model.id}>
                            {typeof model.name === "string" ? model.name : undefined}
                        </option>
                    ))}
                </datalist>
            )}
            <ModelNote state={props.model} />
            {props.invalid ? <div className="sub error">needs an answer</div> : null}
        </div>
    )
}

/**
 * What was written, and whether it is running.
 *
 * `adopted` empty with an `error` is **not** a failed creation: the agent is on disk either way, so
 * reporting failure while a complete agent sits in the sandbox would send somebody to create a
 * second one. The directory is printed in both cases because it is the thing they need next.
 */
export function Created(props: {
    readonly result: ProvisionedAgentLike
    readonly blank: readonly ProvisionStepLike[]
    readonly onOpen: (id: string) => void
}): React.ReactElement {
    const live = props.result.adopted.includes(props.result.id)
    return (
        <div className="created">
            <h3>
                Created <code>{props.result.id}</code>
            </h3>
            <p>
                <code>{props.result.dir}</code>
                <span className="sub"> · {props.result.files.length} files</span>
            </p>
            {live ? (
                <p className="ok">adopted · live on this host, with its channels and schedules</p>
            ) : (
                <p className="error">
                    written, and <strong>not running</strong>
                    {props.result.error === undefined ? null : (
                        <>
                            {": "}
                            {props.result.error.message}
                            {props.result.error.hint === undefined ? null : (
                                <span className="sub"> {props.result.error.hint}</span>
                            )}
                        </>
                    )}
                </p>
            )}
            {props.result.warnings?.map((warning) => (
                <div key={warning.code} className="warning">
                    <p className="warning-message">{warning.message}</p>
                    <p className="hint">{warning.hint}</p>
                </div>
            ))}
            {props.blank.length === 0 ? null : (
                <div className="blank-secrets">
                    <p>
                        Left empty, and needed before this works:{" "}
                        {props.blank.map((step) => step.prompt).join(", ")}.
                    </p>
                    <p className="sub">
                        Fill them in <code>{props.result.dir}/.env</code> at a terminal —{" "}
                        <code>.env</code> is a protected path, so neither the agent nor this API can
                        write it. The file names each variable in its own comments.
                    </p>
                </div>
            )}
            {live ? (
                <button type="button" onClick={() => props.onOpen(props.result.id)}>
                    open {props.result.id}
                </button>
            ) : null}
        </div>
    )
}

/**
 * The form.
 *
 * `answers` holds every step including the hidden ones, so changing a choice back does not discard
 * what was typed under it; `payloadFor` is what decides what is actually sent. `touched` gates the
 * "needs an answer" markers — flagging an empty required field before anybody has tried to submit
 * is a form that opens looking broken.
 */
export function Onboarding(props: {
    readonly offer: ProvisionOfferLike
    readonly answers: Answers
    readonly busy: boolean
    readonly touched: boolean
    readonly error?: string
    readonly result?: ProvisionedAgentLike
    /** Each model field's listing and check, by slot. */
    readonly models?: Readonly<Partial<Record<ModelSlot, ModelState>>>
    /** A check failed, so the next submit creates without checking again. */
    readonly unverified?: boolean
    readonly onAnswer: (step: string, value: string) => void
    /** Run the checks again, after one failed. */
    readonly onCheck?: () => void
    /** A model field was focused: list what its provider serves. */
    readonly onList?: (slot: ModelSlot) => void
    readonly onSubmit: () => void
    readonly onOpen: (id: string) => void
}): React.ReactElement {
    if (props.result !== undefined) {
        return (
            <Created
                result={props.result}
                blank={blankSecrets(props.offer.steps, props.answers, props.result.secretsFromEnv)}
                onOpen={props.onOpen}
            />
        )
    }

    const blocked = refusal(props.offer)
    if (blocked !== undefined) return blocked

    const visible = visibleSteps(props.offer.steps, props.answers)
    const missing = missingAnswers(props.offer.steps, props.answers)
    const missingSteps = new Set(missing.map((step) => step.step))

    return (
        <form
            className="provision"
            onSubmit={(event) => {
                event.preventDefault()
                props.onSubmit()
            }}
        >
            <p className="sub">
                The same questions <code>{DEFAULT_BRAND.slug} init</code> asks, served from the same
                walk. What you leave alone takes its default. It can read and write files and run
                commands, and asks you before anything risky; channels and the rest are added once
                it exists. The agent is adopted into this server as it is created — there is no
                second command.
            </p>
            {visible.map((step) => {
                const slot = SLOT_OF[step.step]
                const model = slot === undefined ? undefined : props.models?.[slot]
                const onList = props.onList
                return (
                    <Field
                        key={step.step}
                        step={step}
                        value={props.answers[step.step] ?? ""}
                        invalid={props.touched && missingSteps.has(step.step)}
                        disabled={props.busy}
                        {...(model === undefined ? {} : { model })}
                        {...(slot === undefined || onList === undefined
                            ? {}
                            : { onFocus: () => onList(slot) })}
                        onChange={(value) => props.onAnswer(step.step, value)}
                    />
                )
            })}
            {props.error === undefined ? null : <p className="error">{props.error}</p>}
            <button type="submit" disabled={props.busy}>
                {props.busy ? "creating…" : props.unverified ? "create anyway" : "check and create"}
            </button>
            {props.unverified ? (
                <>
                    {props.onCheck === undefined ? null : (
                        <button type="button" disabled={props.busy} onClick={props.onCheck}>
                            check again
                        </button>
                    )}
                    <p className="sub">
                        A model did not pass its check. Check again, pick another model, or create
                        the agent anyway.
                    </p>
                </>
            ) : null}
            {props.touched && missing.length > 0 ? (
                <p className="sub error">
                    {missing.map((step) => step.prompt).join(", ")} — still needed.
                </p>
            ) : null}
        </form>
    )
}
