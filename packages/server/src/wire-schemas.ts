/**
 * Every request body, as a schema — one validator, and the source of the OpenAPI document.
 *
 * ## Why these are schemas and not nine `typeof` checks
 *
 * They were nine `typeof` checks. Each produced a good error with its own code and a hint carrying
 * real reasoning, and that is precisely what made them expensive to keep: the shape and the sentence
 * lived in the route, so nothing outside the route could describe the body. A generated reference
 * would have had to restate all nine, which is the fourth-list problem this repo keeps paying for
 * (`NO_MANIFEST`, `DOCUMENTED_CTRL_LETTERS`, `THRESHOLD_ORDER`, the route and error tables).
 *
 * So the code and the hint moved **into** the schema as metadata. One `parseBody` reproduces the
 * exact `ErrorDetail` each route used to build by hand, and `z.toJSONSchema` carries the same
 * metadata into the document — so the reference documents the refusal rather than paraphrasing it.
 * Nothing was lost in the move, including the nearest-match suggestion on `from.kind`, which a
 * custom Zod error reproduces.
 *
 * ## What stays out of here
 *
 * A **semantic** check is not a shape check, and the two must not both own a field:
 *
 * - `prepareScheduleWrite` parses cron expressions and durations and checks a delivery target
 *   against the agent's own channels. The schedule body is therefore described here and validated
 *   there — a wire schema cannot know whether `tg` is a channel this agent has.
 * - `keyLabelProblem` decides what a label may contain, which is a display rule.
 * - The provisioning answers are a `Record<string, string>` whose keys are the *wizard's* steps.
 *   Enumerating them here would be a second copy of `STEP_ORDER`, which is exactly what
 *   `GET /v1/provision` exists to avoid.
 *
 * Shape is checked once, here. Meaning is checked once, wherever the meaning lives.
 */

import { BRAND, type ErrorDetail, nearest, ScheduleSchema, SENDER_KINDS } from "@dispach/core"
import { z } from "zod"

/**
 * A field's refusal, carried on the schema.
 *
 * `code` and `hint` are read back by `parseBody` to build the same `ErrorDetail` the route used to
 * write inline; `description` is what a reader of the document sees. All three end up in the
 * generated JSON Schema, which is deliberate: a reference that names the error code a bad value
 * produces is more useful than one that only describes the happy path.
 */
interface Refusal {
    readonly code: string
    readonly hint: string
    readonly description: string
}

/** Attach a refusal. Split out so every field declares all three rather than some of them. */
function refuse<T extends z.ZodType>(schema: T, refusal: Refusal): T {
    return schema.meta({ ...refusal }) as T
}

/**
 * Annotate a field that has **no refusal of its own**, and say so by not giving it one.
 *
 * The distinction is not cosmetic. `sessionKey`, `stream` and `chunks` first carried
 * `code: "message_text_required"` because they sit in the same schema — so a bad `sessionKey` would
 * have reported a *text* error, which is a lie about which field is wrong and about what to do
 * next. A field with nothing specific to say falls through to `request_body_invalid`, which names
 * the path and points at the document. Borrowing a neighbour's code is worse than having none.
 *
 * Named `annotate` rather than the obvious `describe`, because `describe` is the test runner's
 * global in every file that would import this.
 */
function annotate<T extends z.ZodType>(schema: T, description: string): T {
    return schema.meta({ description }) as T
}

// ─── shared pieces ──────────────────────────────────────────────────────────────────────

/**
 * Who sent this, when it was not the token-holder.
 *
 * `kind` has a custom error rather than Zod's default, because the default ("Invalid option") would
 * drop two things the hand-written refusal carried: the nearest-match suggestion, and the sentence
 * explaining that this field *is* the trust boundary. There is no default value for the same
 * reason — `agent` fences the message and blocks mutating tools for the whole turn, `user` does
 * not, so an unknown value is refused rather than guessed at.
 */
export const SenderSchema = z
    .object({
        id: refuse(z.string().trim().min(1), {
            code: "sender_invalid",
            hint: 'Send { "from": { "id": "agent:ops-bot", "kind": "agent" } }, or omit it entirely for a turn the token-holder is sending itself.',
            description: "Stable identifier for the sender. Appears on the turn row and in events.",
        }),
        kind: refuse(
            z.enum(SENDER_KINDS, {
                error: (issue) => {
                    const got = typeof issue.input === "string" ? issue.input : undefined
                    const guess = got === undefined ? undefined : nearest(got, SENDER_KINDS)
                    return `from.kind must be one of: ${SENDER_KINDS.join(", ")}.${
                        guess === undefined ? "" : ` Did you mean "${guess}"?`
                    }`
                },
            }),
            {
                code: "sender_invalid",
                hint: 'This field decides the trust boundary — "agent" fences the message and blocks mutating tools for the turn, "user" does not — so there is no default and an unknown value is refused rather than guessed at. A turn the token-holder is sending itself omits "from".',
                description:
                    'The trust boundary. "agent" fences the text as data and blocks mutating tools for the whole turn.',
            },
        ),
        name: refuse(z.string().optional(), {
            code: "sender_invalid",
            hint: "A display name, shown beside the sender id. Omit it rather than sending an empty string.",
            description: "Human-readable name for the sender.",
        }),
    })
    .meta({
        description:
            "Attribution for a turn somebody other than the token-holder is sending. Omit for your own.",
    })

/**
 * `"none"` or an explicit `{channel, to}`.
 *
 * A bare channel id is deliberately not accepted: an API turn has no originating conversation, so
 * there is no recipient to infer from one — and a delivery to nobody is the failure this refusal
 * exists to prevent.
 */
export const DeliverSchema = refuse(
    z.union([z.literal("none"), z.object({ channel: z.string().min(1), to: z.string().min(1) })]),
    {
        code: "deliver_invalid",
        hint: 'A bare channel id is not enough on an API turn: the request has no originating conversation, so there is no recipient to infer. Send { "channel": "tg", "to": "12345" }, or "none" to read the reply from the event stream.',
        description: 'Where the reply goes. "none" leaves it on the event stream and in the store.',
    },
)

// ─── one schema per body ────────────────────────────────────────────────────────────────

/** `POST /v1/agents/:id/messages` */
/**
 * The cap on `runtimeNote`. A note is billed on every step of its turn, and one big enough to need
 * more is a document, which `images` or a workspace file carry better.
 */
export const MAX_NOTE_CHARS = 8000

export const MessageBody = z.object({
    text: refuse(z.string().trim().min(1), {
        code: "message_text_required",
        hint: 'Send { "text": "..." }. An empty turn would be billed for a full prompt and produce nothing.',
        description: "What to say to the agent.",
    }),
    sessionKey: annotate(
        z.string().min(1).optional(),
        "Which conversation this belongs to. Defaults to `api:default`.",
    ),
    role: refuse(z.string().trim().min(1).optional(), {
        code: "model_role_unknown",
        hint: "Name a role declared under model: in the manifest (GET /v1/agents/:id/config lists them), or omit role to run on main. A person adds one with PATCH /config path model.<name>.",
        description:
            "A model role to run this turn on instead of main: one declared under `model:`, as a schedule names one with `role:`. This turn only; the conversation's other turns are unaffected. Refused before the turn starts when no such role is declared.",
    }),
    runtimeNote: refuse(z.string().trim().min(1).max(MAX_NOTE_CHARS).optional(), {
        code: "message_note_invalid",
        hint: `Send runtimeNote as non-empty text of at most ${MAX_NOTE_CHARS} characters: the active project, today's date in the person's zone, an attachment's extracted text.`,
        description:
            "Your application's note about this message: shown to the model in its own block before the text, labelled as not written by the person, for this turn only. Kept on the turn record (`GET …/turns`), never in history. Refused when `from` is an agent.",
    }),
    peerAsk: refuse(
        z
            .object({ askedBy: z.string().trim().min(1).max(200) })
            .strict()
            .optional(),
        {
            code: "message_peer_ask_invalid",
            hint: 'Send { "peerAsk": { "askedBy": "<silo>/<agent>" } }, naming the agent that asked, or omit it.',
            description:
                "Marks this turn as another agent's ask (`docs/24-SPEC-PEER-ASK.md`): it runs without `handoff` and `ask_agent`, so it is one hop, and the agent is told who asked. It only narrows what the turn may do, so any caller may set it; the control plane's relay always does.",
        },
    ),
    images: refuse(
        z
            .array(
                z
                    .object({
                        path: z.string().optional(),
                        data: z.string().optional(),
                        mediaType: z.string().optional(),
                    })
                    .strict(),
            )
            .optional(),
        {
            code: "message_images_invalid",
            hint: 'Send images as [{ "path": "files/…/shot.png" }] (relative to the agent\'s directory), or [{ "data": "<base64>", "mediaType": "image/png" }].',
            description:
                "Images sent with this message: PNG, JPEG, GIF or WebP, at most five, 3.75 MB each. A path inside the agent's directory, or inline base64 (within the 1 MB body limit). The model receives them on this turn; history keeps an `[image: <path>]` line.",
        },
    ),
    deliver: DeliverSchema.optional(),
    from: SenderSchema.optional(),
    unattended: annotate(
        z.boolean().optional(),
        "Nobody at this client can answer an approval: a script, a pipe, a bot. The turn runs with no approver, so a call the policy would ask about falls to `tools.policy.onNoApprover` at once instead of waiting for someone in another client. Channel and schedule turns are always unattended. Under `tools.policy.onNoApprover: wait` the flag is ignored and the turn waits for an answer from another client.",
    ),
    stream: annotate(
        z.boolean().optional(),
        "Stream the turn's events inline as SSE rather than returning a handle.",
    ),
    chunks: annotate(
        z.boolean().optional(),
        "Include per-token `model.chunk` frames. Off by default — the reader decides.",
    ),
    children: annotate(
        z.boolean().optional(),
        "Include the events of subagents this turn runs (they carry `parentTurnId`). Off by default.",
    ),
})

