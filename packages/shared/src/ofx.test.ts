import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseFixed8 } from "./decimal.js";
import { mapOfxBankRows, mapOfxPositions, mapOfxTrades, maskedOfxAccount, ofxAccountKey, OfxError, OFX_LIMITS, parseOfx, parseOfxAmount, parseOfxDate, parseOfxDecimal } from "./ofx.js";

/** The fixtures are written by hand (docs/design/phase-6/polish.md §2.9); no real data. */
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./__fixtures__/ofx/${name}`, import.meta.url)));
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const TODAY = "2026-10-15";
const codeOf = (bytes: Uint8Array): string => {
  try {
    parseOfx(bytes);
  } catch (err) {
    if (err instanceof OfxError) return err.code;
    throw err;
  }
  return "parsed";
};
const HEADER = "OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nSECURITY:NONE\nENCODING:USASCII\nCHARSET:1252\nCOMPRESSION:NONE\nOLDFILEUID:NONE\nNEWFILEUID:NONE\n\n";
const bank = (rows: string, extra = "") => `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>1<ACCTID>12345678</BANKACCTFROM><BANKTRANLIST><DTSTART>20261001<DTEND>20261015${rows}</BANKTRANLIST>${extra}</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
const row = (fields: string) => `<STMTTRN>${fields}</STMTTRN>`;
const only = async (rows: string) => mapOfxBankRows(parseOfx(enc(HEADER + bank(rows))).statements[0]!, { today: TODAY });

describe("values", () => {
  it("a date is the bank's own calendar date: no conversion to UTC", () => {
    expect(parseOfxDate("20261001230000[-7:MST]")).toBe("2026-10-01");
    expect(parseOfxDate("20261001")).toBe("2026-10-01");
    expect(parseOfxDate("20261001120000.000[-7:MST]")).toBe("2026-10-01");
    expect(parseOfxDate("20261001120000 [-7:MST]")).toBe("2026-10-01");
    for (const bad of ["20260231", "2026-10-01", "18991231", "22000101", "", "2026100", undefined]) expect(parseOfxDate(bad), String(bad)).toBeUndefined();
  });

  it("amounts: a comma is a decimal separator, only zeros past the cents, nothing guessed", () => {
    const cents = (s: string) => {
      const r = parseOfxAmount(s);
      return r.ok ? r.cents : r.code;
    };
    expect(cents("-277.5700")).toBe(-27757n);
    expect(cents("+1500")).toBe(150000n);
    expect(cents("-12,50")).toBe(-1250n);
    expect(cents(".5")).toBe(50n);
    expect(cents("7.")).toBe("unreadable_amount");
    expect(cents("1,234.56")).toBe("unreadable_amount");
    // Three digits after a comma: 1 234 dollars or 1.234, and "1,000" would read as one dollar (Phase 6 review, OFX-7).
    for (const either of ["1,234", "1,000", "-12,500", "+3,000", ",500"]) expect(cents(either), either).toBe("unreadable_amount");
    expect(cents("1,5")).toBe(150n);
    expect(cents("-1000,0000")).toBe(-100000n);
    expect(cents("1.000")).toBe(100n); // a point is never a thousands separator in OFX as banks write it
    expect(cents("1.005")).toBe("sub_cent");
    expect(cents("999999999999999")).toBe("amount_too_large");
    for (const bad of ["", "-", ".", "1e3", "$5", "NaN"]) expect(cents(bad), bad).toBe("unreadable_amount");
  });

  it("units and prices keep eight decimals", () => {
    expect(parseOfxDecimal("0.0523")).toBe(5230000n);
    expect(parseOfxDecimal("-10")).toBe(-1000000000n);
    expect(parseOfxDecimal("0000000000000001.5")).toBeUndefined(); // more than 15 digits
    expect(parseOfxDecimal("1234567890123")).toBeUndefined(); // more than numeric(20,8) holds
    expect(parseOfxDecimal("1,234.5")).toBeUndefined();
    expect(parseOfxDecimal("1,000")).toBeUndefined();
    expect(parseOfxDecimal("10,5")).toBe(1050000000n);
  });

  it("an account is shown by at most its last four characters", async () => {
    expect(maskedOfxAccount("000123456789")).toBe("…6789");
    expect(maskedOfxAccount("1234")).toBe("…34");
    expect(maskedOfxAccount("")).toBe("…");
    const key = await ofxAccountKey({ kind: "bank", institutionId: "1", accountNumber: "12345678" });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toBe(await ofxAccountKey({ kind: "card", institutionId: "1", accountNumber: "12345678" }));
    expect(await ofxAccountKey({ kind: "bank", institutionId: "1", accountNumber: "" })).toBeNull();
  });
});

