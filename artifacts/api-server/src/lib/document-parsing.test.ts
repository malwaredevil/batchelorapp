import { describe, expect, it, vi } from "vitest";
import {
  Document,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
} from "docx";
import { extractDocumentText } from "./document-parsing";
import { generateXlsx } from "./document-generation";

vi.mock("pdf-parse", () => ({ default: vi.fn() }));

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("Word extraction with Mammoth's CLI-only dependency removed", () => {
  it("extracts Unicode, formatted runs, paragraphs and table cells", async () => {
    const buffer = await Packer.toBuffer(
      new Document({
        sections: [
          {
            children: [
              new Paragraph({
                children: [
                  new TextRun({ text: "Résumé — ", bold: true }),
                  new TextRun({ text: "tea & lunchbox", italics: true }),
                ],
              }),
              new Paragraph("第二段"),
              new Table({
                rows: [
                  new TableRow({
                    children: [
                      new TableCell({ children: [new Paragraph("Cell text")] }),
                    ],
                  }),
                ],
              }),
            ],
          },
        ],
      }),
    );
    const text = await extractDocumentText(buffer, DOCX);
    expect(text).toContain("Résumé — tea & lunchbox");
    expect(text).toContain("第二段");
    expect(text).toContain("Cell text");
  });

  it("keeps the existing bounded context for long Word uploads", async () => {
    const buffer = await Packer.toBuffer(
      new Document({
        sections: [{ children: [new Paragraph("x".repeat(9000))] }],
      }),
    );
    expect(await extractDocumentText(buffer, DOCX)).toBe("x".repeat(8000));
  });

  it("keeps malformed uploads best-effort rather than throwing", async () => {
    expect(
      await extractDocumentText(Buffer.from("not a ZIP"), DOCX),
    ).toBeUndefined();
  });
});

describe("Spreadsheet generation and extraction with patched ExcelJS deps", () => {
  it("round-trips generated XLSX worksheets through extractDocumentText", async () => {
    const buffer = await generateXlsx({
      sheetName: "Inventory",
      table: {
        headers: ["Piece", "Quantity"],
        rows: [
          ["Blue Bowl", 3],
          ["Tea Cup", 6],
        ],
      },
    });
    const text = await extractDocumentText(buffer, XLSX);
    expect(text).toContain("Sheet: Inventory");
    expect(text).toContain("Piece, Quantity");
    expect(text).toContain("Blue Bowl, 3");
    expect(text).toContain("Tea Cup, 6");
  });
});
