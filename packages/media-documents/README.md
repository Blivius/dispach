# @dispach/media-documents

The text of PDF, Word (.docx), Excel (.xlsx) and PowerPoint (.pptx) files sent to an agent on a
channel, for the turn that answers them.

Core saves every file a channel message carries under `inbox/<date>/<name>` in the agent's workspace
and reads plain text, CSV, Markdown and JSON itself. Anything else it asks a `DocumentReader`, which
this package supplies. The published `dispach` package (the CLI) and the container image bundle it
and pass it to `serve`, so nothing in `agent.yaml` turns it on. An embedder calling the runtime
directly passes it:

```ts
import { documentReader } from "@dispach/media-documents"

const runtime = await Runtime.create({ agents, channels, documentReader: documentReader() })
```

- **PDF** through [unpdf](https://github.com/unjs/unpdf) (pdf.js, no dependencies of its own), loaded
  on the first PDF, never at boot. Several pages are marked `## Page N`. A scanned PDF has no text
  layer and reads as empty; the turn is told it may be a scan.
- **Word, Excel, PowerPoint** through a small zip reader on Node's own zlib: paragraphs and table rows
  (cells joined by ` | `), each sheet under `## Sheet: <name>` with cells by tab in their own columns,
  each slide under `## Slide N` in the deck's order.
- **The file is the sender's.** Each zip entry inflates under a 50 MB cap and one archive under
  100 MB, so a small file that expands to gigabytes fails instead of filling memory. Core caps the
  file itself at 20 MB.
- Old binary formats (.doc, .xls, .ppt) and anything else answer `undefined`: the file is saved and
  the turn is told its text was not read.
