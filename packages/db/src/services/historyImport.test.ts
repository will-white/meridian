import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addMonthsClamped, guessHistoryMapping, mapHistoryRows, mapOfxBankRows, parseCsv, type HistoryAccountChoice, type HistoryMapping, type HistoryOptions, type MappedRow } from "@meridian/shared";
import { account, category, categoryGroup, connection, householdSetting, importLog, payee, rule, split, tag, transaction, transactionAlias } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { linkFeedAccount } from "./accounts.js";
import type { AuditContext } from "./audit.js";
import { importCsvFile, matchCsvFile } from "./csvImport.js";
import { historyCategories, historyNames, matchHistory, runHistoryImport, suggestAccount, suggestCategory, uniqueNames } from "./historyImport.js";
import { previewImportUndo, undoImport } from "./importUndo.js";
import { ingestTransactions, type IncomingTransaction } from "./ingest.js";
import { importOfxBankRows } from "./ofxImport.js";
import { getPlan } from "./plan.js";
import { runRecurringDetection } from "./recurring.js";
import { incomeSpendingReport, spendingReport, subscriptionsReport } from "./reports.js";
import { computeBaseline } from "./retirementBaseline.js";
import { updateTransaction } from "./transactions.js";

const TODAY = "2026-10-15";
const NOW = new Date("2026-10-15T18:00:00Z");
const AUDIT: AuditContext = { userId: null, batchId: "00000000-0000-4000-8000-0000000007c1" };

const HEAD = "Date,Account,Merchant,Original Statement,Group,Category,Tags,Notes,Status,Excluded,Amount";
/** Fourteen payments of 10.99 on the 5th, August 2025 to September 2026. */
const STREAM = Array.from({ length: 14 }, (_, i) => `${addMonthsClamped("2025-08-05", i)},Everyday,Streamly,STREAMLY.TV 88,Fun,Streaming,,,posted,,-10.99`);
const FILE = [
  HEAD,
  ...STREAM,
  "2026-03-10,Everyday,River Market,RIVER MKT 0231,Food,Groceries,trip,,posted,,-60.00",
  "2026-03-10,Everyday,River Market,RIVER MKT 0231,Home,Household,,,posted,,-24.50",
  "2026-05-02,Everyday,Move to savings,ONLINE TRANSFER,,Transfer,,,posted,,-100.00",
  "2026-05-03,Rainy Day Savings,From checking,ONLINE TRANSFER IN,,Transfer,,,posted,,100.00",
  "2026-06-20,Everyday,Old club,CLUB 9,Fun,Club,,,posted,true,-50.00",
  "2026-09-15,Everyday,Acme Works,ACME PAYROLL,Income,Paycheck,,September,posted,,2000.00",
  "2026-10-01,Everyday,River Market,RIVER MKT 0231,Food,Groceries,,,posted,,-84.50",
  "2026-10-06,Everyday,Morning coffee,,Food,Cafes,,,posted,,-4.00",
  "2026-10-14,Everyday,Shoes,SHOE CO,Fun,Club,,,pending,,-80.00",
  "2026-11-01,Everyday,Rent,RENT,Home,Household,,,posted,,-900.00",
].join("\n");

