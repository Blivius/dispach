/**
 * The init wizard's Ink root: one `useInput`, a pure reducer, and the kit.
 *
 * Deliberately NO `<Static>` anywhere here — answered lines are editable via esc-back, which is
 * incompatible with Static's write-once contract, and the whole wizard is a couple of dozen
 * dynamic rows with no streaming, so full-frame redraw is free. Do not "optimise" this into
 * Static; the transcript's constraints do not apply to a form.
 */

import { BRAND } from "@dispach/core"
import { Box, Text, useApp } from "ink"
import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import { fetchCatalogue } from "#browse"
import { Banner } from "#components/Banner"
import { BRAND_INDENT, Brandmark } from "#components/Brandmark"
import { CheckList } from "#components/CheckList"
import { FilterList } from "#components/FilterList"
import { SelectList } from "#components/SelectList"
import { Spinner } from "#components/Spinner"
import { SummaryCard } from "#components/SummaryCard"
import { TextField } from "#components/TextField"
import { WizardFrame } from "#components/WizardFrame"
import { applyIntent, EMPTY_EDITOR } from "#editor"
import { useKeys } from "#hooks/useKeys"
import { useTerminalSize } from "#hooks/useTerminalSize"
import { keyToCheckIntent, keyToWizardIntent, type WizardKeyIntent } from "#keymap"
import { type BrowseRow, chosenEntries, selectableOf } from "#lib/browse"
import { FALLBACK_COLUMNS, FALLBACK_ROWS, FIELD_ROWS } from "#lib/const"
import { type FilterOption, filterOptions } from "#lib/fuzzy"
import {
    listingKey,
    type PartialAnswers,
    type Question,
    type QuestionDefaults,
    type RoleAnswer,
    roleFor,
} from "#lib/init-flow"
import { listRole, signIn, verifyRole } from "#lib/init-live"
import { firstSelectable, type MultiSelectState, reduceMultiSelect } from "#lib/multiselect"
import { screenColumns, screenRows } from "#lib/screen"
import { moveSelect } from "#lib/select"
import { GLYPH, THEME } from "#lib/theme"
import type { EditorState } from "#lib/types"
import {
    answeredRows,
    currentQuestion,
    isSecretStep,
    isSelectStep,
    partialOf,
    reduceWizard,
    selectOptions,
    startWizard,
    stepCounts,
    summaryRows,
    type WizardState,
} from "#lib/wizard"
import { wordmark } from "#lib/wordmark"

/**
 * Rows the wizard body needs before a wordmark is affordable — the field box, the answered-so-far list as
 * it grows, the step line, and a margin. Measured against the tallest question rather than the current one:
 * a mark that fitted on step 1 and pushed the step line off the screen on step 12 is worse than no mark.
 */
const WIZARD_BODY_ROWS = 22
/** The most rows a long list draws at once; the filter narrows it rather than the terminal scrolling. */
const LIST_ROWS = 8
/**
 * Rows the frame spends on everything but the answered lines and the question's own body: the header line and its
 * margin, the box's margin, border and padding, the step line, the error line, and one spare (an underestimate is
 * a blank line; an overestimate is a frame taller than the terminal).
 */
const FRAME_CHROME_ROWS = 11
/** The mark never takes more than the chat's own largest tier, however tall the terminal is. */
const WORDMARK_MAX_ROWS = 5

export interface WizardAppProps {
    readonly title: string
    readonly given: PartialAnswers
    readonly defaults: QuestionDefaults
    /** The collected answers, or undefined when the person backed out. */
    readonly onDone: (answers: PartialAnswers | undefined) => void
}