/** `PATCH /v1/agents/:id/vars` */
/** `PUT /v1/agents/:id/workspace/:file` (pilot.15): the file's whole new text. */
export const WorkspaceFileBody = z.object({
    content: refuse(z.string(), {
        code: "workspace_content_required",
        hint: 'Send { "content": "<the whole file>" }. It replaces the file; frontmatter included.',
        description: "The file's new text, in full, frontmatter included.",
    }),
})

export const VarsBody = z.object({
    vars: refuse(
        z.record(
            z.string(),
            refuse(z.string(), {
                code: "template_value_invalid",
                hint: "Template values are one line of text, sent as strings.",
                description: "One variable's value.",
            }),
        ),
        {
            code: "vars_required",
            hint: 'Send { "vars": { "userName": "…" } }: the template variables to change. The rest keep the values the agent was made with.',
            description:
                "The template variables to change. Only files nobody has edited since they were rendered are rewritten.",
        },
    ),
})

/** `POST /v1/agents/:id/tools/refresh` */
export const ToolsRefreshBody = z.object({
    providers: refuse(z.array(z.string().min(1)).min(1).optional(), {
        code: "tools_refresh_providers_invalid",
        hint: 'Name provider ids from the agent\'s tools.providers, e.g. { "providers": ["composio"] }, or send {} to refresh every one.',
        description: "Which providers to refresh. Omit for all of them.",
    }),
})

/** `POST /v1/agents/:id/deliveries` */
export const DeliveryBody = z.object({
    channel: refuse(z.string().min(1), {
        code: "delivery_channel_required",
        hint: 'Name a channel id from the agent\'s manifest, e.g. { "channel": "tg", ... } — the id, not the type.',
        description: "The channel id to send on.",
    }),
    to: refuse(z.string().min(1), {
        code: "delivery_recipient_required",
        hint: "The channel's own address for the conversation: a Telegram chat id, a WhatsApp JID, a Slack channel id. The peer id an inbound message arrived with is always right.",
        description: "Who to send it to, in the channel's own addressing.",
    }),
    text: refuse(z.string().trim().min(1), {
        code: "delivery_text_required",
        hint: 'Send { "text": "..." }. An empty message has nothing to deliver.',
        description: "The exact text to send. No model turn runs.",
    }),
    key: refuse(z.string().min(1), {
        code: "delivery_key_required",
        hint: "Any string unique to this send, such as your own message id. A retry with the same key is not sent or recorded twice.",
        description: "Idempotency key: a repeated key is accepted and does nothing.",
    }),
})

/** `POST /v1/agents/:id/approvals/:approvalId` */
export const ApprovalBody = z.object({
    granted: refuse(z.boolean(), {
        code: "approval_decision_required",
        hint: 'Send { "granted": true } or { "granted": false }. There is no default: one direction would deny a call over a typo and the other would grant one, and neither is a decision anybody made.',
        description: "Whether the blocked tool call may proceed.",
    }),
    note: refuse(z.string().trim().min(1).max(2000).optional(), {
        code: "approval_note_invalid",
        hint: 'Send note as non-empty text of at most 2000 characters, or leave it out: { "granted": false, "note": "use the staging database" }.',
        description:
            "Why, in the person's words. On a refusal the model reads it as the reason the call did not run, so it can do what was meant instead.",
    }),
})

/** `POST /v1/keys` */
/**
 * How far a minted key reaches. Every field optional; **all of them absent is an unscoped key**,
 * which is byte-identical to what `POST /v1/keys` has always produced.
 *
 * `expiresIn` is **relative going in and absolute coming back**. A client sending an absolute
 * instant would be asserting agreement with this server's clock, which is exactly the thing two
 * machines are worst at; seconds-from-now needs no agreement at all, and the response reports the
 * `expiresAt` this server computed so the caller can see what it decided.
 */
export const KeyScopeBody = z.object({
    agents: z.array(z.string().min(1)).optional().meta({
        code: "key_scope_agents_invalid",
        hint: 'Send { "agents": ["milo"] } — a list of agent ids. Omit it for a key that reaches every agent. An id naming no agent on this server is reported rather than silently matching nothing.',
        description: "Agent ids this key may reach. Absent means all of them.",
    }),
    sessions: z.string().min(1).optional().meta({
        code: "key_scope_sessions_invalid",
        hint: 'Send { "sessions": "team_42:" } — a session-key prefix, with an optional trailing "*". A prefix rather than a list, because the conversations this key will cover do not exist yet when it is minted.',
        description: "Session-key prefix. Absent means every session.",
    }),
    can: z
        .array(z.enum(["read", "chat", "write", "admin", "peer"]))
        .optional()
        .meta({
            code: "key_scope_can_invalid",
            hint: 'Send { "can": ["chat", "read"] }. read (most GETs; a few, such as keys, backup, secrets, config and the workspace, need admin), chat (send a message, answer an approval, stop a turn), write (schedules, phase, clearing a session), admin (keys, provisioning, start/stop/reload), and peer (a plugin route that asks for it — an A2A endpoint — and nothing else). Absent means all five; an empty array means none, and is honoured as written.',
            description: "Capabilities this key may exercise. Absent means all of them.",
        }),
    participant: z.string().min(1).optional().meta({
        code: "key_scope_participant_invalid",
        hint: 'Send { "participant": "user:018f…" } — the id this key speaks for. Every turn it starts acts for that participant: a from naming anyone else is refused, and an omitted one is filled in. Omit it for a backend that names senders itself.',
        description: "The participant every turn this key starts acts for. Absent: any sender.",
    }),
    expiresIn: z.number().int().positive().optional().meta({
        code: "key_scope_expires_invalid",
        hint: 'Send { "expiresIn": 3600 } — whole seconds from now, as a number. Relative rather than an absolute instant, because that would need the caller and this server to agree about the clock; the response reports the absolute expiresAt this server computed.',
        description: "Seconds until this key stops authenticating. Absent means never.",
    }),
})

export const KeyBody = z.object({
    label: refuse(z.string(), {
        code: "key_label_required",
        hint: 'Send { "label": "my browser" }. A label is required rather than defaulted because it is the only thing distinguishing two credentials in a listing, and "key 2" is a name nobody can act on when deciding which to revoke.',
        description: "How this credential is shown in a listing. Required; see `keyLabelProblem`.",
    }),
    scope: KeyScopeBody.optional().meta({
        code: "key_scope_invalid",
        hint: 'Send { "scope": { "agents": ["milo"], "can": ["chat"] } }, or omit it entirely for a key that reaches everything — which is what every key minted before scopes existed does.',
        description: "Opt-in narrowing. Absent is an unscoped key.",
    }),
})

/** `POST /v1/agents/:id/sessions/:key/phase` */
export const PhaseBody = z.object({
    phase: refuse(z.string().min(1), {
        code: "phase_invalid",
        hint: "Send the name of a phase this agent's manifest declares. `GET /v1/agents/:id` lists them.",
        description: "The phase to move this session into.",
    }),
})

/** `POST /v1/agents/:id/sessions/:key/compact` (decision 15.21) */
export const CompactBody = z.object({
    keepTurns: refuse(z.number().int().min(1).optional(), {
        code: "compact_keep_invalid",
        hint: 'Send { "keepTurns": 2 }, a whole number of at least 1, or omit it to keep the last 2 turns verbatim.',
        description:
            "How many of the newest turns stay verbatim. Everything before them becomes a digest and the person's requests. Default 2.",
    }),
})

/** `POST /v1/agents/:id/sessions/:key/recall` (pilot.10) */
export const RecallBody = z.object({
    recall: refuse(z.boolean(), {
        code: "recall_invalid",
        hint: 'Send { "recall": false } to keep this conversation out of history recall, or true to put it back. Its messages are kept either way.',
        description: "Whether this conversation is indexed for history recall.",
    }),
})

/** `POST /v1/agents/:id/stop` — the reason is optional and free text. */
export const StopBody = z.object({
    reason: refuse(z.string().optional(), {
        code: "agent_stop_invalid",
        hint: "A short note, recorded on the row and shown wherever the agent is reported as off.",
        description: "Why, for whoever reads the listing later.",
    }),
})

