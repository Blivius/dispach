/**
 * `auth chatgpt login | logout | status` — Sign in with ChatGPT (decision 18.3).
 *
 * The browser does the sign-in; this command only listens for the redirect. OpenAI matches the
 * redirect exactly on `http://127.0.0.1:<port>/auth/callback`, so the listener binds the loopback
 * address and that path, and is started before the browser opens. The credentials land in
 * `~/<stateDir>/credentials/chatgpt.json` at 0600; nothing is printed that could be used to call.
 */

import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import {
    acknowledgePlan,
    BRAND,
    beginPlanSignIn,
    CHATGPT_AUTH,
    completePlanSignIn,
    readPlanFile,
    signOutPlan,
} from "@dispach/core"
import { UsageError } from "#lib/args"
import { openInBrowser, openMessage } from "#lib/browser"
import { planCredentialsPath } from "#lib/plan"

/** The port OpenAI's own example uses; any free one works when it is taken. */
const PREFERRED_PORT = 1455
const SIGN_IN_TIMEOUT_MS = 5 * 60_000

export interface AuthOptions {
    readonly provider: string
    readonly action: string
    readonly noOpen?: boolean
    readonly json?: boolean
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly write?: (text: string) => void
}

export async function authCommand(options: AuthOptions): Promise<number> {
    const write = options.write ?? ((text: string) => process.stdout.write(text))
    if (options.provider !== "chatgpt")
        throw new UsageError({
            code: "auth_provider_unknown",
            message: `Unknown sign-in provider "${options.provider}".`,
            hint: `Only \`${BRAND.slug} auth chatgpt\` exists: Claude and Gemini subscriptions may not be used by other apps, so those use an API key.`,
        })
    const path = planCredentialsPath(options.env)
    switch (options.action) {
        case "login":
            return login(path, options, write)
        case "logout":
            return logout(path, write)
        case "status":
            return status(path, options.json === true, write)
        default:
            throw new UsageError({
                code: "auth_action_unknown",
                message: `Unknown action "${options.action}".`,
                hint: `Use \`${BRAND.slug} auth chatgpt login\`, \`logout\` or \`status\`.`,
            })
    }
}

async function login(
    path: string,
    options: AuthOptions,
    write: (text: string) => void,
): Promise<number> {
    let finish: (query: URLSearchParams) => void = () => {}
    const callback = new Promise<URLSearchParams>((resolve) => {
        finish = resolve
    })
    const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1")
        if (url.pathname !== CHATGPT_AUTH.callbackPath) {
            response.writeHead(404).end()
            return
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(
            `<!doctype html><meta charset="utf-8"><title>${BRAND.name}</title><body style="font-family:system-ui;padding:3rem">` +
                `<h1>${url.searchParams.has("error") ? "Sign-in not completed" : "Signed in"}</h1>` +
                "<p>You can close this tab and return to the terminal.</p></body>",
        )
        finish(url.searchParams)
    })
    const port = await listen(server)
    const redirectUri = `http://127.0.0.1:${port}${CHATGPT_AUTH.callbackPath}`
    const pending = beginPlanSignIn(path, redirectUri)
    const opened = await openInBrowser(pending.url, {
        isTty: process.stdout.isTTY === true,
        ...(options.noOpen === undefined ? {} : { noOpen: options.noOpen }),
    })
    write(`Continue with ChatGPT in your browser.\n${openMessage(pending.url, opened)}\n`)
    try {
        const query = await Promise.race([
            callback,
            new Promise<never>((_, reject) =>
                setTimeout(
                    () =>
                        reject(
                            new UsageError({
                                code: "auth_sign_in_timeout",
                                message: "No sign-in arrived within five minutes.",
                                hint: `Run \`${BRAND.slug} auth chatgpt login\` again and finish the sign-in in the browser.`,
                            }),
                        ),
                    SIGN_IN_TIMEOUT_MS,
                ).unref(),
            ),
        ])
        const account = await completePlanSignIn(path, pending, query)
        write(`Signed in as ${account.email ?? account.sub}.\n`)
        if (!account.scopes.includes(CHATGPT_AUTH.planScope)) {
            write(
                "ChatGPT plan usage was not granted, so this sign-in pays for nothing. Run login again and allow it.\n",
            )
            return 1
        }
        if (account.acknowledged !== true) {
            // OpenAI's first-use notice, shown once per account.
            write(
                "\nYou're using your ChatGPT plan\n" +
                    "Eligible requests from your agents use your ChatGPT plan, only for turns you start on this machine.\n" +
                    `Manage it in ChatGPT settings: ${CHATGPT_AUTH.usageUrl}\n`,
            )
            acknowledgePlan(path, account.sub)
        }
        write(
            `\nUse it from an agent with:\n  model:\n    main:\n      id: <a model \`${BRAND.slug} auth chatgpt status\` lists>\n      api: openai-responses\n      options: { auth: chatgpt }\n`,
        )
        return 0
    } finally {
        server.close()
    }
}

function listen(server: ReturnType<typeof createServer>): Promise<number> {
    return new Promise((resolve, reject) => {
        const tryPort = (port: number) => {
            server.once("error", (error: NodeJS.ErrnoException) => {
                if (port !== 0 && error.code === "EADDRINUSE") tryPort(0)
                else reject(error)
            })
            server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
        }
        tryPort(PREFERRED_PORT)
    })
}

async function logout(path: string, write: (text: string) => void): Promise<number> {
    const file = readPlanFile(path)
    const sub = file?.active ?? Object.keys(file?.accounts ?? {})[0]
    if (sub === undefined) {
        write("No ChatGPT account is signed in.\n")
        return 0
    }
    const email = file?.accounts[sub]?.email ?? sub
    const revoked = await signOutPlan(path, sub)
    write(
        revoked === true
            ? `Signed out ${email}.\n`
            : `Signed out ${email} on this machine. OpenAI did not confirm revoking the sign-in; disconnect ${BRAND.name} in ChatGPT's settings to be sure.\n`,
    )
    return 0
}

async function status(path: string, json: boolean, write: (text: string) => void): Promise<number> {
    const file = readPlanFile(path)
    const accounts = Object.values(file?.accounts ?? {}).map((account) => ({
        account: account.email ?? account.sub,
        active: account.sub === file?.active,
        plan: account.scopes.includes(CHATGPT_AUTH.planScope),
        signedInAt: account.signedInAt,
    }))
    if (json) {
        write(`${JSON.stringify({ accounts }, null, 2)}\n`)
        return 0
    }
    if (accounts.length === 0) {
        write(`Not signed in. Run \`${BRAND.slug} auth chatgpt login\`.\n`)
        return 0
    }
    for (const entry of accounts)
        write(
            `${entry.active ? "*" : " "} ${entry.account}  ${entry.plan ? "using ChatGPT plan" : "plan usage not granted"}  since ${entry.signedInAt.slice(0, 10)}\n`,
        )
    write(`Manage usage: ${CHATGPT_AUTH.usageUrl}\n`)
    return 0
}
