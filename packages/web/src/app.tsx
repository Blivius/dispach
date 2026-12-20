/**
 * The shell: a credential gate, the sidebar over every agent and server panel, the chat, and the
 * data each panel is handed — every panel itself is props-only and lives in its own module.
 *
 * ## Why the turn is streamed here and not in a hook per component
 *
 * One `stream()` loop owns the transcript, because a turn is one thing. The recorded terminal
 * failure is instructive: the TUI once committed accumulated text at `turn.end` and produced "every
 * tool row, then all the reasoning" — a turn rendered out of order because two places were deciding
 * when text became a row. The loop here feeds `reduce`, and nothing else writes rows.
 *
 * ## Reattach is not a feature here, it is the default
 *
 * `POST /messages` returns and the turn runs detached; a refresh mid-turn must not lose it. So opening a
 * conversation, by any route, asks the server whether a turn is running in it and follows that one
 * (`lib/open.ts`). That is the same property `GET /approvals` exists for one layer down — a client that
 * only *listens* loses a pending question to a page reload.
 */

import type {
    AgentClient,
    AgentConfig,
    ChatGPTPlanLike,
    DispachClient,
    ModelCheckLike,
    ModelListingLike,
    PendingApproval,
    ProvisionedAgentLike,
    ProvisionOfferLike,
    ScheduleRecord,
    SessionSummary,
    ToolSummary,
    TurnHandle,
} from "@dispach/client"
import { DispachError } from "@dispach/client"
import { DEFAULT_BRAND, EVENT_TYPES, isChildSession } from "@dispach/core/wire"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { type Attachment, Composer, Rows, Waiting } from "./chat.tsx"
import { Keys } from "./keys.tsx"
import {
    type Credential,
    exchangeClaim,
    forgetKey,
    client as makeClient,
    rememberKey,
    resolveCredential,
} from "./lib/auth.ts"
import { hrefFor, type PanelName, placeFrom } from "./lib/deep-link.ts"
import { afterUserScroll } from "./lib/follow.ts"
import { type LiveStream, liveStream } from "./lib/live.ts"
import { missingQuestion, nextWaiting, readConversation, stillWaiting } from "./lib/open.ts"
import { paletteEntries } from "./lib/palette.ts"
import {
    CONSOLE_DEFAULTS,
    carryAnswers,
    checkInTurn,
    initialAnswers,
    missingAnswers,
    payloadFor,
    roleKey,
    walkAnswers,
} from "./lib/provision-form.ts"
import {
    conversationFor,
    messageId,
    nextSent,
    type Place,
    parseSent,
    putBack,
    SENT,
    type Sent,
    type StoredSent,
    samePlace,
    sentAgain,
    stillSent,
    type Unsent,
} from "./lib/send.ts"
import {
    conversationLabel,
    isPersonalConversation,
    newConversationKey,
    OPEN_SESSION,
    rememberedSession,
    rememberSession,
    sharesConversations,
    writableKey,
} from "./lib/session.ts"
import {
    asOwn,
    EMPTY,
    emptyFor,
    reduce,
    settle,
    type Transcript,
    withUser,
} from "./lib/transcript.ts"
import {
    type ModelChange,
    ModelsPanel,
    type ResolvedCapabilities,
    type SecretRow,
} from "./models.tsx"
import { type ModelSlot, type ModelState, Onboarding } from "./onboarding.tsx"
import {
    AddChannel,
    BackupPanel,
    FilesPanel,
    type ImportReport,
    type Template,
    TemplateForm,
    TemplateVars,
    type Webhook,
    WebhooksPanel,
    type WorkspaceEntry,
} from "./ops.tsx"
import {
    ApiPanel,
    HomePanel,
    type Peer,
    type TeamMember,
    TeamPanel,
    ThemeToggle,
    type WeekUsage,
} from "./overview.tsx"
import { Palette } from "./palette.tsx"
import {
    AGENT_PANELS,
    AgentList,
    type AgentRow,
    type ChannelRow,
    ChannelsPanel,
    ConfigPanel,
    SchedulesPanel,
    SERVER_PANELS,
    SessionControls,
    ToolsPanel,
    WarningsPanel,
    type WireError,
} from "./panels.tsx"
import {
    type Action,
    ActionsPanel,
    MemoryPanel,
    type Note,
    PeoplePanel,
    type Person,
    type Project,
    type Room,
    type RoomMessage,
    type RoomSkip,
    RoomsPanel,
} from "./people.tsx"
import { ChatGPTPlanCard } from "./plan.tsx"
import type { RefreshReport } from "./tools.tsx"
import { type Replay, type ReplayStep, type TurnRow, TurnsPanel } from "./turns.tsx"
import { RANGES, type RangeKey, UsagePanel, type UsageReport } from "./usage.tsx"
import { Wordmark } from "./wordmark.tsx"

/** Messages this tab sent whose turns it has not seen end (`lib/send.ts`). */
function storedSent(): readonly StoredSent[] {
    try {
        return parseSent(sessionStorage.getItem(SENT))
    } catch {
        return []
    }
}

function storeSent(list: readonly StoredSent[]): void {
    try {
        sessionStorage.setItem(SENT, JSON.stringify(list))
    } catch {
        // Storage refused (a private window): the open page still knows.
    }
}

export function App(props: { readonly baseUrl: string }): React.ReactElement {
    const [credential, setCredential] = useState<Credential | undefined>()
    const [failure, setFailure] = useState<string>()

    useEffect(() => {
        resolveCredential(props.baseUrl)
            .then(setCredential)
            .catch((error: unknown) =>
                // A transport failure is not an authentication answer (see `auth.ts`): showing a
                // paste-a-token screen to somebody whose server is down sends them after the wrong
                // problem entirely.
                setFailure(error instanceof Error ? error.message : String(error)),
            )
    }, [props.baseUrl])

    if (failure !== undefined) {
        return (
            <Gate title="Cannot reach the server">
                <p>{failure}</p>
                <button type="button" onClick={() => window.location.reload()}>
                    Try again
                </button>
            </Gate>
        )
    }
    if (credential === undefined) return <Gate title="Connecting…" />
    if (credential.kind === "needed")
        return <PasteCredential baseUrl={props.baseUrl} because={credential.because} />

    return (
        <Workspace
            baseUrl={props.baseUrl}
            token={credential.kind === "key" ? credential.secret : undefined}
        />
    )
}

function Gate(props: {
    readonly title: string
    readonly children?: React.ReactNode
}): React.ReactElement {
    return (
        <div className="gate">
            <div className="card">
                <div className="brand">
                    <Wordmark height={20} />
                </div>
                <h2>{props.title}</h2>
                {props.children}
            </div>
        </div>
    )
}

/**
 * The fourth credential state: something is needed and we have none.
 *
 * Two ways in, and both are offered because they belong to different people. A **claim** is what
 * `serve` printed, which the operator has in a terminal or in `docker logs`. A **key** is what a
 * platform minted through `POST /v1/keys` and handed over. The container token is deliberately not
 * mentioned: it would work, and pasting the credential every scheduled caller shares into a browser
 * is exactly what operator keys exist to stop.
 */
function PasteCredential(props: {
    readonly baseUrl: string
    readonly because: string
}): React.ReactElement {
    const [value, setValue] = useState("")
    const [error, setError] = useState<string>()
    const [busy, setBusy] = useState(false)

    const submit = async (asClaim: boolean) => {
        setBusy(true)
        setError(undefined)
        try {
            const secret = asClaim ? await exchangeClaim(props.baseUrl, value.trim()) : value.trim()
            rememberKey(secret)
            window.location.reload()
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught))
            setBusy(false)
        }
    }

    return (
        <Gate title="This server needs a credential">
            {/* The usual `because` restates the title; only a different reason earns its line. */}
            {props.because.replace(/\.$/, "") === "This server needs a credential" ? null : (
                <p>{props.because}</p>
            )}
            <input
                value={value}
                type="password"
                autoComplete="off"
                placeholder="paste a claim or an operator key"
                onChange={(event) => setValue(event.target.value)}
            />
            <p className="hint" style={{ margin: "10px 0 16px" }}>
                <code>{DEFAULT_BRAND.slug} serve</code> prints a one-time claim at boot while no key
                exists; a claim is exchanged for a key this browser keeps. To mint a key instead,
                run <code>{DEFAULT_BRAND.slug} credential create</code> where the server runs. An
                agent's own <code>.env</code> token is not the server's.
            </p>
            <div className="ask">
                <div className="buttons">
                    <button
                        type="button"
                        className="primary"
                        disabled={busy || value.trim() === ""}
                        onClick={() => submit(true)}
                    >
                        Exchange a claim
                    </button>
                    <button
                        type="button"
                        disabled={busy || value.trim() === ""}
                        onClick={() => submit(false)}
                    >
                        Use as a key
                    </button>
                </div>
            </div>
            {error === undefined ? null : (
                <p className="note bad" style={{ marginTop: 12 }}>
                    {error}
                </p>
            )}
        </Gate>
    )
}

/**
 * Where you are. A name rather than a variant object, because it is also what goes in the URL.
 *
 * It was `{kind:"chat"} | {kind:"keys"}` — a discriminated union carrying no data, which is a
 * string with extra steps. Now that a place is round-tripped through the address bar, the string
 * *is* the state, and `lib/deep-link.ts` owns which names are real so the shell cannot invent one.
 */
/**
 * Whether a thrown error is the agent having gone, rather than anything else.
 *
 * At module scope on purpose. Defined inside the component it is stable-looking and is not —
 * recreated every render, so the exhaustive-deps rule wants it in three dependency lists, and
 * putting it there makes every memo around it change on every render. It reads nothing from the
 * component, so the honest fix is that it is not part of one. (Not the rule's *offered* fix, which
 * is to add the dependency — this repo has a recorded case where taking that offer enforced a cap
 * once at mount and never again.)
 */
const isGone = (caught: unknown): boolean => caught instanceof DispachError && caught.status === 404

type Panel = PanelName

/** What the bar says for a panel that is not the chat. Keyed, so a new panel needs a title. */
const TITLES: Readonly<Record<Exclude<Panel, "chat">, string>> = {
    home: "Overview",
    team: "Team",
    models: "Models",
    turns: "Turns",
    usage: "Usage",
    "server-usage": "Usage, all agents",
    api: "API",
    new: "New agent",
    tools: "Tools",
    schedules: "Schedules",
    channels: "Channels",
    config: "Settings",
    keys: "Operator keys",
    people: "People",
    rooms: "Rooms",
    actions: "Actions",
    memory: "Memory",
    webhooks: "Webhooks",
    backup: "Backup",
    files: "Files",
}

