import { describe, expect, test } from "bun:test"
import { liveChannelsOf } from "../src/lib/host-actions.ts"

describe("the host's channel rows", () => {
    test("a disabled channel, which the host sends without a status, reads disabled", () => {
        // `status` printed `support-bot / tg  undefined` for a channel switched off with
        // `channels disconnect` on a running host.
        const live = liveChannelsOf({
            channels: [
                { id: "tg", type: "telegram", enabled: false },
                { id: "wa", type: "whatsapp", enabled: true, status: "connected" },
            ],
        })
        expect(live?.get("tg")?.status).toBe("disabled")
        expect(live?.get("wa")?.status).toBe("connected")
    })

    test("a body without channels is no answer", () => {
        expect(liveChannelsOf({})).toBeUndefined()
    })
})
