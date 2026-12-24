import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mapCsvRows, mapOfxBankRows, parseOfx, type CsvMappingInput, type IsoDate } from "@meridian/shared";
import { account, auditLog, balanceSnapshot, connection, importLog, transaction, transactionAlias } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import type { AuditContext } from "./audit.js";
import { importCsvRows, listImports } from "./csvImport.js";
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

  it("case 1: a row the feed has gets an alias, not a second row", async () => {
    const conn = (await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id }))[0]!.id;
    const id = await newAccount({ connectionId: conn, externalId: "EXT-1" });
    await ingestTransactions(t.db, [feedRow("T1", "2026-10-12", -4500n, "AMAZON")], { accountId: id, source: "simplefin", rules: [] });
    const rows: Row[] = [["A1", "20261013", "-45.00", "AMAZON"]];
    expect([...(await preview(id, rows)).duplicates]).toEqual(["ofx:A1"]);
    const { result } = await importRows(id, rows);
    expect(result).toMatchObject({ created: 0, duplicates: 1, suspects: 0 });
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
      expect(await undoImport(t.db, importLogId, AUDIT)).toEqual({ removed: 1, forgotten: 0, positionsRestored: false, balanceRestored: true });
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
