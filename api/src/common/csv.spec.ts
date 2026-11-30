import { describe, expect, it } from "vitest";

import { csvCell } from "./csv";

describe("csvCell", () => {
  it("leaves plain text alone", () => {
    expect(csvCell("Slate mug")).toBe("Slate mug");
    expect(csvCell("")).toBe("");
  });

  it("quotes a comma, a quote or a line break and doubles quotes", () => {
    expect(csvCell("Mug, slate")).toBe('"Mug, slate"');
    expect(csvCell('The "big" mug')).toBe('"The ""big"" mug"');
    expect(csvCell("line one\nline two")).toBe('"line one\nline two"');
    expect(csvCell("line one\rline two")).toBe('"line one\rline two"');
  });

  it("defuses every formula leader with an apostrophe", () => {
    expect(csvCell('=HYPERLINK("https://evil.test")')).toBe(
      '"\'=HYPERLINK(""https://evil.test"")"',
    );
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+91 98765 43210")).toBe("'+91 98765 43210");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(csvCell("\t=1+1")).toBe("'\t=1+1");
  });

  it("quotes a defused leading line break so the row cannot split", () => {
    expect(csvCell("\r=1+1")).toBe('"\'\r=1+1"');
    expect(csvCell("\n=1+1")).toBe('"\'\n=1+1"');
  });

  it("defuses the full-width forms spreadsheets also read as formulas", () => {
    expect(csvCell("＝1+1")).toBe("'＝1+1");
    expect(csvCell("＋91")).toBe("'＋91");
    expect(csvCell("－2")).toBe("'－2");
    expect(csvCell("＠SUM(A1:A2)")).toBe("'＠SUM(A1:A2)");
  });

  it("only looks at the first character", () => {
    expect(csvCell("a=b")).toBe("a=b");
    expect(csvCell("pottery@example.com")).toBe("pottery@example.com");
  });
});