function Workspace(props: {
    readonly baseUrl: string
    readonly token: string | undefined
}): React.ReactElement {
    const clientRef = useRef<DispachClient>(makeClient(props.baseUrl, props.token))
    const [agents, setAgents] = useState<readonly AgentRow[]>([])
    const [agentId, setAgentId] = useState<string>()
    const [agentName, setAgentName] = useState<string>()
    const [starting, setStarting] = useState<string>()
    /** Any question already waiting, for a page that opened after the turn blocked. */
    const [pending, setPending] = useState<readonly PendingApproval[]>([])

    /**
     * The current agent is no longer hosted. Stop asking, and say so.
     *
     * **Found in a browser, and only visible there.** With a page open on an agent that was then
     * stopped, every agent-scoped fetch — approvals on a 5-second timer, plus the panels — answered
     * 404 in a loop, dozens of times, with nothing on screen. The approvals poller's own comment
     * justified it: *"a failed poll is not worth a banner; the next one will say so"*, which is true
     * of a transient failure and false of a 404, because the next one says the same thing forever.
     *
     * A 404 on an agent route means exactly one thing — `withAgent` could not resolve it — so it is
     * not a poll to retry, it is a selection that has expired. The listing is re-read because that
     * is what turns this into something actionable: the agent reappears as a stopped row in the
     * picker, with the `start` that fixes it.
     */
    const agentGone = useCallback(async () => {
        setAgentId(undefined)
        setAgentName(undefined)
        setPending([])
        setError("this agent is no longer running on this server — start it from the list")
        try {
            setAgents(await clientRef.current.agents())
        } catch {
            // The listing failing too means the server itself is unreachable, which the next
            // interaction reports. Replacing the sentence above with a transport error would trade
            // a useful message for a vaguer one.
        }
    }, [])

    const [sessions, setSessions] = useState<readonly SessionSummary[]>([])
    const [sessionKey, setSessionKey] = useState<string>()
    const current = sessions.find((row) => row.sessionKey === sessionKey)
    /**
     * "+ new conversation" was clicked and nothing has been sent yet. Under an owner or peer scope the
     * rotation waits for the first message (decision 15.12): a click alone must not move where the
     * person's next Telegram message lands.
     */
    const [fresh, setFresh] = useState(false)
    // Seeded from the address, so a bookmark of a panel opens on it. `useState`'s initialiser
    // semantics are what make this a seed rather than a prop that would fight a later navigation.
    // A bare address — no agent, no panel — lands on the overview: with several agents on a server
    // "whichever is running" is a guess, and the grid is the answer to "what is here".
    const [panel, setPanel] = useState<Panel>(() => {
        const params = new URL(window.location.href).searchParams
        if (params.get("agent") === null && params.get("panel") === null) return "home"
        return placeFrom(window.location.href).panel
    })
    /** Sign in with ChatGPT (decision 18.3), read when the models page opens. */
    const [plan, setPlan] = useState<ChatGPTPlanLike>()
    const [planBusy, setPlanBusy] = useState(false)
    const [planNote, setPlanNote] = useState<string>()
    const readPlan = useCallback(() => {
        clientRef.current.chatgptPlan().then(setPlan, () => setPlan(undefined))
    }, [])
    useEffect(() => {
        if (panel === "models") readPlan()
    }, [panel, readPlan])
    const signInPlan = useCallback(() => {
        setPlanBusy(true)
        clientRef.current
            .chatgptSignIn()
            .then(({ url }) => {
                window.open(url, "_blank", "noopener")
                setPlanNote("Finish the sign-in in the new tab, then refresh.")
            })
            .catch((caught: unknown) =>
                setPlanNote(caught instanceof Error ? caught.message : String(caught)),
            )
            .finally(() => setPlanBusy(false))
    }, [])
    const signOutPlan = useCallback(() => {
        setPlanBusy(true)
        clientRef.current
            .chatgptSignOut()
            .then(({ revoked }) => {
                setPlanNote(
                    revoked
                        ? "Signed out."
                        : "Signed out here. OpenAI did not confirm the revocation; disconnect the app in ChatGPT's settings to be sure.",
                )
                readPlan()
            })
            .catch((caught: unknown) =>
                setPlanNote(caught instanceof Error ? caught.message : String(caught)),
            )
            .finally(() => setPlanBusy(false))
    }, [readPlan])
    const [state, setState] = useState<Transcript>(EMPTY)
    const [draft, setDraft] = useState("")
    const [images, setImages] = useState<readonly Attachment[]>([])
    /** The role the next message runs on; `undefined` is `main`. Per agent, reset on switch. */
    const [role, setRole] = useState<string>()
    const [error, setError] = useState<string>()
    const stopRef = useRef<(() => Promise<void>) | undefined>(undefined)
    /**
     * One stream per turn, owned outside this component so it can be tested.
     *
     * `lib/live.ts` holds the reasoning. The short version: this file is where the untested code
     * was, and a guard written against a component whose effects never mount could not fail.
     */
    const liveRef = useRef<LiveStream>(liveStream())
    /** Which opening of a conversation the page is on: a message sent from an older one is not its. */
    const viewRef = useRef(0)
    /** Which read of it is the newest. Anything an older one brings is discarded. */
    const readRef = useRef(0)
    /** A conversation is being read: its rows, and any card in them, are not on the page yet. */
    const readingRef = useRef(false)
    /** Sent from this page and not seen to end: the turn on the page, and those waiting behind it. */
    const [sent, setSent] = useState<readonly Sent[]>([])
    const sentRef = useRef(sent)
    const changeSent = useCallback((next: readonly Sent[]) => {
        sentRef.current = next
        setSent(next)
    }, [])
    const busy = state.running || sent.length > 0
    /** Messages that did not go, with the conversation each was written in. */
    const unsentRef = useRef<readonly Unsent<Attachment>[]>([])
    /** The conversation on the page now, for an answer that arrives after it changed. */
    const placeRef = useRef<Place>({ agentId, sessionKey })
    placeRef.current = { agentId, sessionKey }
    /** Questions already gone looking for, so a turn this page cannot stream is not looked up every poll. */
    const triedRef = useRef(new Set<string>())
    const dialectRef = useRef("nlt")
    dialectRef.current = agents.find((entry) => entry.id === agentId)?.dialect ?? "nlt"

    /**
     * Which agent, and its name for the title.
     *
     * `?agent=` first, then the first one running. The query parameter is what `web run <agent>`
     * puts there, and reading it here is what stops that URL being a lie — a link naming an agent
     * that the page then ignores is declared vocabulary nothing consumes, which this repo has paid
     * for more than once (`kv`, `eviction: oldest`, `includeHistory`).
     *
     * **A path was the alternative and costs five things** a query parameter does not: a route, a
     * `WEB_ASSETS` entry, a spec row, a `spec.test.ts` change, and either a catch-all — which would
     * make `/v1/agentss` answer `200 text/html` — or a 404 on reload. The no-catch-all decision
     * stands; this is how a deep link works without it.
     *
     * An id that names nothing **falls back** rather than erroring, and says nothing about it: the
     * ordinary cause is a bookmark to an agent that has since been stopped or removed, and a blank
     * screen with "no such agent" would be a worse answer than the one running agent there is.
     */
    useEffect(() => {
        const asked = new URL(window.location.href).searchParams.get("agent") ?? undefined
        clientRef.current
            .agents()
            .then((agents) => {
                // **The first agent that is actually running.** The listing carries a thin row for
                // a stopped one so a picker can offer to start it, and taking `agents[0]` blindly
                // would open a chat against an agent with no runtime behind it — every send a 404.
                // The whole list is kept, stopped rows included: a picker that hid them would
                // leave somebody who switched an agent off with no way to discover that they had.
                setAgents(agents)
                const running = agents.filter((entry) => entry.status !== "disabled")
                const first = running.find((entry) => entry.id === asked) ?? running[0]
                if (first === undefined) {
                    /**
                     * Nothing to show, so show the thing that fixes it.
                     *
                     * This is the shape the whole phase is for: install, open the page, create an
                     * agent, talk to it. Without this an empty server paints a chat against no
                     * agent — a composer whose every send is a 404 and a sidebar with one greyed
                     * group, which reads as broken rather than as new.
                     *
                     * **An explicit `?panel=` wins**, because a link somebody followed says where
                     * they meant to go and `placeFrom` cannot tell "no parameter" from
                     * "`panel=chat`". The address bar is deliberately not rewritten: this is a
                     * consequence of the listing being empty, not a place that was navigated to,
                     * and a reload re-derives it.
                     */
                    if (new URL(window.location.href).searchParams.get("panel") === null) {
                        setPanel("new")
                    }
                    return
                }
                setAgentId(first.id)
                setAgentName(first.name)
                // The dialect decides whether the token stream needs filtering, and it is known
                // once and never changes for an agent —  is config, never auto-detected. Defaulted
                // because the field is optional on the listing's disabled rows, and a running agent
                // always carries it.
                setState((previous) => ({
                    ...previous,
                    filter: emptyFor(first.dialect ?? "nlt").filter,
                }))
                document.title = `${first.name} · ${DEFAULT_BRAND.name}`
            })
            .catch((caught: unknown) => setError(describe(caught)))
    }, [])

    /**
     * The per-agent facade, **memoised on the id** — and this one line is load-bearing.
     *
     * `client.agent(id)` builds a fresh object literal on every call, so calling it in the render
     * body gave `agent` a new identity every render. Everything keyed on it followed:
     * `refreshSessions`, then `follow`, then the reattach effect below — which has no cleanup, so
     * each render started *another* `/stream?chunks=true` for the same turn, and each stream's
     * `setState` committed a render that started another.
     *
     * Every one of those streams folded into one `Transcript` and one **mutable** `StreamFilter`, so
     * a real session rendered `DoingDoingDoingDoing good good good…` and then the finished reply
     * eight more times. The proof was in the screenshot: the first block read `thinking · 1068
     * chars` and every repeat `178`, and 1068 = 178 × 6 — six streams interleaving into one buffer,
     * then eight late attaches each replaying the turn and committing a clean copy of their own.
     *
     * The same loop hammered `GET /sessions` until the browser refused new connections and reported
     * a *same-origin* fetch as `Failed to fetch`. The CLI has never had this: `lib/source.ts:281`
     * guards with `if (pump !== undefined) return` on a subscription mounted on stable deps.
     */
    const agent: AgentClient | undefined = useMemo(
        () => (agentId === undefined ? undefined : clientRef.current.agent(agentId)),
        [agentId],
    )
    /** The agent on the page now, for an answer that arrives after it changed. */
    const agentRef = useRef(agent)
    agentRef.current = agent

    /**
     * The roles a message may run on, from `GET /config`'s rows — `model.main` plus every declared
     * `model.<name>`. Read once per agent; a key without `admin` cannot see config and simply gets
     * no picker, which is the honest degradation.
     */
    const [roles, setRoles] = useState<readonly string[]>([])
    useEffect(() => {
        setRoles([])
        setRole(undefined)
        if (agent === undefined) return
        let cancelled = false
        agent
            .config()
            .then((config) => {
                if (cancelled) return
                setRoles(
                    config.settings
                        .filter(
                            (row) => /^model\.[^.<]+$/.test(row.path) && row.value !== undefined,
                        )
                        .map((row) => row.path.slice("model.".length)),
                )
            })
            .catch(() => undefined)
        return () => {
            cancelled = true
        }
    }, [agent])

    /**
     * Addresses a schedule may deliver to: every channel peer a message has arrived from. The one
     * trustworthy source — a bot cannot ask Telegram for the id behind a handle, and a handle copied
     * from `allowFrom` fires perfectly and reaches nobody.
     */
    const recipients = useMemo(
        () =>
            sessions
                .filter(
                    (row) =>
                        ![
                            "web",
                            "local",
                            "api",
                            "schedule",
                            "room",
                            "owner",
                            "peer",
                            "shared",
                        ].includes(row.channel),
                )
                .map((row) => ({
                    channel: row.channel,
                    to: row.peerId,
                    label: `${row.channel} → ${row.peerId}`,
                })),
        [sessions],
    )

    const scopeOf = (id: string | undefined): string | undefined =>
        agents.find((entry) => entry.id === id)?.sessionScope

    const refreshSessions = useCallback(async () => {
        if (agent === undefined) return
        try {
            // Not a delegation's own session: those are a child of a turn, not a conversation.
            const rows = (await agent.sessions()).filter((row) => !isChildSession(row.sessionKey))
            if (agentRef.current !== agent) return
            setSessions(rows)
            // **Cleared on success, or one transient failure is permanent.** The old code set the
            // error and never unset it, and because the string was identical every time React
            // bailed out of the re-render — so the banner sat there with nothing retrying behind
            // it. A poll that recovers has to say so on the surface that reported the fault.
            setError(undefined)
        } catch (caught) {
            // Routed through the same predicate as every other agent-scoped fetch. Left to set a
            // raw error, this races the sentence `agentGone` writes and sometimes wins — so the
            // page would report `agent_not_found` where it has one plain explanation to give.
            if (isGone(caught)) void agentGone()
            else setError(describe(caught))
        }
    }, [agent, agentGone])

    useEffect(() => {
        void refreshSessions()
    }, [refreshSessions])

    /**
     * Follow one turn to its end, folding every frame into the transcript.
     *
     * **One stream per turn, enforced rather than hoped for.** The gate is `lib/live.ts`, which is
     * this package's spelling of `cli/src/lib/source.ts:281`'s `if (pump !== undefined) return`.
     * The memo above stops the effect below from re-firing; the gate stops everything else — a
     * second `send`, a `StrictMode` double-invoke, a future effect that gains a dependency — from
     * opening a second subscription into the same accumulator. The memo alone would have fixed
     * today's symptom and left the shape that produced it.
     *
     * The abort is the other half, and it comes from the same place. `AgentClient.stream` has taken
     * a `signal` since the client was written and this call site passed none, so a stream outlived
     * the agent and session it was started for: `goTo` and `openSession` both reset the transcript
     * and neither could stop a stream still writing into it. `handle.stop()` is a *server-side turn
     * cancel* and was never the same thing as hanging up.
     */
    const follow = useCallback(
        async (first: string | undefined, forAgent: AgentClient) => {
            const live = liveRef.current
            /** Draw the message whose turn is next, when nothing is on the page in its way. */
            const promote = () => {
                if (readingRef.current || live.following() !== undefined) return undefined
                const next = nextSent(sentRef.current)
                if (next === undefined) return undefined
                changeSent(
                    sentRef.current.map((entry) =>
                        entry.id === next.id ? { ...entry, drawn: true } : entry,
                    ),
                )
                setState((previous) => withUser(previous, next.text))
                return next.turnId
            }
            // One turn after another, as the server runs them: a message sent while another client's turn
            // was waiting is behind it, and its reply is followed once that one has ended.
            let turnId = first ?? promote()
            while (turnId !== undefined) {
                const current: string = turnId
                const signal = live.begin(current)
                // Already following this turn. Opening a second stream is what produced six copies of
                // one reply interleaved into a single accumulator.
                if (signal === undefined) return
                const handle = forAgent.turn(current)
                stopRef.current = () => handle.stop()
                try {
                    // `children`: a routed call's subagent streams into its block under the tool row.
                    for await (const item of handle.stream({
                        chunks: true,
                        children: true,
                        signal,
                    })) {
                        // One more item can arrive after the abort, and the page may be another one by then.
                        if (signal.aborted) break
                        setState((previous) => reduce(previous, asOwn(item, current)))
                    }
                } catch (caught) {
                    // An abort is this page closing the stream on purpose: a session switch, an agent
                    // switch, an unmount. Reporting it would put a transport error on screen for an
                    // action the reader just took.
                    if (!signal.aborted) {
                        setError(describe(caught))
                        setState((previous) => ({ ...previous, running: false }))
                    }
                }
                // Closed or replaced before its end. A message it was showing stays recorded, and whatever
                // is on the page now finds it again.
                if (!live.finish(signal)) return
                stopRef.current = undefined
                changeSent(sentRef.current.filter((entry) => entry.turnId !== current))
                storeSent(storedSent().filter((entry) => entry.turnId !== current))
                void refreshSessions()
                turnId = promote()
            }
        },
        [refreshSessions, changeSent],
    )

    /**
     * Put a conversation on the page: its history, and the turn in flight in it, live.
     *
     * The turn is detached from the connection by design, so any way of arriving here (a reload, the
     * sidebar, "waiting on you") can find one running with nobody watching. Without this the page looked
     * idle while the agent was working, and a question waiting in it was nowhere to be answered.
     *
     * A message sent from here can be waiting behind that turn. It stays below it, and follows in order.
     *
     * `true` when it was shown; `false` when the page moved on meanwhile.
     */
    const show = useCallback(
        async (key: string, target: AgentClient, turnId?: string): Promise<boolean> => {
            readRef.current += 1
            const read = readRef.current
            const stale = () => read !== readRef.current
            readingRef.current = true
            try {
                const opened = await readConversation(target, key, { turnId, stale })
                if (opened === undefined) return false
                const following = liveRef.current.following()
                // The turn the page has from here on: the one running, or the one it had, when that is
                // only waiting to run.
                const onPage = opened.turn?.turnId ?? following
                changeSent(
                    stillSent(
                        sentRef.current,
                        storedSent().filter((entry) =>
                            samePlace(entry, { agentId: target.id, sessionKey: key }),
                        ),
                        onPage === undefined ? opened.shown : new Set([...opened.shown, onPage]),
                    ),
                )
                // It is there already, and redrawing would lose what it has streamed.
                if (following !== undefined && onPage === following) return true
                const blank = { ...emptyFor(dialectRef.current), rows: opened.rows }
                setState(opened.turn === undefined ? blank : withUser(blank, opened.turn.input))
                if (opened.turn !== undefined) void follow(opened.turn.turnId, target)
                return true
            } catch (caught) {
                if (stale()) return false
                throw caught
            } finally {
                if (!stale()) {
                    readingRef.current = false
                    void follow(undefined, target)
                }
            }
        },
        [follow, changeSent],
    )

    /** Leave what is on the page: close its stream, and let nothing still being read for it land. */
    const leave = useCallback(() => {
        viewRef.current += 1
        readRef.current += 1
        readingRef.current = false
        liveRef.current.abort()
        stopRef.current = undefined
        changeSent([])
    }, [changeSent])

    /**
     * Put a message that failed after its conversation was left back in the box, now that it is open. One
     * that was in the box of the conversation being left goes the way any draft does.
     */
    const restoreUnsent = useCallback((place: Place) => {
        unsentRef.current = unsentRef.current.filter(
            (entry) => !entry.inBox || samePlace(entry.place, place),
        )
        const here = unsentRef.current.filter(
            (entry) => !entry.inBox && samePlace(entry.place, place),
        )
        if (here.length === 0) return
        unsentRef.current = unsentRef.current.map((entry) =>
            here.includes(entry) ? { ...entry, inBox: true } : entry,
        )
        setDraft((since) => here.reduceRight((box, entry) => putBack(entry.typed, box), since))
        setImages((since) => [...here.flatMap((entry) => entry.images), ...since])
    }, [])

    useEffect(() => {
        if (agent === undefined) return
        let stored: string | null = null
        try {
            stored = sessionStorage.getItem(OPEN_SESSION)
        } catch {}
        // A reload reopens the conversation this tab had open (QA C1).
        const remembered = agentId === undefined ? undefined : rememberedSession(stored, agentId)
        const view = viewRef.current
        void (async () => {
            // A tab with nothing remembered opens the person's own conversation when the agent keeps
            // one across surfaces, so what was said on Telegram this morning is on the screen.
            const key = remembered ?? (await currentConversation(agent))
            // The page moved on while that was being asked, or a first message is already on its way.
            if (view !== viewRef.current || sentRef.current.length > 0) return
            restoreUnsent({ agentId, sessionKey: key })
            if (key === undefined) return
            // Written here rather than through `remember`, a fresh closure every render that would
            // re-run this effect on each one.
            try {
                if (agentId !== undefined)
                    sessionStorage.setItem(OPEN_SESSION, rememberSession(agentId, key))
            } catch {}
            setSessionKey(key)
            try {
                await show(key, agent)
            } catch {
                // A conversation that no longer exists opens empty, as a new one would.
            }
        })()
        // The cleanup this never had. Without it, a change of agent left the previous agent's
        // stream writing into a transcript the page had already replaced.
        return leave
    }, [agent, agentId, show, leave, restoreUnsent])

    useEffect(() => {
        if (agent === undefined) return
        let live = true
        const tick = () => {
            agent
                .approvals()
                .then((list) => {
                    if (live) setPending(list)
                })
                .catch((caught: unknown) => {
                    // A transient failure is not worth a banner and the next poll will say so. A
                    // 404 is not transient: the agent is gone, and retrying every five seconds
                    // forever is the silent failure this used to be.
                    if (live && isGone(caught)) void agentGone()
                })
        }
        tick()
        // Polled rather than pushed, because a page that only listens loses a prompt to a reload —
        // the recovery path `GET /approvals` exists for. Slow, because it is a backstop: the live
        // stream is what shows a question promptly.
        const timer = window.setInterval(tick, 5_000)
        return () => {
            live = false
            window.clearInterval(timer)
        }
    }, [agent, agentGone])

    const waiting = useMemo(
        () => stillWaiting(pending, agentId, state.rows),
        [pending, agentId, state.rows],
    )

    /**
     * A question in the conversation on the page, from a turn somebody else started: show that turn. Also
     * when a message of this page's own is being followed: that one is waiting behind the question.
     */
    useEffect(() => {
        if (agent === undefined || readingRef.current) return
        const question = missingQuestion(waiting, sessionKey, state.rows, {
            tried: triedRef.current,
            following: liveRef.current.following(),
        })
        if (question === undefined) return
        const { approvalId } = question
        triedRef.current.add(approvalId)
        show(question.sessionKey, agent, question.turnId).then(
            (shown) => {
                if (!shown) triedRef.current.delete(approvalId)
            },
            // Not worth a banner: the next poll asks again.
            () => triedRef.current.delete(approvalId),
        )
    }, [agent, waiting, sessionKey, state.rows, show])

    const send = async () => {
        const typed = draft
        const attached = images
        const text = typed.trim() === "" && attached.length > 0 ? "(image)" : typed.trim()
        if (text === "" || agent === undefined) return
        const bubble =
            attached.length === 0
                ? text
                : `${text}\n[${attached.length} image${attached.length === 1 ? "" : "s"}]`
        const open = writableKey(sessionKey)
        const place: Place = { agentId: agent.id, sessionKey: open }
        const again = sentAgain(unsentRef.current, { place, typed, images: attached })
        // What was in the box is on its way, or was edited into a different message.
        unsentRef.current = unsentRef.current.filter(
            (entry) => !(entry.inBox && samePlace(entry.place, place)),
        )
        const random = (count: number) => crypto.getRandomValues(new Uint8Array(count))
        const id = again?.id ?? messageId(random)
        if (open !== sessionKey) {
            leave()
            setSessionKey(open)
            setState(emptyFor(dialectRef.current))
        }
        setDraft("")
        setImages([])
        setError(undefined)
        changeSent([...sentRef.current, { id, text: bubble }])
        const view = viewRef.current
        let key = again?.sessionKey
        let handle: TurnHandle
        try {
            // A new conversation gets its own key rather than the server's `api:default` (QA C1) — and
            // where the agent keeps one per person, "new" is a rotation, made now that it is used.
            key ??= await conversationFor({
                open,
                fresh,
                scope: scopeOf(agentId),
                rotate: () => agent.rotateSession(),
                mint: () => newConversationKey(random),
            })
            if (fresh) setFresh(false)
            // `chunks` at the send, not only at the attach: a reply streamed before the stream
            // attached was otherwise missing from the replay, and the page showed no reply at all.
            handle = await agent.send(text, {
                sessionKey: key,
                idempotencyKey: id,
                chunks: true,
                ...(role === undefined ? {} : { role }),
                ...(attached.length === 0
                    ? {}
                    : {
                          images: attached.map((image) => ({
                              data: image.data,
                              mediaType: image.mediaType,
                          })),
                      }),
            })
        } catch (caught) {
            // It did not go, as far as this page can tell: no bubble claims otherwise, and what was typed
            // goes back in the box of the conversation it was written in, never in another's.
            changeSent(sentRef.current.filter((entry) => entry.id !== id))
            const inBox = samePlace(placeRef.current, place)
            // The id is spent when the server says it belongs to another message.
            const spent = caught instanceof DispachError && caught.code === "idempotency_key_reused"
            unsentRef.current = [
                ...unsentRef.current,
                {
                    place,
                    typed,
                    images: attached,
                    inBox,
                    id: spent ? messageId(random) : id,
                    sessionKey: key,
                },
            ]
            if (inBox) {
                setDraft((since) => putBack(typed, since))
                setImages((since) => [...attached, ...since])
                setError(describe(caught))
            } else {
                setError(
                    `${describe(caught)}\nYour message is kept in the conversation you wrote it in.`,
                )
            }
            if (view === viewRef.current) void follow(undefined, agent)
            return
        }
        const taken: Sent = { id, text: bubble, turnId: handle.turnId }
        storeSent([
            ...storedSent().filter((entry) => entry.id !== id),
            { ...taken, turnId: handle.turnId, agentId: agent.id, sessionKey: handle.sessionKey },
        ])
        if (view === viewRef.current) {
            changeSent(sentRef.current.map((entry) => (entry.id === id ? taken : entry)))
            // The server answers the key the turn runs in, which `sessions.scope` may have moved into
            // the person's conversation: adopted whenever it differs, not only for a new one.
            if (handle.sessionKey !== sessionKey) {
                setSessionKey(handle.sessionKey)
                remember(handle.sessionKey)
                void refreshSessions()
            }
            if (!handle.replayed) {
                await follow(undefined, agent)
                return
            }
        } else if (
            !samePlace(placeRef.current, { agentId: agent.id, sessionKey: handle.sessionKey })
        ) {
            // The page moved to another conversation while this one was being sent. The turn runs, and
            // opening its conversation shows it; following it here would write it into the wrong one.
            void refreshSessions()
            return
        }
        // The turn may be anywhere by now: running, ended, or already on the page. Reading says which.
        await show(handle.sessionKey, agent).catch((caught: unknown) => setError(describe(caught)))
    }

    const answer = async (approvalId: string, granted: boolean) => {
        if (agent === undefined) return
        try {
            await agent.approve(approvalId, granted)
            setState((previous) => settle(previous, approvalId, granted ? "granted" : "denied"))
        } catch (caught) {
            // `approval_not_found` covers answered-already and abandoned-with-its-turn alike, and
            // neither is worth an error banner — `approval.resolved` is already arriving on the
            // stream and will settle the row with the right sentence.
            if (!(caught instanceof DispachError && caught.code === "approval_not_found"))
                setError(describe(caught))
        }
    }

    const remember = (key: string | undefined) => {
        try {
            if (key === undefined || agentId === undefined) sessionStorage.removeItem(OPEN_SESSION)
            else sessionStorage.setItem(OPEN_SESSION, rememberSession(agentId, key))
        } catch {
            // Storage refused (a private window): the tab simply forgets, as before.
        }
    }

    const openSession = async (key: string | undefined) => {
        // Close the live stream *before* replacing the transcript it is writing into. Without this
        // a turn started in one conversation went on appending rows to the next one — the
        // transcript was reset, the stream was not, and nothing connected the two.
        leave()
        setPanel("chat")
        setFresh(false)
        setSessionKey(key)
        remember(writableKey(key))
        setState(emptyFor(dialectRef.current))
        // Opening the one already open keeps what is being typed in it.
        if (key !== sessionKey) setDraft("")
        restoreUnsent({ agentId, sessionKey: key })
        if (key === undefined || agent === undefined) return
        // The stored conversation, so switching does not look like starting over. Prose only: turn
        // statistics were true of a process that has exited, which the TUI's `seedHistory` records.
        try {
            await show(key, agent, missingQuestion(waiting, key, state.rows)?.turnId)
        } catch (caught) {
            setError(describe(caught))
        }
    }

    /** "Waiting on you": to the oldest question, and pressed again, to the next conversation with one. */
    const openWaiting = () => {
        const key = nextWaiting(waiting, { sessionKey, onScreen: panel === "chat" })
        if (key === undefined) return
        const following = liveRef.current.following()
        if (
            key !== sessionKey ||
            missingQuestion(waiting, key, state.rows, { following }) !== undefined
        ) {
            void openSession(key)
            return
        }
        goTo({ panel: "chat" })
        document.querySelector(".ask .buttons")?.scrollIntoView({ block: "center" })
    }

    /**
     * The report panels' data, fetched when one is opened rather than at mount.
     *
     * Lazily because it is read-only and nobody is billed for what they do not look at, and
     * **re-fetched on every open** rather than cached: a tool catalogue changes on a reload and a
     * schedule's next run moves every time it fires, so a cached panel is one that quietly shows
     * yesterday. `/v1/agents/:id` is one request for the channels, and its `channels[]` carries the
     * `needs_input` payload precisely so a page that opened *after* the QR was issued still has it.
     */
    const [report, setReport] = useState<{
        readonly tools: readonly ToolSummary[]
        readonly schedules: readonly ScheduleRecord[]
        readonly channels: readonly ChannelRow[]
        /** Boot findings: capabilities this agent could not set up. See `WarningsPanel`. */
        readonly warnings: readonly WireError[]
        readonly team?: readonly TeamMember[]
        readonly peers?: readonly Peer[]
        readonly ask?: boolean
        readonly secrets: readonly SecretRow[]
        readonly catalogueTokens?: number
        readonly config?: AgentConfig
        /** The agent's declared phases; absent on an unphased agent, which has no phase to set. */
        readonly phases?: readonly string[]
        readonly capabilities?: ResolvedCapabilities
    }>({ tools: [], schedules: [], channels: [], warnings: [], secrets: [] })

    const [channelBusy, setChannelBusy] = useState<string | undefined>(undefined)
    const [channelNote, setChannelNote] = useState<string | undefined>(undefined)

    /**
     * Re-read the panels' data.
     *
     * A function rather than only an effect, because the **writing** panels need it: a schedule
     * added or a setting saved changes what the listing says, and patching the local copy from a
     * response would be a second opinion about the server's state — the same reasoning `startAgent`
     * and `createAgent` already use for re-reading the agent listing instead of trusting `adopted`.
     */
    const refreshReport = useCallback(async (target: AgentClient) => {
        const [tools, schedules, described, config, secrets] = await Promise.all([
            target.tools(),
            target.schedules(),
            target.describe(),
            // Fetched with the rest rather than on its own panel, because a *write* to it has
            // to refresh everything: setting `schedules` or `tools.pinned` through the config
            // panel changes what the schedule and tool panels say, and one round trip that
            // leaves two panels stale is how a surface comes to disagree with itself.
            target.config(),
            // Whether each key variable is set, never its value: the models panel's "key missing".
            target.secrets().catch(() => []),
        ])
        setReport({
            tools,
            schedules,
            channels: described.channels ?? [],
            warnings: described.warnings ?? [],
            ...(described.team === undefined ? {} : { team: described.team }),
            ...(described.peers === undefined ? {} : { peers: described.peers }),
            ask: described.ask === true,
            secrets,
            ...(described.catalogueTokens === undefined
                ? {}
                : { catalogueTokens: described.catalogueTokens }),
            ...(described.capabilities === undefined
                ? {}
                : { capabilities: described.capabilities }),
            ...(described.phases === undefined || described.phases.length === 0
                ? {}
                : { phases: described.phases }),
            config,
        })
    }, [])

    /**
     * Connect, disconnect, or set a channel's credential — then **re-read**.
     *
     * The re-read is the part worth stating: `enabled` and `credentialSet` both come off the agent
     * resource, and a panel that flipped its own local copy would show a state the server may not
     * have reached — `applied: false` is a real outcome, since the file is written before the agent
     * is replaced and a turn in flight refuses the replace. Reading it back is the only way the
     * page says what is actually true.
     */
    const writeChannel = useCallback(
        async (
            channelId: string,
            changes: { readonly enabled?: boolean; readonly credential?: string },
        ) => {
            if (agent === undefined) return
            setChannelBusy(channelId)
            setChannelNote(undefined)
            try {
                const result = await agent.setChannel(channelId, changes)
                setChannelNote(
                    [
                        ...result.notes,
                        // Said rather than implied: a write that landed and has not taken effect is
                        // the normal case while a turn is running, and silence about it reads as a
                        // change that did nothing.
                        ...(result.applied
                            ? []
                            : [
                                  `Not in force yet: ${result.pending?.message ?? "restart to apply"}`,
                              ]),
                    ].join(" "),
                )
                await refreshReport(agent)
            } catch (failure) {
                setChannelNote(failure instanceof Error ? failure.message : String(failure))
            } finally {
                setChannelBusy(undefined)
            }
        },
        [agent, refreshReport],
    )

    const unpair = useCallback(
        async (channelId: string) => {
            if (agent === undefined) return
            setChannelBusy(channelId)
            setChannelNote(undefined)
            try {
                setChannelNote((await agent.unpairChannel(channelId)).note)
                await refreshReport(agent)
            } catch (failure) {
                setChannelNote(failure instanceof Error ? failure.message : String(failure))
            } finally {
                setChannelBusy(undefined)
            }
        },
        [agent, refreshReport],
    )

    useEffect(() => {
        if (agent === undefined) return
        if (
            panel !== "team" &&
            panel !== "models" &&
            panel !== "tools" &&
            panel !== "schedules" &&
            panel !== "channels" &&
            panel !== "config"
        )
            return
        let cancelled = false
        void (async () => {
            try {
                await refreshReport(agent)
                // The panel may have changed while these were in flight, and a late write would
                // repaint a surface nobody is looking at with data for one they left.
                if (cancelled) return
            } catch (caught) {
                if (cancelled) return
                if (isGone(caught)) void agentGone()
                else setError(describe(caught))
            }
        })()
        return () => {
            cancelled = true
        }
    }, [agent, panel, agentGone, refreshReport])

    /**
     * One writer for both editing panels, and the reason it is one function.
     *
     * Every write here has the same three obligations: say which row is busy so the rest of the
     * page stays usable, re-read the listing rather than patch it, and report a refusal with the
     * server's own words. Four call sites each doing that is four places for one of the three to go
     * missing — and the one that goes missing silently is the re-read, which leaves a panel showing
     * a schedule that has been deleted.
     */
    const [writing, setWriting] = useState<string>()
    const [writeNote, setWriteNote] = useState<string>()
    const write = useCallback(
        async (key: string, work: (target: AgentClient) => Promise<string | undefined>) => {
            if (agent === undefined) return
            setWriting(key)
            setError(undefined)
            setWriteNote(undefined)
            try {
                const note = await work(agent)
                setWriteNote(note)
                await refreshReport(agent)
            } catch (caught) {
                if (isGone(caught)) void agentGone()
                else setError(describe(caught))
            } finally {
                setWriting(undefined)
            }
        },
        [agent, agentGone, refreshReport],
    )

    /**
     * Save one setting.
     *
     * `applied` is read rather than assumed. The file is written before the agent is replaced and
     * `dispose` refuses while a turn is in flight, so a successful write can legitimately come back
     * unapplied — and saying "saved" alone would describe a change that is not in force. The
     * server's own `pending.message` is passed through, because it knows why far better than this
     * page does.
     */
    const saveSetting = useCallback(
        (path: string, value: string, options: { confirm: boolean }) =>
            void write(path, async (target) => {
                const result = await target.setConfig(path, value, {
                    ...(options.confirm ? { confirm: true } : {}),
                })
                if (result.applied) {
                    return result.reflowed
                        ? `${path} saved. The manifest was re-serialised, so its comments have moved — worth a look at the diff.`
                        : undefined
                }
                return `${path} was written to the manifest and is not in force yet: ${result.pending?.message ?? "the agent could not be replaced"}`
            }),
        [write],
    )

    /**
     * The meter and the turn log, read when their panels open and re-read on each open — a figure
     * that is a day old is a figure about yesterday. Three groupings in one request each, because
     * `by` is a list and one call with all three would multiply the buckets.
     */
    const [usage, setUsage] = useState<UsageReport>()
    /** The Overview's line per agent: the last seven days, re-read each time the page opens. */
    const [week, setWeek] = useState<readonly WeekUsage[]>()
    useEffect(() => {
        if (panel !== "home") return
        let cancelled = false
        clientRef.current
            .usage({ by: ["agent"], from: new Date(Date.now() - 7 * 86_400_000).toISOString() })
            .then((report) => {
                if (!cancelled) setWeek(report.buckets)
            })
            // A key that cannot read the meter still sees its agents; the line is simply absent.
            .catch(() => {
                if (!cancelled) setWeek(undefined)
            })
        return () => {
            cancelled = true
        }
    }, [panel])
    const [usageRange, setUsageRange] = useState<RangeKey>("30d")
    const [usageLoading, setUsageLoading] = useState(false)
    useEffect(() => {
        const server = panel === "server-usage"
        if (!server && (panel !== "usage" || agent === undefined)) return
        // The same four questions of one agent or of every agent this credential reaches; only the
        // whole server also asks "which agent".
        const meter = server ? clientRef.current : agent
        if (meter === undefined) return
        let cancelled = false
        setUsage(undefined)
        setUsageLoading(true)
        const days = RANGES.find((range) => range.key === usageRange)?.days ?? 30
        const from = new Date(Date.now() - days * 86_400_000).toISOString()
        Promise.all([
            meter.usage({ by: ["day"], from }),
            meter.usage({ by: ["model"], from }),
            meter.usage({ by: ["sender"], from }),
            server ? meter.usage({ by: ["agent"], from }) : Promise.resolve(undefined),
        ])
            .then(([byDay, byModel, bySender, byAgent]) => {
                if (cancelled) return
                setUsage({
                    byDay: byDay.buckets,
                    byModel: byModel.buckets,
                    bySender: bySender.buckets,
                    ...(byAgent === undefined ? {} : { byAgent: byAgent.buckets }),
                    ...(byDay.meteredSince === undefined
                        ? {}
                        : { meteredSince: byDay.meteredSince }),
                })
            })
            .catch((caught: unknown) => {
                if (cancelled) return
                if (isGone(caught)) void agentGone()
                else setError(describe(caught))
            })
            .finally(() => {
                if (!cancelled) setUsageLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [panel, agent, usageRange, agentGone])

    /**
     * A turn's stored steps, read from its conversation and kept by turn id. Walked back page by
     * page from the newest, because a turn's messages sit wherever it ran: up to five pages of 200,
     * stopping once the turn has been passed.
     */
    const [replays, setReplays] = useState<Readonly<Record<string, Replay>>>({})
    const replay = useCallback(
        async (turnId: string, sessionKey: string) => {
            if (agent === undefined) return
            setReplays((previous) => ({ ...previous, [turnId]: { state: "loading" } }))
            try {
                const steps: ReplayStep[] = []
                let before: number | undefined
                for (let page = 0; page < 5; page += 1) {
                    const body = await agent.messages(sessionKey, {
                        limit: 200,
                        ...(before === undefined ? {} : { before }),
                    })
                    const mine = body.messages.filter((message) => message.turnId === turnId)
                    steps.push(...mine)
                    // Found and then passed: older pages hold only earlier turns.
                    if (steps.length > 0 && mine.length < body.messages.length) break
                    if (body.nextBefore === undefined) break
                    before = body.nextBefore
                }
                setReplays((previous) => ({
                    ...previous,
                    [turnId]: { state: "ready", steps: steps.reverse() },
                }))
            } catch (caught) {
                setReplays((previous) => ({
                    ...previous,
                    [turnId]: { state: "failed", message: describe(caught) },
                }))
            }
        },
        [agent],
    )
    const [turnRows, setTurnRows] = useState<readonly TurnRow[]>([])
    const [turnsBefore, setTurnsBefore] = useState<number>()
    const [turnsLoading, setTurnsLoading] = useState(false)
    const loadTurns = useCallback(
        async (before?: number) => {
            if (agent === undefined) return
            setTurnsLoading(true)
            try {
                const page = await agent.turns({
                    limit: 50,
                    ...(before === undefined ? {} : { before }),
                })
                setTurnRows((previous) =>
                    before === undefined
                        ? (page.turns as readonly TurnRow[])
                        : [...previous, ...(page.turns as readonly TurnRow[])],
                )
                setTurnsBefore(page.nextBefore)
            } catch (caught) {
                if (isGone(caught)) void agentGone()
                else setError(describe(caught))
            } finally {
                setTurnsLoading(false)
            }
        },
        [agent, agentGone],
    )
    useEffect(() => {
        if (panel !== "turns") return
        setTurnRows([])
        setTurnsBefore(undefined)
        void loadTurns()
    }, [panel, loadTurns])

    /**
     * The multiplayer surfaces' data, read when their panel opens. Server-level, so none of it is
     * keyed on the selected agent. One `serverWrite` for every write here: re-read after, report the
     * server's own words on refusal — the same three obligations `write` carries for agent panels.
     */
    const [people, setPeople] = useState<readonly Person[]>([])
    const [assignments, setAssignments] = useState<Readonly<Record<string, string>>>({})
    /** The Team page's owner: a participant id, `null` for a shared agent, absent until read. */
    const [teamOwner, setTeamOwner] = useState<string | null>()
    const loadTeamOwner = useCallback(async (target: AgentClient) => {
        const [answer, list] = await Promise.all([
            target.assignment(),
            clientRef.current.participants(),
        ])
        setPeople(list)
        setTeamOwner(answer.assignment?.participantId ?? null)
    }, [])
    useEffect(() => {
        if (panel !== "team" || agent === undefined) return
        setTeamOwner(undefined)
        // A key that may not read participants still sees the team; only the picker is absent.
        loadTeamOwner(agent).catch(() => setTeamOwner(undefined))
    }, [panel, agent, loadTeamOwner])
    const [rooms, setRooms] = useState<readonly Room[]>([])
    const [roomId, setRoomId] = useState<string>()
    const [roomMessages, setRoomMessages] = useState<readonly RoomMessage[]>([])
    const [roomSkips, setRoomSkips] = useState<readonly RoomSkip[]>([])
    const [actions, setActions] = useState<readonly Action[]>([])
    const [memoryScope, setMemoryScope] = useState("space")
    const [notes, setNotes] = useState<readonly Note[]>()
    const [projects, setProjects] = useState<readonly Project[]>([])
    const [serverBusy, setServerBusy] = useState<string>()
    const [serverNote, setServerNote] = useState<string>()
    const agentRefs = useMemo(
        () =>
            agents
                .filter((entry) => entry.status !== "disabled")
                .map((entry) => ({ id: entry.id, name: entry.name })),
        [agents],
    )

    const loadPeople = useCallback(async () => {
        const client = clientRef.current
        const [list, pairs] = await Promise.all([
            client.participants(),
            Promise.all(
                agents
                    .filter((entry) => entry.status !== "disabled")
                    .map(async (entry) => {
                        try {
                            const answer = await client.agent(entry.id).assignment()
                            return [entry.id, answer.assignment?.participantId] as const
                        } catch {
                            return [entry.id, undefined] as const
                        }
                    }),
            ),
        ])
        setPeople(list)
        setAssignments(
            Object.fromEntries(
                pairs.filter(([, owner]) => owner !== undefined) as [string, string][],
            ),
        )
    }, [agents])
    const loadRooms = useCallback(async () => setRooms(await clientRef.current.conversations()), [])
    const loadActions = useCallback(async () => setActions(await clientRef.current.actions()), [])
    const loadMemory = useCallback(async () => {
        const client = clientRef.current
        const [list, projectList, participants] = await Promise.all([
            client.notes(memoryScope),
            client.projects(),
            client.participants(),
        ])
        setNotes(list)
        setProjects(projectList)
        setPeople(participants)
    }, [memoryScope])

    useEffect(() => {
        const loader =
            panel === "people"
                ? loadPeople
                : panel === "rooms"
                  ? loadRooms
                  : panel === "actions"
                    ? loadActions
                    : panel === "memory"
                      ? loadMemory
                      : undefined
        if (loader === undefined) return
        let cancelled = false
        if (panel === "memory") setNotes(undefined)
        loader().catch((caught: unknown) => {
            if (!cancelled) setError(describe(caught))
        })
        return () => {
            cancelled = true
        }
    }, [panel, loadPeople, loadRooms, loadActions, loadMemory])

    // A room's log is polled while it is open: an agent's reply arrives as a conversation.message
    // on the event stream, and a poll every three seconds is the cheap way to show it here.
    useEffect(() => {
        if (panel !== "rooms" || roomId === undefined) return
        let cancelled = false
        let after: number | undefined
        setRoomMessages([])
        const tick = async () => {
            try {
                const page = await clientRef.current.conversationMessages(roomId, {
                    ...(after === undefined ? {} : { after }),
                })
                if (cancelled) return
                if (page.messages.length > 0)
                    setRoomMessages((previous) => [...previous, ...page.messages])
                if (page.nextAfter !== undefined) after = page.nextAfter
            } catch (caught) {
                if (!cancelled) setError(describe(caught))
            }
        }
        void tick()
        const timer = setInterval(() => void tick(), 3000)
        // A skip is an event and nothing else, so it is heard rather than polled. A dropped stream
        // costs only the skips while it was down; the log above keeps polling either way.
        setRoomSkips([])
        const listening = new AbortController()
        void (async () => {
            try {
                for await (const item of clientRef.current.events({
                    types: ["conversation.skipped"],
                    signal: listening.signal,
                })) {
                    if (item.kind !== "event" || item.event.type !== "conversation.skipped")
                        continue
                    const data = item.event.data as RoomSkip & { conversationId: string }
                    if (data.conversationId !== roomId) continue
                    setRoomSkips((previous) => [...previous, data])
                }
            } catch {
                // Aborted on leaving the room, or the stream dropped: neither is worth a banner.
            }
        })()
        return () => {
            cancelled = true
            clearInterval(timer)
            listening.abort()
        }
    }, [panel, roomId])

    /** Webhooks, backups and templates: server-level like the multiplayer surfaces, same `serverWrite`. */
    const [webhooks, setWebhooks] = useState<readonly Webhook[]>([])
    const [webhookSecret, setWebhookSecret] = useState<string>()
    const [templates, setTemplates] = useState<readonly Template[]>()
    const [newMode, setNewMode] = useState<"answers" | "template">("answers")
    const [lastImport, setLastImport] = useState<ImportReport>()
    const loadWebhooks = useCallback(
        async () => setWebhooks(await clientRef.current.webhooks()),
        [],
    )
    useEffect(() => {
        if (panel !== "webhooks") return
        loadWebhooks().catch((caught: unknown) => setError(describe(caught)))
    }, [panel, loadWebhooks])
    useEffect(() => {
        if (panel !== "new" || newMode !== "template" || templates !== undefined) return
        clientRef.current
            .templates()
            .then(setTemplates)
            .catch((caught: unknown) => setError(describe(caught)))
    }, [panel, newMode, templates])

    /** Save bytes the browser fetched as a file. A download is the only honest shape for a tarball. */
    const download = useCallback((name: string, blob: Blob) => {
        const url = URL.createObjectURL(blob)
        const link = document.createElement("a")
        link.href = url
        link.download = name
        document.body.appendChild(link)
        link.click()
        link.remove()
        URL.revokeObjectURL(url)
    }, [])

    /** The workspace editor's data: the declared files on open, one file's text on select. */
    const [files, setFiles] = useState<readonly WorkspaceEntry[]>()
    const [fileName, setFileName] = useState<string>()
    const [fileContent, setFileContent] = useState<string>()
    const [made, setMade] = useState<{
        readonly template: string
        readonly vars: Readonly<Record<string, string>>
        readonly declared?: Template["vars"]
    }>()
    const loadMade = useCallback(async (target: AgentClient) => {
        // `409 agent_not_from_template` and `501` both mean "nothing to edit here", not a fault.
        const record = await target.vars().catch(() => undefined)
        if (record === undefined) return setMade(undefined)
        const declared = (await clientRef.current.templates().catch(() => [])).find(
            (template) => template.name === record.template,
        )?.vars
        setMade({
            template: record.template,
            vars: record.vars,
            ...(declared === undefined ? {} : { declared }),
        })
    }, [])
    useEffect(() => {
        if (panel !== "files" || agent === undefined) return
        let cancelled = false
        setFiles(undefined)
        setFileName(undefined)
        setFileContent(undefined)
        setMade(undefined)
        void loadMade(agent)
        agent
            .workspaceFiles()
            .then((listing) => {
                if (!cancelled) setFiles(listing.files)
            })
            .catch((caught: unknown) => {
                if (cancelled) return
                if (isGone(caught)) void agentGone()
                else setError(describe(caught))
            })
        return () => {
            cancelled = true
        }
    }, [panel, agent, agentGone, loadMade])
    useEffect(() => {
        if (panel !== "files" || agent === undefined || fileName === undefined) return
        let cancelled = false
        setFileContent(undefined)
        agent
            .workspaceFile(fileName)
            .then((file) => {
                if (!cancelled) setFileContent(file.content)
            })
            .catch((caught: unknown) => {
                if (!cancelled) setError(describe(caught))
            })
        return () => {
            cancelled = true
        }
    }, [panel, agent, fileName])

    const serverWrite = useCallback(
        async (
            key: string,
            work: () => Promise<string | undefined>,
            reload: () => Promise<void>,
        ) => {
            setServerBusy(key)
            setServerNote(undefined)
            try {
                setServerNote(await work())
                await reload()
            } catch (caught) {
                setServerNote(describe(caught))
            } finally {
                setServerBusy(undefined)
            }
        },
        [],
    )

    /** A settable row's current value, by path, off the config the report panels already fetched. */
    const settingValue = useCallback(
        (path: string): unknown => report.config?.settings.find((row) => row.path === path)?.value,
        [report.config],
    )
    const [lastRefresh, setLastRefresh] = useState<RefreshReport>()
    /** Providers named under `tools.providers`, with their key variable's set state from `/secrets`. */
    const providerConfig = useMemo(() => {
        const providers = settingValue("tools.providers")
        return providers !== null && typeof providers === "object" && !Array.isArray(providers)
            ? (providers as Record<string, unknown>)
            : {}
    }, [settingValue])
    const providerRows = useMemo(() => {
        const providers = settingValue("tools.providers")
        if (providers === null || typeof providers !== "object" || Array.isArray(providers))
            return []
        return Object.entries(providers as Record<string, unknown>).map(([id, value]) => {
            const keyEnv =
                value !== null &&
                typeof value === "object" &&
                typeof (value as { apiKeyEnv?: unknown }).apiKeyEnv === "string"
                    ? ((value as { apiKeyEnv: string }).apiKeyEnv as string)
                    : undefined
            return {
                id,
                ...(keyEnv === undefined
                    ? {}
                    : {
                          keyEnv,
                          keySet: report.secrets.find((row) => row.name === keyEnv)?.set ?? false,
                      }),
            }
        })
    }, [settingValue, report.secrets])

    /**
     * The models panel's writes: several fields, one request and one reload (`setConfigs`), so a
     * provider switch never lands half-applied. `applied` is read, not assumed, as for one setting.
     */
    const saveModels = useCallback(
        (key: string, changes: readonly ModelChange[]) =>
            void write(key, async (target) => {
                const result = await target.setConfigs(changes)
                if (!result.reloaded && result.applied) return "Nothing changed."
                return result.applied
                    ? "Saved — the agent was replaced and runs on it now."
                    : `Written, not in force yet: ${result.pending?.message ?? "the agent could not be replaced"}`
            }),
        [write],
    )

    /** A key for a model role, into the agent's `.env`. Never read back by anything. */
    const saveSecret = useCallback(
        (name: string, value: string) =>
            void write(`secret:${name}`, async (target) => {
                const result = await target.setSecrets({ [name]: value })
                if (result.shadowed.includes(name))
                    return `${name} was written, and the server's own environment sets it too — that value wins.`
                return result.applied === "none"
                    ? `${name} written; ${result.error?.message ?? "the agent was not reloaded"}`
                    : `${name} saved.`
            }),
        [write],
    )

    /**
     * What this server will ask to create an agent, and whether it will at all.
     *
     * Fetched when the panel is opened, like the report panels and for the same reason — nobody is
     * billed for a surface they do not look at. Kept once opened rather than re-fetched: the step
     * list is generated from a walk over a fixed order, so unlike a tool catalogue or a schedule's
     * next run it cannot change while somebody is filling the form in.
     *
     * **Fetched even when provisioning is refused.** `GET /v1/provision` answers with `available`
     * and `local` precisely so a page can say *which* reason applies; a `501` or a `403` from
     * `POST /v1/agents` would only say that it did not work, after somebody had typed a form.
     */
    const [offer, setOffer] = useState<ProvisionOfferLike>()
    const [answers, setAnswers] = useState<Readonly<Record<string, string>>>({})
    const [touched, setTouched] = useState(false)
    const [creating, setCreating] = useState(false)
    const [created, setCreated] = useState<ProvisionedAgentLike>()
    /** Each model field's listing and check (42b). A check is for the answers it ran with, so any change clears it. */
    const [models, setModels] = useState<Readonly<Partial<Record<ModelSlot, ModelState>>>>({})
    /** A check failed: the next submit creates without checking again. */
    const [unverified, setUnverified] = useState(false)
    /** The newest re-walk; an older one answering late is dropped. */
    const walkSeq = useRef(0)

    /**
     * An answer, and when it was a choice, the questions again from the server's walk.
     *
     * `GET /v1/provision` is walked from the defaults, so everything that follows the provider was
     * OpenAI's. Re-asking on each choice keeps the per-provider rules on the server, in the walk the
     * terminal uses; `carryAnswers` replaces only what was still a default.
     */
    const answerStep = useCallback(
        (step: string, value: string) => {
            const next = { ...answers, [step]: value }
            setAnswers(next)
            setUnverified(false)
            setModels((previous) => ({
                ...(previous.main === undefined
                    ? {}
                    : { main: { ...previous.main, check: undefined } }),
                ...(previous.fallback === undefined
                    ? {}
                    : { fallback: { ...previous.fallback, check: undefined } }),
            }))
            const before = offer?.steps
            if (before?.find((entry) => entry.step === step)?.choices === undefined) return
            const seq = ++walkSeq.current
            void (async () => {
                try {
                    const { steps } = await clientRef.current.provisionSteps(
                        walkAnswers(before, next),
                    )
                    if (seq !== walkSeq.current) return
                    setOffer((previous) =>
                        previous === undefined ? previous : { ...previous, steps },
                    )
                    setAnswers((current) => carryAnswers(before, steps, current))
                } catch (caught) {
                    if (seq === walkSeq.current) setError(describe(caught))
                }
            })()
        },
        [answers, offer],
    )

    /** List what a model field's provider serves, once per provider, endpoint and key. */
    const listModels = useCallback(
        (slot: ModelSlot) => {
            if (offer === undefined) return
            const key = roleKey(offer.steps, answers, slot)
            const known = models[slot]
            if (known?.key === key && known.listing !== undefined) return
            setModels((previous) => ({ ...previous, [slot]: { key, listing: "loading" } }))
            void (async () => {
                let listing: ModelListingLike
                try {
                    listing = await clientRef.current.provisionModels(
                        payloadFor(offer.steps, answers),
                        slot,
                    )
                } catch (caught) {
                    listing = { ok: false, kind: "error", reason: describe(caught), hint: "" }
                }
                setModels((previous) =>
                    previous[slot]?.key === key
                        ? { ...previous, [slot]: { ...previous[slot], listing } }
                        : previous,
                )
            })()
        },
        [offer, answers, models],
    )

    /** One short turn with a tool through each model the form names, before anything is written. */
    const checkModels = useCallback(async (): Promise<boolean> => {
        if (offer === undefined) return false
        const payload = payloadFor(offer.steps, answers)
        const slots: ModelSlot[] =
            payload.fallback === undefined || payload.fallback === "none"
                ? ["main"]
                : ["main", "fallback"]
        const checking = (check: ModelState["check"]) => (previous: typeof models) => {
            const next: Partial<Record<ModelSlot, ModelState>> = { ...previous }
            for (const slot of slots) next[slot] = { ...previous[slot], check }
            return next
        }
        setModels(checking("checking"))
        const results = await checkInTurn(slots, async (slot): Promise<ModelCheckLike> => {
            try {
                return await clientRef.current.provisionVerify(payload, slot)
            } catch (caught) {
                return {
                    ok: false,
                    toolCall: false,
                    elapsedMs: 0,
                    error: { message: describe(caught) },
                }
            }
        })
        setModels((previous) => {
            const next: Partial<Record<ModelSlot, ModelState>> = { ...previous }
            slots.forEach((slot, index) => {
                next[slot] = { ...previous[slot], check: results[index] }
            })
            return next
        })
        return results.every((result) => result.ok)
    }, [offer, answers])

    useEffect(() => {
        if (panel !== "new" || offer !== undefined) return
        let cancelled = false
        void (async () => {
            try {
                const next = await clientRef.current.provision()
                if (cancelled) return
                setOffer(next)
                // Seeded from the server's own defaults, so the form opens on the same agent
                // `init --yes` would write. A default resolved here would be a second answer to a
                // question the wire already answers.
                setAnswers(initialAnswers(next.steps))
            } catch (caught) {
                if (!cancelled) setError(describe(caught))
            }
        })()
        return () => {
            cancelled = true
        }
    }, [panel, offer])

    /**
     * Create the agent, and let the response decide what is said next.
     *
     * The gate is checked here as well as in the form because the form's marker is advisory: the
     * route answers one field at a time, and three round trips to learn about three empty fields is
     * a form that feels broken. `touched` is set first either way, so the markers appear on the
     * attempt rather than on load.
     *
     * A `400` carries a `field` naming the step to fix, and it is shown as the route worded it —
     * the implementation knows why far better than this page does, which is the same reasoning
     * `POST /v1/agents` uses for passing `HarnessError`'s hint through untouched.
     *
     * **The listing is re-read on success**, not patched: `adopted` can be empty for a reason this
     * page cannot know, and the listing is the source of truth about what is running — the same
     * choice `startAgent` makes one function up.
     */
    const createAgent = useCallback(async () => {
        if (offer === undefined) return
        setTouched(true)
        if (missingAnswers(offer.steps, answers).length > 0) return
        setCreating(true)
        setError(undefined)
        try {
            // Checked first, as `init` does (21.8). A failure stops here once; the next submit is "create anyway".
            if (!unverified && !(await checkModels())) {
                setUnverified(true)
                return
            }
            const result = await clientRef.current.createAgent({
                ...CONSOLE_DEFAULTS,
                ...payloadFor(offer.steps, answers),
            })
            setCreated(result)
            setAgents(await clientRef.current.agents())
        } catch (caught) {
            setError(describe(caught))
        } finally {
            setCreating(false)
        }
    }, [offer, answers, unverified, checkModels])

    /**
     * Move, and put it in the address bar.
     *
     * `replaceState` rather than `pushState`: the browser's back button would otherwise walk the
     * panel history, and a person who opened tools and pressed back expects to leave the page
     * rather than return to the chat they were on two clicks ago. The same choice `lib/auth.ts`
     * makes for a spent claim, for a different reason.
     */
    const goTo = useCallback(
        (next: { readonly panel?: Panel; readonly agentId?: string }) => {
            const panelNext = next.panel ?? panel
            const agentNext = next.agentId ?? agentId
            setPanel(panelNext)
            if (next.agentId !== undefined && next.agentId !== agentId) {
                leave()
                setAgentId(next.agentId)
                setAgentName(agents.find((entry) => entry.id === next.agentId)?.name)
                // A different agent is a different conversation and a different transcript. Reset
                // rather than carry: showing one agent's reply under another's name is the worst
                // available outcome, and the store has the history either way.
                setSessionKey(undefined)
                setState(
                    emptyFor(agents.find((entry) => entry.id === next.agentId)?.dialect ?? "nlt"),
                )
                setDraft("")
            }
            window.history.replaceState(
                null,
                "",
                hrefFor(window.location.href, {
                    ...(agentNext === undefined ? {} : { agentId: agentNext }),
                    panel: panelNext,
                }),
            )
        },
        [agentId, agents, panel, leave],
    )
    /** ⌘K / Ctrl+K: one listener for the whole page, so every panel gets the palette for free. */
    const [paletteOpen, setPaletteOpen] = useState(false)
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
                event.preventDefault()
                setPaletteOpen((open) => !open)
            }
        }
        window.addEventListener("keydown", onKey)
        return () => window.removeEventListener("keydown", onKey)
    }, [])
    const paletteList = useMemo(
        () =>
            paletteEntries({
                agentPanels: AGENT_PANELS,
                serverPanels: SERVER_PANELS,
                agents: agentRefs,
                ...(agentId === undefined
                    ? {}
                    : { current: { id: agentId, name: agentName ?? agentId } }),
            }),
        [agentRefs, agentId, agentName],
    )

    /**
     * Switch a stopped agent back on, and re-read the listing rather than assuming it worked.
     *
     * `POST /start` answers with the lifecycle row and `adopted[]`, but adoption can fail for a
     * reason this page cannot know — a missing key, a manifest that no longer loads — and the route
     * reports that by putting the row back. So the listing is the source of truth afterwards, not
     * the response.
     */
    const startAgent = useCallback(async (id: string) => {
        setStarting(id)
        try {
            await clientRef.current.agent(id).start()
            setAgents(await clientRef.current.agents())
        } catch (caught) {
            setError(describe(caught))
        } finally {
            setStarting(undefined)
        }
    }, [])

    return (
        <div className="shell">
            <aside className="side">
                <header>
                    <div className="brand">
                        <Wordmark />
                    </div>
                    <span className="version">
                        {agents.length} agent{agents.length === 1 ? "" : "s"}
                    </span>
                </header>
                <nav>
                    {/*
                     * Every agent, stopped ones included: an agent that is off and invisible is the
                     * failure the CLI's `stop` was designed around, and here it would leave a blank
                     * page with nothing explaining it.
                     */}
                    <div className="group">Agents</div>
                    <AgentList
                        agents={agents}
                        current={
                            panel === "home" ||
                            panel === "keys" ||
                            panel === "api" ||
                            panel === "new"
                                ? undefined
                                : agentId
                        }
                        onSelect={(id) => goTo({ agentId: id, panel: "chat" })}
                        onStart={(id) => void startAgent(id)}
                        {...(starting === undefined ? {} : { starting })}
                    />
                    {agentId === undefined ? null : (
                        <>
                            <div className="group">{agentName ?? agentId}</div>
                            {/*
                             * Generated from `AGENT_PANELS`, so a panel added to the union appears
                             * here with nothing to remember. A hand-kept copy of this list is the
                             * shape this repo has paid for repeatedly.
                             */}
                            {AGENT_PANELS.map((entry) => (
                                <button
                                    type="button"
                                    key={entry.panel}
                                    className="row-button"
                                    aria-current={panel === entry.panel}
                                    onClick={() =>
                                        entry.panel === "chat"
                                            ? void openSession(sessionKey)
                                            : goTo({ panel: entry.panel })
                                    }
                                >
                                    {entry.label}
                                </button>
                            ))}
                            <div className="group">Conversations</div>
                            <button
                                type="button"
                                className="row-button"
                                aria-current={panel === "chat" && sessionKey === undefined}
                                onClick={() => {
                                    void openSession(undefined)
                                    setFresh(true)
                                }}
                            >
                                + new conversation
                            </button>
                            {sessions.map((session) => (
                                <button
                                    type="button"
                                    key={session.sessionKey}
                                    className={`row-button session${isPersonalConversation(session.sessionKey) ? " person" : ""}`}
                                    aria-current={
                                        panel === "chat" && sessionKey === session.sessionKey
                                    }
                                    onClick={() => void openSession(session.sessionKey)}
                                    title={session.sessionKey}
                                >
                                    {conversationLabel(session)}
                                </button>
                            ))}
                        </>
                    )}
                    <div className="group">Server</div>
                    {SERVER_PANELS.map((entry) => (
                        <button
                            type="button"
                            key={entry.panel}
                            className="row-button"
                            aria-current={panel === entry.panel}
                            onClick={() => goTo({ panel: entry.panel })}
                        >
                            {entry.label}
                        </button>
                    ))}
                    {/*
                     * `new agent` is not in `SERVER_PANELS`: it is the one surface here that
                     * *writes*, and it is offered whatever the offer says, because hiding it until a
                     * fetch that only happens on open has happened would mean it could never open.
                     */}
                    <button
                        type="button"
                        className="row-button"
                        aria-current={panel === "new"}
                        onClick={() => goTo({ panel: "new" })}
                    >
                        + New agent
                    </button>
                </nav>
                <footer>
                    <span className={`dot ${busy ? "busy" : "live"}`} />
                    <span style={{ fontSize: 12, color: "var(--dim)" }}>
                        {busy ? "working" : "ready"}
                    </span>
                    {props.token === undefined ? (
                        <span style={{ fontSize: 11, color: "var(--warn)", marginLeft: "auto" }}>
                            unauthenticated
                        </span>
                    ) : (
                        <button
                            type="button"
                            style={{ marginLeft: "auto", padding: "3px 8px", fontSize: 11 }}
                            onClick={() => {
                                forgetKey()
                                window.location.reload()
                            }}
                        >
                            sign out
                        </button>
                    )}
                </footer>
            </aside>

            {paletteOpen ? (
                <Palette
                    entries={paletteList}
                    onClose={() => setPaletteOpen(false)}
                    onPick={(entry) => {
                        setPaletteOpen(false)
                        goTo(entry.target)
                    }}
                />
            ) : null}
            <main className="main">
                <div className="bar">
                    <strong>{panel === "chat" ? (agentName ?? "") : TITLES[panel]}</strong>
                    {panel === "chat" && sessionKey !== undefined && agent !== undefined ? (
                        <button
                            type="button"
                            className="ghost hide-narrow"
                            disabled={busy}
                            onClick={() => {
                                if (
                                    !window.confirm(
                                        "Clear this conversation's history? The agent's memory files are kept.",
                                    )
                                )
                                    return
                                void write(`clear:${sessionKey}`, async (target) => {
                                    await target.clearSession(sessionKey)
                                    setState(emptyFor(dialectRef.current))
                                    return "History cleared."
                                })
                            }}
                        >
                            clear history
                        </button>
                    ) : null}
                    {panel === "chat" && sessionKey !== undefined && agent !== undefined ? (
                        <SessionControls
                            {...(current === undefined ? {} : { session: current })}
                            {...(report.phases === undefined ? {} : { phases: report.phases })}
                            busy={busy}
                            onRecall={(recall) =>
                                void write(`recall:${sessionKey}`, async (target) => {
                                    await target.setRecall(sessionKey, recall)
                                    await refreshSessions()
                                    return recall
                                        ? "This conversation is recalled again."
                                        : "Kept out of history recall. Its messages stay."
                                })
                            }
                            onPhase={(phase) =>
                                void write(`phase:${sessionKey}`, async (target) => {
                                    await target.setPhase(sessionKey, phase)
                                    await refreshSessions()
                                    return `Phase set to ${phase}.`
                                })
                            }
                            onCompact={() =>
                                void write(`compact:${sessionKey}`, async (target) => {
                                    const done = await target.compactSession(sessionKey)
                                    await refreshSessions()
                                    return `Compacted: the next turn starts from about ${done.after} tokens instead of ${done.before} (${done.digest} digest, last ${done.keptTurns} turns kept). Every message is still stored.`
                                })
                            }
                        />
                    ) : null}
                    {panel === "chat" ? (
                        <span className="crumb hide-narrow">
                            {sessionKey ?? "new conversation"}
                        </span>
                    ) : null}
                    <span className="spacer" />
                    <Waiting count={waiting.length} onOpen={openWaiting} />
                    <button
                        type="button"
                        className="ghost hide-narrow"
                        onClick={() => goTo({ panel: "api" })}
                    >
                        API
                    </button>
                    <a href={`${props.baseUrl}/docs`} target="_blank" rel="noreferrer">
                        Docs ↗
                    </a>
                    <ThemeToggle />
                </div>
                {panel !== "chat" ? (
                    <div className="scroll">
                        <div className={panel === "home" ? "pad wide" : "pad"}>
                            {error === undefined ? null : <p className="row note bad">{error}</p>}
                            {AGENT_PANELS.some((entry) => entry.panel === panel) ? (
                                <WarningsPanel warnings={report.warnings} />
                            ) : null}
                            {panel === "home" ? (
                                <HomePanel
                                    agents={agents}
                                    {...(week === undefined ? {} : { week })}
                                    onUsage={() => goTo({ panel: "server-usage" })}
                                    onOpen={(id) => goTo({ agentId: id, panel: "chat" })}
                                    onStart={(id) => void startAgent(id)}
                                    onNew={() => goTo({ panel: "new" })}
                                    {...(starting === undefined ? {} : { starting })}
                                />
                            ) : null}
                            {panel === "api" ? (
                                <ApiPanel baseUrl={props.baseUrl} agentId={agentId} />
                            ) : null}
                            {panel === "models" ? (
                                report.config === undefined ? (
                                    <p className="empty">reading this agent's models…</p>
                                ) : (
                                    <>
                                        <ChatGPTPlanCard
                                            plan={plan}
                                            busy={planBusy}
                                            {...(planNote === undefined ? {} : { note: planNote })}
                                            onSignIn={signInPlan}
                                            onSignOut={signOutPlan}
                                            onRefresh={() => {
                                                setPlanNote(undefined)
                                                readPlan()
                                            }}
                                        />
                                        <ModelsPanel
                                            settings={report.config.settings}
                                            secrets={report.secrets}
                                            {...(report.capabilities === undefined
                                                ? {}
                                                : { resolved: report.capabilities })}
                                            {...(writing === undefined ? {} : { busy: writing })}
                                            {...(writeNote === undefined
                                                ? {}
                                                : { note: writeNote })}
                                            onChange={saveModels}
                                            onSecret={saveSecret}
                                        />
                                    </>
                                )
                            ) : null}
                            {panel === "team" && agentId !== undefined ? (
                                <TeamPanel
                                    lead={{ id: agentId, name: agentName ?? agentId }}
                                    team={report.team}
                                    {...(report.peers === undefined ? {} : { peers: report.peers })}
                                    {...(report.ask === undefined ? {} : { ask: report.ask })}
                                    busy={writing !== undefined}
                                    onAsk={(on) =>
                                        saveSetting("delegation.ask", on ? "true" : "false", {
                                            confirm: false,
                                        })
                                    }
                                    {...(teamOwner === undefined ? {} : { owner: teamOwner })}
                                    people={people}
                                    onAssign={(participantId) =>
                                        void write("assign", async (target) => {
                                            if (participantId === undefined) await target.unassign()
                                            else await target.assign(participantId)
                                            await loadTeamOwner(target)
                                            // The peer list moves with the owner, by a reload the
                                            // server schedules; the next read shows where it landed.
                                            await refreshReport(target)
                                            return participantId === undefined
                                                ? "Now a shared agent: anyone's agent may ask it."
                                                : `Now works for ${participantId}.`
                                        })
                                    }
                                />
                            ) : null}
                            {/*
                             * Above every panel and outside the tabs, because each of these was a
                             * *refusal* until 0.1.3: a channel with no token, a plugin that would
                             * not import, a provider nobody registered, a pinned tool nothing could
                             * resolve. The agent starts now, and these are the capabilities it does
                             * not have — so the whole argument for degrading rests on them being
                             * seen, and a warning behind a tab is one this project has watched go
                             * unread for weeks. Not on the chat panel, which is a conversation
                             * rather than a report.
                             */}
                            {panel === "new" ? (
                                <>
                                    <div className="page-head">
                                        <h1>New agent</h1>
                                        <p>
                                            Answer the wizard's questions, or start from a template
                                            this server holds.
                                        </p>
                                    </div>
                                    <fieldset className="segmented" style={{ marginBottom: 18 }}>
                                        <button
                                            type="button"
                                            aria-pressed={newMode === "answers"}
                                            onClick={() => setNewMode("answers")}
                                        >
                                            from answers
                                        </button>
                                        <button
                                            type="button"
                                            aria-pressed={newMode === "template"}
                                            onClick={() => setNewMode("template")}
                                        >
                                            from a template
                                        </button>
                                    </fieldset>
                                </>
                            ) : null}
                            {panel === "new" && newMode === "template" ? (
                                templates === undefined ? (
                                    <p className="empty">reading this server's templates…</p>
                                ) : created !== undefined && offer !== undefined ? (
                                    <Onboarding
                                        offer={offer}
                                        answers={{}}
                                        busy={false}
                                        touched={false}
                                        result={created}
                                        onAnswer={() => undefined}
                                        onSubmit={() => undefined}
                                        onOpen={(id) => {
                                            setCreated(undefined)
                                            goTo({ agentId: id, panel: "chat" })
                                        }}
                                    />
                                ) : (
                                    <TemplateForm
                                        templates={templates}
                                        busy={creating}
                                        {...(error === undefined ? {} : { error })}
                                        onCreate={(input) =>
                                            void (async () => {
                                                setCreating(true)
                                                setError(undefined)
                                                try {
                                                    setCreated(
                                                        await clientRef.current.createAgentFromTemplate(
                                                            input,
                                                        ),
                                                    )
                                                    setAgents(await clientRef.current.agents())
                                                } catch (caught) {
                                                    setError(describe(caught))
                                                } finally {
                                                    setCreating(false)
                                                }
                                            })()
                                        }
                                    />
                                )
                            ) : null}
                            {panel === "new" && newMode === "answers" ? (
                                offer === undefined ? (
                                    <p className="empty">reading this server's questions…</p>
                                ) : (
                                    <Onboarding
                                        offer={offer}
                                        answers={answers}
                                        busy={creating}
                                        touched={touched}
                                        {...(error === undefined ? {} : { error })}
                                        {...(created === undefined ? {} : { result: created })}
                                        models={models}
                                        unverified={unverified}
                                        onAnswer={answerStep}
                                        onList={listModels}
                                        onCheck={() => {
                                            setCreating(true)
                                            void checkModels()
                                                .then((passed) => setUnverified(!passed))
                                                .finally(() => setCreating(false))
                                        }}
                                        onSubmit={() => void createAgent()}
                                        /*
                                         * Straight into the new agent's chat, and the listing was
                                         * already re-read — so the picker has it and `goTo` can
                                         * find its name. Offered only when it was adopted: an
                                         * agent that is on disk and not running would answer 404
                                         * on every send, which is the loop 11.224 removed.
                                         */
                                        onOpen={(id) => {
                                            setCreated(undefined)
                                            setOffer(undefined)
                                            setTouched(false)
                                            goTo({ agentId: id, panel: "chat" })
                                        }}
                                    />
                                )
                            ) : null}
                            {panel === "keys" ? (
                                <Keys
                                    client={clientRef.current}
                                    baseUrl={props.baseUrl}
                                    token={props.token}
                                    agents={agentRefs}
                                />
                            ) : null}
                            {panel === "people" ? (
                                <PeoplePanel
                                    people={people}
                                    assignments={assignments}
                                    agents={agentRefs}
                                    {...(serverBusy === undefined ? {} : { busy: serverBusy })}
                                    {...(serverNote === undefined ? {} : { note: serverNote })}
                                    onRegister={(input) =>
                                        void serverWrite(
                                            "register",
                                            async () => {
                                                await clientRef.current.registerParticipant(input)
                                                return undefined
                                            },
                                            loadPeople,
                                        )
                                    }
                                    onRemove={(id) =>
                                        void serverWrite(
                                            `remove:${id}`,
                                            async () => {
                                                await clientRef.current.deleteParticipant(id)
                                                return undefined
                                            },
                                            loadPeople,
                                        )
                                    }
                                    onPresence={(id, presence) =>
                                        void serverWrite(
                                            `presence:${id}`,
                                            async () => {
                                                await clientRef.current.setPresence(id, presence)
                                                return undefined
                                            },
                                            loadPeople,
                                        )
                                    }
                                    onAssign={(agentId, participantId) =>
                                        void serverWrite(
                                            `assign:${agentId}`,
                                            async () => {
                                                if (participantId === undefined)
                                                    await clientRef.current
                                                        .agent(agentId)
                                                        .unassign()
                                                else
                                                    await clientRef.current
                                                        .agent(agentId)
                                                        .assign(participantId)
                                                return undefined
                                            },
                                            loadPeople,
                                        )
                                    }
                                />
                            ) : null}
                            {panel === "rooms" ? (
                                <RoomsPanel
                                    rooms={rooms}
                                    people={people}
                                    agents={agentRefs}
                                    {...(roomId === undefined ? {} : { selected: roomId })}
                                    messages={roomMessages}
                                    skips={roomSkips}
                                    {...(serverBusy === undefined ? {} : { busy: serverBusy })}
                                    {...(serverNote === undefined ? {} : { note: serverNote })}
                                    onSelect={setRoomId}
                                    onCreate={(input) =>
                                        void serverWrite(
                                            "room",
                                            async () => {
                                                const made =
                                                    await clientRef.current.createConversation(
                                                        input,
                                                    )
                                                setRoomId(made.id)
                                                return undefined
                                            },
                                            loadRooms,
                                        )
                                    }
                                    onPost={(id, text, authorId, mentions) =>
                                        void serverWrite(
                                            `post:${id}`,
                                            async () => {
                                                await clientRef.current.postMessage(id, {
                                                    text,
                                                    authorId,
                                                    ...(mentions.length === 0 ? {} : { mentions }),
                                                })
                                                return undefined
                                            },
                                            async () => undefined,
                                        )
                                    }
                                    onMembers={(id, change) =>
                                        void serverWrite(
                                            `members:${id}`,
                                            async () => {
                                                await clientRef.current.setMembers(id, change)
                                                return undefined
                                            },
                                            loadRooms,
                                        )
                                    }
                                />
                            ) : null}
                            {panel === "actions" ? (
                                <ActionsPanel
                                    actions={actions}
                                    {...(serverBusy === undefined ? {} : { busy: serverBusy })}
                                    onDecide={(id, approve) =>
                                        void serverWrite(
                                            id,
                                            async () => {
                                                const decided =
                                                    await clientRef.current.decideAction(
                                                        id,
                                                        approve,
                                                    )
                                                return decided.status === "done"
                                                    ? "Ran as the owner's agent; the outcome is in the DM."
                                                    : undefined
                                            },
                                            loadActions,
                                        )
                                    }
                                />
                            ) : null}
                            {panel === "memory" ? (
                                <MemoryPanel
                                    scope={memoryScope}
                                    scopes={[
                                        "space",
                                        ...people.map((person) => `owner:${person.id}`),
                                        ...projects.map((project) => `project:${project.id}`),
                                        ...(memoryScope.startsWith("owner:") ||
                                        memoryScope.startsWith("project:") ||
                                        memoryScope === "space"
                                            ? []
                                            : [memoryScope]),
                                    ].filter((scope, index, all) => all.indexOf(scope) === index)}
                                    notes={notes}
                                    projects={projects}
                                    agents={agentRefs}
                                    {...(serverBusy === undefined ? {} : { busy: serverBusy })}
                                    {...(serverNote === undefined ? {} : { note: serverNote })}
                                    onScope={setMemoryScope}
                                    onAdd={(scope, text) =>
                                        void serverWrite(
                                            "add",
                                            async () => {
                                                await clientRef.current.addNote({ scope, text })
                                                return undefined
                                            },
                                            loadMemory,
                                        )
                                    }
                                    onDelete={(noteId) =>
                                        void serverWrite(
                                            noteId,
                                            async () => {
                                                await clientRef.current.deleteNote(noteId)
                                                return undefined
                                            },
                                            loadMemory,
                                        )
                                    }
                                    onProject={(projectId, input) =>
                                        void serverWrite(
                                            `project:${projectId}`,
                                            async () => {
                                                await clientRef.current.putProject(projectId, input)
                                                return undefined
                                            },
                                            loadMemory,
                                        )
                                    }
                                    onDeleteProject={(projectId) =>
                                        void serverWrite(
                                            `project:${projectId}`,
                                            async () => {
                                                await clientRef.current.deleteProject(projectId)
                                                return undefined
                                            },
                                            loadMemory,
                                        )
                                    }
                                    onSpaceWriter={(writer) =>
                                        void serverWrite(
                                            "space-writer",
                                            async () => {
                                                await clientRef.current.setSpaceWriter(writer)
                                                return `${writer} may write the space.`
                                            },
                                            loadMemory,
                                        )
                                    }
                                />
                            ) : null}
                            {panel === "webhooks" ? (
                                <WebhooksPanel
                                    webhooks={webhooks}
                                    eventTypes={EVENT_TYPES}
                                    agents={agentRefs}
                                    {...(webhookSecret === undefined
                                        ? {}
                                        : { secret: webhookSecret })}
                                    {...(serverBusy === undefined ? {} : { busy: serverBusy })}
                                    {...(serverNote === undefined ? {} : { note: serverNote })}
                                    onCreate={(input) =>
                                        void serverWrite(
                                            "webhook",
                                            async () => {
                                                const made =
                                                    await clientRef.current.createWebhook(input)
                                                setWebhookSecret(made.secret)
                                                return undefined
                                            },
                                            loadWebhooks,
                                        )
                                    }
                                    onDelete={(id) =>
                                        void serverWrite(
                                            id,
                                            async () => {
                                                await clientRef.current.deleteWebhook(id)
                                                return undefined
                                            },
                                            loadWebhooks,
                                        )
                                    }
                                    onDismissSecret={() => setWebhookSecret(undefined)}
                                />
                            ) : null}
                            {panel === "backup" ? (
                                <BackupPanel
                                    agents={agentRefs}
                                    {...(serverBusy === undefined ? {} : { busy: serverBusy })}
                                    {...(serverNote === undefined ? {} : { note: serverNote })}
                                    {...(lastImport === undefined ? {} : { lastImport })}
                                    onBackup={(include) =>
                                        void serverWrite(
                                            "backup",
                                            async () => {
                                                download(
                                                    `${DEFAULT_BRAND.slug}-backup-${new Date().toISOString().slice(0, 10)}.tar.gz`,
                                                    await clientRef.current.backup(include),
                                                )
                                                return "Backup downloaded."
                                            },
                                            async () => undefined,
                                        )
                                    }
                                    onExport={(id) =>
                                        void serverWrite(
                                            `export:${id}`,
                                            async () => {
                                                const bundle = await clientRef.current
                                                    .agent(id)
                                                    .exportBundle()
                                                download(
                                                    `${id}-bundle.json`,
                                                    new Blob([JSON.stringify(bundle, null, 2)], {
                                                        type: "application/json",
                                                    }),
                                                )
                                                return `${id}'s bundle downloaded: ${bundle.files.length} files.`
                                            },
                                            async () => undefined,
                                        )
                                    }
                                    onImport={(id, file, mode) =>
                                        void serverWrite(
                                            `import:${id}`,
                                            async () => {
                                                const bundle = JSON.parse(
                                                    await file.text(),
                                                ) as Parameters<AgentClient["importBundle"]>[0]
                                                setLastImport(
                                                    await clientRef.current
                                                        .agent(id)
                                                        .importBundle(bundle, mode),
                                                )
                                                return undefined
                                            },
                                            async () => undefined,
                                        )
                                    }
                                />
                            ) : null}
                            {panel === "files" ? (
                                <FilesPanel
                                    {...(made === undefined
                                        ? {}
                                        : {
                                              above: (
                                                  <TemplateVars
                                                      template={made.template}
                                                      values={made.vars}
                                                      {...(made.declared === undefined
                                                          ? {}
                                                          : { declared: made.declared })}
                                                      busy={writing === "vars"}
                                                      onSave={(vars) =>
                                                          void write("vars", async (target) => {
                                                              const result =
                                                                  await target.setVars(vars)
                                                              await loadMade(target)
                                                              setFiles(
                                                                  await target
                                                                      .workspaceFiles()
                                                                      .then(
                                                                          (listing) =>
                                                                              listing.files,
                                                                      ),
                                                              )
                                                              const kept = result.skipped
                                                                  .map(
                                                                      (entry) =>
                                                                          `${entry.file} (${entry.reason})`,
                                                                  )
                                                                  .join(", ")
                                                              return `${result.rendered.length === 0 ? "No file changed" : `Re-rendered ${result.rendered.join(", ")}`}${kept === "" ? "" : `; kept ${kept}`}.${result.reload === "pending" ? " The reload waits for the running turn." : ""}`
                                                          })
                                                      }
                                                  />
                                              ),
                                          })}
                                    files={files}
                                    {...(fileName === undefined ? {} : { selected: fileName })}
                                    {...(fileContent === undefined ? {} : { content: fileContent })}
                                    {...(writing === undefined ? {} : { busy: writing })}
                                    {...(writeNote === undefined ? {} : { note: writeNote })}
                                    onSelect={setFileName}
                                    onSave={(name, content) =>
                                        void write(name, async (target) => {
                                            const result = await target.putWorkspaceFile(
                                                name,
                                                content,
                                            )
                                            setFileContent(content)
                                            setFiles(
                                                await target
                                                    .workspaceFiles()
                                                    .then((listing) => listing.files),
                                            )
                                            if (!result.loads)
                                                return `${name} written, but the agent would not load with it: ${result.error?.message ?? ""}`
                                            return result.applied
                                                ? `${name} saved and in force.`
                                                : `${name} written; not in force yet: ${result.pending?.message ?? ""}`
                                        })
                                    }
                                />
                            ) : null}
                            {panel === "usage" ? (
                                <UsagePanel
                                    report={usage}
                                    range={usageRange}
                                    onRange={setUsageRange}
                                    loading={usageLoading}
                                    {...(agentName === undefined ? {} : { agentName })}
                                />
                            ) : null}
                            {panel === "server-usage" ? (
                                <UsagePanel
                                    report={usage}
                                    range={usageRange}
                                    onRange={setUsageRange}
                                    loading={usageLoading}
                                />
                            ) : null}
                            {panel === "turns" ? (
                                <TurnsPanel
                                    turns={turnRows}
                                    hasMore={turnsBefore !== undefined}
                                    loading={turnsLoading}
                                    onMore={() => void loadTurns(turnsBefore)}
                                    onOpenSession={(key) => void openSession(key)}
                                    replays={replays}
                                    onReplay={(turn) => void replay(turn.turnId, turn.sessionKey)}
                                />
                            ) : null}
                            {panel === "tools" ? (
                                <ToolsPanel
                                    tools={report.tools}
                                    {...(report.catalogueTokens === undefined
                                        ? {}
                                        : { catalogueTokens: report.catalogueTokens })}
                                    pinned={stringList(settingValue("tools.pinned"))}
                                    allow={stringList(settingValue("tools.policy.allow"))}
                                    deny={stringList(settingValue("tools.policy.deny"))}
                                    providers={providerRows}
                                    providerConfig={providerConfig}
                                    onProviders={(next) =>
                                        saveSetting("tools.providers", JSON.stringify(next), {
                                            confirm: false,
                                        })
                                    }
                                    {...(writing === undefined ? {} : { busy: writing })}
                                    {...(writeNote === undefined ? {} : { note: writeNote })}
                                    {...(lastRefresh === undefined ? {} : { lastRefresh })}
                                    onPin={(pinned) =>
                                        saveSetting("tools.pinned", JSON.stringify(pinned), {
                                            confirm: false,
                                        })
                                    }
                                    onRules={(kind, rules) =>
                                        saveSetting(`tools.policy.${kind}`, JSON.stringify(rules), {
                                            confirm: false,
                                        })
                                    }
                                    onRefresh={() =>
                                        void write("tools.refresh", async (target) => {
                                            const result = await target.refreshTools()
                                            setLastRefresh(result)
                                            return result.reload === "pending"
                                                ? "Catalogue fetched; the reload lands when the running turn ends."
                                                : undefined
                                        })
                                    }
                                />
                            ) : null}
                            {panel === "schedules" ? (
                                <SchedulesPanel
                                    schedules={report.schedules}
                                    now={Date.now()}
                                    roles={roles}
                                    recipients={recipients}
                                    onPreview={(input) =>
                                        agent === undefined
                                            ? Promise.reject(new Error("no agent"))
                                            : agent.previewSchedule(input)
                                    }
                                    {...(writing === undefined ? {} : { busy: writing })}
                                    onCreate={(schedule) =>
                                        void write(String(schedule.id), (target) =>
                                            target.createSchedule(schedule).then(() => undefined),
                                        )
                                    }
                                    onDelete={(id) =>
                                        void write(id, (target) =>
                                            target.deleteSchedule(id).then(() => undefined),
                                        )
                                    }
                                    /*
                                     * Out of band, and it does **not** move the next scheduled run.
                                     * Said on the row rather than left to the route's docs: "run it
                                     * now" and "pretend it fired" are different things, and
                                     * somebody who believed the second would find the real one
                                     * firing a minute later.
                                     */
                                    onRun={(id) =>
                                        void write(id, async (target) => {
                                            const fired = await target.runSchedule(id)
                                            return `${id} fired out of band as ${fired.turnId} — its next scheduled run has not moved.`
                                        })
                                    }
                                    onToggle={(id, enabled) =>
                                        void write(id, (target) =>
                                            target
                                                .updateSchedule(id, { enabled })
                                                .then(() => undefined),
                                        )
                                    }
                                />
                            ) : null}
                            {panel === "config" ? (
                                report.config === undefined ? (
                                    <p className="empty">reading this agent's settings…</p>
                                ) : (
                                    <ConfigPanel
                                        settings={report.config.settings}
                                        editable={report.config.editable}
                                        {...(report.config.file === undefined
                                            ? {}
                                            : { file: report.config.file })}
                                        {...(writing === undefined ? {} : { busy: writing })}
                                        {...(writeNote === undefined ? {} : { note: writeNote })}
                                        onSet={saveSetting}
                                    />
                                )
                            ) : null}
                            {/*
                             * Above the panels and outside the tabs, because every one of these
                             * was a refusal a moment ago: the agent starts now, and these are the
                             * capabilities it does not have. A warning behind a tab is one nobody
                             * reads, which is the whole objection to degrading a failure.
                             */}
                            {panel === "channels" ? (
                                // `now` is passed rather than read inside the component, so a stale
                                // payload is judged against one clock and the rendering stays
                                // deterministic — a component reading the clock is one whose test
                                // passes or fails depending on the time of day.
                                <ChannelsPanel
                                    channels={report.channels}
                                    now={Date.now()}
                                    {...(agentId === undefined
                                        ? {}
                                        : {
                                              agentUrl: `${props.baseUrl}/v1/agents/${encodeURIComponent(agentId)}`,
                                          })}
                                    actions={{
                                        onConnect: (channelId, enabled) =>
                                            void writeChannel(channelId, { enabled }),
                                        onCredential: (channelId, credential) =>
                                            void writeChannel(channelId, { credential }),
                                        onUnpair: (channelId) => void unpair(channelId),
                                        ...(channelBusy === undefined ? {} : { busy: channelBusy }),
                                        ...(channelNote === undefined ? {} : { note: channelNote }),
                                    }}
                                />
                            ) : null}
                            {panel === "channels" ? (
                                <AddChannel
                                    existing={report.channels.map((channel) => channel.id)}
                                    busy={writing === "channels"}
                                    onAdd={(entry) => {
                                        const current = settingValue("channels")
                                        const list = Array.isArray(current) ? current : []
                                        saveSetting("channels", JSON.stringify([...list, entry]), {
                                            confirm: false,
                                        })
                                    }}
                                />
                            ) : null}
                        </div>
                    </div>
                ) : (
                    <>
                        <div className="scroll">
                            <div className="pad">
                                {error === undefined ? null : (
                                    <p className="row note bad">{error}</p>
                                )}
                                <Rows
                                    state={state}
                                    queued={sent.filter((entry) => entry.drawn !== true)}
                                    onAnswer={(id, ok) => void answer(id, ok)}
                                />
                                <Tail state={state} queued={sent.length} />
                            </div>
                        </div>
                        <Composer
                            value={draft}
                            busy={busy}
                            onChange={setDraft}
                            onSend={() => void send()}
                            // Refused for a turn this API did not start (a channel's, a schedule's),
                            // and the server's hint is the only thing that says so.
                            onStop={() =>
                                void stopRef
                                    .current?.()
                                    .catch((caught: unknown) => setError(describe(caught)))
                            }
                            roles={roles}
                            {...(role === undefined ? {} : { role })}
                            onRole={setRole}
                            images={images}
                            onImages={setImages}
                        />
                    </>
                )}
            </main>
        </div>
    )
}

