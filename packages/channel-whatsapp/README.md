# `@dispach/channel-whatsapp`

WhatsApp for a Dispach agent, through [Baileys](https://github.com/WhiskeySockets/Baileys).

> ## Read this before you pair a number
>
> **Baileys reverse-engineers WhatsApp Web. WhatsApp's terms do not permit it, and there is no
> appeal path when a number is banned** — including during development, and including for traffic
> that looks entirely ordinary. Nobody can tell you the odds, because WhatsApp does not publish
> them and changes them.
>
> **Pair a spare number.** Not a personal one, not a business one you rely on, not one that is
> somebody's two-factor recovery. That is the whole of the advice and it is not hedged.
>
> The channel is **bundled** with the `dispach` package and the container image, so the code ships
> to everybody — but nothing connects until a manifest names the channel. The opt-in is configuring
> it, for an account you chose.
> If you want WhatsApp with no such risk, the official Cloud API is a different integration behind
> the same `ChannelTransport` interface, and it is not this.

## Configuring it

No install step and no `plugins:` entry. In `agent.yaml`:

```yaml
channels:
  - type: whatsapp
    id: wa
    authDir: ./.whatsapp              # the paired session. Gitignore it.
    pairWith: "8801711223344"         # the account the agent runs as. Omit it to pair by QR.
    allowFrom: ["8801711223344"]      # digits, no +. Inbound only, and closed by default.
    groups: ["120363012345678901@g.us"]  # optional. Group JIDs it may answer in; none by default.
```

`init --whatsapp connected --whatsapp-number <digits>` writes this block for you.

## Pairing

With `pairWith` set, pairing is an eight-character code typed into the phone under **Linked
devices** → **Link with phone number**. The channel reports `needs_input` with a `pairing_code`
payload, and `dispach channels pair <agent> wa` starts a host if none is up, shows the code and
waits.

`pairWith` is the account the agent *runs as*; `allowFrom` is who may message it, and the paired
account is always admitted.

Without `pairWith`, the channel reports `needs_input` with a QR:

```bash
dispach serve <agent>
#   wa: needs_input — scan to pair channel "wa" (qr, expires 2026-09-22T12:01:00Z
#       — GET /v1/agents/<id> carries it)
```

The payload is the raw QR string, not a picture — a terminal wants an ASCII block and a browser
wants an `<img>`, so the runtime carries the bytes and each surface renders them. The browser's
channels panel draws it for you. Open WhatsApp → **Linked devices** → **Link a device** and scan.

WhatsApp rotates the code roughly every twenty seconds; each one replaces the last, and a stale one
is shown as stale rather than as broken.

### `allowFrom` takes digits

`8801711223344`. No `+`, no spaces, no dashes — the entry is compared literally against the digits
WhatsApp reports, so `+8801711223344` matches **nobody** and produces a channel that connects
perfectly and refuses the one person it was set up for. If you get it wrong, the first refused
message prints the exact line to paste.

### Groups

Off until listed. In a group named in `groups` the agent answers only a message that @mentions it or
replies to one of its messages, and `allowFrom` still decides which members may (it matches the
member's number, not the group). The whole group is one conversation, and each message reaches the
model as `Name (+number): text`. A group turn reads shared memory only and cannot write the agent's private
notes, even when the owner asks there: everyone in the group would hear it.

To find a group's JID, @mention the agent in it. The channel reports `whatsapp_group_not_allowed`
once for that group, with the exact line to add, the JID as `peerId` and the group's name as
`peerName`.

The agent is a linked device of a real account, so mentioning that account mentions the agent. One
more reason to pair a spare number.

With several agents in one group, a reply is for the agent whose message it replies to, and no agent
answers another. An answer quotes its question and `@Name` in it notifies that person, for anybody who
has written there since the process started. Adding to a question, correcting it, deleting it or
saying "stop" works for the person who asked.

Two optional fields, both off by default:

```yaml
    groupHistory: 50    # show the agent what was said since it last answered, with the next question
    ackReaction: "👀"   # put on a question when it arrives, taken off when it is answered
```

`groupHistory` is other people's talk: tell the group before you turn it on.

## What it does and does not do

| | |
| --- | --- |
| Text in and out | yes, including captions on an image or a document |
| Groups | listed ones only, when @mentioned or replied to (see [Groups](#groups)); messages it is not addressed in start no turn, and reach the model only with `groupHistory` |
| Media out | images, and audio (including voice notes as `ptt`) |
| Read receipts, presence | `composing` while a turn runs, and `ackReaction` when set; no read receipts |
| Message ids | reported, but `idempotentSend` is **false** — WhatsApp does not promise to deduplicate a re-sent id, and claiming otherwise would turn the outbox's visible `uncertain` flag into a silent duplicate |

### The session directory

`authDir` holds credentials that **are** the linked device — anyone with them is your WhatsApp.
Every file is written `0600` and the directory `0700`, re-applied each time Baileys writes a new
signal key rather than once at creation. Gitignore it. Deleting it unpairs the agent and the next
start issues a fresh QR.

If WhatsApp revokes the session — you unlinked it from the phone, or they did — the channel deletes
the directory itself and pairs again. Keeping revoked credentials is worse than having none: every
reconnect fails and no QR is ever issued, which is a channel that is running and cannot be fixed
without finding the directory by hand.

## Building it

```bash
bun run build     # one self-contained ES module, Baileys inlined
```

Nothing is installed at runtime (hard rule 5), so the published artefact is one file with its
dependencies bundled in — which is what makes the same directory work in a checkout, in the
npm install and in the container. Three of Baileys' optional media dependencies stay external
(`sharp`, `jimp`, `link-preview-js`); Baileys loads each inside a `catch`,
so their absence costs image thumbnails and link previews and nothing else.

Apache-2.0. Baileys is MIT and is its own project.
