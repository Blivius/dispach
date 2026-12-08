import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { documentReader, kindOf, VERSION } from "../src/index.ts"
import { docxText, pptxText, xlsxText } from "../src/office.ts"
import { MAX_ENTRY_BYTES, Zip } from "../src/zip.ts"
import { makePdf, makeZip } from "./fixtures.ts"

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const signal = () => AbortSignal.timeout(10_000)

test("VERSION matches package.json", () => {
    const manifest: unknown = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    )
    expect((manifest as { version?: unknown }).version).toBe(VERSION)
})

describe("a Word file", () => {
    const docx = makeZip({
        "word/document.xml": `<?xml version="1.0"?><w:document ${W}><w:body>
<w:p><w:r><w:t>Quote for </w:t></w:r><w:r><w:t xml:space="preserve">14 Elm Street &amp; garden</w:t></w:r></w:p>
<w:p><w:r><w:t>Line one</w:t><w:br/><w:t>line two</w:t><w:tab/><w:t>tabbed</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:tcPr/><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Price</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>Paint</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>&#163;40</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`,
    })

    test("reads paragraphs, breaks, tabs, entities and table rows", () => {
        expect(docxText(docx)).toBe(
            "Quote for 14 Elm Street & garden\nLine one\nline two\ttabbed\nItem | Price\nPaint | £40",
        )
    })

    test("through the reader, by extension", async () => {
        const text = await documentReader().read({ bytes: docx, name: "quote.docx" }, signal())
        expect(text).toContain("Paint | £40")
    })
})

describe("an Excel file", () => {
    const xlsx = makeZip({
        "xl/workbook.xml":
            '<workbook><sheets><sheet name="Costs" sheetId="1" r:id="rId1"/><sheet name="Notes &amp; more" sheetId="2" r:id="rId2"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels":
            '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
        "xl/sharedStrings.xml":
            "<sst><si><t>Item</t></si><si><t>Cost</t></si><si><r><t>Pa</t></r><r><t>int</t></r></si></sst>",
        "xl/worksheets/sheet1.xml":
            '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>40.5</v></c></row></sheetData></worksheet>',
        "xl/worksheets/sheet2.xml":
            '<worksheet><sheetData><row r="1"><c r="B1" t="inlineStr"><is><t>ok</t></is></c><c r="C1" t="b"><v>1</v></c></row></sheetData></worksheet>',
    })

    test("reads every sheet under its name, cells in their own columns", () => {
        expect(xlsxText(xlsx)).toBe(
            "## Sheet: Costs\nItem\t\tCost\nPaint\t\t40.5\n\n## Sheet: Notes & more\n\tok\tTRUE",
        )
    })
})

describe("a PowerPoint file", () => {
    const pptx = makeZip({
        "ppt/presentation.xml":
            '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels":
            '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="slides/slide2.xml"/></Relationships>',
        "ppt/slides/slide1.xml":
            "<p:sld><a:p><a:r><a:t>Second in the deck</a:t></a:r></a:p></p:sld>",
        "ppt/slides/slide2.xml":
            "<p:sld><a:p><a:r><a:t>Kick-off</a:t></a:r></a:p><a:p><a:r><a:t>Goals &lt;Q1&gt;</a:t></a:r></a:p></p:sld>",
    })

    test("reads slides in the deck's order, not the files'", () => {
        expect(pptxText(pptx)).toBe(
            "## Slide 1\nKick-off\nGoals <Q1>\n\n## Slide 2\nSecond in the deck",
        )
    })
})

describe("a PDF", () => {
    test("one page reads as its text", async () => {
        const text = await documentReader().read(
            { bytes: makePdf(["Invoice 42 for Elm Street"]), name: "invoice.pdf" },
            signal(),
        )
        expect(text).toBe("Invoice 42 for Elm Street")
    })

    test("several pages are marked page by page", async () => {
        const text = await documentReader().read(
            {
                bytes: makePdf(["First page", "Second page"]),
                name: "x",
                mimeType: "application/pdf",
            },
            signal(),
        )
        expect(text).toBe("## Page 1\nFirst page\n\n## Page 2\nSecond page")
    })

    test("a damaged PDF throws, which core reports as unreadable", async () => {
        const reading = documentReader().read(
            { bytes: new TextEncoder().encode("%PDF-1.4 not really"), name: "bad.pdf" },
            signal(),
        )
        await expect(reading).rejects.toThrow()
    })
})

describe("what the reader does not handle", () => {
    test("an old binary .doc or an image is not this reader's: undefined, not an error", async () => {
        const reader = documentReader()
        expect(
            await reader.read({ bytes: new Uint8Array([1]), name: "old.doc" }, signal()),
        ).toBeUndefined()
        expect(kindOf({ name: "photo.heic" })).toBeUndefined()
    })
})

describe("the zip reader against a hostile file", () => {
    test("an entry that inflates past the limit fails instead of filling memory", () => {
        // 60 MB of zeros deflates to about 60 KB: a small file that expands past the 50 MB cap.
        const zip = makeZip({
            "word/document.xml": new Uint8Array(MAX_ENTRY_BYTES + 10 * 1024 * 1024),
        })
        expect(zip.length).toBeLessThan(200_000)
        expect(() => docxText(zip)).toThrow("size limit")
    })

    test("something that is not a zip says so", () => {
        expect(() => new Zip(new TextEncoder().encode("hello"))).toThrow("not a zip archive")
    })

    test("a Word file with no document part says what is missing", () => {
        expect(() => docxText(makeZip({ "other.xml": "<x/>" }))).toThrow("word/document.xml")
    })
})