/**
 * `PATCH /v1/agents/:id/config`
 *
 * The **value is text**, exactly as it is at a terminal, and core's `parseSettingValue` reads it —
 * one parser for the person's two editors, which is what that function's own docstring asks for:
 * *"the two must not disagree about whether `["a", "b"]` is a list of two strings"*, one accepting it
 * and the other storing the literal characters. A browser sending real JSON loses nothing, because
 * `["a", "b"]` and `{k: v}` are valid in both languages; what it gains is that `40` means the number
 * on both surfaces and `tools.pinned: "exec"` cannot become a one-character tool list on either.
 *
 * `confirm` is the person's acknowledgement of the two edits whose only purpose is to stop a check
 * running — carried as a field rather than a query flag because it belongs to the edit it approves.
 */
const ConfigChange = z.object({
    path: refuse(z.string().min(1), {
        code: "config_path_unknown",
        hint: "GET /v1/agents/:id/config lists every field this surface may change, with what each one does.",
        description:
            "A dotted path, exactly as it appears in the manifest — `tools.pinned`, `model.main.id`.",
    }),
    value: refuse(z.string().optional(), {
        code: "config_value_unreadable",
        hint: 'Text, the way it is typed at a terminal: a bare word, a number, true or false, a list as ["a", "b"], or a map as {k: v}. Quote anything containing a colon or a "#". To take a field out, send { "remove": true } instead.',
        description:
            "The new value, as text. Read by the same parser the `config` command uses. Required unless `remove` is true.",
    }),
    remove: refuse(z.literal(true).optional(), {
        code: "config_remove_invalid",
        hint: 'Send { "path": "…", "remove": true } with no value to take a field out of the manifest, or a value to set it.',
        description:
            "Take the field out of the manifest instead of setting it, so it returns to its default. Checked like any edit: a required field is refused. A field that is not there is left as it is. Not sent together with `value`.",
    }),
    confirm: annotate(
        z.boolean().optional(),
        "Required only for a field whose own row carries a `confirm` sentence. Absent is not consent.",
    ),
})

/**
 * One change, or several under `changes` applied as one write and one reload (pilot.15:
 * applying a configuration a setting at a time reloaded the agent once per setting). Not both.
 */
export const ConfigBody = ConfigChange.partial({ path: true }).extend({
    changes: annotate(
        z.array(ConfigChange).min(1).optional(),
        "Several changes, each `{path, value}` or `{path, remove: true}`, applied in order and checked against the file as the earlier ones left it. One write and one reload; any refusal writes nothing. Sent instead of a top-level `path`.",
    ),
})

/**
 * `PATCH /v1/agents/:id/channels/:channelId` — connect, disconnect, or set the credential.
 *
 * Both fields optional and at least one required, which the route checks rather than the schema:
 * "send something" is a sentence, and Zod's version of it is a union whose error names neither
 * field. The credential is **write-only** — nothing reads one back, so there is no `GET` that could.
 */
export const ChannelPatchBody = z.object({
    enabled: annotate(
        z.boolean().optional(),
        "Switch the channel on or off. It takes effect at the agent's next start, because a channel is constructed at boot.",
    ),
    credential: refuse(z.string().min(1).optional(), {
        code: "channel_credential_unreadable",
        hint: "The value goes into the .env beside the manifest at 0600, under the variable that channel's own entry names. Send a non-empty string; an empty one fails the load exactly as a missing variable does.",
        description:
            "The channel's credential — a Telegram bot token. Never returned by any route; only whether it is set.",
    }),
})

/**
 * `POST /v1/agents` — two bodies, one route: the wizard's `answers`, or a `template` with its `vars`.
 *
 * One object with every field optional rather than a union, because `parseBody` reads a refusal off
 * the failing field's own metadata and a union's issues point at the union, which has none. The
 * route decides which of the two was sent. See the module comment for why the answers are not
 * enumerated here, and `GET /v1/templates` for the variables, which are the template's to declare.
 */
export const ProvisionBody = z.object({
    answers: refuse(
        z
            .record(
                z.string(),
                // The **value's** own refusal, so a wrong-typed answer reports "invalid" rather than
                // the record's "required". `metaAt` descends into a record's value type for this.
                refuse(z.string(), {
                    code: "provision_answer_invalid",
                    hint: "Answers arrive as strings from the terminal and from here, and are validated per step. Send the value as a string — including a boolean-looking choice, whose values are named in GET /v1/provision.",
                    description: "One answer. Always text, whatever the step's type looks like.",
                }),
            )
            .optional(),
        {
            code: "provision_answers_required",
            hint: 'Send { "answers": { "name": "milo", … } }. Every step you leave out takes its default, as `init --yes` does with flags, except `system`, which is `none` here (send `system: full` for what `init` writes); GET /v1/provision lists the steps it asks.',
            description:
                "A subset of the wizard's steps, as strings. `GET /v1/provision` lists every step with its prompt, default and choices. Send this or `template`, not both.",
        },
    ),
    template: refuse(z.string().min(1).optional(), {
        code: "provision_template_invalid",
        hint: "Send the template's name as a string. GET /v1/templates lists what this server has.",
        description:
            "Create the agent from a template in this server's sandbox instead of from answers. Needs `name`; takes `vars`.",
    }),
    name: refuse(z.string().optional(), {
        code: "provision_name_required",
        hint: 'Send { "template": "…", "name": "Acme store" }. The id every route keys on is derived from it.',
        description:
            "The new agent's name, with `template`. Its slug becomes the id; the template sees both as {{agent.name}} and {{agent.id}}.",
    }),
    vars: refuse(
        z
            .record(
                z.string(),
                refuse(z.string(), {
                    code: "template_value_invalid",
                    hint: "Template values are one line of text, sent as strings.",
                    description: "One variable's value.",
                }),
            )
            .optional(),
        {
            code: "template_value_invalid",
            hint: 'Send { "vars": { "store": "Acme" } }, every value a string. GET /v1/templates lists each template\'s variables.',
            description:
                "Values for the template's declared variables. A secret variable's value goes to the agent's .env and is never returned.",
        },
    ),
})

/** `POST /v1/webhooks`. Which types exist is `EVENT_TYPES`'s answer, checked by the route. */
const participantId = (field: string) =>
    refuse(z.string().trim().min(1), {
        code: "participant_id_invalid",
        hint: 'A participant id as your system knows the person, e.g. "user:018f…". Agents are "agent:<agentId>".',
        description: `The participant id${field === "" ? "" : ` (${field})`}.`,
    })

export const ParticipantBody = z.object({
    id: participantId(""),
    name: annotate(z.string().min(1).optional(), "A display name, shown to agents beside the id."),
    role: refuse(z.enum(["admin", "member"]).optional(), {
        code: "participant_role_invalid",
        hint: 'Either "admin" (may assign agents to members) or "member". Omitted is "member".',
        description: 'What the participant may do: "admin" also assigns agents.',
    }),
    title: annotate(
        z.string().trim().min(1).max(120).optional(),
        "A job title, as the team knows the person. Told to an agent answering another member's agent about whom it represents and who is asking. Not a permission.",
    ),
    timezone: annotate(
        z.string().trim().min(1).optional(),
        'An IANA timezone, such as "Europe/London". Told to an agent answering another member\'s agent, so "tomorrow at nine" means the right hour. Refused when the runtime does not know it.',
    ),
    channelIds: refuse(z.array(z.string().min(1)).optional(), {
        code: "participant_channel_ids_invalid",
        hint: 'A list of the person\'s own channel senders as `<channel type>:<id or handle>`, e.g. ["telegram:@ada", "whatsapp:+44 7700 900123"].',
        description:
            "The person's own channel senders, matched like allowFrom. Under sessions.scope peer, their turns from these channels and from the API share one conversation. Absent, a channel turn from them keeps its own.",
    }),
})

export const ConversationBody = z.object({
    kind: refuse(z.enum(["room", "dm"]), {
        code: "conversation_kind_invalid",
        hint: '"dm" is one human and one agent and is always answered; "room" is anyone, and an agent answers only when mentioned.',
        description: "A room or a direct conversation.",
    }),
    members: refuse(z.array(z.string().trim().min(1)).min(1), {
        code: "conversation_members_required",
        hint: 'Participant ids: registered humans, and agents as "agent:<agentId>".',
        description: "Who is in it.",
    }),
    title: annotate(
        z.string().min(1).optional(),
        "A name for a room, for the embedder's own listing.",
    ),
})

export const MembersBody = z.object({
    add: refuse(z.array(z.string().trim().min(1)).optional(), {
        code: "conversation_members_required",
        hint: "Participant ids to add.",
        description: "Participant ids to add.",
    }),
    remove: refuse(z.array(z.string().trim().min(1)).optional(), {
        code: "conversation_members_required",
        hint: "Participant ids to remove.",
        description: "Participant ids to remove.",
    }),
})

