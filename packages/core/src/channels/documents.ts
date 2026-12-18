/**
 * Files a channel message carried: a PDF, a spreadsheet, a notes file (decision 20.13, VelaCrew
 * PL-15). Each is saved into the agent's workspace under `inbox/<date>/` and its text is put in the
 * turn's input, so the agent both reads it now and can open it later.
 *
 * Core reads plain text itself. Anything else needs a parser core may not carry (hard rule 2), so
 * the host supplies a `DocumentReader` (`@dispach/media-documents` in the binary); without one the
 * file is still saved and the input says its text was not read.
 */

import { realpath } from "node:fs/promises"
import { extname, join, sep } from "node:path"
import { type AgentFiles, plainFiles } from "../files/agent-files.ts"

/** Telegram's own download limit for a bot, and so the cap for every channel. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024
export const MAX_FILES_PER_MESSAGE = 10
/** Where received files go, under the agent's workspace. */
export const INBOX_DIR = "inbox"

export interface DocumentInput {
    readonly bytes: Uint8Array
    /** The saved file's name, extension included. */
    readonly name: string
    readonly mimeType?: string
}

/** Reads a file's text for the turn. Supplied by the host; core never parses a binary format. */
export interface DocumentReader {
    /**
     * The file's text, or `undefined` when this reader does not handle its type. Throws when it does
     * handle the type and the file cannot be read.
     */
    read(file: DocumentInput, signal: AbortSignal): Promise<string | undefined>
}

const TEXT_EXTENSIONS = new Set([".txt", ".text", ".csv", ".tsv", ".md", ".markdown", ".json"])

/** A text file's contents, or `undefined` when the file is not one. */
export function plainText(file: DocumentInput): string | undefined {
    const textual =
        TEXT_EXTENSIONS.has(extname(file.name).toLowerCase()) ||
        file.mimeType?.startsWith("text/") === true ||
        file.mimeType === "application/json"
    return textual ? new TextDecoder().decode(file.bytes) : undefined
}

const EXTENSION_OF: Readonly<Record<string, string>> = {
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "application/json": ".json",
}

const MAX_NAME = 120

/**
 * A name safe to write: the last path segment of what the sender called it, without control or
 * reserved characters, at most 120 characters with its extension kept. A name that cleans to
 * nothing becomes `file` plus the extension its type implies.
 */
export function safeFileName(name: string | undefined, mimeType: string | undefined): string {
    const last = (name ?? "").split(/[\\/]/).pop() ?? ""
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
    const clean = last.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "").trim()
    if (clean === "" || /^\.+$/.test(clean)) {
        return `file${EXTENSION_OF[mimeType ?? ""] ?? ""}`
    }
    if (clean.length <= MAX_NAME) return clean
    const ext = extname(clean).slice(0, 16)
    return `${clean.slice(0, MAX_NAME - ext.length)}${ext}`
}

/**
 * Write `bytes` to `inbox/<date>/<name>` under the workspace and return that relative path. The date
 * is the message's own (UTC). A name already taken that day becomes `name (2).ext`, and so on; the
 * exclusive create means an existing file, or a link planted at that name, is never written through.
 */
export async function saveInbound(
    workspaceDir: string,
    receivedAt: string,
    name: string,
    bytes: Uint8Array,
    /** `Agent.files`. Absent is `node:fs`. */
    files: AgentFiles = plainFiles,
): Promise<string> {
    const day = /^\d{4}-\d{2}-\d{2}/.exec(receivedAt)?.[0] ?? new Date().toISOString().slice(0, 10)
    const dir = join(workspaceDir, INBOX_DIR, day)
    files.mkdirSync(dir)
    // A folder on the way that is a link out of the workspace would put the file somewhere else.
    const [root, real] = await Promise.all([realpath(workspaceDir), realpath(dir)])
    if (real !== root && !real.startsWith(`${root}${sep}`)) {
        throw new Error(`${INBOX_DIR}/${day} leads outside the workspace`)
    }
    const ext = extname(name)
    const stem = name.slice(0, name.length - ext.length)
    for (let n = 1; n <= 1000; n += 1) {
        const candidate = n === 1 ? name : `${stem} (${n})${ext}`
        try {
            await files.writeFile(join(dir, candidate), bytes, { flag: "wx" })
            return `${INBOX_DIR}/${day}/${candidate}`
        } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause
        }
    }
    throw new Error(`a thousand files named ${name} were already received on ${day}`)
}

/** `2.1 MB`, `20 MB` (never `20.0`), `340 KB`, `12 bytes`. */
export function sizeLabel(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
    return `${bytes} bytes`
}

/**
 * What the turn reads about one file: where it was saved, then its whole text between markers, or
 * why there is none. The markers let the model tell the file's words from the sender's.
 */
export function fileNote(
    file: { readonly name: string; readonly bytes: number; readonly saved: string },
    read: { readonly text: string } | { readonly unread: string },
): string {
    const head = `[File received: ${file.name}, ${sizeLabel(file.bytes)}, saved to ${file.saved}`
    if ("unread" in read) return `${head}. ${read.unread}]`
    return `${head}. Its text follows.]\n${read.text.trim()}\n[End of ${file.name}]`
}