/**
 * Keeps the newest row in view — and only while the reader is already at the bottom.
 *
 * Scrolling unconditionally is the recorded `pinned` bug in a browser: a reader who has deliberately
 * scrolled up to read something gets yanked back down the instant a token arrives. The 40-pixel
 * tolerance is for fractional scroll heights, not for taste.
 */
function Tail(props: { readonly state: Transcript; readonly queued: number }): React.ReactElement {
    const anchor = useRef<HTMLDivElement>(null)
    /**
     * Whether to follow, owned by the reader's scrolling and nothing else (`lib/follow.ts`).
     *
     * The previous version measured "at the bottom?" *after* the new content had been laid out, so
     * the first reply long enough to push the anchor below the fold read as "scrolled away" and
     * the view stopped following for the rest of the turn. A flag set only by scroll events cannot
     * be flipped by growth; `useLayoutEffect` then scrolls before the paint, so there is no frame
     * where the newest row is off screen.
     */
    const pinned = useRef(true)
    useEffect(() => {
        const box = anchor.current?.closest(".scroll")
        if (box === null || box === undefined) return
        const onScroll = () => {
            pinned.current = afterUserScroll(box)
        }
        box.addEventListener("scroll", onScroll, { passive: true })
        return () => box.removeEventListener("scroll", onScroll)
    }, [])
    // Named trigger dependencies: the lint rule offers to drop them, and without them the effect
    // runs on every render of the whole tree rather than when the transcript grew.
    const depth =
        props.state.rows.length +
        props.state.live.length +
        props.state.liveReasoning.length +
        props.queued
    const previous = useRef(0)
    useLayoutEffect(() => {
        const node = anchor.current
        // A transcript that grew from nothing is a conversation just opened: it starts at its newest
        // reply (QA C1), and re-pins, whatever the reader did on the last conversation.
        const opened = previous.current === 0
        previous.current = depth
        if (node === null) return
        if (opened) pinned.current = true
        if (pinned.current) node.scrollIntoView({ block: "end" })
    }, [depth])
    return <div ref={anchor} />
}