export const ConversationMessageBody = z.object({
    text: refuse(z.string().trim().min(1), {
        code: "message_text_required",
        hint: 'Send { "text": "…" }.',
        description: "What was said.",
    }),
    mentions: refuse(z.array(z.string().trim().min(1)).optional(), {
        code: "conversation_mention_unknown",
        hint: 'Member participant ids this message addresses, e.g. ["agent:crew"]. In a room only a mentioned agent answers.',
        description: "Members this addresses. In a room, the agents that answer.",
    }),
    authorId: refuse(z.string().trim().min(1).optional(), {
        code: "conversation_author_required",
        hint: "Who said it. A key bound to a participant fills this in and may name no one else; an unbound key must name the author.",
        description: "The human member who said it. Filled in from a participant-bound key.",
    }),
})

/** `POST /v1/agents/:id/sessions/resolve`: the key a message would name, and who it is from. */
export const ResolveBody = z.object({
    sessionKey: refuse(z.string().min(1), {
        code: "session_key_required",
        hint: 'Send { "sessionKey": "local:abc123" }: the key a message would name.',
        description: "The key a message would carry as its sessionKey.",
    }),
    from: SenderSchema.optional(),
})

/** `POST /v1/agents/:id/sessions/rotate`. Empty is the caller themselves (or the operator). */
export const RotateBody = z.object({
    from: SenderSchema.optional(),
})

export const AssigneeBody = z.object({
    participantId: participantId("assignee"),
    channelIds: refuse(z.array(z.string().min(1)).optional(), {
        code: "assignee_channel_ids_invalid",
        hint: 'A list of the owner\'s own channel senders as `<channel type>:<id or handle>`, e.g. ["telegram:@moeen", "whatsapp:+880 1711-223344", "slack:U0123ABC"].',
        description:
            "The owner's own channel senders (pilot.15), matched like allowFrom: case folded, `@` optional, a phone number by its digits. A turn from one of these acts as the owner: it keeps the owner's personal tools (Composio, MCP servers marked personal) and, under sessions.scope owner, lands in the owner's conversation. Absent, no channel turn does.",
    }),
})

export const PresenceBody = z.object({
    presence: refuse(z.enum(["online", "offline"]), {
        code: "presence_invalid",
        hint: 'Send { "presence": "online" } or "offline". It is pushed by you, never inferred; until it is, a person reads as online and no agent stands in for them.',
        description:
            "Whether the person is there. Decides whether their agent stands in for them in a DM.",
    }),
})

export const NoteBody = z.object({
    scope: refuse(z.string().trim().min(1), {
        code: "memory_scope_invalid",
        hint: 'A shared scope: "space", "owner:<participantId>" or "project:<projectId>".',
        description:
            "Where the note goes. `owner:<id>` is written only by that person; `space` by an admin or the designated space writer; a project by an admin.",
    }),
    text: refuse(z.string().trim().min(1), {
        code: "memory_note_empty",
        hint: 'Send { "scope": "space", "text": "…" } — one or two sentences worth remembering.',
        description: "The note. Recalled into an agent's prompt when a turn is about it.",
    }),
})

export const ProjectBody = z.object({
    name: annotate(z.string().min(1).optional(), "A display name for the embedder's own listing."),
    agents: refuse(z.array(z.string().trim().min(1)).optional(), {
        code: "project_agents_invalid",
        hint: 'Agent ids, bare ("crew", not "agent:crew"). Given, it replaces the membership; omitted, it is left alone.',
        description: "The agents that share this project's memory. Replaces the list when given.",
    }),
})

export const SpaceWriterBody = z.object({
    writer: refuse(z.string().trim().min(1), {
        code: "space_writer_invalid",
        hint: 'A registered participant id, or "agent:<agentId>" for an agent whose memory_write should go to the space.',
        description:
            "The one non-admin who may write the space. An agent named here saves every memory_write to the space, so name one that holds nobody's private context.",
    }),
})

export const ImportBody = z.object({
    bundle: refuse(z.record(z.string(), z.unknown()), {
        code: "bundle_files_invalid",
        hint: 'Send { "bundle": <the body GET /v1/agents/:id/export returned> }.',
        description:
            "A bundle from GET /v1/agents/:id/export: MEMORY.md, memory/<name>.md and knowledge/<name>.md, nothing else.",
    }),
    mode: refuse(z.enum(["skip", "overwrite"]).optional(), {
        code: "bundle_mode_invalid",
        hint: 'Either "skip" (keep a knowledge file that exists, the default) or "overwrite". Memory is always merged note by note.',
        description:
            "What to do with a knowledge file the agent already has. Memory is merged either way.",
    }),
})

export const DecisionBody = z.object({
    approve: refuse(z.boolean(), {
        code: "action_decision_required",
        hint: 'Send { "approve": true } to run the queued call as it was asked, or false to decline it.',
        description: "Run the queued call (true) or decline it (false).",
    }),
})

export const WebhookBody = z.object({
    url: refuse(z.string().min(1), {
        code: "webhook_url_invalid",
        hint: `Send an absolute https:// URL. A receiver on a private network needs the operator to allow it in ${BRAND.envPrefix}WEBHOOK_ALLOW.`,
        description:
            "Where deliveries are POSTed. Checked against every address it resolves to, at subscribe and at every send.",
    }),
    types: refuse(z.array(z.string()).min(1), {
        code: "webhook_types_required",
        hint: 'Send { "types": ["turn.end", "approval.requested"] }. Any event type except model.chunk, or the channel.claim hook; the wire spec lists them.',
        description: "The event types to deliver. `model.chunk` is not deliverable.",
    }),
    agents: refuse(z.array(z.string()).min(1).optional(), {
        code: "webhook_scope_invalid",
        hint: "Send agent ids this credential can reach, or leave agents out to hear every agent it can reach.",
        description:
            "Narrow the subscription to these agents. It can never hear more than the creating credential reaches.",
    }),
})

/** `PUT /v1/agents/:id/secrets`. Which names are allowed is the manifest's answer, not this schema's. */
export const SecretsBody = z.object({
    values: refuse(
        z.record(
            z.string(),
            refuse(z.string(), {
                code: "secret_value_invalid",
                hint: "Send each value as a non-empty string.",
                description:
                    "One variable's value. Written to the agent's .env at 0600; never returned.",
            }),
        ),
        {
            code: "secrets_values_required",
            hint: 'Send { "values": { "MODEL_API_KEY": "…" } }. GET /v1/agents/:id/secrets lists the variables this agent reads.',
            description:
                "Variables to write into the agent's .env, keyed by name. Only names the agent's manifest reads are accepted.",
        },
    ),
})

// ─── responses ──────────────────────────────────────────────────────────────────────────

/**
 * What the routes answer, as schemas — for the document, and for the harness that checks it.
 *
 * **Loose objects, on purpose.** `v: 1` promises that fields are only ever *added*, so a schema
 * that refused an unknown key would turn every additive change into a failing client. What these
 * pin is what a client may rely on: the fields named here, with their types and optionality, read
 * off the handler and core's store types rather than guessed. `test/harness.ts` parses every JSON
 * response a test provokes against its route's declared schema, so a field renamed in a handler
 * and not here is a red suite rather than a reference that describes a server nobody runs.
 */

/** One `ErrorDetail` from core. */
const ErrorDetailFields = {
    code: annotate(z.string(), "Stable, machine-readable. Branch on this, never on `message`."),
    message: annotate(z.string(), "What went wrong, for a person. Wording may change."),
    hint: annotate(z.string(), "What to do about it. Always present."),
    field: annotate(
        z.string().optional(),
        "The request field at fault, as a dotted path, when one is.",
    ),
    detail: annotate(z.string().optional(), "Extra context, such as a provider's own words."),
}

/**
 * The one failure envelope: `fail()` in `respond.ts`, and `ErrorDetail` in core.
 *
 * `details` is one level deep rather than recursive, which is what the runtime produces (a manifest
 * that broke two rules) — and a recursive schema generates `$defs` references that resolve against
 * the schema's own root, which breaks once the schema sits inside an OpenAPI document.
 */
const ErrorDetailSchema = z.looseObject({
    ...ErrorDetailFields,
    details: z.array(z.looseObject(ErrorDetailFields)).optional(),
})
export const ErrorBody = z.looseObject({ error: ErrorDetailSchema }).meta({
    description:
        "Every failure has this shape. `hint` is never absent: it is the part that says what to do.",
})

export const Health = z.looseObject({
    status: z.literal("ok"),
    version: z.string(),
    uptimeMs: z.number(),
    agents: z.number().int(),
})

/** `200` carries `ready`; `503` carries `starting` or `draining`, in the same shape. */
export const Ready = z.looseObject({
    status: z.enum(["ready", "starting", "draining"]),
    agents: z.number().int(),
})

export const MessageAccepted = z.looseObject({
    turnId: annotate(
        z.string(),
        "The turn's id. Keep it: the stream, the stored row and stop all take it.",
    ),
    sessionKey: annotate(
        z.string(),
        "The conversation the turn ran in, after `sessions.scope` resolved the key sent.",
    ),
    /** Only on the `200` an `Idempotency-Key` replay answers. */
    replayed: z.literal(true).optional(),
})

