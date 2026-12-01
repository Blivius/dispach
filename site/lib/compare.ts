import { evidence } from "@/lib/evidence"
import { brand } from "@/lib/shared"

/**
 * The comparison pages (`/compare/<id>`). The benchmark half of each page is derived from
 * `evals/harness/summary.json`; this file holds the prose, and every statement about the rival is
 * from its own repository or docs, linked in `sources` and dated by `checked`. Re-check them when the
 * benchmark moves to a new rival version: a stale fact about somebody else's project is worse than
 * none. The page states where the rival is the better choice, because that is what makes it useful.
 */
export interface Comparison {
    /** The rival's key in the benchmark (`evals/harness/summary.json`). */
    readonly id: "openclaw" | "hermes"
    readonly name: string
    readonly summary: string
    readonly rows: readonly { aspect: string; us: string; them: string }[]
    readonly chooseThem: readonly string[]
    readonly chooseUs: readonly string[]
    readonly sources: readonly { label: string; url: string }[]
    readonly checked: string
}

const us = {
    license: "Apache-2.0 (the control plane is FSL-1.1)",
    stack: `TypeScript on Node ${evidence.node}+`,
    install: "npm, Homebrew, a standalone build with its own Node, Docker",
    api: `An HTTP API is the product surface: ${evidence.endpoints} endpoints in OpenAPI 3.1, scoped API keys, detached turns you can reattach to`,
    channels: "Telegram, WhatsApp, Slack, Microsoft Teams, A2A",
    surfaces: "CLI and terminal UI, a web console, the HTTP API and a typed TypeScript client",
    models: "Any OpenAI-compatible endpoint, Anthropic Messages, OpenAI Responses, Amazon Bedrock; per-role fallbacks",
    memory: "MEMORY.md carried every turn, plus full-text recall over notes and past conversations",
    tools: "Pinned tools, skills, plugins, remote MCP servers, Composio",
    automation: "Schedules, sub-agents, fan-out and hand-offs",
}

