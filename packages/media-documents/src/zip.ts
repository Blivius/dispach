/**
 * The smallest zip reader Word, Excel and PowerPoint files need: the central directory, stored and
 * deflated entries, nothing else (decision 20.13: no second dependency for a format Node's own zlib
 * already inflates).
 *
 * **The file is the sender's, so every size is ours, not the archive's.** Declared sizes are not
 * trusted: each entry inflates under `maxOutputLength`, and the total read from one archive is
 * capped, so a small file that expands to gigabytes (a zip bomb) fails instead of filling memory.
 */

import { inflateRawSync } from "node:zlib"

/** One entry, inflated. More than any document part a person writes. */
export const MAX_ENTRY_BYTES = 50 * 1024 * 1024
/** Everything read from one archive, across entries. */
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
const MAX_ENTRIES = 10_000

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

interface Entry {
    readonly method: number
    readonly compressedSize: number
    readonly localOffset: number
}

export class Zip {
    readonly #bytes: Uint8Array
    readonly #view: DataView
    readonly #entries = new Map<string, Entry>()
    #read = 0

    constructor(bytes: Uint8Array) {
        this.#bytes = bytes
        this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        const end = this.#endOfDirectory()
        const count = this.#view.getUint16(end + 10, true)
        let at = this.#view.getUint32(end + 16, true)
        if (count > MAX_ENTRIES) throw new Error(`the archive lists ${count} entries`)
        for (let i = 0; i < count; i += 1) {
            if (at + 46 > bytes.byteLength || this.#view.getUint32(at, true) !== CENTRAL) {
                throw new Error("the archive's directory is damaged")
            }
            const nameLength = this.#view.getUint16(at + 28, true)
            const extraLength = this.#view.getUint16(at + 30, true)
            const commentLength = this.#view.getUint16(at + 32, true)
            const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength))
            this.#entries.set(name, {
                method: this.#view.getUint16(at + 10, true),
                compressedSize: this.#view.getUint32(at + 20, true),
                localOffset: this.#view.getUint32(at + 42, true),
            })
            at += 46 + nameLength + extraLength + commentLength
        }
    }

    names(): string[] {
        return [...this.#entries.keys()]
    }

    has(name: string): boolean {
        return this.#entries.has(name)
    }

    /** An entry as text, or `undefined` when the archive has no such entry. */
    text(name: string): string | undefined {
        const entry = this.#entries.get(name)
        if (entry === undefined) return undefined
        const at = entry.localOffset
        if (at + 30 > this.#bytes.byteLength || this.#view.getUint32(at, true) !== LOCAL) {
            throw new Error(`the archive's entry ${name} is damaged`)
        }
        const start =
            at + 30 + this.#view.getUint16(at + 26, true) + this.#view.getUint16(at + 28, true)
        const data = this.#bytes.subarray(start, start + entry.compressedSize)
        const left = Math.min(MAX_ENTRY_BYTES, MAX_ARCHIVE_BYTES - this.#read)
        let out: Uint8Array
        if (entry.method === 0) {
            if (data.byteLength > left) throw new Error("the archive expands past the size limit")
            out = data
        } else if (entry.method === 8) {
            try {
                out = inflateRawSync(data, { maxOutputLength: Math.max(left, 1) })
            } catch (cause) {
                if (cause instanceof RangeError) {
                    throw new Error("the archive expands past the size limit")
                }
                throw cause
            }
        } else {
            throw new Error(`the archive's entry ${name} uses compression method ${entry.method}`)
        }
        this.#read += out.byteLength
        return new TextDecoder().decode(out)
    }

    /** The end-of-directory record: the last 22 bytes, or earlier by the length of a comment. */
    #endOfDirectory(): number {
        const last = this.#bytes.byteLength - 22
        for (let at = last; at >= 0 && at >= last - 0xffff; at -= 1) {
            if (this.#view.getUint32(at, true) === EOCD) return at
        }
        throw new Error("this is not a zip archive")
    }
}
