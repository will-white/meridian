import { describe, expect, it } from "vitest";
import { parseCsv } from "./csv.js";
import { writeCsv, type CsvCell } from "./csvWrite.js";

/** docs/design/phase-6/polish.md §1.9: the table of cells, and hostile ones. */

const one = (c: CsvCell): string => writeCsv(["h"], [[c]]).slice('\uFEFF"h"\r\n'.length, -2);

describe("writeCsv", () => {
  it("writes the design's cells", () => {
    expect(one({ text: '=HYPERLINK("http://x")' })).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(one({ text: " +1 555" })).toBe(`"' +1 555"`);
    expect(one({ text: "Trader Joe's, #4" })).toBe(`"Trader Joe's, #4"`);
    expect(one({ text: "-12.34" })).toBe(`"'-12.34"`);
    expect(one({ cents: -1234n })).toBe("-12.34");
    expect(one({ cents: 5n })).toBe("0.05");
  });

  it("writes numbers and dates bare, and nothing for null", () => {
    expect(one({ int: -3 })).toBe("-3");
    expect(one({ date: "2026-10-13" })).toBe("2026-10-13");
    expect(one(null)).toBe("");
    // 2^63 − 1 cents, the largest a column holds.
    expect(one({ cents: 9223372036854775807n })).toBe("92233720368547758.07");
  });

  it("starts with a byte order mark, ends lines with CRLF and quotes the header", () => {
    expect(writeCsv(["Category", 'A "b"'], [[{ text: "x" }, { cents: 1n }], [null, null]])).toBe('\uFEFF"Category","A ""b"""\r\n"x",0.01\r\n,\r\n');
    expect(writeCsv(["=1"], [])).toBe(`\uFEFF"'=1"\r\n`);
  });

  it.each([
    ["@SUM(A1)"],
    ["+cmd|' /C calc'!A0"],
    ["-2+3"],
    ["＝1+1"],
    ["＋1"],
    ["－1"],
    ["＠x"],
    ["\t=1+1"],
    ["\r=1+1"],
    ["\n=1+1"],
    ["\tplain"],
    ["   =1+1"],
    ["\u200B=1+1"],
    ["\u202E=1+1"],
    ["\u0000=1+1"],
    ["\u00A0=1+1"],
    ["<b>=1+1"],
  ])("guards %j", (text) => {
    expect(one({ text })).toMatch(/^"'/);
  });

  it("cannot be broken out of a cell: quotes, commas and line breaks stay inside", () => {
    const hostile = ['a","=1+1', 'x"\r\n"=1+1"', "one\r\ntwo", '""=1', "a,b"];
    const csv = writeCsv(["t", "n"], hostile.map((text) => [{ text }, { cents: 100n }]));
    const lines = csv.slice(1).split("\r\n");
    expect(lines).toHaveLength(hostile.length + 2);
    const parsed = parseCsv(csv);
    expect(parsed).toHaveLength(hostile.length + 1);
    for (const row of parsed.slice(1)) {
      expect(row).toHaveLength(2);
      expect(row[1]).toBe("1.00");
      expect(row[0]).not.toMatch(/^\s*[=+\-@]/);
    }
  });
});