/**
 * The catalogue step, which is a *screen* rather than a question.
 *
 * It lives in the root's own state instead of the pure reducer for one reason: it needs a network fetch, and
 * `nextQuestion` is a pure synchronous function over static option tables. That was the excuse for asking a
 * text question instead — "what does it do often?" — in a tree that already had a checklist. Wrong: the
 * reducer's shape is a fact about the reducer, and the *flow* is what the person sees. So the answer stays a
 * static three-way choice, and picking happens here, between two questions, with the remaining questions
 * carrying on afterwards.
 *
 * `fetchCatalogue` reports progress through a callback rather than to stdout, because writing to stdout
 * while Ink owns the frame paints over it — and being *async* is what keeps the spinner turning and the
 * keystrokes consumed. A blocking `spawnSync` here froze the app and let the tty echo the arrow keys
 * somebody pressed during a twenty-second clone, straight into the middle of the output.
 */
type Catalogue =
    | { readonly kind: "idle" }
    | { readonly kind: "fetching"; readonly status: string }
    | {
          readonly kind: "picking"
          readonly rows: readonly BrowseRow[]
          readonly picked: MultiSelectState
      }
    | { readonly kind: "failed"; readonly message: string }
    | { readonly kind: "done"; readonly refs: readonly string[] }

/**
 * The provider steps' screens between questions (decisions 21.1, 21.8): a sign-in, a model listing and a one-turn
 * check. Like the catalogue, they live here rather than in the reducer because each one waits on the network, and
 * what they learn goes back in through the reducer's `defaults` action, so `nextQuestion` stays pure.
 */
type Live =
    | { readonly kind: "idle" }
    | {
          readonly kind: "signin"
          readonly provider: string
          readonly lines: readonly string[]
          /** A paste the sign-in is waiting for, when the browser cannot reach this machine. */
          readonly asking?: string
          readonly failed?: string
          readonly index: number
      }
    | { readonly kind: "listing"; readonly provider: string }
    | { readonly kind: "verifying"; readonly model: string }
    | {
          readonly kind: "unverified"
          readonly check: string
          readonly model: string
          readonly message: string
          readonly hint?: string
          readonly index: number
      }

const SIGNIN_CHOICES = ["try again", "go back"] as const
const VERIFY_CHOICES = ["try again", "pick another model", "keep it anyway"] as const

/** The role a sign-in is still owed for: chosen, and nothing saved on this machine yet. */
function owedSignIn(
    partial: PartialAnswers,
    defaults: QuestionDefaults,
    main: RoleAnswer | undefined,
): RoleAnswer | undefined {
    if (partial.auth !== "signin" || main === undefined) return undefined
    if (main.plan === true) return defaults.planSignedIn === true ? undefined : main
    return main.credential !== undefined && defaults.saved?.has(main.credential) !== true
        ? main
        : undefined
}

/** A model step whose answer has not been checked yet: the step, and the role it answered. */
function unchecked(
    state: WizardState,
    partial: PartialAnswers,
    checked: ReadonlySet<string>,
): { readonly check: string; readonly role: RoleAnswer } | undefined {
    const last = state.log.at(-1)
    if (last === undefined || (last.step !== "model" && last.step !== "fallbackModel"))
        return undefined
    const role = roleFor(partial, state.defaults, last.step === "model" ? "main" : "fallback")
    if (role === undefined) return undefined
    const check = `${last.step}|${listingKey(role)}|${role.id}`
    return checked.has(check) ? undefined : { check, role }
}

/**
 * A searchable question's rows for the filter typed so far. On a model question, text that names no listed row
 * becomes a row of its own: a listing is never the whole truth (a fine-tune, a deployment name, a model released
 * since), so the id is always typeable.
 */
function filteredRows(question: Question, filter: string): FilterOption[] {
    const rows = filterOptions(question.options ?? [], filter)
    const typed = filter.trim()
    const free =
        (question.step === "model" || question.step === "fallbackModel") &&
        typed !== "" &&
        !rows.some((row) => row.value === typed)
    return free ? [...rows, { value: typed, label: typed, hint: "use this id as typed" }] : rows
}