/** Improvements, import lane: another app's history. The figures are worked out by hand from the rows above. */
describe.skipIf(!TEST_DATABASE_URL)("the history of another app", () => {
  let t: TestDb;
  let everyday: string;
  beforeEach(async () => {
    t = await createTestDb();
    await t.db.insert(householdSetting).values({ id: 1, planStartMonth: "2026-10" });
    everyday = (await t.db.insert(account).values({ name: "Everyday", type: "checking", taxTreatment: "taxable" }).returning({ id: account.id }))[0]!.id;
  });
  afterEach(async () => {
    await t?.cleanup();
  });

  const item = (externalId: string, date: string, amountCents: bigint, description: string, pending = false): IncomingTransaction => ({ externalId, date, amountCents, description, pending });
  const sync = (items: IncomingTransaction[], accountId = everyday) => ingestTransactions(t.db, items, { accountId, source: "simplefin", rules: [], windowStart: "2026-07-15" });
  const rows = () => t.db.select().from(transaction).orderBy(transaction.date, transaction.amountCents);

  async function plan(text: string, change: { mapping?: Partial<HistoryMapping>; accounts?: HistoryAccountChoice[]; options?: Partial<HistoryOptions> } = {}) {
    const table = parseCsv(text);
    const mapping = { ...guessHistoryMapping(table)!.mapping, joinSplitRows: true, ...change.mapping } as HistoryMapping;
    const file = await mapHistoryRows(table, mapping);
    const names = await historyNames(t.db);
    const accounts = [...new Set(file.rows.map((r) => r.account))].map((n) => change.accounts?.find((a) => a.name === n) ?? suggestAccount(n, names));
    const categories = uniqueNames(historyCategories(file.rows).map((c) => suggestCategory(c.key, c.totalCents, names)));
    const options: HistoryOptions = { excluded: "transfer", importSuspects: false, ...change.options };
    return { file, mapping, accounts, categories, options, match: await matchHistory(t.db, file, accounts, options, TODAY) };
  }
  async function run(text: string, change: Parameters<typeof plan>[1] = {}) {
    const p = await plan(text, change);
    const [log] = await t.db.insert(importLog).values({ kind: "csv.history", rawPayload: { csvText: text, mapping: p.mapping, accounts: p.accounts, categories: p.categories, options: p.options } }).returning({ id: importLog.id });
    const result = await runHistoryImport(t.db, log!.id, { today: TODAY });
    return { id: log!.id, result: result!, ...p };
  }
  const feed = () => sync([item("f1", "2026-10-02", -8450n, "RIVER MKT 0231"), item("f2", "2026-10-05", -400n, "SQ *CRNR 11")]);

  it("adds what is new, with its categories, splits, tags, notes and transfers, and lists what is probably there", async () => {
    await feed();
    const { result, categories } = await run(FILE);
    // 24 rows, two of them one purchase: 23. Out: one pending, one to come, one already there, one probable. New: 19.
    expect(result).toMatchObject({ read: 23, splits: 1, pending: 1, future: 1, duplicates: 1, suspects: 1, fresh: 19, created: 19, excluded: 1, accountsCreated: 1, transfersPaired: 1, errors: 0 });
    expect(categories.find((c) => c.key === "Transfer")).toMatchObject({ action: "transfer" });
    const all = await rows();
    expect(all).toHaveLength(21);
    const cats = new Map((await t.db.select().from(category)).map((c) => [c.id, c]));
    const groups = new Map((await t.db.select().from(categoryGroup)).map((g) => [g.id, g.name]));
    const stream = all.filter((r) => r.rawDescription === "STREAMLY.TV 88");
    expect(stream).toHaveLength(14);
    expect(cats.get(stream[0]!.categoryId!)).toMatchObject({ name: "Streaming", bucket: "spending" });
    expect(groups.get(cats.get(stream[0]!.categoryId!)!.groupId!)).toBe("Fun");
    const bought = all.find((r) => r.date === "2026-03-10")!;
    expect(bought).toMatchObject({ amountCents: -8450n, categoryId: null, categoryLocked: true });
    const lines = await t.db.select().from(split).where(eq(split.transactionId, bought.id)).orderBy(split.amountCents);
    expect(lines.map((l) => [l.amountCents, cats.get(l.categoryId!)!.name])).toEqual([[-6000n, "Groceries"], [-2450n, "Household"]]);
    const [out, into] = all.filter((r) => r.rawDescription.startsWith("ONLINE"));
    expect(out).toMatchObject({ isTransfer: true, transferLocked: true, categoryId: null });
    expect(out!.transferPairId).toBe(into!.transferPairId);
    expect(all.find((r) => r.rawDescription === "CLUB 9")).toMatchObject({ isTransfer: true, transferPairId: null });
    const pay = all.find((r) => r.rawDescription === "ACME PAYROLL")!;
    expect(pay.notes).toBe("September");
    expect(cats.get(pay.categoryId!)).toMatchObject({ bucket: "income" });
    // The balance is not the history's business.
    expect((await t.db.select().from(account)).map((a) => a.balanceCents)).toEqual([null, null]);
    // The feed's payee is used for the shop's older purchases; the new one learns the bank's name.
    const names = new Map((await t.db.select().from(payee)).map((p) => [p.id, p]));
    expect(bought.payeeId).toBe(all.find((r) => r.externalId === "f1")!.payeeId);
    expect(names.get(pay.payeeId!)).toMatchObject({ name: "Acme Works" });
  });

  it("the same file again, and an export edited in the other app, add nothing", async () => {
    await feed();
    await run(FILE);
    const again = await run(FILE);
    expect(again.result).toMatchObject({ created: 0, duplicates: 20, suspects: 1, accountsCreated: 0, categoriesCreated: 0, payeesCreated: 0 });
    // Every name changed, no bank text: the day and the amount decide for the history's rows; the feed's row is a day off, so only probable.
    const renamed = FILE.replace(/Streamly,STREAMLY\.TV 88/g, "TV,").replace("2026-10-01,Everyday,River Market,RIVER MKT 0231", "2026-10-01,Everyday,Weekly food,");
    expect((await run(renamed)).result).toMatchObject({ created: 0, duplicates: 19, suspects: 2 });
    expect(await rows()).toHaveLength(21);
  });

  it("a probable duplicate is imported when asked", async () => {
    await feed();
    expect((await run(FILE, { options: { importSuspects: true } })).result).toMatchObject({ created: 20, suspects: 1 });
  });

  it("purchases split over rows the ledger has one by one are there already", async () => {
    await sync([item("a", "2026-09-10", -6000n, "RIVER MKT 0231"), item("b", "2026-09-10", -2450n, "RIVER MKT 0231")]);
    const text = `${HEAD}\n2026-09-10,Everyday,River Market,RIVER MKT 0231,Food,Groceries,,,,,-60.00\n2026-09-10,Everyday,River Market,RIVER MKT 0231,Home,Household,,,,,-24.50`;
    expect((await plan(text)).match.counts).toMatchObject({ read: 1, duplicates: 1, fresh: 0 });
  });

  describe("what comes after it", () => {
    const text = [HEAD, "2026-10-01,Everyday,Weekly food,,Food,Groceries,,,,,-84.50", "2026-10-03,Everyday,Coffee,,Food,Cafes,,,,,-4.00", "2026-10-04,Everyday,Coffee,,Food,Cafes,,,,,-4.00", "2026-10-10,Everyday,Book,,Fun,Books,,,,,-15.00"].join("\n");

    it("a sync takes the rows over, whatever their words, and keeps the category", async () => {
      await run(text);
      const stats = await sync([item("f1", "2026-10-02", -8450n, "RIVER MKT 0231"), item("f2", "2026-10-03", -400n, "SQ *CRNR 11"), item("f3", "2026-10-05", -400n, "SQ *CRNR 11"), item("f4", "2026-10-10", -1500n, "PAGES AND CO", true)]);
      expect(stats).toMatchObject({ created: 0, duplicates: 4 });
      const all = await rows();
      expect(all.map((r) => [r.date, r.amountCents, r.source])).toEqual([["2026-10-02", -8450n, "simplefin"], ["2026-10-03", -400n, "simplefin"], ["2026-10-05", -400n, "simplefin"], ["2026-10-10", -1500n, "csv"]]);
      expect(all.every((r) => r.categoryId !== null)).toBe(true);
      // After the last day of the history an equal amount is a new purchase.
      expect(await sync([item("f5", "2026-10-13", -1500n, "OTHER SHOP")])).toMatchObject({ created: 1 });
      // The bank posts the pending one: the same row.
      expect(await sync([item("f6", "2026-10-11", -1500n, "PAGES AND CO"), item("f5", "2026-10-13", -1500n, "OTHER SHOP")])).toMatchObject({ created: 0 });
      expect(await rows()).toHaveLength(5);
    });

    it("a bank's CSV and an OFX statement of the same days add nothing, and the export after them neither", async () => {
      await run(text);
      const bank: MappedRow[] = [["2026-10-02", -8450n, "RIVER MKT 0231"], ["2026-10-03", -400n, "SQ *CRNR 11"], ["2026-10-06", -400n, "SQ *CRNR 11"], ["2026-10-12", -1500n, "PAGES AND CO"]].map(([date, amountCents, description], rowIndex) => ({ rowIndex, date: date as string, amountCents: amountCents as bigint, description: description as string, externalId: `csv2:${rowIndex}` }));
      // 2026-10-12 is after the last day the history covers (the 10th): probably the book of the 10th, so it is listed and left out.
      expect(await importCsvFile(t.db, { accountId: everyday, rows: bank })).toMatchObject({ created: 0, duplicates: 3, suspects: 1 });
      await undoAll();
      await run(text);
      const rowsOf = bank.slice(0, 3).map((r, i) => ({ ...r, externalId: `ofx:${i}`, note: null }));
      const ofx = await importOfxBankRows(t.db, { accountId: everyday, mapping: { rows: rowsOf, corrections: [], errors: [], warnings: [], listedIds: new Set(rowsOf.map((r) => r.externalId)), balance: null } as Awaited<ReturnType<typeof mapOfxBankRows>>, range: { start: "2026-10-01", end: "2026-10-08" }, importLogId: await emptyLog("ofx"), balance: null, today: TODAY });
      expect(ofx).toMatchObject({ created: 0 });
      expect(await rows()).toHaveLength(4);
      expect((await run(text)).result).toMatchObject({ created: 0, duplicates: 4 });
    });
    const emptyLog = async (kind: "ofx") => (await t.db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId: everyday } }).returning({ id: importLog.id }))[0]!.id;
    const undoAll = async () => {
      await t.db.execute(sql`delete from "transaction"`);
      await t.db.execute(sql`delete from transaction_alias`);
    };

    it("an account made for the history takes the feed's account in, each purchase once", async () => {
      await run(text);
      const [conn] = await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id });
      const [fed] = await t.db.insert(account).values({ name: "Bank checking", type: "checking", taxTreatment: "taxable", connectionId: conn!.id, externalId: "A1" }).returning({ id: account.id });
      await sync([item("f1", "2026-10-02", -8450n, "RIVER MKT 0231"), item("f2", "2026-10-03", -400n, "SQ *CRNR 11"), item("f9", "2026-10-13", -1500n, "OTHER SHOP")], fed!.id);
      // The groceries and one coffee are the history's; the purchase after its last day (the 10th) is its own.
      expect(await linkFeedAccount(t.db, { accountId: everyday, feedAccountId: fed!.id })).toMatchObject({ merged: 2, moved: 1 });
      const all = await rows();
      expect(all.map((r) => [r.amountCents, r.categoryId !== null])).toEqual([[-8450n, true], [-400n, true], [-400n, true], [-1500n, true], [-1500n, false]]);
    });

    it("a history over a bank's CSV of the same days adds nothing", async () => {
      await importCsvFile(t.db, { accountId: everyday, rows: [{ rowIndex: 0, date: "2026-10-02", amountCents: -8450n, description: "RIVER MKT 0231", externalId: "csv2:x" }] });
      const p = await plan(text.replace("Weekly food,,", "Weekly food,RIVER MKT 0231,"));
      expect(p.match.counts).toMatchObject({ duplicates: 1, fresh: 3 });
    });
  });

  /** 20.00 of books and 30.00 of clothes in one shop on the 1st, a coffee of 4.00 on the 3rd: 54.00 in all, whoever brings the rows. */
  describe("two purchases that look like one split", () => {
    const shop = (a: string, b: string, name = "Market place") => [HEAD, `2026-10-01,Everyday,${name},MKTPL 77,,${a},,first,,,-20.00`, `2026-10-01,Everyday,${name},MKTPL 77,,${b},trip,second,,,-30.00`, "2026-10-03,Everyday,Coffee,CRNR 11,,Cafes,,,,,-4.00"].join("\n");
    const text = shop("Books", "Clothing");
    const bank: Array<[string, bigint, string]> = [["2026-10-01", -2000n, "MKTPL 77"], ["2026-10-02", -3000n, "MKTPL 77"], ["2026-10-03", -400n, "CRNR 11"]];
    const items = (from = 0, to = 3) => bank.slice(from, to).map(([date, amount, words], i) => item(`f${from + i}`, date, amount, words));
    const file = (scheme: string): MappedRow[] => bank.map(([date, amountCents, description], rowIndex) => ({ rowIndex, date, amountCents, description, externalId: `${scheme}:${rowIndex}` }));
    const log = async (kind: "csv" | "ofx") => (await t.db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId: everyday } }).returning({ id: importLog.id }))[0]!.id;
    const ofx = async (importLogId: string) => {
      const mine = file("ofx").map((r) => ({ ...r, note: null }));
      return importOfxBankRows(t.db, { accountId: everyday, mapping: { rows: mine, corrections: [], errors: [], warnings: [], listedIds: new Set(mine.map((r) => r.externalId)), balance: null } as Awaited<ReturnType<typeof mapOfxBankRows>>, range: { start: "2026-10-01", end: "2026-10-04" }, importLogId, balance: null, today: TODAY });
    };
    const state = async () => {
      const names = new Map((await t.db.select().from(category)).map((c) => [c.id, c.name]));
      return (await rows()).map((r) => [r.amountCents, names.get(r.categoryId!) ?? null, r.source]);
    };
    const apart = (source: string) => [[-3000n, "Clothing", source], [-2000n, "Books", source], [-400n, "Cafes", source]];
    const dump = async () => {
      const out: string[] = [];
      for (const table of ["transaction", "split", "transaction_tag", "transaction_alias", "payee", "tag"]) for (const r of await t.db.execute<{ row: string }>(sql`select (to_jsonb(x) - 'updated_at')::text as row from ${sql.identifier(table)} x`)) out.push(`${table} ${r.row}`);
      return out.sort();
    };

    it("the bank feed takes them over one by one, with their categories", async () => {
      expect((await run(text)).result).toMatchObject({ read: 2, splits: 1, created: 2 });
      expect(await sync(items())).toMatchObject({ created: 0, duplicates: 3 });
      expect((await state()).sort()).toEqual(apart("simplefin").sort());
      expect((await rows()).map((r) => r.notes).sort()).toEqual(["first", "second", null].sort());
      expect(await t.db.select().from(split)).toEqual([]);
      // The same export knows them. One with both in one category does too; the row on the file's first day, which an earlier export named otherwise, is only probable.
      expect((await run(text)).result).toMatchObject({ created: 0, suspects: 0, duplicates: 2 });
      expect((await run(shop("Books", "Books"))).result).toMatchObject({ created: 0, suspects: 1, duplicates: 2 });
    });
    it("also when they post in different syncs, or are pending first", async () => {
      await run(text);
      expect(await sync([item("p0", "2026-10-01", -2000n, "MKTPL 77", true)])).toMatchObject({ created: 0 });
      expect(await sync(items(0, 1))).toMatchObject({ created: 0 });
      expect(await sync(items())).toMatchObject({ created: 0 });
      expect((await state()).sort()).toEqual(apart("simplefin").sort());
    });
    it("a real split, one purchase of 50.00 at the bank, stays one", async () => {
      await run(text);
      expect(await sync([item("f0", "2026-10-02", -5000n, "MKTPL 77")])).toMatchObject({ created: 0, duplicates: 1 });
      expect((await state()).map((r) => r[0])).toEqual([-5000n, -400n]);
      expect(await t.db.select().from(split)).toHaveLength(2);
      for (const next of [text, shop("Books", "Books")]) expect((await run(next)).result).toMatchObject({ created: 0, suspects: 0 });
    });
    it("a split the other app marks is taken apart only when the bank has all of its parts", async () => {
      const marked = '"Account","Date","Payee","Category Group/Category","Category Group","Category","Memo","Outflow","Inflow"\n"Everyday","10/01/2026","Market place","A: Books","A","Books","Split (1/2)","$20.00","$0.00"\n"Everyday","10/01/2026","Market place","A: Clothing","A","Clothing","Split (2/2)","$30.00","$0.00"\n';
      await run(marked);
      expect(await sync([item("f0", "2026-10-01", -2000n, "MKT PLACE")])).toMatchObject({ created: 1 });
      await undoAll();
      await run(marked);
      expect(await sync([item("g0", "2026-10-01", -2000n, "MKT PLACE"), item("g1", "2026-10-01", -3000n, "MKT PLACE")])).toMatchObject({ created: 0 });
    });
    const undoAll = async () => {
      await t.db.execute(sql`delete from "transaction"`);
      await t.db.execute(sql`delete from transaction_alias`);
    };
    it("a bank's CSV and an OFX statement add nothing, and their undo joins the rows again", async () => {
      const { id } = await run(text);
      const before = await dump();
      const csv = await log("csv");
      expect((await matchCsvFile(t.db, everyday, file("csv2"))).duplicates.size).toBe(3);
      expect(await dump()).toEqual(before);
      expect(await importCsvFile(t.db, { accountId: everyday, rows: file("csv2"), importLogId: csv })).toMatchObject({ created: 0, duplicates: 3 });
      expect((await state()).sort()).toEqual(apart("csv").sort());
      const statement = await log("ofx");
      expect(await ofx(statement)).toMatchObject({ created: 0, duplicates: 3 });
      // The statement still names the two by themselves, so they stay apart until it is undone too.
      await undoImport(t.db, csv, AUDIT);
      expect(await rows()).toHaveLength(3);
      await undoImport(t.db, statement, AUDIT);
      expect(await dump()).toEqual(before);
      // Undone the other way round: the history takes both of its rows with it.
      const again = await log("csv");
      await importCsvFile(t.db, { accountId: everyday, rows: file("csv2"), importLogId: again });
      await undoImport(t.db, id, AUDIT);
      expect(await rows()).toEqual([]);
      await undoImport(t.db, again, AUDIT);
      expect(await rows()).toEqual([]);
    });
    it("undoing the bank's file leaves the rows the feed has taken over since", async () => {
      await run(text);
      const csv = await log("csv");
      await importCsvFile(t.db, { accountId: everyday, rows: file("csv2"), importLogId: csv });
      await sync(items());
      await undoImport(t.db, csv, AUDIT);
      expect((await state()).sort()).toEqual(apart("simplefin").sort());
    });
    it("linking the feed's account takes them apart, and the days the history covers hold", async () => {
      await run(text);
      const [conn] = await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id });
      const [fed] = await t.db.insert(account).values({ name: "Bank checking", type: "checking", taxTreatment: "taxable", connectionId: conn!.id, externalId: "A1" }).returning({ id: account.id });
      await sync(items(), fed!.id);
      expect(await linkFeedAccount(t.db, { accountId: everyday, feedAccountId: fed!.id })).toMatchObject({ merged: 3, moved: 0 });
      expect((await state()).sort()).toEqual(apart("simplefin").sort());
    });
    it("a newer export with other categories, another choice about joining, or one more row knows them", async () => {
      await run(shop("Books", "Books"));
      expect(await rows()).toHaveLength(3);
      expect((await run(text)).result).toMatchObject({ created: 0, suspects: 0, duplicates: 2 });
      // Every name changed too, without the bank's text: the day and the amounts decide.
      expect((await run(shop("Books", "Clothing", "Shop").replaceAll("MKTPL 77", ""))).result).toMatchObject({ created: 0, suspects: 0 });
      await undoAll();
      await run(text);
      expect(await rows()).toHaveLength(2);
      expect((await run(shop("Books", "Books"))).result).toMatchObject({ created: 0, suspects: 0, duplicates: 3 });
      expect((await run(text, { mapping: { joinSplitRows: false } })).result).toMatchObject({ created: 0, suspects: 0, duplicates: 3 });
      // A third row of that day and shop: the two are there, only it is new.
      expect((await run(`${text}\n2026-10-01,Everyday,Market place,MKTPL 77,,Toys,,,,,-7.00`)).result).toMatchObject({ created: 1, duplicates: 3 });
      expect((await rows()).map((r) => r.amountCents)).toEqual([-5000n, -700n, -400n]);
    });
    it("after a bank that has one of the two, only the other is new", async () => {
      await sync(items(0, 1));
      expect((await run(text)).result).toMatchObject({ created: 2, duplicates: 1 });
      expect((await rows()).map((r) => r.amountCents)).toEqual([-3000n, -2000n, -400n]);
    });
  });

  it("the days a history covers do not shrink when the feed takes its last row over, and a later export extends them", async () => {
    const text = [HEAD, "2026-10-01,Everyday,Weekly food,,Food,Groceries,,,,,-84.50", "2026-10-12,Everyday,Morning coffee,,Food,Cafes,,,,,-4.75"];
    const last = "2026-10-14,Everyday,Book,,Fun,Books,,,,,-15.00";
    const first = [item("f1", "2026-10-02", -8450n, "RIVER MKT 0231"), item("f3", "2026-10-14", -1500n, "PAGES AND CO")];
    const coffee = item("f2", "2026-10-13", -475n, "SQ *CRNR 11");
    await run([...text, last].join("\n"));
    expect(await sync(first)).toMatchObject({ created: 0 });
    expect(await sync([...first, coffee])).toMatchObject({ created: 0 });
    // 84.50, 4.75 and 15.00: 104.25.
    expect((await rows()).reduce((n, r) => n + r.amountCents, 0n)).toBe(-10425n);
    await t.db.execute(sql`delete from "transaction"`);
    await t.db.execute(sql`delete from transaction_alias`);
    await t.db.execute(sql`delete from import_log`);
    await run(text.join("\n"));
    await run([...text, last].join("\n"));
    expect(await sync([coffee])).toMatchObject({ created: 0 });
  });

  it("a row renamed in the other app that the feed took over is probably there, also on the first and last day of the export", async () => {
    const text = [HEAD, "2026-10-01,Everyday,Rent,,Home,Household,,,,,-900.00", "2026-10-09,Everyday,Weekly food,,Food,Groceries,,,,,-41.17"].join("\n");
    await run(text);
    await sync([item("f1", "2026-10-01", -90000n, "LANDLORD 5"), item("f2", "2026-10-09", -4117n, "RIVER MKT 0231")]);
    expect((await run(text.replace("Weekly food", "Groceries run").replace("Rent", "Flat"))).result).toMatchObject({ created: 0, suspects: 2 });
  });

  it("undo takes all of it back: rows, account, categories, groups, payees, tags; the feed's rows stay as they were", async () => {
    await feed();
    await t.db.insert(category).values({ name: "Groceries", bucket: "spending" });
    const dump = async () => {
      const out: Record<string, string[]> = {};
      for (const table of ["transaction", "split", "transaction_tag", "transaction_alias", "payee", "tag", "category", "category_group", "account", "balance_snapshot", "month_plan", "recurring"]) {
        out[table] = (await t.db.execute<{ row: string }>(sql`select (to_jsonb(x) - 'updated_at')::text as row from ${sql.identifier(table)} x`)).map((r) => r.row).sort();
      }
      return out;
    };
    const before = await dump();
    const { id } = await run(FILE, { accounts: [{ name: "Rainy Day Savings", action: "new", newName: "Rainy Day", type: "savings", closed: false, balanceCents: "150000" }] });
    expect((await t.db.select().from(account).where(eq(account.name, "Rainy Day")))[0]).toMatchObject({ balanceCents: 150000n, balanceDate: TODAY, type: "savings", onBudget: true });
    const preview = await previewImportUndo(t.db, id, AUDIT);
    expect(preview).toMatchObject({ ledgerRemoved: 19, forgotten: 1, workedOn: 0, created: { accounts: ["Rainy Day"], tags: ["trip"], kept: [] } });
    expect(preview.created.categories.sort()).toEqual(["Household", "Paycheck", "Streaming"]);
    // Food was asked for with a category that exists already, so no group of it was made.
    expect(preview.created.groups.sort()).toEqual(["Fun", "Home", "Income"]);
    await undoImport(t.db, id, AUDIT);
    expect(await dump()).toEqual(before);
    // The next one starts from the names, not from what is gone.
    expect((await run(FILE)).result).toMatchObject({ created: 19, accountsCreated: 1, categoriesCreated: 3 });
  });

  it("undo leaves what is in use or was edited, and says which rows were worked on", async () => {
    const { id } = await run(FILE);
    const all = await rows();
    const streaming = (await t.db.select().from(category).where(eq(category.name, "Streaming")))[0]!;
    await t.db.insert(transaction).values({ accountId: everyday, source: "manual", date: "2026-10-12", amountCents: -500n, rawDescription: "by hand", categoryId: streaming.id });
    await updateTransaction(t.db, all.find((r) => r.rawDescription === "ACME PAYROLL")!.id, { notes: "checked" });
    await t.db.update(category).set({ name: "Home things" }).where(eq(category.name, "Household"));
    const preview = await previewImportUndo(t.db, id, AUDIT);
    expect(preview.workedOn).toBe(1);
    expect(preview.created.kept.map((k) => [k.kind, k.name, k.reason].join(", ")).sort()).toEqual(["category group, Fun, in_use", "category group, Home, in_use", "category, Home things, edited", "category, Streaming, in_use"]);
    await undoImport(t.db, id, AUDIT);
    expect((await rows()).map((r) => r.rawDescription)).toEqual(["by hand"]);
  });

  it("the plan does not start with the history", async () => {
    await t.db.execute(sql`delete from household_setting`);
    await run(FILE);
    expect((await t.db.select().from(householdSetting))[0]!.planStartMonth).toBe("2026-10");
    // A category that carries over: the older payments of 10.99 are not carried into the first month.
    const streaming = (await t.db.select().from(category).where(eq(category.name, "Streaming")))[0]!;
    await t.db.update(category).set({ rolloverMode: "all" }).where(eq(category.id, streaming.id));
    const p = await getPlan(t.db, { from: "2026-10", to: "2026-10", today: TODAY });
    expect(JSON.stringify(p, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("-1099");
  });

  it("reports, recurring detection, subscriptions and the retirement baseline read it", async () => {
    await run(FILE);
    const year = { from: "2025-10-01", to: "2026-09-30", today: TODAY };
    // Twelve payments of 10.99 (131.88) and the split purchase (84.50); the transfer and the excluded club are not spending.
    const spending = await spendingReport(t.db, year);
    expect(spending.total.amountCents).toBe("21638");
    expect(await incomeSpendingReport(t.db, year)).toMatchObject({ total: { incomeCents: "200000", spentCents: "21638" } });
    await runRecurringDetection(t.db, { today: TODAY, now: NOW });
    const found = await t.db.execute<{ name: string; cadence: string; links: number }>(sql`select p.name, r.cadence, (select count(*)::int from "transaction" x where x.recurring_id = r.id) as links from recurring r join payee p on p.id = r.payee_id`);
    expect([...found]).toEqual([{ name: "Streamly", cadence: "monthly", links: 14 }]);
    await t.db.execute(sql`update recurring set status = 'active'`);
    expect((await subscriptionsReport(t.db, year)).rows[0]).toMatchObject({ paidCents: "13188" });
    const baseline = await computeBaseline(t.db, { today: TODAY, now: NOW });
    expect(baseline.spending.categorizedCents).toBe("21638");
  });

  it("rows without a category go by the household's rules and the payee's usual category; the file's own categories hold", async () => {
    const [dining, gifts] = await t.db.insert(category).values([{ name: "Dining", bucket: "spending" }, { name: "Gifts", bucket: "spending" }]).returning({ id: category.id });
    await t.db.insert(rule).values({ name: "diner", position: 0, conditions: { description: { op: "contains", value: "DINER" } }, actions: { setCategoryId: dining!.id, addTags: ["out"] } });
    await t.db.insert(payee).values({ name: "Flower Shop", defaultCategoryId: gifts!.id });
    await run([HEAD, "2026-01-01,Everyday,Diner,DINER 4,,Uncategorized,,,,,-20.00", "2026-01-02,Everyday,Diner,DINER 4,,Gifts,,,,,-21.00", "2026-01-03,Everyday,Flower Shop,FLOWERS,,,,,,,-22.00"].join("\n"));
    expect((await rows()).map((r) => [r.categoryId, r.categoryLocked])).toEqual([[dining!.id, false], [gifts!.id, true], [gifts!.id, false]]);
    expect((await t.db.select().from(tag)).map((x) => x.name)).toEqual(["out"]);
  });

  it("runs once, and refuses an investment account or an account without a choice", async () => {
    const { id } = await run(FILE);
    expect(await runHistoryImport(t.db, id, { today: TODAY })).toBeNull();
    await expect(run(FILE, { accounts: [{ name: "Rainy Day Savings", action: "new", newName: "rainy day savings", type: "savings", closed: false }] })).rejects.toThrow(/already/);
    const [broker] = await t.db.insert(account).values({ name: "Broker", type: "brokerage", taxTreatment: "taxable" }).returning({ id: account.id });
    await expect(run(FILE, { accounts: [{ name: "Everyday", action: "existing", accountId: broker!.id }] })).rejects.toThrow(/investment account/);
    expect((await t.db.select().from(transactionAlias)).length).toBe(0);
  });

  it("suggests accounts and categories by name", async () => {
    const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const names = {
      accounts: [{ id: id(1), name: "Everyday Checking 1234", type: "checking" as const, closed: false }, { id: id(2), name: "My IRA", type: "ira" as const, closed: false }],
      categories: [{ id: id(3), name: "Groceries", bucket: "spending" as const, hidden: false }, { id: id(4), name: "Paycheck", bucket: "income" as const, hidden: false }],
      remembered: { accounts: { Old: "skip" }, categories: {} },
    };
    expect(suggestAccount("Bank (...1234)", names)).toEqual({ name: "Bank (...1234)", action: "existing", accountId: id(1) });
    expect(suggestAccount("My IRA", names).action).toBe("skip");
    expect(suggestAccount("Old", names).action).toBe("skip");
    expect(suggestAccount("Blue Visa", names)).toMatchObject({ action: "new", type: "credit" });
    const c = (key: string, total = -1n) => suggestCategory(key, total, names);
    expect(c("Food: groceries")).toEqual({ key: "Food: groceries", action: "existing", categoryId: id(3) });
    expect(c("Inflow: Ready to Assign")).toMatchObject({ categoryId: id(4) });
    expect(c("Credit Card Payment").action).toBe("transfer");
    expect(c("Uncategorized").action).toBe("none");
    expect(c("Home: Electric")).toMatchObject({ action: "new", name: "Electric", bucket: "bills", group: "Home" });
    expect(uniqueNames([c("A: Other"), c("B: Other")]).map((x) => x.action === "new" && x.name)).toEqual(["A: Other", "B: Other"]);
  });
});
