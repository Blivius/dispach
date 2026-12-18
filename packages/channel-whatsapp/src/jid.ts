/** WhatsApp addresses, and the digits in them. */

/** Of a JID and its alternate spelling, the one that names a phone number; else the primary. */
export function phoneJidOf(jid: string, alt: string | null | undefined): string {
    if (jid.endsWith("@s.whatsapp.net")) return jid
    if (alt?.endsWith("@s.whatsapp.net") === true) return alt
    return jid
}

/**
 * A JID with its device suffix removed, for comparing identities.
 *
 * A linked device is `8801711223344:12@s.whatsapp.net`; the account is `8801711223344@s.whatsapp.net`.
 * Same person, and the comparison that recognises the owner's self-chat has to say so.
 */
export function bareJid(jid: string): string {
    const at = jid.indexOf("@")
    if (at === -1) return jid
    const local = jid.slice(0, at)
    const colon = local.indexOf(":")
    return `${colon === -1 ? local : local.slice(0, colon)}${jid.slice(at)}`
}

/** `8801711223344@s.whatsapp.net` → `8801711223344`. Also tolerates a bare number. */
export function numberOf(jid: string): string {
    const at = jid.indexOf("@")
    const local = at === -1 ? jid : jid.slice(0, at)
    // Baileys appends a device suffix on a linked device: `8801711223344:12@s.whatsapp.net`.
    const colon = local.indexOf(":")
    return colon === -1 ? local : local.slice(0, colon)
}
