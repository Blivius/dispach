# OpenTUI spike (decision 21.31)

The chat core ported to OpenTUI 0.9.17 with `@opentui/react`, run on the shipped Node build (26.13.0) against the real
embedded runtime and a real model. The question is whether moving the TUI off Ink holds up on Node, and what it costs.

Not a workspace and nothing here ships: its own `package.json` and `bun.lock`, outside the root lock.

## What was ported

| Reused unchanged from `packages/cli` | Not ported, because OpenTUI does it |
|---|---|
| `useTurn`, the transcript reducer and items | the row buffer and its window (`lib/scroll.ts`, `transcriptRows`) |
| `cardKey` / `cardLayout`, the approval card | frame arithmetic (`lib/chat-frame.ts`) |
| `embeddedSource`, `localApprovals`, the runtime setup | wrapping and width (`wrapText` for the transcript) |
| `formatStats`, `lastStats`, the theme tokens | mouse decoding, the stdin tap, selection (`lib/mouse.ts`, `lib/stdin-tap.ts`, `lib/text-selection.ts`) |
| | the line editor for the composer (`LineCursor`, `Prompt`), keyboard negotiation (`lib/keyboard.ts`) |

The spike is 473 lines (`src/`). The modules in the right-hand column are about 1,280 non-blank lines of the Ink chat.
`editor.ts` (537) and `keymap.ts` (501) are only partly covered: OpenTUI's textarea edits the line, but history search,
the palette and the slash commands are ours either way. Out of scope: palette, panes, session picker, `^R`, reasoning
fold, the wizard and every picker.

## Results

All Linux runs are in Docker on `node:26.13.0-trixie-slim`, the image's runtime base, arm64 native. macOS is an M-series
Mac, bounded (5 boots each, no model calls).

**Function**, `bench.sh func`, against `deepseek-flash`: 14 of 14 checks, run twice. Typing key by key and a streamed
reply; shift+enter newline (kitty `CSI 13;2u`); a kitty press and release typing one character; the approval card's Yes
running the command and No refusing it; wheel, PgUp and esc scrolling; drag-select copying through OSC 52; `^C`
cancelling a turn; `^C` twice exiting 0 with the alternate screen and mouse tracking restored; no Node warning on the
terminal.

**First frame and memory**, `bench.sh boot 7` (Ink with `run --ephemeral`, so both use an in-memory store):

| | Ink chat | OpenTUI spike |
|---|---|---|
| Linux arm64, first frame (median of 7) | 256 ms | 209 ms |
| Linux arm64, RSS at first frame | 147 MB | 122 MB |
| macOS arm64, first frame (median of 5) | 265 ms | 175 ms |
| macOS arm64, RSS at first frame | 161 MB | 136 MB |

The first OpenTUI boot on the Mac took 776 ms and every later one 163 to 177 ms: a cold load of a new native library,
the shape the antivirus on that Mac gives every fresh file.

Spike marks, from process start: runtime 94 ms, OpenTUI and React imported 137 ms, renderer 143 ms, first frame 155 ms.

**Import cost** under Node, `bench.sh size`: Ink and React 83 to 94 ms, OpenTUI and React 47 to 52 ms.

**Install size**, `npm install --omit=dev` of the renderer alone:

| | Size |
|---|---|
| `ink` + `react` | 24.2 MB |
| `@opentui/core` + `@opentui/react` + `react`, npm defaults | 74.7 MB |
| the same with `--omit=peer` | 29.6 MB |

The 45 MB difference is peer dependencies npm installs by default: `typescript` 23 MB (a peer of `bun-ffi-structs`) and
`react-devtools-core` with `ws` 16 MB (peers of `@opentui/react`). The React binding loads without them. The native
library is 8 MB per platform, `@opentui/core` 18 MB.

**x64**: the `core-linux-x64` library loads and renders a frame under amd64 (Docker's emulation).

## Findings

- **Node 26.13 has `node:ffi` on by default.** No flag is needed, but the first use writes an `ExperimentalWarning` to
  stderr, which lands in the person's terminal; OpenTUI's renderer also re-prints every process warning. `main.tsx`
  drops exactly that warning before OpenTUI loads. The check for it went red without the filter.
- **A click moves OpenTUI's focus to whatever was clicked.** After a drag-select in the transcript, every keystroke went
  nowhere, silently, because the composer's `focused` prop did not change and React re-applied nothing. `Chat.tsx`
  reclaims focus on `focused_renderable`. The `^C` check went red without it.
- **The default install brings 45 MB of peers nobody uses.** A port has to bundle the OpenTUI JavaScript and keep only
  the native platform packages as optional dependencies (the esbuild/biome pattern), or every install pays for `typescript`.

## Not covered

Real terminals by hand (Terminal.app, iTerm2, Warp, kitty, Ghostty); Linux x64 natively; musl; the full chat surface
listed above; frame tests on `@opentui/react/test-utils`; how often OpenTUI's weekly 0.x releases break the API.

## Reproduce

```sh
evals/opentui-spike/bench/bench.sh func       # needs DEEPSEEK_API_KEY
evals/opentui-spike/bench/bench.sh boot 7
evals/opentui-spike/bench/bench.sh size
python3 evals/opentui-spike/bench/mac.py <agent.yaml> <model id>   # on a Mac, after `bun run build` here
```
