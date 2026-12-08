/**
 * `@dispach/media-documents`: the text of a PDF, Word, Excel or PowerPoint file sent on a channel,
 * for the turn that answers it (decision 20.13, VelaCrew PL-15).
 *
 * The binary passes `documentReader()` as `RuntimeOptions.documentReader`; core saves every received
 * file into the workspace and asks this for its text. Plain text, CSV, Markdown and JSON core reads
 * itself. Any other type answers `undefined`, and the turn is told only the file was saved.
 *
 * **PDF through unpdf** (pdf.js, no dependencies of its own), **loaded on the first PDF, never at
 * boot**. **Office files through Node's own zlib** and a small zip reader, so they cost no second
 * dependency. A scanned PDF has no text layer and reads as empty, which core reports as such.
 */

import type { DocumentInput, DocumentReader } from "@dispach/core"
import { docxText, pptxText, xlsxText } from "./office.ts"

export const VERSION = "0.1.0"

type Kind = "pdf" | "docx" | "xlsx" | "pptx"

const BY_EXTENSION: Readonly<Record<string, Kind>> = {
    ".pdf": "pdf",
    ".docx": "docx",
    ".xlsx": "xlsx",
    ".pptx": "pptx",
}

const BY_MIME: Readonly<Record<string, Kind>> = {
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
}

export function kindOf(file: Pick<DocumentInput, "name" | "mimeType">): Kind | undefined {
    const dot = file.name.lastIndexOf(".")
    const extension = dot === -1 ? "" : file.name.slice(dot).toLowerCase()
    return BY_EXTENSION[extension] ?? BY_MIME[file.mimeType ?? ""]
}

/** A PDF's text, a page per section once there is more than one page. */
export async function pdfText(bytes: Uint8Array): Promise<string> {
    const { extractText } = await import("unpdf")
    // pdf.js may take the buffer over, and the bytes are the caller's.
    const { text } = await extractText(new Uint8Array(bytes), { mergePages: false })
    if (text.length === 1) return (text[0] ?? "").trim()
    return text.map((page, index) => `## Page ${index + 1}\n${page.trim()}`).join("\n\n")
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise<T>((resolve, reject) => {
        const stop = () => reject(signal.reason)
        signal.addEventListener("abort", stop, { once: true })
        work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
    })
}

export function documentReader(): DocumentReader {
    return {
        read: async (file, signal) => {
            const kind = kindOf(file)
            if (kind === undefined) return undefined
            if (kind === "pdf") return abortable(pdfText(file.bytes), signal)
            // The Office readers are synchronous and bounded by the zip reader's size limits.
            return kind === "docx"
                ? docxText(file.bytes)
                : kind === "xlsx"
                  ? xlsxText(file.bytes)
                  : pptxText(file.bytes)
        },
    }
}
