/**
 * Who has been seen in which group, for names in both directions.
 *
 * WhatsApp writes a mention as `@<digits>` and lists the JID beside it. The digits are a phone number
 * or a LID, which is nobody's number, so what reaches the model names no one. Going out it is the other
 * way round: `@Luca` is plain text, and only a JID in `mentions` notifies anybody.
 *
 * The names are the ones people gave themselves and arrive with their messages, so somebody who has
 * written nothing since this process started has none yet. Memory only, like the talk itself.
 */

import { bareJid, numberOf, phoneJidOf } from "./jid.ts"

interface Person {
    /** As this group addresses them: LID or phone form. What a mention has to carry. */
    readonly jid: string
    /** Digits, when WhatsApp says. */
    readonly phone?: string
    readonly name?: string
}

const MAX_PEOPLE = 1_024
const MAX_GROUPS = 200

const isPhone = (jid: string) => jid.endsWith("@s.whatsapp.net")

/** As core shows a name in a speaker line, so the name the model copies is the one looked up. */
function shown(name: string | undefined | null): string | undefined {
    const clean = (name ?? "")
        // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
        .replace(/[\u0000-\u001f\u007f\u2028\u2029()[\]:]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60)
    return clean === "" ? undefined : clean
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export class GroupPeople {
    /** Group, then every JID a person is known by there. */
    readonly #groups = new Map<string, Map<string, Person>>()

    /** Somebody wrote in a group: remember their name and both of their addresses. */
    see(
        group: string,
        participant: string,
        alt: string | null | undefined,
        name: string | null | undefined,
    ): void {
        const people = this.#groups.get(group) ?? new Map<string, Person>()
        if (!this.#groups.has(group)) {
            this.#groups.set(group, people)
            const [oldest] = this.#groups.keys()
            if (this.#groups.size > MAX_GROUPS && oldest !== undefined) this.#groups.delete(oldest)
        }
        const jid = bareJid(participant)
        const phone = bareJid(phoneJidOf(participant, alt))
        const before = people.get(jid)
        const called = shown(name) ?? before?.name
        const person: Person = {
            jid,
            ...(isPhone(phone) ? { phone: numberOf(phone) } : {}),
            ...(called === undefined ? {} : { name: called }),
        }
        for (const key of new Set([jid, phone])) {
            people.delete(key)
            people.set(key, person)
        }
        for (const key of people.keys()) {
            if (people.size <= MAX_PEOPLE) break
            people.delete(key)
        }
    }

    nameOf(group: string, jid: string): string | undefined {
        return this.#groups.get(group)?.get(bareJid(jid))?.name
    }

    /**
     * A message's text with each `@<digits>` it lists as a mention turned into who that is:
     * `@Luca (+8801711223344)`. `phones` is what Baileys knows of a LID nobody here has written from.
     */
    readable(
        group: string,
        text: string,
        mentioned: readonly string[],
        phones: ReadonlyMap<string, string> = new Map(),
    ): string {
        let out = text
        for (const jid of mentioned) {
            const bare = bareJid(jid)
            const person = this.#groups.get(group)?.get(bare)
            const known = phones.get(bare)
            const phone =
                person?.phone ??
                (isPhone(bare) ? numberOf(bare) : known === undefined ? undefined : numberOf(known))
            const name =
                person?.name ?? (known === undefined ? undefined : this.nameOf(group, known))
            const label =
                name === undefined
                    ? phone === undefined
                        ? "@someone whose number is hidden"
                        : `@+${phone}`
                    : phone === undefined
                      ? `@${name}`
                      : `@${name} (+${phone})`
            out = out.replace(new RegExp(`@${escaped(numberOf(bare))}(?!\\d)`, "g"), () => label)
        }
        return out
    }

    /**
     * A reply with each `@Name` or `@+number` it contains made a real mention. A name two people here
     * share tags neither of them: the wrong phone buzzing is worse than none.
     */
    tagged(group: string, text: string): { readonly text: string; readonly mentions: string[] } {
        const people = [...new Set(this.#groups.get(group)?.values() ?? [])]
        const named = new Map<string, Person | undefined>()
        for (const person of people) {
            if (person.name === undefined) continue
            const key = person.name.toLowerCase()
            const other = named.get(key)
            named.set(key, !named.has(key) || other?.jid === person.jid ? person : undefined)
        }
        const mentions = new Set<string>()
        const tag = (jid: string) => {
            mentions.add(jid)
            return `@${numberOf(jid)}`
        }
        // One pass over names, longest first so "Luca Rossi" is not "Luca", and numbers: what one
        // replacement wrote is never read again by another.
        const names = [...named.keys()].sort((a, b) => b.length - a.length).map(escaped)
        const pattern = new RegExp(
            `(?<![\\p{L}\\p{N}_.])@(?:${names.length === 0 ? "" : `(${names.join("|")})(?![\\p{L}\\p{N}])(?: \\(\\+?(\\d{7,15})\\))?|`}\\+?(\\d{7,15})(?!\\d))`,
            "giu",
        )
        const groups = names.length === 0 ? 1 : 3
        const out = text.replace(pattern, (whole: string, ...args: unknown[]) => {
            const [name, beside, number] =
                groups === 3 ? (args as string[]) : [undefined, undefined, args[0] as string]
            const digits = beside ?? number
            const byNumber = people.find(
                (person) => digits !== undefined && person.phone === digits,
            )
            const person =
                byNumber ?? (name === undefined ? undefined : named.get(name.toLowerCase()))
            if (person !== undefined) return tag(person.jid)
            return digits === undefined ? whole : tag(`${digits}@s.whatsapp.net`)
        })
        return { text: out, mentions: [...mentions] }
    }
}