export const COMPARISONS: Readonly<Record<string, Comparison>> = {
    openclaw: {
        id: "openclaw",
        name: "OpenClaw",
        summary: `OpenClaw is a personal AI assistant that lives in your chats, on your own devices, with a very large channel and plugin ecosystem. ${brand.name} is a self-hosted agent runtime your product calls over HTTP. They overlap on tools, memory, schedules and channels, and differ in who the agent is for.`,
        rows: [
            {
                aspect: "What it is",
                us: "An agent runtime a product embeds and calls over HTTP",
                them: 'A personal assistant: "your assistant, on your devices, in your chats"',
            },
            { aspect: "License", us: us.license, them: "MIT, governed by the OpenClaw Foundation" },
            { aspect: "Stack", us: us.stack, them: "TypeScript on Node" },
            { aspect: "Install", us: us.install, them: "Installer script, npm, Docker, Nix" },
            {
                aspect: "Programmatic API",
                us: us.api,
                them: "OpenAI-compatible chat and responses endpoints on the gateway, off by default; its token is an operator credential",
            },
            {
                aspect: "Several users",
                us: "One process hosts many agents; a control plane gives each user their own runtime",
                them: "A shared gateway is one trust domain; its docs say to run one gateway per tenant",
            },
            {
                aspect: "Channels",
                us: us.channels,
                them: "29, including Discord, iMessage, Signal, WhatsApp, Telegram, Slack and WeChat",
            },
            {
                aspect: "Surfaces",
                us: us.surfaces,
                them: "Web Control UI, CLI and TUI, native apps for macOS, iOS, Android, Windows and Linux",
            },
            {
                aspect: "Models",
                us: us.models,
                them: "Provider plugins for hosted and local models, including ChatGPT sign-in",
            },
            {
                aspect: "Memory",
                us: us.memory,
                them: "MEMORY.md and USER.md, memory search and active memory",
            },
            {
                aspect: "Tools and plugins",
                us: us.tools,
                them: "Skills, plugins and the ClawHub registry; MCP as client and server",
            },
            {
                aspect: "Automation",
                us: us.automation,
                them: "Cron jobs with delivery, nested sub-agents, multi-agent setups",
            },
            {
                aspect: "Safety controls",
                us: "A command policy with a floor no setting lowers, and a write gate on untrusted content; containment is the deployment's job",
                them: "DM pairing, exec approvals and allowlists; sandboxing off by default, with Docker, Podman and SSH backends",
            },
        ],
        chooseThem: [
            "You want an assistant for yourself or your team, in the apps you already use, rather than a backend for a product.",
            "You need a channel or surface it has and this does not: Discord, iMessage, Signal, native mobile and desktop apps.",
            "You want a large ecosystem of community skills and plugins, and a big community to ask.",
            "You want sandboxing built into the harness rather than provided by your deployment.",
        ],
        chooseUs: [
            "Your product calls the agent: users are yours, and the agent is a service behind your API.",
            "Each customer or user needs their own isolated agent, managed through one API.",
            "Turns must survive a dropped connection and be reattached to, with keys scoped per caller.",
            "You want reliability and cost per task measured in public, on open-weight models as well as frontier ones.",
        ],
        sources: [
            {
                label: "OpenClaw repository and README",
                url: "https://github.com/openclaw/openclaw",
            },
            {
                label: "OpenClaw docs: OpenAI-compatible HTTP API",
                url: "https://docs.openclaw.ai/gateway/openai-http-api",
            },
            {
                label: "OpenClaw docs: multiplayer gateways",
                url: "https://docs.openclaw.ai/start/multiplayer",
            },
            { label: "OpenClaw docs: channels", url: "https://docs.openclaw.ai/channels" },
            {
                label: "OpenClaw docs: sandboxing",
                url: "https://docs.openclaw.ai/gateway/sandboxing",
            },
        ],
        checked: "2026-11-30",
    },
    hermes: {
        id: "hermes",
        name: "Hermes Agent",
        summary: `Hermes Agent, from Nous Research, is a self-improving personal agent: it writes its own skills, remembers you across sessions and reaches you on many platforms. ${brand.name} is a self-hosted agent runtime your product calls over HTTP. Both run tools, memory, schedules and sub-agents; they are built for different owners.`,
        rows: [
            {
                aspect: "What it is",
                us: "An agent runtime a product embeds and calls over HTTP",
                them: 'A personal agent: "the agent that grows with you"',
            },
            { aspect: "License", us: us.license, them: "MIT" },
            { aspect: "Stack", us: us.stack, them: "Python 3.11+" },
            {
                aspect: "Install",
                us: us.install,
                them: "Installer script, Docker, a Windows package, Termux",
            },
            {
                aspect: "Programmatic API",
                us: us.api,
                them: "An opt-in OpenAI-compatible API server, aimed at chat frontends such as Open WebUI",
            },
            {
                aspect: "Several users",
                us: "One process hosts many agents; a control plane gives each user their own runtime",
                them: "Profiles: separate agents with their own config, memory and keys, multiplexed by one gateway",
            },
            {
                aspect: "Channels",
                us: us.channels,
                them: "Over 20, including Telegram, Discord, Slack, WhatsApp, Signal, email and SMS",
            },
            {
                aspect: "Surfaces",
                us: us.surfaces,
                them: "CLI and TUI, a desktop app, the messaging gateway",
            },
            {
                aspect: "Models",
                us: us.models,
                them: "Nous Portal, OpenRouter, OpenAI, Anthropic, Bedrock, local servers; fallback routing",
            },
            {
                aspect: "Memory",
                us: us.memory,
                them: "Bounded MEMORY.md and USER.md, full-text session search, pluggable memory providers",
            },
            {
                aspect: "Tools and plugins",
                us: us.tools,
                them: "40+ tools, a plugin catalog, skills it writes and improves itself; MCP client",
            },
            {
                aspect: "Automation",
                us: us.automation,
                them: "Built-in cron with delivery, up to 10 concurrent sub-agents by default",
            },
            {
                aspect: "Safety controls",
                us: "A command policy with a floor no setting lowers, and a write gate on untrusted content; containment is the deployment's job",
                them: "Allowlists and pairing, dangerous-command approval, container isolation and prompt-injection scanning",
            },
        ],
        chooseThem: [
            "You want a personal agent that learns: it writes skills from experience and refines them.",
            "You want a desktop app, native Windows support, or remote execution on Modal or Daytona.",
            "You would rather pay for a hosted option (Hermes Cloud) than run it yourself.",
            "You work in Python, or you want its trajectory and training tooling for research.",
        ],
        chooseUs: [
            "Your product calls the agent: users are yours, and the agent is a service behind your API.",
            "Each customer or user needs their own isolated agent, managed through one API.",
            "Turns must survive a dropped connection and be reattached to, with keys scoped per caller.",
            "You want reliability and cost per task measured in public, on open-weight models as well as frontier ones.",
        ],
        sources: [
            {
                label: "Hermes Agent repository and README",
                url: "https://github.com/NousResearch/hermes-agent",
            },
            {
                label: "Hermes docs: API server",
                url: "https://hermes-agent.nousresearch.com/docs/user-guide/features/api-server",
            },
            {
                label: "Hermes docs: profiles",
                url: "https://hermes-agent.nousresearch.com/docs/user-guide/profiles",
            },
            {
                label: "Hermes docs: messaging",
                url: "https://hermes-agent.nousresearch.com/docs/user-guide/messaging",
            },
            {
                label: "Hermes docs: security",
                url: "https://hermes-agent.nousresearch.com/docs/user-guide/security",
            },
        ],
        checked: "2026-11-30",
    },
}
