/** Builds the files the readers are tested on, so no binary fixture sits in the repository. */

import { deflateRawSync } from "node:zlib"

/** A zip of `entries`, deflated unless `stored`. CRCs are left zero: the reader does not check them. */
export function makeZip(entries: Record<string, string | Uint8Array>, stored = false): Uint8Array {
    const locals: Uint8Array[] = []
    const centrals: Uint8Array[] = []
    let offset = 0
    for (const [name, content] of Object.entries(entries)) {
        const raw = typeof content === "string" ? new TextEncoder().encode(content) : content
        const data = stored ? raw : new Uint8Array(deflateRawSync(raw))
        const nameBytes = new TextEncoder().encode(name)
        const local = new Uint8Array(30 + nameBytes.length + data.length)
        const lv = new DataView(local.buffer)
        lv.setUint32(0, 0x04034b50, true)
        lv.setUint16(8, stored ? 0 : 8, true)
        lv.setUint32(18, data.length, true)
        lv.setUint32(22, raw.length, true)
        lv.setUint16(26, nameBytes.length, true)
        local.set(nameBytes, 30)
        local.set(data, 30 + nameBytes.length)
        const central = new Uint8Array(46 + nameBytes.length)
        const cv = new DataView(central.buffer)
        cv.setUint32(0, 0x02014b50, true)
        cv.setUint16(10, stored ? 0 : 8, true)
        cv.setUint32(20, data.length, true)
        cv.setUint32(24, raw.length, true)
        cv.setUint16(28, nameBytes.length, true)
        cv.setUint32(42, offset, true)
        central.set(nameBytes, 46)
        locals.push(local)
        centrals.push(central)
        offset += local.length
    }
    const directorySize = centrals.reduce((sum, c) => sum + c.length, 0)
    const end = new Uint8Array(22)
    const ev = new DataView(end.buffer)
    ev.setUint32(0, 0x06054b50, true)
    ev.setUint16(8, centrals.length, true)
    ev.setUint16(10, centrals.length, true)
    ev.setUint32(12, directorySize, true)
    ev.setUint32(16, offset, true)
    return concat([...locals, ...centrals, end])
}

function concat(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
    let at = 0
    for (const part of parts) {
        out.set(part, at)
        at += part.length
    }
    return out
}

/** A PDF with one line of Helvetica text per page, offsets computed so pdf.js reads it unrepaired. */
export function makePdf(pages: readonly string[]): Uint8Array {
    const objects: string[] = []
    const pageIds = pages.map((_, i) => 4 + i * 2)
    objects[1] = "<< /Type /Catalog /Pages 2 0 R >>"
    objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`
    objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    pages.forEach((text, i) => {
        const id = pageIds[i] as number
        const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`
        objects[id] =
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`
        objects[id + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    })
    let body = "%PDF-1.4\n"
    const offsets: number[] = []
    for (let id = 1; id < objects.length; id += 1) {
        offsets[id] = body.length
        body += `${id} 0 obj\n${objects[id]}\nendobj\n`
    }
    const xref = body.length
    body += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
    for (let id = 1; id < objects.length; id += 1) {
        body += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`
    }
    body += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
    return new TextEncoder().encode(body)
}