export const TurnStopAccepted = z.looseObject({
    turnId: z.string(),
    stopping: annotate(
        z.literal(true),
        "The abort was signalled; the turn ends with status `stopped` at its next check.",
    ),
})

/** `TurnRecord` in core's store. */
export const TurnRecord = z.looseObject({
    turnId: z.string(),
    agentId: z.string(),
    sessionKey: z.string(),
    status: annotate(
        z.string(),
        "`running`, or how it ended: `final`, `max_steps`, `no_progress`, `truncated`, `stopped`, `timeout` or `error`.",
    ),
    source: annotate(z.string(), "Which surface started the turn, such as `api` or `ws`."),
    input: annotate(z.string(), "The message as sent, before any framing."),
    text: annotate(z.string(), "The reply. On a stopped turn, what was written before the stop."),
    reasoning: annotate(z.string(), "The model's reasoning text, when the endpoint returned any."),
    steps: annotate(z.number().int(), "Model calls the turn made."),
    promptTokens: annotate(
        z.number(),
        "The last model call's prompt tokens. Steps share a growing prefix, so the last call's prompt is what the turn cost.",
    ),
    outputTokens: annotate(z.number(), "Output tokens, summed across every model call."),
    cachedPromptTokens: annotate(
        z.number().optional(),
        "Of the last call's prompt tokens, those served from the endpoint's cache. Absent when the endpoint reported no figure, which is not the same as zero.",
    ),
    cacheSource: z.string().optional(),
    sender: annotate(
        z.string().optional(),
        "Who sent the input, when it was not the operator's own surface.",
    ),
    senderName: z.string().optional(),
    senderKind: z.enum(SENDER_KINDS).optional(),
    note: annotate(z.string().optional(), "The `runtimeNote` the message carried."),
    errorCode: annotate(
        z.string().optional(),
        "Set when the turn ended in an error: that error's `code`.",
    ),
    errorMessage: z.string().optional(),
    errorHint: annotate(z.string().optional(), "What to do about the error."),
    errorDetail: annotate(
        z.string().optional(),
        "The provider's own words, when the error carried them.",
    ),
    startedAt: z.string(),
    endedAt: annotate(z.string().optional(), "Absent while the turn runs."),
    durationMs: z.number().optional(),
})

export const TurnPage = z.looseObject({
    id: z.string(),
    turns: z.array(TurnRecord),
    nextBefore: z.number().int().optional(),
})

/** `SessionRecord` in core's store: what `GET …/sessions/:key` answers. */
export const SessionRecord = z.looseObject({
    agentId: z.string(),
    sessionKey: annotate(
        z.string(),
        "The conversation's key: `<channel>:<peer>` with an optional thread.",
    ),
    channel: annotate(z.string(), "The surface the conversation is on, from the key."),
    peerId: annotate(z.string(), "Who it is with, in that channel's addressing."),
    thread: z.string().optional(),
    phase: annotate(
        z.string().optional(),
        "The conversation's current phase, when the agent declares phases.",
    ),
    recall: annotate(
        z.literal(false).optional(),
        "Present and false when the conversation is kept out of history recall.",
    ),
    createdAt: z.string(),
    updatedAt: z.string(),
})

/** One row of `GET …/sessions`: the record, its counts, and whether it is the current head. */
export const SessionSummary = SessionRecord.extend({
    messages: z.number().int(),
    turns: z.number().int(),
    lastActivityAt: z.string(),
    compactedAt: z.string().optional(),
    head: z.boolean(),
})

export const SessionList = z.array(SessionSummary)

const StoredMessage = z.looseObject({
    id: z.number().int(),
    sessionKey: z.string(),
    turnId: z.string().optional(),
    role: z.string(),
    content: z.string(),
    toolCalls: z.array(z.looseObject({})).optional(),
    toolCallId: z.string().optional(),
    origin: z.string().optional(),
    tainted: z.boolean().optional(),
    createdAt: z.string(),
})

export const MessagePage = z.looseObject({
    messages: z.array(StoredMessage),
    nextBefore: z.number().int().optional(),
})

/** `CompactedSession` in core's agent. */
export const CompactResult = z.looseObject({
    sessionKey: z.string(),
    before: z.number(),
    after: z.number(),
    digest: z.enum(["model", "mechanical"]),
    keptTurns: z.number().int(),
})

export const ResolveResult = z.looseObject({
    requested: z.string(),
    sessionKey: z.string(),
})

export const RotateResult = z.looseObject({
    sessionKey: z.string(),
    previous: z.string(),
})

/** `OperatorKeyRecord` in core's store. Never a secret, except once in `KeyMinted`. */
const OperatorKey = z.looseObject({
    keyId: annotate(z.string(), "The key's id, for revoking it. Not the secret."),
    label: z.string(),
    createdAt: z.string(),
    lastUsedAt: annotate(z.string().optional(), "When the key last authenticated a request."),
    revokedAt: annotate(
        z.string().optional(),
        "Set once revoked; a revoked key answers 401 like a wrong one.",
    ),
    scope: z
        .looseObject({
            agents: z.array(z.string()).optional(),
            sessions: z.string().optional(),
            can: z.array(z.string()).optional(),
            participant: z.string().optional(),
        })
        .optional(),
    expiresAt: annotate(
        z.string().optional(),
        "When `scope.expiresIn` runs out. Absent means never.",
    ),
})

export const KeyRecord = OperatorKey

export const KeyMinted = OperatorKey.extend({
    secret: z.string().meta({ description: "The credential. In this response and no other." }),
})

export const KeyList = z.looseObject({
    keys: z.array(OperatorKey),
    scope: z.string().meta({ description: "What a key's scope does and does not mean." }),
})

export const ProvisionResult = z.looseObject({
    id: z.string(),
    dir: z.string(),
    files: z.array(z.string()),
    adopted: z.array(z.string()),
    /** Secret answers left empty whose variable the server's environment already sets. Step names, never a value. */
    secretsFromEnv: z.array(z.string()).optional(),
    /** What will work badly though nothing failed: `model_window_small`, a local model server's small context. */
    warnings: z.array(ErrorDetailSchema).optional(),
    /** Present when the agent was written and could not be started. */
    error: ErrorDetailSchema.optional(),
})

export const ScheduleRunAccepted = z.looseObject({
    scheduleId: z.string(),
    turnId: z.string(),
    sessionKey: z.string(),
    outOfBand: z.literal(true),
})

// ── the rest of the surface: one schema per success body ────────────────────────────────

const str = z.string()
const strs = z.array(z.string())
const int = z.number().int()
/** A reload as a route reports it: `none`, done now, or held behind a running turn. */
const ReloadState = z.enum(["none", "loaded", "pending"])

/** `ScheduleRecord` in core. Its `undefined` columns are absent on the wire. */
export const ScheduleRecord = z.looseObject({
    agentId: str,
    id: str,
    kind: z.enum(["cron", "every", "at"]),
    expr: str,
    timezone: str.optional(),
    task: str,
    deliverChannel: annotate(
        str.optional(),
        'With `deliverTo`, where the reply goes. Both absent means `deliver: "none"`.',
    ),
    deliverTo: str.optional(),
    sessionMode: annotate(str, "`isolated`, or `shared:<key>`."),
    role: str.optional(),
    toolsAllow: strs.optional(),
    timeoutMs: z.number().optional(),
    maxSteps: z.number().optional(),
    enabled: z.boolean(),
    origin: annotate(
        str,
        "`manifest` or `api`. Only an `api` row can be changed or deleted over the API.",
    ),
    anchorAt: annotate(str, "The un-jittered occurrence `nextRunAt` belongs to."),
    startAt: annotate(str.optional(), "every only: the series' first occurrence, as written."),
    jitter: annotate(str.optional(), "`none` when it fires on the occurrence itself."),
    nextRunAt: annotate(
        str.optional(),
        "When it fires next, jitter included. Absent: never again (a spent one-shot).",
    ),
    lastFiredAt: str.optional(),
    lastStatus: annotate(str.optional(), "How the last run ended: `ok`, `error` or `skipped`."),
    lastError: str.optional(),
    lastRunId: str.optional(),
    runs: annotate(int, "How many times it has fired."),
})
/**
 * `POST /schedules`: core's own `ScheduleSchema`, which `prepareScheduleWrite` parses, so the body
 * the document describes is the one the write accepts. Only descriptions are added here; the types,
 * the defaults and the strictness stay core's. The semantic checks (does `expr` parse, is
 * `deliver.channel` this agent's) stay in core, as the module comment says.
 */