describe("bank and card statements", () => {
  const expected = [
    { rowIndex: 0, date: "2026-10-01", amountCents: -4532n, description: "KING SOOPERS #0123", memo: "DENVER CO", externalId: "ofx:F1", note: null },
    { rowIndex: 1, date: "2026-10-03", amountCents: -27757n, description: "RENT SHARE", memo: "Check 1234", externalId: "ofx:F2", note: null },
    { rowIndex: 2, date: "2026-10-05", amountCents: 150000n, description: "AT&T PAYROLL & CO", externalId: "ofx:F3", note: null },
    { rowIndex: 3, date: "2026-10-06", amountCents: -1250n, description: "CORNER CAFE", externalId: "ofx:F4", note: null },
  ];

  it.each(["bank-sgml.ofx", "bank-one-line.qfx", "bank-cr-only.ofx"])("%s: SGML with unclosed leaves, whatever its line ends", async (name) => {
    const file = parseOfx(fixture(name));
    expect(file).toMatchObject({ version: 1, encoding: "windows-1252", institution: "Example Bank", warnings: [] });
    expect(file.statements).toHaveLength(1);
    const s = file.statements[0]!;
    expect(s).toMatchObject({ index: 0, kind: "bank", institutionId: "999000001", accountNumber: "000123456789", accountType: "CHECKING", start: "2026-10-01", end: "2026-10-15", currency: "USD", refusal: null, rowCount: 4, warnings: [] });
    const mapped = await mapOfxBankRows(s, { today: TODAY });
    expect(mapped.rows).toEqual(expected);
    expect(mapped.errors).toEqual([]);
    expect(mapped.warnings).toEqual([]);
    expect(mapped.balance).toEqual({ date: "2026-10-15", amountCents: 123456n });
    expect([...mapped.listedIds].sort()).toEqual(["ofx:F1", "ofx:F2", "ofx:F3", "ofx:F4"]);
  });

  it("the switch for the signs turns every amount and leaves the ids", async () => {
    const s = parseOfx(fixture("bank-sgml.ofx")).statements[0]!;
    const mapped = await mapOfxBankRows(s, { today: TODAY, flipSigns: true });
    expect(mapped.rows.map((r) => [r.externalId, r.amountCents])).toEqual([["ofx:F1", 4532n], ["ofx:F2", 27757n], ["ofx:F3", -150000n], ["ofx:F4", 1250n]]);
  });

  it("XML 2.x: UTF-8, numeric entities, CDATA, empty and self-closed elements", async () => {
    const file = parseOfx(fixture("bank-xml.ofx"));
    expect(file).toMatchObject({ version: 2, encoding: "utf-8" });
    const mapped = await mapOfxBankRows(file.statements[0]!, { today: TODAY });
    expect(mapped.rows.map((r) => r.description)).toEqual(["CAFÉ € & CO", "LUNCH &"]); // "<MORE>" inside the CDATA is markup and goes with the sanitizer
    expect(mapped.rows.every((r) => r.memo === undefined)).toBe(true);
  });

  it("windows-1252: C9 is É; the UTF-8 bytes C3 89 are the two characters the file said", async () => {
    const mapped = await mapOfxBankRows(parseOfx(fixture("bank-1252.ofx")).statements[0]!, { today: TODAY });
    expect(mapped.rows.map((r) => r.description)).toEqual(["CAFÉ", "CAFÃ‰"]);
  });

  it("a byte-order mark wins", async () => {
    const file = parseOfx(fixture("bank-utf8-bom.ofx"));
    expect(file.encoding).toBe("utf-8");
    expect((await mapOfxBankRows(file.statements[0]!, { today: TODAY })).rows[0]!.description).toBe("CAFÉ");
    const utf16 = `\ufeff${HEADER}${bank(row("<TRNTYPE>DEBIT<DTPOSTED>20261002<TRNAMT>-1<FITID>1<NAME>CAFÉ"))}`;
    const le = new Uint8Array(utf16.length * 2);
    for (let i = 0; i < utf16.length; i++) {
      le[2 * i] = utf16.charCodeAt(i) & 0xff;
      le[2 * i + 1] = utf16.charCodeAt(i) >> 8;
    }
    const read = parseOfx(le);
    expect(read.encoding).toBe("utf-16le");
    expect((await mapOfxBankRows(read.statements[0]!, { today: TODAY })).rows[0]!.description).toBe("CAFÉ");
  });

  it("the header decides the encoding; anything else is refused, and a wrong UTF-8 is read as Windows-1252 with a warning", () => {
    const withHeader = (header: string, name: number[]) => new Uint8Array([...enc(header), ...enc(bank(row("<TRNTYPE>DEBIT<DTPOSTED>20261002<TRNAMT>-1<FITID>1<NAME>X")).replace("X</STMTTRN>", "")), ...name, ...enc("</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>")]);
    const header = (e: string, c: string) => `OFXHEADER:100\nENCODING:${e}\nCHARSET:${c}\n\n`;
    expect(parseOfx(withHeader(header("USASCII", "NONE"), [0xc3, 0x89])).encoding).toBe("utf-8");
    expect(parseOfx(withHeader(header("USASCII", "NONE"), [0xc9])).encoding).toBe("windows-1252");
    expect(parseOfx(withHeader(header("USASCII", "ISO-8859-1"), [0xc9])).encoding).toBe("iso-8859-1");
    const wrong = parseOfx(withHeader(header("UTF-8", "NONE"), [0xc9]));
    expect(wrong.encoding).toBe("windows-1252");
    expect(wrong.warnings).toHaveLength(1);
    expect(codeOf(withHeader(header("USASCII", "437"), [0x41]))).toBe("unsupported_encoding");
    expect(codeOf(withHeader(`<?xml version="1.0" encoding="EBCDIC-US"?>`, [0x41]))).toBe("unsupported_encoding");
    const bare = parseOfx(withHeader("", [0x41]));
    expect(bare).toMatchObject({ version: null, encoding: "utf-8" });
    expect(bare.warnings).toHaveLength(1);
    // A header without separators, and one that is encrypted or compressed.
    expect(parseOfx(withHeader("OFXHEADER:100DATA:OFXSGMLVERSION:102SECURITY:NONEENCODING:USASCIICHARSET:1252COMPRESSION:NONEOLDFILEUID:NONENEWFILEUID:NONE", [0xc9]))).toMatchObject({ version: 1, encoding: "windows-1252" });
    expect(codeOf(withHeader("OFXHEADER:100\nSECURITY:TYPE1\n", [0x41]))).toBe("unsupported_security");
    expect(codeOf(withHeader("OFXHEADER: 100\nCOMPRESSION: GZIP\n", [0x41]))).toBe("unsupported_security");
    expect(codeOf(withHeader(`<?OFX OFXHEADER="200" SECURITY="TYPE1"?>`, [0x41]))).toBe("unsupported_security");
  });

  it("a card: pending rows are left out, an odd sign is counted and not turned", async () => {
    const s = parseOfx(fixture("card.qfx")).statements[0]!;
    expect(s).toMatchObject({ kind: "card", accountNumber: "4111000000004321", institutionId: "" });
    const mapped = await mapOfxBankRows(s, { today: TODAY });
    expect(mapped.rows.map((r) => [r.description, r.amountCents])).toEqual([["CORNER BISTRO", -8400n], ["PAYMENT THANK YOU", 50000n], ["ODD SIGN", 2000n]]);
    expect(mapped.warnings).toHaveLength(1);
    expect(mapped.warnings[0]).toMatch(/^1 row has a sign that does not fit/);
    expect(mapped.balance).toEqual({ date: "2026-10-15", amountCents: -34567n });
  });

  it("one id for two rows: each is told apart by its content; the same row twice is one row", async () => {
    const mapped = await mapOfxBankRows(parseOfx(fixture("repeated-fitids.ofx")).statements[0]!, { today: TODAY });
    expect(mapped.rows.map((r) => [r.description, r.amountCents, r.externalId.slice(0, 5)])).toEqual([["COFFEE", -450n, "ofx0:"], ["LUNCH", -900n, "ofx0:"], ["BUS", -300n, "ofx:F"], ["NO ID", -100n, "ofx0:"]]);
    expect(new Set(mapped.rows.map((r) => r.externalId)).size).toBe(4);
    expect(mapped.warnings).toHaveLength(3);
    // The same file gives the same ids.
    const again = await mapOfxBankRows(parseOfx(fixture("repeated-fitids.ofx")).statements[0]!, { today: TODAY });
    expect(again.rows).toEqual(mapped.rows);
    // Two rows without an id and with one content are two rows.
    const twins = await only(row("<DTPOSTED>20261002<TRNAMT>-1<NAME>BUS").repeat(2));
    expect(new Set(twins.rows.map((r) => r.externalId)).size).toBe(2);
  });

  it("a correction is listed with the row it names and not imported; CORRECTACTION alone is an ordinary row", async () => {
    const mapped = await mapOfxBankRows(parseOfx(fixture("corrections.ofx")).statements[0]!, { today: TODAY });
    expect(mapped.rows.map((r) => r.externalId)).toEqual(["ofx:N2"]);
    expect(mapped.corrections).toEqual([{ rowIndex: 0, date: "2026-10-02", amountCents: -4500n, description: "HARDWARE STORE", action: "REPLACE", correctsId: "ofx:F1" }]);
  });

  it("rows that cannot be read are reported with their number", async () => {
    const good = "<TRNTYPE>DEBIT<DTPOSTED>20261002<TRNAMT>-1<NAME>X<FITID>";
    const mapped = await only(
      [
        row(good + "ok"),
        row(good.replace("20261002", "20269902") + "a"),
        row(good.replace("-1", "1,234.56") + "b"),
        row(good.replace("-1", "0.001") + "c"),
        row(good.replace("20261002", "20261016") + "d"), // after today
        row(good + "e<CURRENCY><CURRATE>1.1<CURSYM>EUR</CURRENCY>"),
        row(good + "x".repeat(256)),
        row(good + "y".repeat(255)),
        row(good + "f<ORIGCURRENCY><CURRATE>1.1<CURSYM>EUR</ORIGCURRENCY>"),
      ].join(""),
    );
    expect(mapped.errors.map((e) => [e.rowIndex, e.code])).toEqual([[1, "unreadable_date"], [2, "unreadable_amount"], [3, "sub_cent"], [4, "future_date"], [5, "currency"], [6, "fitid_too_long"]]);
    expect(mapped.rows.map((r) => [r.rowIndex, r.note])).toEqual([[0, null], [7, null], [8, "Originally in EUR"]]);
  });

  it("a statement in another currency is refused, and an error status is passed on without markup", () => {
    const eur = parseOfx(enc(HEADER + bank("").replace("<CURDEF>USD", "<CURDEF>EUR"))).statements[0]!;
    expect(eur.refusal?.code).toBe("currency");
    const err = `${HEADER}<OFX><BANKMSGSRSV1><STMTTRNRS><STATUS><CODE>2000<SEVERITY>ERROR<MESSAGE>&lt;script&gt;General error</STATUS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(codeOf(enc(err))).toBe("no_statement");
    expect(() => parseOfx(enc(err))).toThrow("The institution reported an error (2000): General error");
  });
});

describe("the tokenizer", () => {
  const names = async (name: string) => (await only(row(`<TRNTYPE>DEBIT<DTPOSTED>20261002<TRNAMT>-1<FITID>1<NAME>${name}<MEMO>after`))).rows.map((r) => [r.description, r.memo]);
  it("text that is not markup stays text", async () => {
    expect(await names("AT&T")).toEqual([["AT&T", "after"]]);
    expect(await names("A < B & C")).toEqual([["A < B & C", "after"]]);
    expect(await names("5 <3 FLOWERS")).toEqual([["5 <3 FLOWERS", "after"]]);
    expect(await names("KIDS <A 12\n")).toEqual([["KIDS A 12", "after"]]); // not a tag; the sanitizer drops the "<" before a letter
    expect(await names("A&amp;amp;B")).toEqual([["A&amp;B", "after"]]); // decoded once
    expect(await names("A&#0;&#xD800;&#x110000;B&bogus;")).toEqual([["A\ufffd\ufffd&#x110000;B&bogus;", "after"]]);
    expect(await names("A<!-- hidden -->B")).toEqual([["AB", "after"]]);
  });

  it("an empty leaf is an empty value, known or not", async () => {
    const mapped = await only(row("<TRNTYPE>DEBIT<MEMO><INTU.THING><NEVERHEARD>\n<DTPOSTED>20261002<TRNAMT>-1<FITID>1<NAME>X"));
    expect(mapped.rows).toHaveLength(1);
  });

  it("vendor elements and attributes are ignored; an end tag that matches nothing is too", async () => {
    const mapped = await only(row(`<INTU.EXTRA><NAME>NOT THIS</INTU.EXTRA><TRNTYPE a="1">DEBIT</TRNTYPE></NOPE><DTPOSTED>20261002</DTPOSTED><TRNAMT>-1</TRNAMT><FITID>1</FITID><name>THIS</name>`));
    expect(mapped.rows[0]!.description).toBe("THIS");
  });

  it("an element called __PROTO__ is only a name", async () => {
    const mapped = await mapOfxBankRows(parseOfx(fixture("hostile-proto.ofx")).statements[0]!, { today: TODAY });
    expect(mapped.rows.map((r) => r.description)).toEqual(["COFFEE"]);
    expect(({} as Record<string, unknown>)["POLLUTED"]).toBeUndefined();
  });

  it("damaged and hostile files are refused", () => {
    expect(codeOf(fixture("hostile-depth.ofx"))).toBe("malformed");
    expect(codeOf(fixture("hostile-entity.ofx"))).toBe("malformed");
    expect(codeOf(fixture("hostile-cdata.ofx"))).toBe("malformed");
    expect(codeOf(fixture("hostile-truncated.ofx"))).toBe("malformed");
    expect(codeOf(fixture("request.ofx"))).toBe("ofx_request");
    expect(codeOf(enc(""))).toBe("not_ofx");
    expect(codeOf(enc("Date,Amount\n2026-10-01,5"))).toBe("not_ofx");
    expect(codeOf(enc(`${HEADER}<OFX></OFX>`))).toBe("no_statement");
  });

  /** The error, or each statement's refusal, of a file that ends after `length` characters. */
  const cutAt = (whole: string, length: number) => {
    try {
      const file = parseOfx(enc(whole.slice(0, length)));
      return file.statements.map((s) => s.refusal?.code ?? "ok").join(" ") + (file.warnings.some((w) => w.includes("ends early")) ? " early" : "");
    } catch (err) {
      return (err as OfxError).code;
    }
  };

  it("a statement the file does not finish is refused: its dates promise rows that are missing (Phase 6 review, OFX-2 and OFX-3)", () => {
    // It was read with a warning before; its range then made ledger rows look replaced, and "-277" of "-277.57" was an amount.
    const whole = HEADER + bank(row("<DTPOSTED>20261002<TRNAMT>-1<FITID>1<NAME>X") + row("<DTPOSTED>20261003<TRNAMT>-277.57<FITID>2<NAME>Y"));
    const end = whole.indexOf("</STMTRS>") + "</STMTRS>".length;
    expect(cutAt(whole, whole.length)).toBe("ok");
    for (let n = whole.indexOf("<STMTRS>") + "<STMTRS>".length; n < end; n++) expect(["cut_short", "malformed", "no_statement"], whole.slice(n - 12, n)).toContain(cutAt(whole, n));
    expect(cutAt(whole, whole.indexOf("</BANKTRANLIST>"))).toBe("cut_short");
    // Cut after it: nothing of the statement is missing.
    expect(cutAt(whole, end)).toBe("ok early");
    // Of two statements only the second is unfinished.
    const one = bank(row("<DTPOSTED>20261002<TRNAMT>-1<FITID>1<NAME>X")).replace(/^<OFX>|<\/OFX>$/g, "");
    const two = `${HEADER}<OFX>${one}${one}</OFX>`;
    expect(cutAt(two, two.lastIndexOf("</BANKTRANLIST>"))).toBe("ok cut_short");
    // The value the file ends in is not kept as if it were whole.
    const torn = parseOfx(enc(whole.slice(0, whole.indexOf("277.57") + 3))).statements[0]!;
    expect(torn.refusal?.message).toMatch(/Download it again/);
    expect(torn.rowCount).toBe(2);
  });

  it("an investment statement is refused when the file ends before its list of securities does (Phase 6 review, OFX-1)", () => {
    const whole = new TextDecoder().decode(fixture("investment.ofx"));
    expect(cutAt(whole, whole.length)).toBe("ok");
    const to = (tag: string) => whole.lastIndexOf(tag);
    expect(cutAt(whole, to("<SECLISTMSGSRSV1>"))).toBe("cut_short");
    expect(cutAt(whole, to("</SECINFO>"))).toBe("cut_short");
    expect(cutAt(whole, to("</SECLIST>"))).toBe("cut_short");
    expect(cutAt(whole, to("</SECLIST>") + "</SECLIST>".length)).toBe("ok early");
    // The same list missing from a file that is whole is only unnamed securities.
    expect(cutAt(whole.replace(/<SECLISTMSGSRSV1>[\s\S]*<\/SECLISTMSGSRSV1>/, ""), Infinity)).toBe("ok");
  });

  it("limits: size, elements, statements, rows", () => {
    expect(codeOf(new Uint8Array(OFX_LIMITS.bytes + 1))).toBe("too_large");
    expect(codeOf(enc(`${HEADER}<OFX>${"<A>1".repeat(1_000_001)}`))).toBe("too_large");
    const one = bank("").replace(/^<OFX>|<\/OFX>$/g, "");
    expect(parseOfx(enc(`<OFX>${one.repeat(50)}</OFX>`)).statements).toHaveLength(50);
    expect(codeOf(enc(`<OFX>${one.repeat(51)}</OFX>`))).toBe("too_large");
    expect(codeOf(enc(HEADER + bank("<STMTTRN><FITID>1</STMTTRN>".repeat(20_001))))).toBe("too_large");
  });

  const five = (unit: string) => HEADER + "<OFX>" + unit.repeat(Math.floor((OFX_LIMITS.bytes - 300) / unit.length));
  it.each([
    ["<", "no_statement"],
    ["<A ", "malformed"], // the last one ends inside a tag
    ["</", "no_statement"],
    ["<A>", "too_large"],
    ["&#", "no_statement"],
    ["<A></A>", "no_statement"],
    ["<![CDATA[x]]>", "no_statement"],
    ["<!-- -->", "no_statement"],
    ["<A>x</A>", "no_statement"],
    ["OFXHEADER:", "no_statement"],
  ])("5 MB of %s is read or refused in under 2 s of processor time", (unit, code) => {
    const bytes = enc(five(unit));
    // The parser is synchronous, so its cost is processor time; the clock on the wall would also
    // count what other processes take on a busy machine.
    const before = process.cpuUsage();
    expect(codeOf(bytes)).toBe(code);
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(2000);
  });
});

describe("investment statements", () => {
  const f8 = parseFixed8;
  const investment = () => parseOfx(fixture("investment.ofx")).statements[0]!;

  it("reads trades with their sign from the element, splits first within a day", async () => {
    const s = investment();
    expect(s).toMatchObject({ kind: "investment", institutionId: "example.com", accountNumber: "Z98765432", asOf: "2026-10-13", rowCount: 18, positionCount: 2 });
    const { trades, errors, skipped } = await mapOfxTrades(s, { today: TODAY });
    const brief = trades.map((t) => [t.externalId, t.date, t.sequence, t.type, t.ticker ?? t.cusip, t.quantity, t.price, t.amountCents, t.feeCents, t.warnings.join()]);
    expect(brief).toEqual([
      ["ofx:T0", "2026-09-02", 0, "transfer", null, null, null, 600000n, 0n, ""],
      // 100 × 50.00 + 25.00 = 5,025.00: 100 × 5000 + 2500 = 502500.
      ["ofx:T1", "2026-09-03", 0, "buy", "VTI", f8("100"), f8("50"), -502500n, 2500n, ""],
      ["ofx:T2:div", "2026-09-15", 0, "dividend", "VTI", null, null, 2000n, 0n, ""],
      ["ofx:T2:buy", "2026-09-15", 1, "reinvest", "VTI", f8("2"), f8("10"), -2000n, 0n, ""],
      ["ofx:T4", "2026-09-20", 0, "split", "VTI", null, null, 0n, 0n, ""],
      // 10 × 60.00 − 1.00 = 599.00; the file's UNITS are −10.
      ["ofx:T3", "2026-09-20", 1, "sell", "VTI", f8("10"), f8("60"), 59900n, 100n, ""],
      ["ofx:T5", "2026-09-25", 0, "dividend", "VTI", null, null, 1234n, 0n, ""],
      ["ofx:T6", "2026-09-26", 0, "dividend", "VTI", null, null, -100n, 0n, "reversal"],
      // A bond priced per 100: 995.00 ÷ 1000 = 0.995 a unit.
      ["ofx:T8", "2026-09-28", 0, "buy", "921937835", f8("1000"), f8("0.995"), -99500n, 0n, "amount_mismatch"],
      ["ofx:T9", "2026-09-29", 0, "transfer", "VTI", f8("5"), null, 0n, 0n, ""],
      ["ofx:T10", "2026-09-30", 0, "fee", "VTI", null, null, -700n, 0n, "sign_forced"],
      ["ofx:T11", "2026-09-30", 1, "interest", null, null, null, 42n, 0n, ""],
      ["ofx:T12", "2026-09-30", 2, "fee", null, null, null, -200n, 0n, ""],
      ["ofx:T17", "2026-10-05", 0, "transfer", null, null, null, -10000n, 0n, ""],
    ]);
    expect(trades.find((t) => t.externalId === "ofx:T4")).toMatchObject({ splitNum: 2, splitDen: 1 });
    expect(trades.find((t) => t.externalId === "ofx:T9")).toMatchObject({ transferDirection: "in", kind: "transfer_in" });
    expect(trades.find((t) => t.externalId === "ofx:T17")).toMatchObject({ transferDirection: "out", kind: "cash_out", rawDescription: "WIRE TO BANK" });
    // The nature of a capital gain survives in the description only.
    expect(trades.find((t) => t.externalId === "ofx:T5")!.rawDescription).toBe("Long-term capital gain Vanguard Total Stock Market ETF");
    expect(skipped.map((x) => x.rowIndex)).toEqual([13]);
    expect(errors.map((e) => [e.rowIndex, e.code])).toEqual([[7, "unsupported"], [14, "unsupported"], [15, "unsupported"], [16, "unsupported"]]);
    expect(errors[1]!.message).toBe("A return of capital of $8.00 cannot be imported; enter it by hand");
    expect(errors[2]!.message).toContain("-$250.00");
  });

  it("positions: the value as stated, the price dropped when it does not produce it, cash from the balance", () => {
    const m = mapOfxPositions(investment(), { today: TODAY });
    expect(m.asOf).toBe("2026-10-13");
    expect(m.errors).toEqual([]);
    expect(m.positions.map((p) => [p.rowIndex, p.ticker ?? p.cusip, p.quantity, p.price, p.valueCents, p.costBasisCents, p.isCash])).toEqual([
      [18, "VTI", f8("191"), f8("30"), 573000n, null, false],
      [19, "921937835", f8("1000"), f8("0.995"), 99500n, null, false],
      [20, "CASH", f8("380.76"), f8("1"), 38076n, null, true],
    ]);
    // 5,730.00 + 995.00 + 380.76
    expect(m.totalValueCents).toBe(710576n);
    expect(m.cash).toEqual({ availableCents: 38076n, positionsCents: 0n, choiceNeeded: false, used: "available" });
  });

  it("a sweep fund and AVAILCASH that differ: the household says which, never both; short and option positions are errors", () => {
    const s = parseOfx(fixture("investment-sweep.ofx")).statements[0]!;
    const asked = mapOfxPositions(s, { today: TODAY });
    expect(asked.cash).toEqual({ availableCents: 75000n, positionsCents: 50000n, choiceNeeded: true, used: null });
    expect(asked.errors.map((e) => [e.rowIndex, e.code])).toEqual([[2, "unsupported"], [3, "unsupported"]]);
    expect(asked.warnings).toEqual(["The statement shows a margin balance of -$40.00, which is not added to the positions."]);
    expect(mapOfxPositions(s, { today: TODAY, cashChoice: "positions" }).totalValueCents).toBe(350000n);
    const available = mapOfxPositions(s, { today: TODAY, cashChoice: "available" });
    expect(available.totalValueCents).toBe(375000n);
    expect(available.positions.map((p) => p.ticker)).toEqual(["VTI", "CASH"]);
  });

  it("a statement without a position list says nothing about positions, whatever cash it names", () => {
    const text = new TextDecoder().decode(fixture("investment.ofx"));
    const without = text.slice(0, text.indexOf("<INVPOSLIST>")) + text.slice(text.indexOf("</INVPOSLIST>") + 13);
    expect(mapOfxPositions(parseOfx(enc(without)).statements[0]!, { today: TODAY })).toMatchObject({ asOf: null, positions: [] });
    expect(mapOfxPositions(investment(), { today: "2026-10-12" })).toMatchObject({ asOf: null, positions: [] });
  });

  it("a split without a ratio takes the household's; without one it is an error", async () => {
    const text = new TextDecoder().decode(fixture("investment.ofx")).replace(/<NUMERATOR>2\r\n<DENOMINATOR>1\r\n/, "");
    const s = parseOfx(enc(text)).statements[0]!;
    expect((await mapOfxTrades(s, { today: TODAY })).errors.map((e) => e.code)).toContain("split_ratio_required");
    const chosen = await mapOfxTrades(s, { today: TODAY, choices: [{ rowIndex: 4, split: { num: 3, den: 2 } }] });
    expect(chosen.trades.find((t) => t.type === "split")).toMatchObject({ splitNum: 3, splitDen: 2 });
  });
});