/**
 * One sentence for the screen — and **it does not re-append the hint**.
 *
 * The client error's constructor already embeds it: `super(`${message}\n  hint: ${hint}`)`. Appending
 * `— ${hint}` on top of that rendered every transport failure with the hint printed twice, in one
 * paragraph, which is how the sessions banner came to read `hint: Check the base URL … — Check the
 * base URL …`. `message` is the whole readable error; `detail` is the part before the hint.
 */
/** A config value that should be a list of strings, as one; anything else is empty. */
function stringList(value: unknown): readonly string[] {
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : []
}

function describe(error: unknown): string {
    if (error instanceof DispachError) return error.message
    return error instanceof Error ? error.message : String(error)
}

/**
 * The conversation a fresh tab opens: the operator's own — the owner's — when the agent keeps one per
 * person across surfaces (`docs/23-SPEC-SESSIONS.md`), so the page shows what was said elsewhere.
 * `undefined` for a `channel-peer` agent, or before anybody has spoken, which opens a new one as ever.
 */
async function currentConversation(agent: AgentClient): Promise<string | undefined> {
    try {
        if (!sharesConversations((await agent.describe()).sessionScope)) return undefined
        return (await agent.sessions()).find(
            (row) => row.head !== false && row.sessionKey.startsWith("owner:"),
        )?.sessionKey
    } catch {
        return undefined
    }
}
