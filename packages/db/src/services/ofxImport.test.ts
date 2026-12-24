import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mapCsvRows, mapOfxBankRows, parseOfx, type CsvMappingInput, type IsoDate } from "@meridian/shared";
import { account, auditLog, balanceSnapshot, connection, importLog, transaction, transactionAlias } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import type { AuditContext } from "./audit.js";
import { importCsvFile, importCsvRows, listImports, matchCsvFile } from "./csvImport.js";
import { undoImport } from "./importUndo.js";
import { ingestTransactions, type IncomingTransaction } from "./ingest.js";
import { importOfxBankRows, matchOfxBankRows, rememberOfxAccount, suggestedOfxAccounts, type ImportOfxBankInput } from "./ofxImport.js";

const TODAY = "2026-10-15";
const AUDIT: AuditContext = { userId: null, batchId: "00000000-0000-4000-8000-0000000006f0" };
type Row = [fitId: string, date: string, amount: string, name: string, extra?: string];

/** One bank statement written the way a bank writes it (unclosed leaves). */
function statement(rows: readonly Row[], start = "20261001", end = "20261015") {
  const body = rows.map(([id, date, amount, name, extra = ""]) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${date}<TRNAMT>${amount}${id ? `<FITID>${id}` : ""}${extra}<NAME>${name}</STMTTRN>`).join("");
  return parseOfx(new TextEncoder().encode(`OFXHEADER:100\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKTRANLIST><DTSTART>${start}<DTEND>${end}${body}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`)).statements[0]!;
}

/** Phase 6, lane O step O2: docs/design/phase-6/polish.md §2.6. */
describe.skipIf(!TEST_DATABASE_URL)("OFX bank and card statements", () => {
  let t: TestDb;
  let n = 0;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  const newAccount = async (values: Partial<typeof account.$inferInsert> = {}) =>
    (await t.db.insert(account).values({ name: `Account ${++n}`, type: "checking", taxTreatment: "none", ...values }).returning({ id: account.id }))[0]!.id;
  const newLog = async (accountId: string, kind: "ofx" | "csv" = "ofx") => (await t.db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId } }).returning({ id: importLog.id }))[0]!.id;
  const importRows = async (accountId: string, rows: readonly Row[], opts: { start?: string; end?: string } & Partial<ImportOfxBankInput> = {}) => {
    const s = statement(rows, opts.start, opts.end);
    const mapping = await mapOfxBankRows(s, { today: TODAY });
    const importLogId = await newLog(accountId);
    const { start: _s, end: _e, ...rest } = opts;
    return { importLogId, result: await importOfxBankRows(t.db, { accountId, mapping, range: s, importLogId, today: TODAY, ...rest }) };
  };
  const preview = async (accountId: string, rows: readonly Row[], start?: string, end?: string) => {
    const s = statement(rows, start, end);
    return matchOfxBankRows(t.db, accountId, await mapOfxBankRows(s, { today: TODAY }), s);
  };
  const ledger = async (accountId: string) =>
    (await t.db.select().from(transaction).where(eq(transaction.accountId, accountId)).orderBy(asc(transaction.date), asc(transaction.amountCents), asc(transaction.externalId))).map((r) => [r.externalId, r.date, r.amountCents, r.rawDescription]);
  const aliases = async (accountId: string) => (await t.db.select().from(transactionAlias).where(eq(transactionAlias.accountId, accountId)).orderBy(asc(transactionAlias.externalId))).map((a) => a.externalId);
  const feedRow = (externalId: string, date: IsoDate, amountCents: bigint, description: string): IncomingTransaction => ({ externalId, date, amountCents, description, pending: false, postedAt: new Date(`${date}T18:00:00Z`) });

  it("case 1: a row the feed has on another day is probably the same purchase, and gets an alias, not a second row", async () => {
    const conn = (await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id }))[0]!.id;
    const id = await newAccount({ connectionId: conn, externalId: "EXT-1" });
    await ingestTransactions(t.db, [feedRow("T1", "2026-10-12", -4500n, "AMAZON")], { accountId: id, source: "simplefin", rules: [] });
    const rows: Row[] = [["A1", "20261013", "-45.00", "AMAZON"]];
    // Derivation (Phase 6 review, OFX-5; it was a duplicate before): the statement covers 1 to 15 October, so it lists the
    // feed's purchase of the 12th. None of its rows is of the 12th; the one of the 13th has the amount and the text, one day
    // away. Another day is no proof, so it is a suspect: 0 created, and "import anyway" would add it.
    const seen = await preview(id, rows);
    expect([seen.duplicates.size, [...seen.suspects].map(([ext, row]) => [ext, row.externalId])]).toEqual([0, [["ofx:A1", "T1"]]]);
    const { result } = await importRows(id, rows);
    expect(result).toMatchObject({ created: 0, duplicates: 0, suspects: 1 });
    expect(await ledger(id)).toEqual([["T1", "2026-10-12", -4500n, "AMAZON"]]);
    expect(await aliases(id)).toEqual(["ofx:A1"]);
    // The bank gives the purchase a new id in the next download: still the feed's row, although its day is another one.
    const renumbered = await importRows(id, [["B7", "20261013", "-45.00", "AMAZON"]]);
    expect(renumbered.result).toMatchObject({ created: 0, duplicates: 0, suspects: 1 });
    expect(await ledger(id)).toHaveLength(1);
  });

  it("case 2: the ledger's id is in the file, so the second coffee of the day is new", async () => {
    const id = await newAccount();
    await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"]]);
    const { result } = await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"], ["F2", "20261001", "-4.50", "COFFEE"]]);
    expect(result).toMatchObject({ created: 1, updated: 0, duplicates: 0, suspects: 0 });
    expect((await ledger(id)).map((r) => r[0])).toEqual(["ofx:F1", "ofx:F2"]);
  });

  it("case 3: the file covers the day and lists only another id: a suspect, imported only when asked", async () => {
    const id = await newAccount();
    await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"]]);
    const rows: Row[] = [["F9", "20261001", "-4.50", "Coffee "]];
    const seen = await preview(id, rows, "20260915");
    expect(seen.duplicates.size).toBe(0);
    expect([...seen.suspects].map(([ext, row]) => [ext, row.externalId])).toEqual([["ofx:F9", "ofx:F1"]]);
    const { result, importLogId } = await importRows(id, rows, { start: "20260915" });
    expect(result).toMatchObject({ created: 0, duplicates: 0, suspects: 1 });
    expect(await aliases(id)).toEqual(["ofx:F9"]);
    // Undone, the id is forgotten, and "import anyway" makes a row of it.
    expect(await undoImport(t.db, importLogId, AUDIT)).toMatchObject({ removed: 0, forgotten: 1 });
    const anyway = await importRows(id, rows, { start: "20260915", importSuspects: true });
    expect(anyway.result).toMatchObject({ created: 1, suspects: 0 });
    expect(await ledger(id)).toHaveLength(2);
  });

  it("case 4: another date is another purchase, and a day the file does not cover proves nothing", async () => {
    const id = await newAccount();
    await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"]]);
    const { result } = await importRows(id, [["F9", "20261002", "-4.50", "COFFEE"]], { start: "20261002" });
    expect(result).toMatchObject({ created: 1, suspects: 0 });
    // F1's day is before this file's range, although the bank listed a row of that day.
    expect((await preview(id, [["F8", "20261001", "-4.50", "COFFEE"]], "20261002")).suspects.size).toBe(0);
  });

  it("case 5: one id for two purchases gives two rows, and the file twice adds nothing", async () => {
    const id = await newAccount();
    const rows: Row[] = [["F1", "20261001", "-4.50", "COFFEE"], ["F1", "20261001", "-9.00", "LUNCH"]];
    expect((await importRows(id, rows)).result.created).toBe(2);
    expect((await ledger(id)).every((r) => String(r[0]).startsWith("ofx0:"))).toBe(true);
    expect((await importRows(id, rows)).result).toMatchObject({ created: 0, updated: 0, duplicates: 0, suspects: 0 });
    // A row without an id next to the same row with one: two purchases, also the second time.
    const twins: Row[] = [["G1", "20261003", "-3.00", "BUS"], ["", "20261003", "-3.00", "BUS"]];
    expect((await importRows(id, twins)).result.created).toBe(2);
    expect((await importRows(id, twins)).result.created).toBe(0);
    const third = await importRows(id, [["G1", "20261003", "-3.00", "BUS"], ["", "20261003", "-3.00", "BUS", "<MEMO>second ride"]]);
    expect(third.result).toMatchObject({ created: 1 });
  });

  it("two rows renumbered at once are matched one to one; a third is new", async () => {
    const id = await newAccount();
    await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"], ["F2", "20261001", "-4.50", "COFFEE"]]);
    const { result } = await importRows(id, ["H1", "H2", "H3"].map((f): Row => [f, "20261001", "-4.50", "COFFEE"]));
    expect(result).toMatchObject({ created: 1, suspects: 2 });
  });

  it("a CSV and then an OFX file of the same period add nothing", async () => {
    const id = await newAccount();
    const mapping: CsvMappingInput = { hasHeader: true, date: { column: "Date", format: "YYYY-MM-DD" }, description: { column: "Description" }, amount: { mode: "single", column: "Amount" } };
    const csv = await mapCsvRows(
      [["Date", "Description", "Amount"], ["2026-10-01", "KING SOOPERS #0123", "-45.32"], ["2026-10-01", "COFFEE", "-4.50"], ["2026-10-01", "COFFEE", "-4.50"], ["2026-10-05", "ACME PAYROLL", "1500.00"]],
      mapping,
    );
    expect((await importCsvRows(t.db, { accountId: id, rows: csv.rows, importLogId: await newLog(id, "csv") })).created).toBe(4);
    const before = await ledger(id);
    const rows: Row[] = [["1", "20261001", "-45.32", "KING SOOPERS #0123"], ["2", "20261001", "-4.50", "COFFEE"], ["3", "20261001", "-4.50", "COFFEE"], ["4", "20261005", "1500.00", "ACME PAYROLL"]];
    expect((await preview(id, rows)).duplicates.size).toBe(4);
    const { result } = await importRows(id, rows);
    expect(result).toMatchObject({ created: 0, duplicates: 4, suspects: 0 });
    expect(await ledger(id)).toEqual(before);
    expect((await importRows(id, rows)).result.created).toBe(0);
  });

  it("a CSV that dates a row by another day: probably there, one to one, and only within the days the statement covers", async () => {
    const id = await newAccount();
    const mapping: CsvMappingInput = { hasHeader: true, date: { column: "Date", format: "YYYY-MM-DD" }, description: { column: "Description" }, amount: { mode: "single", column: "Amount" } };
    // The CSV has the purchase days; the statement the posting days. The coffee of 30 September is before the statement.
    const csv = await mapCsvRows([["Date", "Description", "Amount"], ["2026-09-30", "COFFEE", "-4.50"], ["2026-10-02", "COFFEE", "-4.50"], ["2026-10-04", "ACME PAYROLL", "1500.00"], ["2026-10-04", "BOOKS", "-20.00"]], mapping);
    await importCsvRows(t.db, { accountId: id, rows: csv.rows, importLogId: await newLog(id, "csv") });
    const before = await ledger(id);
    const rows: Row[] = [
      ["1", "20261001", "-4.50", "COFFEE"], // a day from both; the first is outside the statement, the second is row 2's
      ["2", "20261002", "-4.50", "COFFEE"],
      ["3", "20261006", "1500.00", "ACME PAYROLL"], // two days later
      ["4", "20261010", "-20.00", "BOOKS"], // six days later: another purchase
      ["", "20261005", "-20.00", "BOOKS"], // no bank id, one day later
    ];
    const seen = await preview(id, rows);
    expect([...seen.duplicates]).toEqual(["ofx:2"]);
    expect([...seen.suspects].map(([ext, row]) => [ext.slice(0, 5), row.date]).sort()).toEqual([["ofx0:", "2026-10-04"], ["ofx:3", "2026-10-04"]]);
    const { result, importLogId } = await importRows(id, rows);
    expect(result).toMatchObject({ created: 2, duplicates: 1, suspects: 2 });
    expect((await ledger(id)).filter((r) => String(r[0]).startsWith("ofx")).map((r) => [r[0], r[1]])).toEqual([["ofx:1", "2026-10-01"], ["ofx:4", "2026-10-10"]]);
    // The file again: everything is known by its id now. Undone, the ledger is what it was.
    expect((await importRows(id, rows)).result).toMatchObject({ created: 0, suspects: 0, duplicates: 3 });
    await undoImport(t.db, importLogId, AUDIT);
    expect(await ledger(id)).toEqual(before);
    // Asked to, it imports them.
    expect((await importRows(id, rows, { importSuspects: true })).result).toMatchObject({ suspects: 0 });
  });

  describe("a purchase under another day (Phase 6 review, OFX-5 and OFX-6)", () => {
    const day = (d: number) => `202610${String(d).padStart(2, "0")}`;
    const iso = (d: number) => `2026-10-${String(d).padStart(2, "0")}`;
    const coffees = (days: readonly number[], pre = "C"): Row[] => days.map((d) => [`${pre}${d}`, day(d), "-4.50", "COFFEE SHOP DENVER"]);
    const mapping: CsvMappingInput = { hasHeader: true, date: { column: "Date", format: "YYYY-MM-DD" }, description: { column: "Description" }, amount: { mode: "single", column: "Amount" } };
    const csvOf = async (lines: ReadonlyArray<[number, string, string]>) => (await mapCsvRows([["Date", "Description", "Amount"], ...lines.map(([d, name, amount]) => [iso(d), name, amount])], mapping)).rows;
    const feed = (id: string, items: readonly IncomingTransaction[]) => ingestTransactions(t.db, items, { accountId: id, source: "simplefin", rules: [] });

    it("a coffee every morning: the feed has the 1st to the 5th, the statement the 4th to the 8th, so three are new", async () => {
      const id = await newAccount();
      await feed(id, [1, 2, 3, 4, 5].map((d) => feedRow(`S${d}`, iso(d), -450n, "COFFEE SHOP DENVER")));
      const rows = coffees([4, 5, 6, 7, 8]);
      // The 4th and 5th are the feed's by their day. The 6th to 8th are one to five days from the 1st to 3rd, which are before
      // the statement and have neighbours of their own: nothing says they are the same (they were counted as duplicates before).
      const seen = await preview(id, rows, day(4), day(8));
      expect([[...seen.duplicates].sort(), seen.suspects.size]).toEqual([["ofx:C4", "ofx:C5"], 0]);
      expect((await importRows(id, rows, { start: day(4), end: day(8) })).result).toMatchObject({ created: 3, duplicates: 2, suspects: 0 });
      expect(await ledger(id)).toHaveLength(8);
      // The same with a CSV first.
      const other = await newAccount();
      await importCsvFile(t.db, { accountId: other, rows: await csvOf([1, 2, 3, 4, 5].map((d) => [d, "COFFEE SHOP DENVER", "-4.50"])) });
      expect((await importRows(other, rows, { start: day(4), end: day(8) })).result).toMatchObject({ created: 3, duplicates: 2, suspects: 0 });
    });

    it("on each side of the statement's first day: a suspect only when both rows are alone", async () => {
      const id = await newAccount();
      await feed(id, [feedRow("S1", "2026-09-30", -8000n, "ACME INSURANCE"), feedRow("S2", "2026-09-29", -450n, "COFFEE SHOP"), feedRow("S3", "2026-09-30", -450n, "COFFEE SHOP")]);
      const rows: Row[] = [["1", day(1), "-80.00", "ACME INSURANCE"], ["2", day(2), "-4.50", "COFFEE SHOP"], ["3", day(12), "-80.00", "ACME INSURANCE"]];
      // The insurance of the 1st: the only 80.00 within 5 days in the ledger and in the file. The coffee has two rows near it. The insurance of the 12th is 12 days away.
      expect([...(await preview(id, rows)).suspects].map(([ext, row]) => [ext, row.externalId])).toEqual([["ofx:1", "S1"]]);
      expect((await importRows(id, rows)).result).toMatchObject({ created: 2, duplicates: 0, suspects: 1 });
    });

    it("'import anyway' imports a suspect of another day (it stayed a duplicate before)", async () => {
      const id = await newAccount();
      await feed(id, [feedRow("S1", iso(5), -4500n, "AMAZON")]);
      const rows: Row[] = [["1", day(7), "-45.00", "AMAZON"]];
      expect((await preview(id, rows)).suspects.size).toBe(1);
      expect((await importRows(id, rows, { importSuspects: true })).result).toMatchObject({ created: 1, duplicates: 0, suspects: 0 });
      expect(await ledger(id)).toHaveLength(2);
      // By the day the feed says it posted, it is the same row for certain.
      const posted = await newAccount();
      await feed(posted, [{ ...feedRow("S1", iso(5), -4500n, "AMAZON"), postedAt: new Date("2026-10-07T18:00:00Z") }]);
      expect((await importRows(posted, rows, { importSuspects: true })).result).toMatchObject({ created: 0, duplicates: 1 });
    });

    it("a charge the feed has pending, which the statement has posted with its tip, is a suspect", async () => {
      const id = await newAccount();
      await feed(id, [{ externalId: "P1", date: iso(2), amountCents: -5000n, description: "TAPHOUSE DENVER", pending: true }]);
      const { result } = await importRows(id, [["1", day(9), "-60.00", "TAPHOUSE DENVER"]]);
      expect(result).toMatchObject({ created: 0, suspects: 1 });
    });

    it("a CSV after the statement: the row under another day is a suspect, imported when asked, and undo forgets it", async () => {
      const id = await newAccount();
      await importRows(id, [["1", day(3), "-30.00", "GROCERY MART 12"], ["2", day(6), "-9.00", "LUNCH"]]);
      const before = await ledger(id);
      // The CSV has the purchase days. 30.00 is a day off, so the ledger got it twice before; LUNCH is the same day; the book is new.
      const rows = await csvOf([[2, "GROCERY MART 12", "-30.00"], [6, "LUNCH", "-9.00"], [8, "BOOKS", "-12.00"]]);
      const seen = await matchCsvFile(t.db, id, rows);
      expect([seen.duplicates.size, [...seen.suspects.values()].map((r) => r.externalId)]).toEqual([1, ["ofx:1"]]);
      const importLogId = await newLog(id, "csv");
      expect(await importCsvFile(t.db, { accountId: id, rows, importLogId })).toMatchObject({ created: 1, duplicates: 1, suspects: 1 });
      expect(await undoImport(t.db, importLogId, AUDIT)).toMatchObject({ removed: 1, forgotten: 2 });
      expect(await ledger(id)).toEqual(before);
      expect(await importCsvFile(t.db, { accountId: id, rows, importSuspects: true })).toMatchObject({ created: 2, duplicates: 1, suspects: 0 });
    });

    it("CSV files among themselves are compared as before: another day is another row", async () => {
      const id = await newAccount();
      await importCsvFile(t.db, { accountId: id, rows: await csvOf([[2, "GROCERY MART 12", "-30.00"]]) });
      expect(await importCsvFile(t.db, { accountId: id, rows: await csvOf([[3, "GROCERY MART 12", "-30.00"]]) })).toMatchObject({ created: 1, suspects: 0 });
    });
  });

  describe("a bank id used again (Phase 6 review, OFX-4)", () => {
    it("a bank that numbers each file from 1: another purchase is a row of its own, every time the file is read", async () => {
      const id = await newAccount();
      await importRows(id, [["1", "20260901", "-4.50", "COFFEE"], ["2", "20260902", "-8.00", "LUNCH"]], { start: "20260901", end: "20260930" });
      const october: Row[] = [["1", "20261001", "-77.00", "SHOES"], ["2", "20261002", "-12.00", "BOOKS"]];
      const seen = await preview(id, october);
      expect([seen.reused.size, seen.changed.size, seen.duplicates.size, seen.suspects.size]).toEqual([2, 0, 0, 0]);
      const first = await importRows(id, october);
      // Before, September's two rows were rewritten to October's: 0 created, 2 updated.
      expect(first.result).toMatchObject({ created: 2, updated: 0, duplicates: 0 });
      expect((await ledger(id)).map((r) => r.slice(1))).toEqual([["2026-09-01", -450n, "COFFEE"], ["2026-09-02", -800n, "LUNCH"], ["2026-10-01", -7700n, "SHOES"], ["2026-10-02", -1200n, "BOOKS"]]);
      expect((await importRows(id, october)).result).toMatchObject({ created: 0, updated: 0, suspects: 0 });
      // November's 1 is a third purchase, and September's file still knows its own rows.
      expect((await importRows(id, [["1", "20261014", "-3.00", "BUS"]], { start: "20261010" })).result).toMatchObject({ created: 1, updated: 0 });
      expect((await importRows(id, [["1", "20260901", "-4.50", "COFFEE"]], { start: "20260901", end: "20260930" })).result).toMatchObject({ created: 0, updated: 0 });
      expect(await ledger(id)).toHaveLength(5);
      // With the other sign it is the same row, turned.
      expect(await undoImport(t.db, first.importLogId, AUDIT)).toMatchObject({ removed: 2 });
    });

    it("one thing changed under an id is the bank's correction: shown as changed, and undone", async () => {
      const id = await newAccount();
      await importRows(id, [["1", "20261001", "-40.00", "TAPHOUSE"], ["2", "20261002", "-8.00", "LUNCH"], ["3", "20261003", "-9.00", "POS DEBIT 0034"], ["4", "20261004", "-1.00", "BUS"]]);
      const before = await ledger(id);
      // 1: a tip. 2: posted two days later. 3: a readable name. 4: as it was.
      const rows: Row[] = [["1", "20261001", "-48.00", "TAPHOUSE"], ["2", "20261004", "-8.00", "LUNCH"], ["3", "20261003", "-9.00", "CORNER BAKERY"], ["4", "20261004", "-1.00", "BUS"]];
      const seen = await preview(id, rows);
      expect([[...seen.changed].sort(), seen.reused.size, seen.duplicates.size]).toEqual([["ofx:1", "ofx:2", "ofx:3"], 0, 4]);
      const { result, importLogId } = await importRows(id, rows);
      expect(result).toMatchObject({ created: 0, updated: 3 });
      expect((await ledger(id)).map((r) => [r[0], r[2]])).toEqual([["ofx:1", -4800n], ["ofx:3", -900n], ["ofx:2", -800n], ["ofx:4", -100n]]);
      // A later import changes one again: that one stays as it is, the other two come back.
      await importRows(id, [["1", "20261001", "-50.00", "TAPHOUSE"]]);
      expect(await undoImport(t.db, importLogId, AUDIT)).toMatchObject({ removed: 0, rowsRestored: 2 });
      expect(await ledger(id)).toEqual(before.map((r) => (r[0] === "ofx:1" ? ["ofx:1", "2026-10-01", -5000n, "TAPHOUSE"] : r)));
    });

    it("two things changed is another purchase", async () => {
      const id = await newAccount();
      await importRows(id, [["1", "20261001", "-4.50", "COFFEE"]]);
      for (const other of [["1", "20261002", "-5.10", "COFFEE"], ["1", "20261001", "-9.00", "LUNCH"], ["1", "20261002", "-4.50", "LUNCH"], ["1", "20261012", "-4.50", "COFFEE"]] as Row[]) {
        expect((await preview(id, [other], "20261001")).reused.size, other.join(" ")).toBe(1);
      }
    });

    it("an id kept for the feed's row: the same amount near its day is that row, anything else is not", async () => {
      const id = await newAccount();
      await ingestTransactions(t.db, [feedRow("S1", "2026-09-02", -4500n, "AMZN MKTP US")], { accountId: id, source: "simplefin", rules: [] });
      await importRows(id, [["1", "20260902", "-45.00", "AMZN MKTP"]], { start: "20260901", end: "20260930" });
      expect(await aliases(id)).toEqual(["ofx:1"]);
      expect((await preview(id, [["1", "20260902", "-45.00", "AMZN MKTP"]], "20260901", "20260930")).duplicates.size).toBe(1);
      expect((await importRows(id, [["1", "20261002", "-20.00", "SHOES"]])).result).toMatchObject({ created: 1, duplicates: 0 });
    });
  });

  it("a correction names the ledger's row and changes nothing", async () => {
    const id = await newAccount();
    await importRows(id, [["F1", "20261002", "-40.00", "HARDWARE STORE"]]);
    const rows: Row[] = [["N1", "20261002", "-45.00", "HARDWARE STORE", "<CORRECTFITID>F1<CORRECTACTION>REPLACE"]];
    const seen = await preview(id, rows);
    expect(seen.corrected.get("ofx:F1")).toMatchObject({ amountCents: -4000n });
    expect((await importRows(id, rows)).result.created).toBe(0);
    expect(await ledger(id)).toEqual([["ofx:F1", "2026-10-02", -4000n, "HARDWARE STORE"]]);
  });

  describe("the statement's balance", () => {
    const balanceOf = async (id: string) => (await t.db.select({ balanceCents: account.balanceCents, balanceDate: account.balanceDate }).from(account).where(eq(account.id, id)))[0];
    const days = async (id: string) => (await t.db.select().from(balanceSnapshot).where(eq(balanceSnapshot.accountId, id)).orderBy(asc(balanceSnapshot.date))).map((b) => [b.date, b.balanceCents, b.source]);

    it("is recorded for its day, and undo puts back what was there", async () => {
      // An account with a balance and no row for it, as an account made by hand long ago.
      const id = await newAccount({ balanceCents: 100n, balanceDate: "2026-09-01" });
      const { result, importLogId } = await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"]], { balance: { date: "2026-10-15", amountCents: 123456n } });
      expect(result.balanceWritten).toBe(true);
      expect(await balanceOf(id)).toEqual({ balanceCents: 123456n, balanceDate: "2026-10-15" });
      expect(await undoImport(t.db, importLogId, AUDIT)).toEqual({ removed: 1, rowsRestored: 0, forgotten: 0, positionsRestored: false, balanceRestored: true });
      expect(await balanceOf(id)).toEqual({ balanceCents: 100n, balanceDate: "2026-09-01" });
      expect(await days(id)).toEqual([]);
      expect(await ledger(id)).toEqual([]);
      const log = (await t.db.select().from(auditLog).where(eq(auditLog.entityId, importLogId)))[0];
      expect(log).toMatchObject({ entity: "import_log", action: "delete" });
    });

    it("does not replace one typed by hand, and undo leaves one changed since", async () => {
      const id = await newAccount();
      await t.db.insert(balanceSnapshot).values({ accountId: id, date: "2026-10-15", balanceCents: 5n, source: "manual" });
      const kept = await importRows(id, [["F1", "20261001", "-4.50", "COFFEE"]], { balance: { date: "2026-10-15", amountCents: 9n } });
      expect(kept.result.balanceWritten).toBe(false);
      expect(await days(id)).toEqual([["2026-10-15", 5n, "manual"]]);
      const written = await importRows(id, [["F2", "20261002", "-4.50", "TEA"]], { balance: { date: "2026-10-14", amountCents: 9n } });
      await t.db.update(balanceSnapshot).set({ balanceCents: 11n, source: "manual" }).where(eq(balanceSnapshot.date, "2026-10-14"));
      expect(await undoImport(t.db, written.importLogId, AUDIT)).toMatchObject({ removed: 1, balanceRestored: false });
      expect(await days(id)).toEqual([["2026-10-14", 11n, "manual"], ["2026-10-15", 5n, "manual"]]);
    });

    it("is refused for an account with a feed and for a loan that would be owed to the household; nothing is imported then", async () => {
      const conn = (await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id }))[0]!.id;
      const fed = await newAccount({ connectionId: conn, externalId: "EXT-9" });
      const loan = await newAccount({ type: "loan" });
      const balance = { date: "2026-10-15", amountCents: 100n };
      await expect(importRows(fed, [["F1", "20261001", "-4.50", "COFFEE"]], { balance })).rejects.toMatchObject({ status: 409, code: "feed_account" });
      await expect(importRows(loan, [["F1", "20261001", "-4.50", "COFFEE"]], { balance })).rejects.toMatchObject({ status: 400, code: "debt_balance_positive" });
      expect(await ledger(fed)).toEqual([]);
    });
  });

  it("the account is suggested by the latest import of the same statement account that was not undone", async () => {
    const [a, b] = [await newAccount(), await newAccount()];
    const first = await importRows(a, [["F1", "20261001", "-4.50", "COFFEE"]]);
    await rememberOfxAccount(t.db, first.importLogId, "key-1");
    const second = await importRows(b, [["F1", "20261001", "-4.50", "COFFEE"]]);
    await rememberOfxAccount(t.db, second.importLogId, "key-1");
    expect(await suggestedOfxAccounts(t.db, ["key-1", "key-2"])).toEqual(new Map([["key-1", b]]));
    await undoImport(t.db, second.importLogId, AUDIT);
    expect(await suggestedOfxAccounts(t.db, ["key-1"])).toEqual(new Map([["key-1", a]]));
    expect((await listImports(t.db)).find((h) => h.id === second.importLogId)).toMatchObject({ kind: "ofx", accountId: b, rowsHeld: 0, undoable: true });
    expect((await listImports(t.db, 25, ["csv"])).every((h) => h.kind === "csv")).toBe(true);
  });
});