/** A choice after a failure: the arrows move, enter takes the row, esc takes the second ("go back"). */
function chooseFrom<T extends string>(
    choices: readonly T[],
    index: number,
    intent: WizardKeyIntent,
    move: (index: number) => void,
): T | undefined {
    if (intent.kind === "back") return choices[1]
    if (intent.kind === "commit") return choices[index]
    if (intent.kind !== "list") return undefined
    if (intent.intent.kind === "choose") return choices[index]
    if (intent.intent.kind === "back") return choices[1]
    if (intent.intent.kind === "move")
        move(moveSelect({ index, count: choices.length }, intent.intent.move).index)
    return undefined
}

export function WizardApp({ title, given, defaults, onDone }: WizardAppProps) {
    const { exit } = useApp()
    // The live size, so a resize re-picks the wordmark's tier rather than freezing whichever one fitted at
    // launch. `screenColumns` is what handles a stream reporting a width of zero.
    const size = useTerminalSize()
    const [catalogue, setCatalogue] = useState<Catalogue>({ kind: "idle" })
    const [live, setLive] = useState<Live>({ kind: "idle" })
    /** Model answers checked, or kept by choice after a failed check; keyed by step, connection and id. */
    const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set())
    const [lastCheck, setLastCheck] = useState<string | undefined>(undefined)
    /** The row under the cursor in a filtered list, and the question and filter it was moved under. */
    const [filterAt, setFilterAt] = useState({ key: "", index: 0 })
    const [paste, setPaste] = useState<EditorState>(EMPTY_EDITOR)
    const answerPaste = useRef<((text: string | undefined) => void) | undefined>(undefined)
    const [state, dispatch] = useReducer(
        (current: WizardState, action: Parameters<typeof reduceWizard>[1]) =>
            reduceWizard(current, action),
        undefined,
        () => startWizard(given, defaults),
    )

    const finish = useCallback(
        (answers: PartialAnswers | undefined) => {
            onDone(answers)
            exit()
        },
        [onDone, exit],
    )

    const partial = partialOf(state)
    const question = state.phase === "asking" ? currentQuestion(state) : undefined
    const main = roleFor(partial, state.defaults, "main")
    const owed = owedSignIn(partial, state.defaults, main)
    const pendingCheck = unchecked(state, partial, checked)
    const listSlot =
        question?.step === "model"
            ? "main"
            : question?.step === "fallbackModel"
              ? "fallback"
              : undefined
    const listFor = listSlot === undefined ? undefined : roleFor(partial, state.defaults, listSlot)
    const needsListing =
        listFor !== undefined && state.defaults.listings?.[listingKey(listFor)] === undefined
    const active = state.phase === "asking" || state.phase === "confirm"

    // The sign-in, as soon as it is chosen: every later question (the endpoint, the model list) needs it done.
    useEffect(() => {
        if (!active || owed === undefined || live.kind !== "idle") return
        const provider = owed.provider
        const plan = owed.plan === true
        const credential = owed.credential
        setLive({ kind: "signin", provider, lines: [], index: 0 })
        void (async () => {
            const lines: string[] = []
            const write = (text: string) => {
                lines.push(...text.split("\n").filter((line) => line.trim() !== ""))
                setLive((current) =>
                    current.kind === "signin" ? { ...current, lines: [...lines] } : current,
                )
            }
            const ask = (prompt: string) =>
                new Promise<string | undefined>((resolve) => {
                    answerPaste.current = resolve
                    setPaste(EMPTY_EDITOR)
                    setLive((current) =>
                        current.kind === "signin" ? { ...current, asking: prompt } : current,
                    )
                })
            try {
                const code = await signIn(provider, { write, ask }, process.env)
                if (code !== 0) throw new Error(`the sign-in exited ${code}`)
                dispatch({
                    kind: "defaults",
                    defaults: plan
                        ? { planSignedIn: true }
                        : {
                              saved: new Set([
                                  ...(state.defaults.saved ?? []),
                                  ...(credential === undefined ? [] : [credential]),
                              ]),
                          },
                })
                setLive({ kind: "idle" })
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                setLive({ kind: "signin", provider, lines, failed: message, index: 0 })
            }
        })()
    }, [active, owed, live.kind, state.defaults.saved])

    // A model question's listing, read once per connection: a fallback on the same provider reuses the main one's.
    useEffect(() => {
        if (owed !== undefined || !needsListing || listFor === undefined || live.kind !== "idle")
            return
        setLive({ kind: "listing", provider: listFor.provider })
        void (async () => {
            const listing = await listRole(listFor, process.env)
            dispatch({
                kind: "defaults",
                defaults: {
                    listings: { ...state.defaults.listings, [listingKey(listFor)]: listing },
                },
            })
            setLive({ kind: "idle" })
        })()
    }, [owed, needsListing, listFor, live.kind, state.defaults.listings])

    // The check after a model is answered (21.8): one short turn with a tool, through the transport `run` uses.
    useEffect(() => {
        if (!active || pendingCheck === undefined || live.kind !== "idle") return
        const { check, role } = pendingCheck
        setLive({ kind: "verifying", model: role.id })
        void (async () => {
            const outcome = await verifyRole(role, process.env)
            if (outcome.ok) {
                setChecked((current) => new Set([...current, check]))
                setLastCheck(
                    `${role.id} answered in ${outcome.elapsedMs} ms${outcome.toolCall ? " and called the tool" : ""}`,
                )
                setLive({ kind: "idle" })
                return
            }
            setLive({
                kind: "unverified",
                check,
                model: role.id,
                message: outcome.error?.message ?? "the model did not answer",
                ...(outcome.error?.hint === undefined ? {} : { hint: outcome.error.hint }),
                index: 0,
            })
        })()
    }, [active, pendingCheck, live.kind])

    // The cursor in a filtered list belongs to one question and one filter: change either and it is back on the
    // question's default (the top row once anything is typed). Derived, not reset in an effect.
    const filterText = state.editor.value
    const filterKey = `${question?.step}|${question?.prompt}|${filterText}`
    const filterRows =
        question?.searchable === true ? filteredRows(question, filterText) : ([] as FilterOption[])
    const filterIndex =
        filterAt.key === filterKey
            ? filterAt.index
            : Math.max(
                  0,
                  filterText === ""
                      ? filterRows.findIndex((row) => row.value === question?.fallback)
                      : 0,
              )

    // Answered `find`, and the answer came from the *log* rather than from a flag — a `--skills find` run
    // would otherwise open the picker before the first question, which is not "in the flow", it is instead
    // of it.
    const wantsCatalogue = state.log.some(
        (entry) => entry.step === "skills" && entry.value === "find",
    )

    useEffect(() => {
        if (!wantsCatalogue || catalogue.kind !== "idle") return
        setCatalogue({ kind: "fetching", status: "reading the catalogue" })
        void (async () => {
            try {
                const rows = await fetchCatalogue({
                    onStatus: (status) => setCatalogue({ kind: "fetching", status }),
                })
                if (rows.length === 0) {
                    setCatalogue({
                        kind: "failed",
                        message: "no catalogue could be read — carrying on without skills",
                    })
                    return
                }
                const selectable = selectableOf(rows)
                setCatalogue({
                    kind: "picking",
                    rows,
                    picked: {
                        cursor: { index: firstSelectable(selectable), count: rows.length },
                        chosen: [],
                    },
                })
            } catch (error) {
                // Never fatal. A network that is down must not cost somebody the agent they were setting up.
                setCatalogue({
                    kind: "failed",
                    message: error instanceof Error ? error.message : String(error),
                })
            }
        })()
    }, [wantsCatalogue, catalogue.kind])

    // A failure is shown for a moment and then stepped past, rather than blocking on a keypress nobody
    // needs to make: there is no decision left to take.
    useEffect(() => {
        if (catalogue.kind !== "failed") return
        const timer = setTimeout(() => setCatalogue({ kind: "done", refs: [] }), 1400)
        return () => clearTimeout(timer)
    }, [catalogue])

    useEffect(() => {
        if (state.phase === "done") {
            const refs = catalogue.kind === "done" ? catalogue.refs : []
            finish({
                ...partialOf(state),
                ...(refs.length === 0 ? {} : { skillsPick: refs.join(",") }),
            })
        }
        if (state.phase === "aborted") finish(undefined)
    }, [state, finish, catalogue])

    useKeys((input, key) => {
        if (live.kind !== "idle") {
            const intent = keyToWizardIntent(input, key, {
                select: live.kind !== "signin" || live.asking === undefined,
                empty: paste.value === "",
            })
            if (intent.kind === "abort") {
                answerPaste.current?.(undefined)
                dispatch({ kind: "abort" })
                return
            }
            if (live.kind === "signin" && live.asking !== undefined && live.failed === undefined) {
                if (intent.kind === "edit") setPaste(applyIntent(paste, intent.intent))
                if (intent.kind === "commit") {
                    const resolve = answerPaste.current
                    answerPaste.current = undefined
                    const { asking: _asked, ...waiting } = live
                    setLive(waiting)
                    resolve?.(paste.value)
                }
                return
            }
            if (live.kind === "signin" && live.failed !== undefined) {
                const choice = chooseFrom(SIGNIN_CHOICES, live.index, intent, (index) =>
                    setLive({ ...live, index }),
                )
                if (choice === "try again") setLive({ kind: "idle" })
                if (choice === "go back") {
                    dispatch({ kind: "back" })
                    setLive({ kind: "idle" })
                }
                return
            }
            if (live.kind === "unverified") {
                const choice = chooseFrom(VERIFY_CHOICES, live.index, intent, (index) =>
                    setLive({ ...live, index }),
                )
                if (choice === "try again") setLive({ kind: "idle" })
                if (choice === "pick another model") {
                    dispatch({ kind: "back" })
                    setLive({ kind: "idle" })
                }
                if (choice === "keep it anyway") {
                    setChecked((current) => new Set([...current, live.check]))
                    setLastCheck(`${live.model} kept without a passing check`)
                    setLive({ kind: "idle" })
                }
            }
            return
        }

        // A long list: typing filters it, the arrows move through what is left, enter takes the row or the text.
        if (question?.searchable === true && catalogue.kind !== "picking") {
            const rows = filterRows
            if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
                const step = key.pageUp || key.pageDown ? LIST_ROWS : 1
                const delta = key.upArrow || key.pageUp ? -step : step
                setFilterAt({
                    key: filterKey,
                    index: Math.max(0, Math.min(rows.length - 1, filterIndex + delta)),
                })
                return
            }
            const intent = keyToWizardIntent(input, key, {
                select: false,
                empty: state.editor.value === "",
            })
            switch (intent.kind) {
                case "abort":
                    dispatch({ kind: "abort" })
                    return
                case "back":
                    // Esc clears a filter before it goes back a question.
                    dispatch(
                        state.editor.value === ""
                            ? { kind: "back" }
                            : { kind: "edit", intent: { kind: "killToStart" } },
                    )
                    if (state.editor.value !== "")
                        dispatch({ kind: "edit", intent: { kind: "killToEnd" } })
                    return
                case "commit": {
                    const row = rows[filterIndex]
                    dispatch({
                        kind: "answer",
                        value:
                            row?.value ?? (state.editor.value.trim() || (question.fallback ?? "")),
                    })
                    return
                }
                case "edit":
                    dispatch({ kind: "edit", intent: intent.intent })
                    return
                case "list":
                    return
            }
        }

        // While the catalogue owns the screen it owns the keyboard. Routed here rather than by disabling
        // `useInput`: Ink allows one handler per root, and two would race for the same keypress.
        if (catalogue.kind === "picking") {
            const rows = catalogue.rows
            const selectable = selectableOf(rows)
            const intent = keyToCheckIntent(input, key)
            switch (intent.kind) {
                case "move":
                case "toggle":
                case "all":
                    setCatalogue({
                        ...catalogue,
                        picked: reduceMultiSelect(
                            catalogue.picked,
                            intent.kind === "move"
                                ? { kind: "move", move: intent.move }
                                : { kind: intent.kind },
                            selectable,
                        ),
                    })
                    return
                case "none-selected":
                    setCatalogue({
                        ...catalogue,
                        picked: reduceMultiSelect(catalogue.picked, { kind: "none" }, selectable),
                    })
                    return
                case "confirm":
                case "cancel":
                    // Enter with nothing ticked and esc are the same outcome — no skills — and both carry
                    // on with the remaining questions rather than ending anything.
                    setCatalogue({
                        kind: "done",
                        refs:
                            intent.kind === "cancel"
                                ? []
                                : chosenEntries(rows, catalogue.picked.chosen).map(
                                      (entry) => `${entry.source}/${entry.skill}`,
                                  ),
                    })
                    return
                default:
                    return
            }
        }
        if (catalogue.kind === "fetching" || catalogue.kind === "failed") return

        const intent = keyToWizardIntent(input, key, {
            select: isSelectStep(state) || state.phase === "confirm",
            empty: state.editor.value === "",
        })
        switch (intent.kind) {
            case "abort":
                dispatch({ kind: "abort" })
                return
            case "back":
                dispatch({ kind: "back" })
                return
            case "commit":
                dispatch({ kind: "commit" })
                return
            case "list":
                dispatch({ kind: "list", intent: intent.intent })
                return
            case "edit":
                dispatch({ kind: "edit", intent: intent.intent })
                return
        }
    })

    if (state.phase === "done" || state.phase === "aborted") return null

    if (live.kind === "listing" || live.kind === "verifying") {
        return (
            <Box flexDirection="column">
                <Banner
                    title={live.kind === "listing" ? "Models" : "Checking the model"}
                    lines={[
                        live.kind === "listing"
                            ? `asking ${live.provider} which models it serves`
                            : "one short turn with a tool, the way the agent will run it",
                    ]}
                />
                <Box marginTop={1} paddingLeft={2}>
                    <Spinner
                        label={live.kind === "listing" ? "listing models" : `asking ${live.model}`}
                    />
                </Box>
            </Box>
        )
    }

    if (live.kind === "signin" || live.kind === "unverified") {
        const choices = live.kind === "signin" ? SIGNIN_CHOICES : VERIFY_CHOICES
        const failed = live.kind === "signin" ? live.failed : live.message
        return (
            <Box flexDirection="column">
                <Banner
                    title={
                        live.kind === "signin"
                            ? `Sign in to ${live.provider}`
                            : "Checking the model"
                    }
                    lines={[
                        live.kind === "signin"
                            ? "nothing is written until you confirm · ^C quits"
                            : `${live.model} did not pass the check`,
                    ]}
                />
                <Box marginTop={1} flexDirection="column" paddingLeft={2}>
                    {/* Not truncated: the sign-in address is the one line here somebody has to copy whole. */}
                    {live.kind === "signin" && live.lines.length > 0 ? (
                        <Text>{live.lines.join("\n")}</Text>
                    ) : null}
                    {live.kind === "signin" && live.asking !== undefined && failed === undefined ? (
                        <Box marginTop={1}>
                            <TextField
                                label={live.asking}
                                editor={paste}
                                columns={screenColumns(size.columns, FALLBACK_COLUMNS) - 4}
                                maxRows={FIELD_ROWS}
                            />
                        </Box>
                    ) : null}
                    {live.kind === "signin" && failed === undefined && live.asking === undefined ? (
                        <Box marginTop={1}>
                            <Spinner label="waiting for the browser" />
                        </Box>
                    ) : null}
                    {failed === undefined ? null : (
                        <Box marginTop={1} flexDirection="column">
                            <Text color={THEME.error}>
                                {GLYPH.error}
                                {failed}
                            </Text>
                            {live.kind === "unverified" && live.hint !== undefined ? (
                                <Text dimColor>{live.hint}</Text>
                            ) : null}
                            <Box marginTop={1}>
                                <SelectList
                                    items={choices.map((label) => ({ label }))}
                                    index={live.index}
                                />
                            </Box>
                        </Box>
                    )}
                </Box>
            </Box>
        )
    }

    if (catalogue.kind === "fetching") {
        return (
            <Box flexDirection="column">
                <Banner title="Skills" lines={["choosing what this agent knows how to do"]} />
                <Box marginTop={1} paddingLeft={2}>
                    <Spinner label={catalogue.status} />
                </Box>
            </Box>
        )
    }

    if (catalogue.kind === "failed") {
        return (
            <Box flexDirection="column">
                <Banner title="Skills" lines={["carrying on without them"]} />
                <Box marginTop={1} paddingLeft={2}>
                    <Text color={THEME.warning}>{catalogue.message}</Text>
                </Box>
            </Box>
        )
    }

    if (catalogue.kind === "picking") {
        const ticked = catalogue.picked.chosen.length
        return (
            <Box flexDirection="column">
                <Banner
                    title="Skills"
                    lines={["space ticks · a all · n none · enter continues · esc skips"]}
                />
                <Box marginTop={1}>
                    <CheckList
                        rows={catalogue.rows}
                        index={catalogue.picked.cursor.index}
                        chosen={catalogue.picked.chosen}
                        window={screenRows(undefined, FALLBACK_ROWS)}
                        width={screenColumns(undefined, FALLBACK_COLUMNS)}
                    />
                </Box>
                <Box marginTop={1} paddingLeft={2}>
                    <Text color={ticked === 0 ? THEME.muted : THEME.success}>
                        {ticked === 0
                            ? "nothing ticked — enter carries on without any"
                            : `${ticked} ticked`}
                    </Text>
                </Box>
            </Box>
        )
    }

    const counts = stepCounts(state)
    // Rows the wizard body needs before a picture is affordable: the field box, the answered-so-far list,
    // the step line, and a margin. Below that the mark degrades and then goes.
    const mark = wordmark(BRAND.name, {
        columns: screenColumns(size.columns, FALLBACK_COLUMNS) - BRAND_INDENT,
        rows: Math.min(WORDMARK_MAX_ROWS, Math.max(0, size.rows - WIZARD_BODY_ROWS)),
    })
    const searchable = question?.searchable === true
    const rows = filterRows
    const options = selectOptions(state)
    // The question's own height, so the answered lines above it get what is left of the terminal (80×24 holds).
    const listRows = Math.max(3, Math.min(LIST_ROWS, size.rows - 16))
    const questionRows = searchable
        ? 3 + (question?.note === undefined ? 0 : 1) + Math.max(1, Math.min(rows.length, listRows))
        : isSelectStep(state)
          ? 1 + Math.min(options.length, listRows)
          : 1 + FIELD_ROWS + 1 + (question?.note === undefined ? 0 : 1)
    const answered = answeredRows(state)
    const room = Math.max(
        1,
        size.rows -
            FRAME_CHROME_ROWS -
            questionRows -
            (mark.lines.length > 0 ? mark.lines.length + 1 : 0) -
            (lastCheck === undefined ? 0 : 1),
    )
    // One row goes to the "… N earlier" line whenever anything is hidden.
    const shown =
        answered.length <= room ? answered : answered.slice(-(room - 1) || answered.length)

    const hint =
        state.phase === "confirm"
            ? "enter confirm · esc back · ^C quit — nothing written"
            : "enter accepts · esc back · ^C quit — nothing written"

    return (
        <Box flexDirection="column">
            {/*
             * The wordmark, then a one-line header — the chat's own shape, and the same `wordmark` rather
             * than a second mark for a second surface.
             *
             * It replaces a boxed title rather than sitting above one. Keeping both would put the product
             * name on screen twice, three rows apart, which is the duplication the chat banner had until
             * this phase — a picture of the name above a box that also spells it, three rows apart.
             *
             * The budget is what makes it degrade. `wordmark` walks its tiers down to a single spaced-out
             * line and there is no floor below that, so a short or narrow terminal loses the picture rather
             * than the questions.
             */}
            {mark.lines.length > 0 ? <Brandmark lines={mark.lines} /> : null}
            <Box marginTop={mark.lines.length > 0 ? 1 : 0}>
                <Text dimColor wrap="truncate">
                    {title} · a few questions — nothing is written until you confirm
                </Text>
            </Box>
            {state.phase === "confirm" ? (
                <Box flexDirection="column" marginTop={1}>
                    <SummaryCard rows={summaryRows(state)} />
                    <Box marginTop={1} flexDirection="column">
                        <Text>Write the files?</Text>
                        <SelectList
                            items={[{ label: "yes" }, { label: "no, go back" }]}
                            index={state.select.index}
                        />
                    </Box>
                    <Text dimColor>{hint}</Text>
                </Box>
            ) : (
                <Box marginTop={1}>
                    <WizardFrame
                        step={counts.asked}
                        total={counts.total}
                        answered={shown}
                        earlier={answered.length - shown.length}
                        hint={hint}
                    >
                        {searchable && question !== undefined ? (
                            <FilterList
                                prompt={question.prompt}
                                filter={state.editor}
                                rows={rows}
                                total={question.options?.length ?? 0}
                                matched={
                                    rows.filter((row) =>
                                        question.options?.some(
                                            (option) => option.value === row.value,
                                        ),
                                    ).length
                                }
                                index={filterIndex}
                                maxRows={listRows}
                                columns={
                                    screenColumns(size.columns, FALLBACK_COLUMNS) - BRAND_INDENT
                                }
                                {...(question.note === undefined ? {} : { note: question.note })}
                            />
                        ) : isSelectStep(state) ? (
                            <Box flexDirection="column">
                                <Text>{question?.prompt ?? ""}</Text>
                                <SelectList
                                    items={options.map((option) => ({
                                        label: option.label,
                                        ...(option.hint === undefined ? {} : { hint: option.hint }),
                                    }))}
                                    index={state.select.index}
                                    maxRows={listRows}
                                    numbered
                                />
                            </Box>
                        ) : (
                            <Box flexDirection="column">
                                {question?.note === undefined ? null : (
                                    <Text color={THEME.warning} wrap="truncate">
                                        {question.note}
                                    </Text>
                                )}
                                <TextField
                                    label={question?.prompt ?? ""}
                                    editor={state.editor}
                                    // Not a bug fix here: the bordered frame already bounds the text, so a
                                    // long answer wrapped without this — measured, rather than assumed after
                                    // the settings editor turned out to be broken. Passed because the
                                    // component that owns a bounded window should do its own wrapping, and
                                    // because `maxRows` is a real bound on the height that did not exist.
                                    columns={
                                        screenColumns(size.columns, FALLBACK_COLUMNS) - BRAND_INDENT
                                    }
                                    maxRows={FIELD_ROWS}
                                    placeholder={question?.fallback ?? ""}
                                    {...(state.error === undefined ? {} : { error: state.error })}
                                    {...(isSecretStep(state) ? { secret: true } : {})}
                                />
                            </Box>
                        )}
                    </WizardFrame>
                </Box>
            )}
            {lastCheck === undefined ? null : (
                <Text color={THEME.success} wrap="truncate">
                    {GLYPH.check}
                    {lastCheck}
                </Text>
            )}
            {state.error !== undefined && (isSelectStep(state) || state.phase === "confirm") ? (
                <Text color={THEME.error}>
                    {GLYPH.error}
                    {state.error}
                </Text>
            ) : null}
        </Box>
    )
}
