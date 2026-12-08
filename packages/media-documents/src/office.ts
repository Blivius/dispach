/**
 * The text of Word, Excel and PowerPoint files (Office Open XML): a zip of XML parts, read with
 * patterns over the few tags that carry words. Not an XML parser on purpose: the parts are machine
 * written, and every tag read here is a fixed name with no nesting of its own.
 */

import { Zip } from "./zip.ts"

const ENTITIES: Readonly<Record<string, string>> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
}

export function unescapeXml(text: string): string {
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, name: string) => {
        if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
        if (name.startsWith("#")) return String.fromCodePoint(Number.parseInt(name.slice(1), 10))
        return ENTITIES[name] ?? whole
    })
}

function attr(tag: string, name: string): string | undefined {
    return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]
}

function required(zip: Zip, name: string): string {
    const text = zip.text(name)
    if (text === undefined) throw new Error(`the file has no ${name}`)
    return text
}

/** Paragraphs as lines; a table's cells joined by ` | `, a row per line. */
export function docxText(bytes: Uint8Array): string {
    const xml = required(new Zip(bytes), "word/document.xml")
    let out = ""
    let cellDepth = 0
    const tokens =
        /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>|<w:tc[\s>]|<\/w:p>|<\/w:tc>|<\/w:tr>/g
    for (const match of xml.matchAll(tokens)) {
        const token = match[0]
        if (match[1] !== undefined) out += unescapeXml(match[1])
        else if (token === "<w:tab/>") out += "\t"
        else if (token === "<w:br/>") out += "\n"
        else if (token.startsWith("<w:tc")) cellDepth += 1
        else if (token === "</w:p>") out += cellDepth > 0 ? " " : "\n"
        else if (token === "</w:tc>") {
            cellDepth -= 1
            out = `${out.trimEnd()} | `
        } else if (token === "</w:tr>") out = `${out.replace(/ \| $/, "")}\n`
    }
    return tidy(out)
}

/** Relationship id → part path, resolved against the folder the relationships belong to. */
function relationships(zip: Zip, part: string): Map<string, string> {
    const folder = part.slice(0, part.lastIndexOf("/") + 1)
    const rels = `${folder}_rels/${part.slice(folder.length)}.rels`
    const map = new Map<string, string>()
    for (const [tag] of (zip.text(rels) ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
        const id = attr(tag, "Id")
        const target = attr(tag, "Target")
        if (id === undefined || target === undefined) continue
        map.set(id, target.startsWith("/") ? target.slice(1) : normalise(`${folder}${target}`))
    }
    return map
}

function normalise(path: string): string {
    const parts: string[] = []
    for (const part of path.split("/")) {
        if (part === "..") parts.pop()
        else if (part !== ".") parts.push(part)
    }
    return parts.join("/")
}

/** `B` → 1, `AA` → 26: the column a cell reference names. */
function columnOf(reference: string): number {
    let column = 0
    for (const letter of reference.replace(/\d+$/, ""))
        column = column * 26 + letter.charCodeAt(0) - 64
    return column - 1
}

/** Each sheet under its name, a row per line, cells by tab in their own columns. */
export function xlsxText(bytes: Uint8Array): string {
    const zip = new Zip(bytes)
    const shared = [
        ...(zip.text("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g),
    ].map(([, item]) =>
        [...(item ?? "").matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)]
            .map(([, t]) => unescapeXml(t ?? ""))
            .join(""),
    )
    const targets = relationships(zip, "xl/workbook.xml")
    const sheets: string[] = []
    for (const [tag] of required(zip, "xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
        const path = targets.get(attr(tag, "r:id") ?? "")
        const xml = path === undefined ? undefined : zip.text(path)
        if (xml === undefined) continue
        const rows: string[] = []
        for (const [, row] of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
            const cells: string[] = []
            for (const [cell, open, body] of (row ?? "").matchAll(
                /(<c\b[^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
            )) {
                const head = open ?? cell
                const type = attr(head, "t")
                const value = /<v>([^<]*)<\/v>/.exec(body ?? "")?.[1]
                const text =
                    type === "s"
                        ? (shared[Number(value)] ?? "")
                        : type === "inlineStr"
                          ? [...(body ?? "").matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)]
                                .map(([, t]) => unescapeXml(t ?? ""))
                                .join("")
                          : type === "b"
                            ? value === "1"
                                ? "TRUE"
                                : "FALSE"
                            : unescapeXml(value ?? "")
                const reference = attr(head, "r")
                const column = reference === undefined ? cells.length : columnOf(reference)
                while (cells.length < column) cells.push("")
                cells[column] = text
            }
            if (cells.some((cell) => cell !== "")) rows.push(cells.join("\t"))
        }
        sheets.push(`## Sheet: ${unescapeXml(attr(tag, "name") ?? "")}\n${rows.join("\n")}`)
    }
    return sheets.join("\n\n")
}

/** Each slide's text in the deck's own order, under its number. */
export function pptxText(bytes: Uint8Array): string {
    const zip = new Zip(bytes)
    const targets = relationships(zip, "ppt/presentation.xml")
    const slides: string[] = []
    for (const [tag] of required(zip, "ppt/presentation.xml").matchAll(/<p:sldId\b[^>]*>/g)) {
        const path = targets.get(attr(tag, "r:id") ?? "")
        const xml = path === undefined ? undefined : zip.text(path)
        if (xml === undefined) continue
        let text = ""
        for (const match of xml.matchAll(/<a:t>([^<]*)<\/a:t>|<a:br\/>|<\/a:p>/g)) {
            if (match[1] !== undefined) text += unescapeXml(match[1])
            else text += "\n"
        }
        slides.push(`## Slide ${slides.length + 1}\n${tidy(text)}`)
    }
    return slides.join("\n\n")
}

/** Trailing spaces off each line, no run of blank lines longer than one. */
function tidy(text: string): string {
    return text
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
}
