import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BRAND } from "../src/brand.ts"
import { EventBus } from "../src/events/bus.ts"
import type { ChannelFactory } from "../src/runtime/channels.ts"
import { Runtime } from "../src/runtime/runtime.ts"
import { expect, test } from "./_harness.ts"

/**
 * A reload arriving while another is disposing (VelaCrew pilot, 2026-12-08). It found nothing hosted,
 * skipped its dispose and adopted alongside the first, and the first one's channels were overwritten
 * without being stopped: an orphaned Telegram poll and WhatsApp socket fought the new ones ("conflict")
 * until the process exited. A stop that takes time is what opens the window; a real one always does.
 */
test("a reload arriving mid-dispose waits its turn, and every channel ends up running once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reload-race-"))
    writeFileSync(
        join(dir, "agent.yaml"),
        `apiVersion: ${BRAND.apiVersion}
id: racer
model:
  main:
    id: test-model
    baseUrl: https://example.invalid/v1
    apiKeyEnv: MODEL_API_KEY
channels:
  - type: stub
    id: tg
    allowFrom: ["*"]
`,
        "utf8",
    )
    let live = 0
    const stub: ChannelFactory = (context) => {
        let on = false
        return {
            id: context.id,
            type: "stub",
            limits: { maxMessageChars: 4096, idempotentSend: false },
            start: async () => {
                on = true
                live += 1
            },
            stop: async () => {
                await new Promise((r) => setTimeout(r, 50))
                if (on) {
                    on = false
                    live -= 1
                }
            },
            send: async () => ({ ok: true as const, providerMessageId: "x" }),
        }
    }
    const runtime = await Runtime.create({
        agents: [join(dir, "agent.yaml")],
        env: { MODEL_API_KEY: "k" },
        bus: new EventBus({ runtimeId: "rt" }),
        channels: { stub },
        startChannels: true,
    })
    const a = runtime.reload("racer")
    await new Promise((r) => setTimeout(r, 20))
    const b = runtime.reload("racer")
    expect((await a).status).toBe("loaded")
    expect((await b).status).toBe("loaded")
    expect(live).toBe(1)
    await runtime.stop()
    expect(live).toBe(0)
})