export const ScheduleBody = ScheduleSchema.extend({
    id: ScheduleSchema.shape.id.meta({ description: "The schedule's id, unique on this agent." }),
    kind: ScheduleSchema.shape.kind.meta({
        description: "`cron` (an expression), `every` (a duration) or `at` (one instant).",
    }),
    expr: ScheduleSchema.shape.expr.meta({
        description:
            "cron: 5 or 6 fields (`0 9 * * 1-5`). every: a duration (`15m`, `2h`). at: an ISO 8601 instant, at most ten years ahead.",
    }),
    task: ScheduleSchema.shape.task.meta({
        description: "The message the agent receives when the schedule fires.",
    }),
    deliver: ScheduleSchema.shape.deliver.meta({
        description:
            'Where the reply goes: `{channel, to}` with a channel id this agent declares, or `"none"` to leave it on the event stream.',
    }),
    session: ScheduleSchema.shape.session.meta({
        description:
            "`isolated` (the default) gives each firing a fresh session. `shared:<key>` makes every firing continue the session `<key>`. Any other value behaves as `isolated`.",
    }),
    role: ScheduleSchema.shape.role.meta({
        description: "A model role declared under `model:` to run on instead of `main`.",
    }),
    tools: ScheduleSchema.shape.tools.meta({
        description:
            "`{allow: [...]}`: narrows the agent's catalogue for these runs, in the phase grammar (`slug`, `tag:read`, `*`).",
    }),
    timeoutMs: ScheduleSchema.shape.timeoutMs.meta({
        description: "A run's time limit. Capped by the agent's `limits.turnTimeoutMs`.",
    }),
    maxSteps: ScheduleSchema.shape.maxSteps.meta({
        description: "A run's step limit. Capped by the agent's `limits.maxSteps`.",
    }),
    enabled: ScheduleSchema.shape.enabled.meta({
        description: "A disabled schedule is kept and listed, and never fires.",
    }),
    timezone: ScheduleSchema.shape.timezone.meta({
        description:
            "IANA zone for a cron expression, and for counting an every series' whole days from `start`. Omitted: the server's `TZ`, then UTC.",
    }),
    start: ScheduleSchema.shape.start.meta({
        description:
            "every only: the first occurrence, an ISO 8601 instant with an offset. Whole-day intervals then keep its time of day in `timezone`.",
    }),
    jitter: ScheduleSchema.shape.jitter.meta({
        description: "`none` fires at the occurrence itself, with no offset.",
    }),
})

/** `PATCH /schedules/:sid`: any subset, merged over the stored row and revalidated whole. */
export const SchedulePatchBody = ScheduleBody.partial()

export const ScheduleList = z.looseObject({ schedules: z.array(ScheduleRecord) })
export const SchedulePreview = z.looseObject({
    kind: str,
    zone: str,
    next: strs,
    jitterMs: z.number(),
})
export const ScheduleRemoved = z.looseObject({ removed: str })

/** A channel as the agent resource reports it: the manifest's entry plus its live status. */
const AgentChannel = z.looseObject({
    id: str,
    type: str,
    enabled: z.boolean(),
    status: str.optional(),
    credentialEnv: str.optional(),
    credentialSet: z.boolean().optional(),
})

/** `summary()` in the handler: what every hosted agent row carries. */
const HostedAgent = z.looseObject({
    id: str,
    name: str,
    description: str.optional(),
    ask: z.boolean(),
    status: z.literal("loaded"),
    model: str,
    channels: z.array(AgentChannel),
    entryPhase: str.nullable(),
    phases: strs.optional(),
    sessionScope: str,
})

/** An agent switched off with `stop`: `stoppedRow()` in the handler. */
const StoppedAgent = z.looseObject({
    id: str,
    name: str,
    status: z.literal("disabled"),
    reason: str.optional(),
    disabledAt: str.optional(),
})

export const AgentList = z.array(
    z.union([HostedAgent.extend({ assignee: str.nullable() }), StoppedAgent]),
)

export const AgentResource = z.union([
    HostedAgent.extend({
        dialect: str,
        window: z.number(),
        capabilities: z.looseObject({}),
        tools: int,
        catalogueTokens: z.number(),
        skills: int,
        schedules: int,
    }),
    StoppedAgent,
    /** A manifest the host can find and is not running: `failed` carries why it would not load. */
    z.looseObject({
        id: str,
        status: z.enum(["not_running", "failed"]),
        error: ErrorDetailSchema.optional(),
    }),
])

const Backlog = z.looseObject({})
export const Activity = z.looseObject({
    idle: z.boolean(),
    turnsRunning: int,
    deliveries: z.looseObject({ outbox: Backlog, webhooks: Backlog }),
    nextWakeAt: str.optional(),
})

/** `AgentFootprint` in core: the rows `purgeAgent` deleted. */
export const AgentRemoved = z.looseObject({
    id: str,
    removed: z.literal(true),
    dir: str,
    sessions: int,
    messages: int,
    turns: int,
})

/** `POST …/stop` and `…/start`: the switch's row, and on a start what was adopted. */
export const AgentSwitched = z.looseObject({
    id: str,
    status: z.enum(["disabled", "loaded"]),
    disabledAt: str.optional(),
    reason: str.optional(),
    adopted: strs.optional(),
})

export const AgentReloaded = z.looseObject({
    id: str,
    status: z.enum(["loaded", "pending"]),
    adopted: strs,
    running: z.number().optional(),
    holdAfterMs: z.number().optional(),
})

/** `AgentBundle` in core. */
export const Bundle = z.looseObject({
    version: z.number(),
    agentId: str,
    exportedAt: str,
    files: z.array(z.looseObject({ path: str, content: str })),
})

/** `ImportReport` in core, with the agent's id. */
export const ImportResult = z.looseObject({
    id: str,
    added: strs,
    merged: z.array(z.looseObject({ path: str, notes: int })),
    skipped: strs,
    overwritten: strs,
    evicted: int,
    reload: ReloadState,
})

export const VarsRecord = z.looseObject({
    id: str,
    template: str,
    vars: z.record(str, str),
})
export const VarsApplied = z.looseObject({
    id: str,
    rendered: strs,
    skipped: z.array(z.looseObject({ file: str, reason: str })),
    reload: ReloadState,
})

export const WorkspaceList = z.looseObject({
    id: str,
    files: z.array(
        z.looseObject({ name: str, tier: str, field: str, exists: z.boolean(), bytes: int }),
    ),
})
export const WorkspaceFile = z.looseObject({
    id: str,
    file: str,
    tier: str.optional(),
    field: str.optional(),
    exists: z.boolean(),
    content: str,
})

/**
 * A write to the agent's files, and whether it is in force: `applied`, or `pending` naming why
 * not. Shared by the workspace, config and channel writers, which all answer this way.
 */
const AppliedFields = {
    applied: z.boolean(),
    pending: ErrorDetailSchema.optional(),
}

export const WorkspaceWritten = z.looseObject({
    id: str,
    file: str,
    written: z.literal(true),
    loads: z.boolean(),
    error: ErrorDetailSchema.optional(),
    ...AppliedFields,
})

/** `ToolsRefreshOutcome` in core, with the agent's id. */
export const ToolsRefreshed = z.looseObject({
    id: str,
    providers: z.array(
        z.looseObject({ provider: str, ok: z.boolean(), fetched: int, error: str.optional() }),
    ),
    added: strs,
    removed: strs,
    changed: strs,
    reload: ReloadState,
})

/** `ProvisionStepWire` in the handler. */
const ProvisionStep = z.looseObject({
    step: str,
    prompt: str,
    fallback: str,
    optional: z.boolean(),
    secret: z.boolean(),
    requires: z.looseObject({ step: str, value: str }).optional(),
    choices: z.array(z.looseObject({ value: str, label: str, hint: str.optional() })).optional(),
})
export const ProvisionSteps = z.looseObject({
    available: z.boolean(),
    local: z.boolean(),
    allowed: z.boolean(),
    steps: z.array(ProvisionStep),
})

/** `POST /v1/provision/steps`. */
export const ProvisionStepList = z.looseObject({ steps: z.array(ProvisionStep) })

/** `GET /v1/auth/chatgpt`. */
export const ChatGPTPlanStatus = z.looseObject({
    available: z.boolean(),
    accounts: z.array(
        z.looseObject({ account: str, active: z.boolean(), plan: z.boolean(), signedInAt: str }),
    ),
    manageUrl: str,
})

/** `POST /v1/auth/chatgpt/login`. */
export const ChatGPTPlanLogin = z.looseObject({ url: str })

/** `POST /v1/auth/chatgpt/logout`. */
export const ChatGPTPlanLogout = z.looseObject({ signedOut: z.boolean(), revoked: z.boolean() })

/** `TemplateWire` in the handler. */
export const TemplateList = z.looseObject({
    templates: z.array(
        z.looseObject({
            name: str,
            description: str.optional(),
            vars: z.array(
                z.looseObject({
                    name: str,
                    description: str.optional(),
                    required: z.boolean(),
                    default: str.optional(),
                    secret: z.boolean(),
                }),
            ),
            problem: ErrorDetailSchema.optional(),
        }),
    ),
})

export const SecretStatus = z.looseObject({
    id: str,
    secrets: z.array(z.looseObject({ name: str, set: z.boolean(), usedBy: strs })),
})
export const SecretsWritten = z.looseObject({
    written: strs,
    shadowed: strs,
    applied: z.enum(["none", "pending", "reloaded", "adopted"]),
    adopted: strs,
    stopped: z.boolean().optional(),
    error: ErrorDetailSchema.optional(),
})

