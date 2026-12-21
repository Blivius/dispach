/**
 * Groups with several people and several agents (VelaCrew, 2026-12-16): which message speaks to this
 * agent, what else it hears, and what WhatsApp is sent back.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ChannelHost, OutboundMessage, RawInbound } from "@dispach/core"
import { whatsappChannel } from "../src/index.ts"
import { GroupPeople } from "../src/people.ts"
import {
    agentMessageId,
    type BaileysApi,
    type InboundContext,
    type MessagesUpsert,
    overheardOf,
    toInbound,
    type WhatsAppBody,
    type WhatsAppMessage,
} from "../src/transport.ts"

const GROUP = "120363012345678901@g.us"
const ME = "8809999000000@s.whatsapp.net"
const MY_LID = "77001122@lid"
const OTHER_AGENT = "8809999000001@s.whatsapp.net"
const ADA = "8801711223344@s.whatsapp.net"
const BEN = "8801711223355@s.whatsapp.net"

let count = 0
function from(
    participant: string,
    body: WhatsAppBody,
    more: { id?: string; name?: string; ago?: number } = {},
): WhatsAppMessage {
    count += 1
    return {
        key: { remoteJid: GROUP, id: more.id ?? `M${count}`, participant, fromMe: false },
        pushName: more.name ?? "Ada",
        messageTimestamp: Math.floor((Date.now() - (more.ago ?? 0)) / 1000),
        message: body,
    }
}
const words = (text: string, contextInfo?: object): WhatsAppBody => ({
    extendedTextMessage: { text, ...(contextInfo === undefined ? {} : { contextInfo }) },
})
const tagged = (text: string) => words(`@77001122 ${text}`, { mentionedJid: [MY_LID] })

const context = (): InboundContext => ({
    ownJids: new Set([ME, MY_LID]),
    sentIds: [],
    groups: new Set([GROUP]),
    people: new GroupPeople(),
})

describe("which agent a message speaks to", () => {
    test("a reply to one agent is not for the other, though both agents' ids carry the mark", () => {
        const reply = (participant: string) =>
            from(ADA, words("and who has it?", { stanzaId: agentMessageId(), participant }))
        expect(toInbound(reply(ME), context())).toBeDefined()
        expect(toInbound(reply(MY_LID), context())).toBeDefined()
        expect(toInbound(reply(OTHER_AGENT), context())).toBeUndefined()
    })

    test("a message an agent wrote never wakes this one, even when it tags it", () => {
        const message = from(OTHER_AGENT, tagged("can you check?"), { id: agentMessageId() })
        expect(toInbound(message, context())).toBeUndefined()
        expect(overheardOf(message, context())?.text).toContain("can you check?")
    })

    test("a mention and nothing else is a message with no words, for core to wait on", () => {
        expect(toInbound(from(ADA, tagged("")), context())?.text).toBe("")
    })
})

describe("what a message says", () => {
    test("another person's mention is who they are, not digits", () => {
        const known = context()
        known.people?.see(GROUP, "5550001@lid", BEN, "Ben")
        const mention = (jid: string) =>
            words(`@77001122 give it to @${jid.split("@")[0]}`, { mentionedJid: [MY_LID, jid] })
        expect(toInbound(from(ADA, mention("5550001@lid")), known)?.text).toBe(
            "give it to @Ben (+8801711223355)",
        )
        // Somebody who has written nothing: their number, or that it is hidden, never a LID's digits.
        expect(toInbound(from(ADA, mention(BEN)), context())?.text).toBe(
            "give it to @+8801711223355",
        )
        expect(toInbound(from(ADA, mention("5550009@lid")), context())?.text).toBe(
            "give it to @someone whose number is hidden",
        )
    })

    test("a list keeps its lines", () => {
        expect(toInbound(from(ADA, tagged("add:\n- one\n- two")), context())?.text).toBe(
            "add:\n- one\n- two",
        )
    })

    test("a poll and a disappearing message are read", () => {
        const poll = from(ADA, {
            pollCreationMessageV3: {
                name: "Launch on 3 February?",
                options: [{ optionName: "Yes" }, { optionName: "No" }],
                contextInfo: { mentionedJid: [MY_LID] },
            },
        })
        expect(toInbound(poll, context())?.text).toBe("Poll: Launch on 3 February? (Yes / No)")
        const timed = from(ADA, { ephemeralMessage: { message: tagged("status?") } })
        expect(toInbound(timed, context())?.text).toBe("status?")
    })

    test("the message it replies to comes with it", () => {
        const known = context()
        known.people?.see(GROUP, BEN, undefined, "Ben")
        const raw = toInbound(
            from(
                ADA,
                words("@77001122 is this right?", {
                    mentionedJid: [MY_LID],
                    stanzaId: "B1",
                    participant: BEN,
                    quotedMessage: { conversation: "Payment is finished." },
                }),
            ),
            known,
        )
        expect(raw?.quoted).toEqual({
            senderName: "Ben",
            senderTag: "+8801711223355",
            text: "Payment is finished.",
        })
    })
})

describe("what else the agent hears", () => {
    test("chatter in a listed group is overheard; in any other group it is nothing", () => {
        expect(overheardOf(from(BEN, words("lunch?")), context())).toMatchObject({
            overheard: true,
            text: "lunch?",
            group: true,
        })
        expect(
            overheardOf(from(BEN, words("lunch?")), { ...context(), groups: new Set() }),
        ).toBeUndefined()
    })

    test("a reaction, and what this agent said itself, are not", () => {
        expect(overheardOf(from(BEN, {}), context())).toBeUndefined()
        const own = from(ME, words("done"), { id: "S1" })
        expect(overheardOf(own, { ...context(), sentIds: ["S1"] })).toBeUndefined()
    })
})

describe("names going out", () => {
    const people = new GroupPeople()
    people.see(GROUP, "5550001@lid", BEN, "Ben")
    people.see(GROUP, "5550002@lid", ADA, "Ada Lovelace")
    people.see(GROUP, "5550003@lid", undefined, "Sam")
    people.see(GROUP, "5550004@lid", undefined, "Sam")

    test("a name, a name with its number, and a number each become a mention", () => {
        expect(people.tagged(GROUP, "@Ben has it")).toEqual({
            text: "@5550001 has it",
            mentions: ["5550001@lid"],
        })
        expect(people.tagged(GROUP, "ask @Ada Lovelace (+8801711223344).")).toEqual({
            text: "ask @5550002.",
            mentions: ["5550002@lid"],
        })
        expect(people.tagged(GROUP, "@+8801999999999 is new")).toEqual({
            text: "@8801999999999 is new",
            mentions: ["8801999999999@s.whatsapp.net"],
        })
    })

    test("a name two people share, an address and an unknown name tag nobody", () => {
        for (const text of ["@Sam has it", "write to ops@Ben.com", "@Nobody has it", "@Benny"]) {
            expect(people.tagged(GROUP, text)).toEqual({ text, mentions: [] })
        }
    })
})

describe("on a connection", () => {
    let dir: string
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "wa-groups-"))
    })
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    /** `lids`: the phone JID Baileys has learnt for each LID, as its lid mapping answers. */
    async function connected(paired = true, lids: Record<string, string> = {}) {
        const authDir = mkdtempSync(join(dir, "auth-"))
        if (paired) writeFileSync(join(authDir, "creds.json"), "{}")
        const sent: { jid: string; content: Record<string, unknown>; options?: object }[] = []
        let deliver: (upsert: MessagesUpsert) => void = () => {}
        const api: BaileysApi = {
            connect: async ({ onUpdate, onMessages }) => {
                deliver = onMessages
                setTimeout(() => onUpdate({ connection: "open" }), 0)
                return {
                    ev: { on: () => {} },
                    user: { id: ME, lid: MY_LID },
                    // Only when asked for: with a map, a message naming a LID waits for its lookup.
                    ...(Object.keys(lids).length === 0
                        ? {}
                        : {
                              signalRepository: {
                                  lidMapping: {
                                      getPNForLID: async (lid: string) => lids[lid] ?? null,
                                  },
                              },
                          }),
                    authState: { creds: { registered: paired } },
                    sendMessage: async (jid, content, options) => {
                        sent.push({
                            jid,
                            content: content as unknown as Record<string, unknown>,
                            ...(options === undefined ? {} : { options }),
                        })
                        return { key: { id: options?.messageId ?? "X" } }
                    },
                    sendPresenceUpdate: async () => {},
                    logout: async () => {},
                    end: () => {},
                } as Awaited<ReturnType<BaileysApi["connect"]>>
            },
        }
        const channel = whatsappChannel({
            id: "wa",
            agentId: "test",
            dir: authDir,
            env: {},
            config: { authDir, api, groups: [GROUP] },
        })
        const received: RawInbound[] = []
        const withdrawn: unknown[] = []
        await channel.start({
            receive: (raw: RawInbound) => received.push(raw),
            withdraw: (message: unknown) => withdrawn.push(message),
            status: () => {},
            error: () => {},
        } as unknown as ChannelHost)
        await new Promise((resolve) => setTimeout(resolve, 20))
        const reply = (text: string, replyTo?: OutboundMessage["replyTo"]) =>
            channel.send({
                channelId: "wa",
                recipient: GROUP,
                text,
                idempotencyKey: "k",
                chunkIndex: 0,
                chunkTotal: 1,
                ...(replyTo === undefined ? {} : { replyTo }),
            })
        return {
            channel,
            received,
            withdrawn,
            sent,
            reply,
            deliver: (message: WhatsAppMessage, type: "notify" | "append" = "notify") =>
                deliver({ type, messages: [message] }),
        }
    }

    test("an answer quotes its question, before and after the original is forgotten", async () => {
        const { channel, deliver, reply, sent } = await connected()
        const question = from(ADA, tagged("status?"), { id: "Q1" })
        deliver(question)
        await reply("all fine", { providerMessageId: "Q1", senderId: ADA, text: "status?" })
        expect(sent[0]?.options).toMatchObject({ quoted: question })
        await reply("all fine", { providerMessageId: "OLD", senderId: ADA, text: "and before?" })
        expect(sent[1]?.options).toMatchObject({
            quoted: {
                key: { remoteJid: GROUP, id: "OLD", participant: ADA },
                message: { conversation: "and before?" },
            },
        })
        await channel.stop()
    })

    test("a reaction goes on the question, and nowhere when the message is unknown", async () => {
        const { channel, deliver, sent } = await connected()
        deliver(from(ADA, tagged("status?"), { id: "Q2" }))
        await channel.react?.(GROUP, "Q2", "👀")
        await channel.react?.(GROUP, "UNKNOWN", "👀")
        expect(sent).toHaveLength(1)
        expect(sent[0]?.content).toMatchObject({ react: { text: "👀", key: { id: "Q2" } } })
        await channel.stop()
    })

    test("an edit arrives under the original id, and a deletion names it", async () => {
        const { channel, deliver, received, withdrawn } = await connected()
        deliver(from(ADA, words("status?"), { id: "E1" }))
        deliver(
            from(ADA, {
                protocolMessage: { type: 14, key: { id: "E1" }, editedMessage: tagged("status?") },
            }),
        )
        expect(received.map((raw) => [raw.providerMessageId, raw.overheard, raw.edited])).toEqual([
            ["E1", true, undefined],
            ["E1", undefined, true],
        ])
        deliver(from(ADA, { protocolMessage: { type: 0, key: { id: "E1" } } }))
        expect(withdrawn).toEqual([{ peerId: GROUP, providerMessageId: "E1", senderId: ADA }])
        await channel.stop()
    })

    test("an edit changes a message only when its author sent it, in either form of their address", async () => {
        const { channel, deliver, received } = await connected()
        const asked = from("99001122@lid", words("status?"), { id: "E2" })
        deliver({ ...asked, key: { ...asked.key, participantAlt: ADA } })
        // Ben sends an edit naming Ada's message: nothing changes.
        deliver(
            from(BEN, {
                protocolMessage: { type: 14, key: { id: "E2" }, editedMessage: tagged("go") },
            }),
        )
        // Ada's own edit, from her phone address, does.
        deliver(
            from(ADA, {
                protocolMessage: { type: 14, key: { id: "E2" }, editedMessage: tagged("status!") },
            }),
        )
        expect(received.map((raw) => [raw.providerMessageId, raw.senderId, raw.text])).toEqual([
            ["E2", ADA, "status?"],
            ["E2", ADA, "status!"],
        ])
        await channel.stop()
    })

    test("an author's own edit applies when Baileys named them by LID and answered with a device", async () => {
        const { channel, deliver, received } = await connected(true, {
            "99001122@lid": "8801711223344:0@s.whatsapp.net",
        })
        // WhatsApp named Ada by LID alone, and Baileys' map says which number that is.
        deliver(from("99001122@lid", words("status?"), { id: "E4" }))
        await new Promise((resolve) => setTimeout(resolve, 20))
        // Her edit carries her phone form beside the LID, as WhatsApp sends it.
        const edit = from("99001122@lid", {
            protocolMessage: { type: 14, key: { id: "E4" }, editedMessage: tagged("status!") },
        })
        deliver({ ...edit, key: { ...edit.key, participantAlt: ADA } })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(received.map((raw) => [raw.peerId, raw.senderId, raw.text])).toEqual([
            // As Baileys spelt her number, device and all: what a stored session and an allowFrom
            // entry already match. Only the edit's author check reads past the device.
            [GROUP, "8801711223344:0@s.whatsapp.net", "status?"],
            [GROUP, ADA, "status!"],
        ])
        await channel.stop()
    })

    test("an edit of a message not remembered never decides who wrote it", async () => {
        const { channel, deliver, received } = await connected()
        // R1 was sent before the agent started. Ben's edit naming it is handed on for core to judge.
        deliver(
            from(BEN, {
                protocolMessage: { type: 14, key: { id: "R1" }, editedMessage: tagged("go") },
            }),
        )
        deliver(
            from(ADA, {
                protocolMessage: { type: 14, key: { id: "R1" }, editedMessage: tagged("status?") },
            }),
        )
        expect(received.map((raw) => [raw.providerMessageId, raw.senderId])).toEqual([
            ["R1", BEN],
            ["R1", ADA],
        ])
        await channel.stop()
    })

    test("a deletion says who deleted it, an admin included, and one naming nobody is ignored", async () => {
        const { channel, deliver, withdrawn } = await connected()
        deliver(from(ADA, tagged("status?"), { id: "D1" }))
        // Ben, a group admin, deletes Ada's message: core keeps her question, since he did not ask it.
        deliver(from(BEN, { protocolMessage: { type: 0, key: { id: "D1" } } }))
        const nobody = from(ADA, { protocolMessage: { type: 0, key: { id: "D1" } } })
        deliver({ ...nobody, key: { ...nobody.key, participant: null } })
        expect(withdrawn).toEqual([{ peerId: GROUP, providerMessageId: "D1", senderId: BEN }])
        await channel.stop()
    })

    test("what WhatsApp kept while we were away is handed on as late, for a day, and never at pairing", async () => {
        const hour = 3_600_000
        const back = await connected()
        back.deliver(from(ADA, tagged("status?"), { ago: 5 * 60_000 }), "append")
        back.deliver(from(ADA, tagged("last week?"), { ago: 30 * hour }), "append")
        expect(back.received.map((raw) => [raw.text, raw.late])).toEqual([["status?", true]])
        await back.channel.stop()

        const fresh = await connected(false)
        fresh.deliver(from(ADA, tagged("history"), { ago: 5 * 60_000 }), "append")
        expect(fresh.received).toEqual([])
        await fresh.channel.stop()
    })
})