export const DeliveryAccepted = z.looseObject({
    sessionKey: str,
    key: str,
    duplicate: annotate(
        z.boolean(),
        "True when this `key` was already queued: nothing new was sent.",
    ),
})

/** `PendingApproval` in `approvals.ts`. */
export const ApprovalList = z.looseObject({
    approvals: z.array(
        z.looseObject({
            approvalId: str,
            agentId: str,
            sessionKey: str,
            turnId: annotate(
                str,
                "The turn that is waiting: follow it to see the conversation live.",
            ),
            parentTurnId: annotate(
                str.optional(),
                "When a subagent is asking: the turn that ran it, whose stream carries this question.",
            ),
            parentSessionKey: annotate(
                str.optional(),
                "When a subagent is asking: the conversation that turn is in.",
            ),
            slug: str,
            callId: str,
            match: str.optional(),
            workdir: annotate(
                str.optional(),
                "The directory the call would run in, when it is not the tool's usual one.",
            ),
            mutating: z.boolean(),
            reason: str,
            requestedAt: str,
        }),
    ),
})
export const ApprovalDecided = z.looseObject({ approvalId: str, granted: z.boolean() })

/** One JSON-RPC 2.0 response from the MCP endpoint: a `result` or an `error`, never both. */
export const McpResponse = z.looseObject({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.number(), z.null()]),
    result: z.record(z.string(), z.unknown()).optional(),
    error: z
        .looseObject({ code: z.number(), message: str, data: z.unknown().optional() })
        .optional(),
})

/** `WebhookSubscription` in core, plus `failing`. Never the secret, except once on create. */
const Webhook = z.looseObject({
    subscriptionId: str,
    url: str,
    types: strs,
    scope: z.looseObject({ agents: strs.optional(), sessionPrefix: str.optional() }).optional(),
    createdAt: str,
    consecutiveFailures: int,
    lastError: str.optional(),
    lastSuccessAt: str.optional(),
    lastFailureAt: str.optional(),
    pending: int,
    failing: z.boolean(),
})
export const WebhookCreated = Webhook.extend({
    secret: str.meta({ description: "The signing secret. In this response and no other." }),
})
export const WebhookList = z.looseObject({ webhooks: z.array(Webhook) })

/** `{id, deleted}`: every DELETE that reports whether a row went. */
export const Deleted = z.looseObject({ id: str, deleted: z.boolean() })

/** `ParticipantRecord` in core. */
export const Participant = z.looseObject({
    id: str,
    kind: z.literal("human"),
    name: str.optional(),
    role: z.enum(["admin", "member"]),
    title: str.optional(),
    channelIds: strs.optional(),
    timezone: str.optional(),
    createdAt: str,
    presence: z.enum(["online", "offline"]).optional(),
    presenceAt: str.optional(),
})
export const ParticipantList = z.looseObject({ participants: z.array(Participant) })

/** `ConversationRecord` in core. */
export const Conversation = z.looseObject({
    id: str,
    kind: z.enum(["room", "dm"]),
    title: str.optional(),
    members: strs,
    createdAt: str,
})
export const ConversationList = z.looseObject({ conversations: z.array(Conversation) })

/** `ConversationMessageRecord` in core. */
export const ConversationMessage = z.looseObject({
    id: str,
    conversationId: str,
    authorId: str,
    origin: z.enum(["human", "agent"]),
    text: str,
    mentions: strs,
    hop: int,
    turnId: str.optional(),
    onBehalfOf: str.optional(),
    seq: int,
    createdAt: str,
})
export const ConversationLog = z.looseObject({
    conversationId: str,
    messages: z.array(ConversationMessage),
    nextAfter: int.optional(),
})

/** `DeferredActionRecord` in core. */
export const DeferredAction = z.looseObject({
    id: str,
    agentId: str,
    conversationId: str,
    ownerId: str,
    requestedBy: str,
    slug: str,
    args: z.record(str, z.unknown()),
    status: z.enum(["pending", "done", "failed", "denied"]),
    result: str.optional(),
    createdAt: str,
    decidedAt: str.optional(),
})
export const ActionList = z.looseObject({ actions: z.array(DeferredAction) })

/** `AssignmentRecord` in core. */
export const Assignment = z.looseObject({
    agentId: str,
    participantId: str,
    channelIds: strs.optional(),
    assignedBy: str.optional(),
    assignedAt: str,
})
export const AssigneeRead = z.looseObject({ id: str, assignment: Assignment.nullable() })
export const AssigneeCleared = z.looseObject({ id: str, unassigned: z.boolean() })

/** `MemoryNoteRecord` in core. */
export const MemoryNote = z.looseObject({
    id: str,
    scope: str,
    text: str,
    writtenBy: str,
    createdAt: str,
})
export const NoteList = z.looseObject({ notes: z.array(MemoryNote) })

/** `MemoryReadRecord` in core. */
export const MemoryReads = z.looseObject({
    reads: z.array(
        z.looseObject({
            scope: str,
            reader: str,
            turnId: str,
            sessionKey: str,
            requestedBy: str.optional(),
            onBehalfOf: str.optional(),
            sources: strs,
            at: str,
        }),
    ),
})

/** `ProjectRecord` in core. */
export const Project = z.looseObject({
    id: str,
    name: str.optional(),
    agents: strs,
    createdAt: str,
})
export const ProjectList = z.looseObject({ projects: z.array(Project) })
export const SpaceWriter = z.looseObject({ writer: str })

/** `UsageBucket` in core. */
export const Usage = z.looseObject({
    buckets: z.array(
        z.looseObject({
            agentId: str.optional(),
            model: str.optional(),
            day: str.optional(),
            sender: str.optional(),
            calls: int,
            promptTokens: z.number(),
            cachedPromptTokens: z.number(),
            cacheWriteTokens: z.number(),
            outputTokens: z.number(),
            images: z.number(),
            audioSeconds: z.number(),
            estimatedCalls: int,
        }),
    ),
    meteredSince: str.optional(),
})
export const AgentUsage = Usage.extend({ id: str })

export const SessionCleared = z.looseObject({ cleared: str, memoryFilesKept: z.literal(true) })
export const PhaseSet = z.looseObject({ sessionKey: str, phase: str.nullable() })
export const RecallSet = z.looseObject({ sessionKey: str, recall: z.boolean() })

export const ConfigListing = z.looseObject({
    running: z.boolean(),
    editable: z.boolean(),
    file: str.optional(),
    settings: z.array(
        z.looseObject({
            path: str,
            means: str,
            confirm: str.optional(),
            value: z.unknown().optional(),
        }),
    ),
})

/** One edit as `PATCH …/config` reports it. A single change is spread; several are `changes`. */
const ConfigEdit = z.looseObject({
    path: str,
    before: z.unknown().optional(),
    after: z.unknown().optional(),
    reflowed: z.boolean(),
    changed: z.boolean(),
})
export const ConfigApplied = z.looseObject({
    path: str.optional(),
    changes: z.array(ConfigEdit).optional(),
    reloaded: z.boolean(),
    ...AppliedFields,
})

export const ChannelPatched = z.looseObject({ channelId: str, notes: strs, ...AppliedFields })
export const ChannelUnpaired = z.looseObject({ channelId: str, note: str, restarted: z.boolean() })

export const ToolList = z.array(
    z.looseObject({
        slug: str,
        summary: str,
        mutating: z.boolean(),
        trust: str,
        trustReason: str.optional(),
        provider: str,
        tags: strs,
        phases: strs.optional(),
    }),
)

export const SkillList = z.looseObject({
    configured: z.boolean(),
    maxActive: z.number().optional(),
    threshold: z.number().optional(),
    cached: z.boolean().optional(),
    skills: z.array(
        z.looseObject({
            name: str,
            description: str,
            tokens: z.number(),
            whenNotToUse: str.optional(),
            scripts: strs,
            trusted: z.boolean(),
        }),
    ),
})

/** `Agent.previewContext` in core. */
export const ContextPreview = z.looseObject({
    slots: z.array(
        z.looseObject({ slot: int, label: str, tokens: z.number(), pinned: z.boolean() }),
    ),
    history: z.array(z.looseObject({ label: str, tokens: z.number(), messages: int })),
    total: z.number(),
    window: z.number(),
    wireTokens: z.number(),
    reserveOutput: z.number(),
    calibration: z.looseObject({}),
    compactions: int,
})

/** The document itself, by its top-level shape. */
export const OpenApiDocument = z.looseObject({
    openapi: str,
    info: z.looseObject({ title: str, version: str }),
    paths: z.record(str, z.looseObject({})),
})

// ─── the one validator ──────────────────────────────────────────────────────────────────

/**
 * Parse a body against its schema, or build the refusal the route used to build by hand.
 *
 * The `code`, `hint` and `field` all come from the failing field's own metadata, so a route no
 * longer decides what a malformed body says — which is what stops nine routes drifting into nine
 * dialects of the same refusal. A field with no metadata falls back to a generic code, and that
 * fallback is deliberately ugly to read in a test: a schema shipped without a refusal is a missing
 * decision rather than a default.
 */
export function parseBody<TSchema extends z.ZodObject>(
    schema: TSchema,
    value: unknown,
):
    | { readonly ok: true; readonly value: z.output<TSchema> }
    | { readonly ok: false; readonly error: ErrorDetail } {
    // `?? {}` so a missing body is reported per *field* — "the body has no text" rather than "the
    // body is not an object", which is the sentence somebody sending `{}` needs.
    const result = schema.safeParse(value ?? {})
    if (result.success) return { ok: true, value: result.data }

    const issue = result.error.issues[0]
    const path = (issue?.path ?? []).filter((part) => typeof part === "string") as string[]
    const meta = metaAt(schema, path)

    /**
     * The fallback, written as a literal object so the spec guard can *see* it.
     *
     * That guard scans `packages/server/src` for `code: "…"` and demands every hit appear in the
     * wire spec's table — so `meta?.code ?? "request_body_invalid"` emitted a code the guard was
     * blind to. A documented-codes check that cannot see a code is the `includeHistory` shape:
     * correct when written, quietly incomplete ever after.
     */
    const generic: ErrorDetail = {
        code: "request_body_invalid",
        message:
            path.length === 0
                ? (issue?.message ?? "The request body is invalid.")
                : `${path.join(".")}: ${issue?.message}`,
        hint: "The field above is the one to fix. GET /v1/openapi.json describes every body this server accepts, including the error code each field produces.",
    }

    return {
        ok: false,
        error: {
            ...generic,
            ...(meta?.code === undefined ? {} : { code: meta.code }),
            ...(meta?.hint === undefined ? {} : { hint: meta.hint }),
            ...(path.length === 0 ? {} : { field: path.join(".") }),
        },
    }
}

/**
 * The refusal declared nearest the failing field, walking **down** the path.
 *
 * Reading `shape[path[0]]` alone was wrong and the test for `from.kind` caught it: the metadata is
 * on `kind`, and the first segment is `from`, whose own meta is a description of the object — so
 * the hint fell back to the generic one and the sentence about the trust boundary was lost. The
 * walk keeps the **last** refusal it saw, so a nested field with none still inherits its parent's
 * rather than dropping to the generic: an imprecise hint that is about the right thing beats a
 * correct one that is about nothing.
 *
 * Optionals are unwrapped because a field is usually declared `.optional()` and the metadata sits
 * on the inner type. Anything this cannot descend into — a union, a record — stops the walk and
 * keeps whatever it had, which is the honest answer rather than a guess about which branch failed.
 */
function metaAt(schema: z.ZodType, path: readonly string[]): Partial<Refusal> | undefined {
    let current: z.ZodType | undefined = schema
    let best = readRefusal(schema)

    for (const key of path) {
        current = descend(current, key)
        if (current === undefined) break
        // The wrapper first: `z.string().optional().meta({...})` puts the refusal on the optional,
        // and reading only the unwrapped string lost every such code — all four `scope.*` fields of
        // `POST /v1/keys` answered `request_body_invalid` while the OpenAPI document named theirs.
        best = readRefusal(current) ?? readRefusal(unwrap(current)) ?? best
    }
    return best
}

/** A field's own `code`/`hint`, if it declared any. */
function readRefusal(schema: z.ZodType | undefined): Partial<Refusal> | undefined {
    const meta = schema?.meta() as Partial<Refusal> | undefined
    if (meta?.code === undefined && meta?.hint === undefined) return undefined
    return meta
}

/**
 * One step into an object's shape — or into a record's value type.
 *
 * The record case is not incidental. `ProvisionBody`'s `answers` is a `Record<string, string>`, so
 * a non-string value fails at `answers.<step>` — and without descending, the walk stopped at
 * `answers` and reported **`provision_answers_required`** for a value that was present and merely
 * the wrong type. "Required" for a wrong-typed value is the same lie as a `sessionKey` error
 * claiming the text is missing.
 */
function descend(schema: z.ZodType | undefined, key: string): z.ZodType | undefined {
    const inner = unwrap(schema)
    const shape = (inner as unknown as { shape?: Record<string, z.ZodType> } | undefined)?.shape
    if (shape?.[key] !== undefined) return shape[key]
    // A record has one value type for every key, so the key itself does not narrow anything.
    const valueType = (inner as unknown as { def?: { valueType?: z.ZodType } } | undefined)?.def
        ?.valueType
    return valueType
}

/** `.optional()` and friends wrap the type the metadata is on. */
function unwrap(schema: z.ZodType | undefined): z.ZodType | undefined {
    let current = schema
    for (let guard = 0; guard < 8 && current !== undefined; guard += 1) {
        const next = (current as unknown as { def?: { innerType?: z.ZodType } }).def?.innerType
        if (next === undefined) return current
        current = next
    }
    return current
}

/** `POST /v1/provision/steps`: the answers a form has so far. */
export const ProvisionStepsBody = z.object({
    answers: refuse(
        z
            .record(
                z.string(),
                refuse(z.string(), {
                    code: "provision_answer_invalid",
                    hint: "Answers are strings, as POST /v1/agents takes them.",
                    description: "One answer.",
                }),
            )
            .optional(),
        {
            code: "provision_answers_invalid",
            hint: 'Send { "answers": { "preset": "deepseek" } }: the choices made so far. Secrets are not needed to re-walk.',
            description:
                "The answers given so far. The walk takes each where it would take a default, so what follows them is served for them.",
        },
    ),
})

/** `POST /v1/provision/models` and `/verify`: a form's answers, and which of its two models. */
export const ProvisionRoleBody = z.object({
    answers: refuse(
        z.record(
            z.string(),
            refuse(z.string(), {
                code: "provision_answer_invalid",
                hint: "Answers are strings, as POST /v1/agents takes them.",
                description: "One answer.",
            }),
        ),
        {
            code: "provision_answers_required",
            hint: 'Send { "answers": { "preset": "deepseek", "apiKey": "…", "model": "deepseek-chat" } }, the same answers POST /v1/agents takes.',
            description:
                "The form's answers. The role is derived from them exactly as POST /v1/agents writes it; a key in them is used for this request and never stored.",
        },
    ),
    slot: refuse(z.enum(["main", "fallback"]).optional(), {
        code: "provision_slot_invalid",
        hint: "main or fallback. Absent is main.",
        description: "Which model: the main one or the fallback.",
    }),
})

/** `POST /v1/provision/verify`. */
export const ModelCheck = z.looseObject({
    ok: z.boolean(),
    toolCall: z.boolean(),
    elapsedMs: z.number(),
    error: z.looseObject({ message: str, hint: str.optional() }).optional(),
})

/** `POST /v1/providers/:id/models`: which endpoint and which key to list with. Every field optional. */
export const ModelListingRequest = z.object({
    baseUrl: refuse(z.string().url().optional(), {
        code: "provider_base_url_invalid",
        hint: "An http(s) URL ending at the version segment, e.g. https://openrouter.ai/api/v1. Omit it for the catalogue's own.",
        description: "The endpoint to list, when it differs from the catalogue's.",
    }),
    apiKey: refuse(z.string().min(1).optional(), {
        code: "provider_api_key_invalid",
        hint: "The key itself, to try before saving it. Omit it to use a saved credential or the variable the catalogue names.",
        description:
            "A key to list with, used for this one request and never stored. Send it only over loopback or TLS.",
    }),
    credential: refuse(z.string().min(1).optional(), {
        code: "provider_credential_invalid",
        hint: "A saved credential's name, as `auth list` prints it: openrouter, or openrouter@work.",
        description: "A key saved on this machine with `auth add`, by name.",
    }),
    region: refuse(z.string().min(1).optional(), {
        code: "provider_region_invalid",
        hint: "An AWS region such as eu-west-2. Bedrock only.",
        description: "Bedrock: the region to list.",
    }),
    profile: refuse(z.string().min(1).optional(), {
        code: "provider_profile_invalid",
        hint: "A named AWS profile. Bedrock only.",
        description: "Bedrock: a named AWS profile; absent, the default credential chain.",
    }),
})

/** `GET /v1/providers`. */
export const ProviderList = z.looseObject({
    providers: z.array(
        z.looseObject({
            id: str,
            name: str,
            group: str,
            transport: str,
            baseUrl: z.string(),
            keyEnv: str.optional(),
            keyless: z.boolean(),
            signIn: z.enum(["openai", "openrouter"]).optional(),
            doc: str.optional(),
        }),
    ),
})

/** `POST /v1/providers/:id/models`. */
export const ModelListing = z.union([
    z.looseObject({
        ok: z.literal(true),
        models: z.array(z.looseObject({ id: str })),
        hidden: z.number().int(),
    }),
    z.looseObject({ ok: z.literal(false), kind: str, reason: str, hint: str }),
])

/** `GET /v1/auth/openrouter`. */
export const OpenRouterStatus = z.looseObject({
    available: z.boolean(),
    saved: z.boolean(),
    keyEnding: str.optional(),
})

/** `POST /v1/auth/openrouter/logout`. */
export const OpenRouterLogout = z.looseObject({ signedOut: z.boolean() })
