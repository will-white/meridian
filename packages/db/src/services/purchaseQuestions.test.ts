import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guessHistoryMapping, mapHistoryRows, parseCsv, type HistoryMapping, type HistoryOptions, type mapOfxBankRows, type MappedRow } from "@meridian/shared";
import { account, auditLog, category, connection, householdSetting, importLog, purchaseQuestion, split, transaction } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { linkFeedAccount } from "./accounts.js";
import { importCsvFile, matchCsvFile } from "./csvImport.js";
import { historyCategories, historyNames, matchHistory, runHistoryImport, suggestAccount, suggestCategory, uniqueNames } from "./historyImport.js";
import { undoImport } from "./importUndo.js";
import { ingestTransactions, type IncomingTransaction } from "./ingest.js";
import { importOfxBankRows } from "./ofxImport.js";
import { answerPurchaseQuestion, countPurchaseQuestions, listPurchaseQuestions } from "./purchaseQuestions.js";
import { pairTransfersInDb } from "./transfers.js";

const TODAY = "2026-10-20";
const AUDIT = { userId: null, batchId: "00000000-0000-4000-8000-0000000007c1" };
const CLOCK = { today: TODAY, now: new Date(`${TODAY}T18:00:00Z`) };
const HEAD = "Date,Account,Merchant,Original Statement,Category,Notes,Tags,Amount";

/**
 * The end of a history (docs/improvements.md). By hand: the history's last row is a book of 15.00 on
 * 2026-10-10, its last day; the bank has 15.00 for "PAGES AND CO" on the 11th. That is one
 * purchase of 15.00 or two, 30.00; the ledger must show both rows until someone says.
 */
describe.skipIf(!TEST_DATABASE_URL)("the end of a history", () => {
  let t: TestDb;
  let everyday: string;
  beforeEach(async () => {
    t = await createTestDb();
    await t.db.insert(householdSetting).values({ id: 1, planStartMonth: "2026-10" });
    everyday = await newAccount("Everyday");
  });
  afterEach(async () => {
    await t?.cleanup();
  });

  const newAccount = async (name: string, change: Partial<typeof account.$inferInsert> = {}) => (await t.db.insert(account).values({ name, type: "checking", taxTreatment: "taxable", ...change }).returning({ id: account.id }))[0]!.id;
  const item = (externalId: string, date: string, amountCents: bigint, description: string, pending = false): IncomingTransaction => ({ externalId, date: `2026-10-${date}`, amountCents, description, pending });
  const sync = (items: IncomingTransaction[], accountId = everyday) => ingestTransactions(t.db, items, { accountId, source: "simplefin", rules: [], windowStart: "2026-07-20" });
  const rows = async () => {
    const names = new Map((await t.db.select().from(category)).map((c) => [c.id, c.name]));
    return (await t.db.select().from(transaction).orderBy(transaction.date, transaction.amountCents)).map((r) => `${r.date.slice(8)} ${r.amountCents} ${r.source} ${r.categoryId ? names.get(r.categoryId) : "-"}`);
  };
  const asked = async () => (await listPurchaseQuestions(t.db)).map((q) => `${q.accountName}: ${q.history.date.slice(8)} ${q.history.description} = ${q.bank.date.slice(8)} ${q.bank.description}`);
  const answer = async (same: boolean) => {
    const [q] = await listPurchaseQuestions(t.db);
    await answerPurchaseQuestion(t.db, { historyId: q!.history.id, bankId: q!.bank.id, same }, AUDIT, CLOCK);
    return q!;
  };

  const history = (...lines: string[]) => [HEAD, ...lines.map((l) => `2026-10-${l}`)].join("\n");
  const TEXT = history("02,Everyday,Weekly food,,Groceries,,,-84.50", "10,Everyday,Book,,Books,a gift,holiday,-15.00");
  async function run(text = TEXT, change: Partial<HistoryOptions> & { marked?: boolean } = {}) {
    const table = parseCsv(text);
    const mapping = { ...guessHistoryMapping(table)!.mapping, joinSplitRows: true } as HistoryMapping;
    const file = await mapHistoryRows(table, mapping);
    const names = await historyNames(t.db);
    const accounts = [...new Set(file.rows.map((r) => r.account))].map((n) => suggestAccount(n, names));
    const categories = uniqueNames(historyCategories(file.rows).map((c) => suggestCategory(c.key, c.totalCents, names)));
    const options: HistoryOptions = { excluded: "transfer", importSuspects: false, ...change };
    const preview = await matchHistory(t.db, file, accounts, options, TODAY);
    const [log] = await t.db.insert(importLog).values({ kind: "csv.history", rawPayload: { csvText: text, mapping, accounts, categories, options } }).returning({ id: importLog.id });
    return { id: log!.id, preview, result: (await runHistoryImport(t.db, log!.id, { today: TODAY }))! };
  }
  const log = async (kind: "csv" | "ofx") => (await t.db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId: everyday } }).returning({ id: importLog.id }))[0]!.id;
  const mapped = (scheme: string, list: Array<[string, bigint, string]>): MappedRow[] => list.map(([day, amountCents, description], rowIndex) => ({ rowIndex, date: `2026-10-${day}`, amountCents, description, externalId: `${scheme}:${day}${amountCents}` }));
  const BOOK: [string, bigint, string] = ["11", -1500n, "PAGES AND CO"];
  const csv = async (list = [BOOK], importSuspects = false) => {
    const importLogId = await log("csv");
    return { importLogId, result: await importCsvFile(t.db, { accountId: everyday, rows: mapped("csv2", list), importSuspects, importLogId }) };
  };
  const ofx = async (importSuspects = false) => {
    const mine = mapped("ofx", [BOOK]).map((r) => ({ ...r, note: null }));
    const importLogId = await log("ofx");
    const mapping = { rows: mine, corrections: [], errors: [], warnings: [], listedIds: new Set(mine.map((r) => r.externalId)), balance: null } as Awaited<ReturnType<typeof mapOfxBankRows>>;
    return { importLogId, result: await importOfxBankRows(t.db, { accountId: everyday, mapping, range: { start: "2026-10-01", end: "2026-10-12" }, importLogId, balance: null, today: TODAY, importSuspects }) };
  };
  const FED = [item("f0", "02", -8450n, "RIVER MKT 0231"), item("f1", "11", -1500n, "PAGES AND CO")];
  const BOTH = ["02 -8450 simplefin Groceries", "10 -1500 csv Books", "11 -1500 simplefin -"];
  const ONE = ["02 -8450 simplefin Groceries", "11 -1500 simplefin Books"];

  describe("the bank feed", () => {
    it("adds the row and asks; the same purchase leaves one row with what the history said, for good", async () => {
      await run();
      expect(await sync(FED)).toMatchObject({ created: 1, duplicates: 1 });
      expect(await rows()).toEqual(BOTH);
      expect(await asked()).toEqual(["Everyday: 10 Book = 11 PAGES AND CO"]);
      expect(await countPurchaseQuestions(t.db)).toBe(1);
      // Another sync asks nothing more.
      await sync(FED);
      expect(await countPurchaseQuestions(t.db)).toBe(1);
      const q = await answer(true);
      expect(await rows()).toEqual(ONE);
      expect((await t.db.select().from(transaction).where(eq(transaction.id, q.bank.id)))[0]).toMatchObject({ externalId: "f1", notes: "a gift", rawDescription: "PAGES AND CO" });
      expect(await t.db.execute(sql`select 1 from transaction_tag where transaction_id = ${q.bank.id}::uuid`)).toHaveLength(1);
      expect((await t.db.select().from(auditLog).where(eq(auditLog.entityId, q.bank.id))).at(-1)).toMatchObject({ after: { samePurchaseAs: q.history.id } });
      for (let i = 0; i < 2; i++) expect(await sync(FED)).toMatchObject({ created: 0 });
      expect(await asked()).toEqual([]);
      // The same export again knows it.
      expect((await run()).result).toMatchObject({ created: 0, suspects: 0 });
      expect(await rows()).toEqual(ONE);
      // Answered already: the other tab's answer is refused.
      await expect(answerPurchaseQuestion(t.db, { historyId: q.history.id, bankId: q.bank.id, same: false }, AUDIT, CLOCK)).rejects.toMatchObject({ status: 404, code: "not_asked" });
    });

    it("two purchases stay two, and the question does not return", async () => {
      await run();
      await sync(FED);
      await answer(false);
      for (let i = 0; i < 2; i++) await sync(FED);
      expect(await rows()).toEqual(BOTH);
      expect(await asked()).toEqual([]);
      // Nor when the export is read again.
      expect((await run()).result).toMatchObject({ created: 0 });
      await sync(FED);
      expect(await asked()).toEqual([]);
      expect(await rows()).toEqual(BOTH);
    });

    it("asks up to five days on, not later, and not about another amount or account", async () => {
      await newAccount("Second").then(async (second) => {
        await run();
        await sync([item("s1", "11", -1500n, "PAGES AND CO")], second);
      });
      await sync([...FED.slice(0, 1), item("a", "16", -1500n, "PAGES AND CO"), item("b", "11", -1501n, "PAGES AND CO")]);
      expect(await asked()).toEqual([]);
      await sync([...FED.slice(0, 1), item("a", "16", -1500n, "PAGES AND CO"), item("b", "11", -1501n, "PAGES AND CO"), item("c", "15", -1500n, "OTHER")]);
      expect(await asked()).toEqual(["Everyday: 10 Book = 15 OTHER"]);
    });

    it("a real second purchase first and the history's own row after it: the question moves to the right one or goes", async () => {
      await run();
      await sync([item("x", "13", -1500n, "OTHER SHOP")]);
      expect(await asked()).toEqual(["Everyday: 10 Book = 13 OTHER SHOP"]);
      // The bank lists the book of the 10th late, on a day the history covers: that one is the history's row, so the other is new.
      await sync([item("x", "13", -1500n, "OTHER SHOP"), item("f1", "10", -1500n, "PAGES AND CO")]);
      expect(await rows()).toEqual(["02 -8450 csv Groceries", "10 -1500 simplefin Books", "13 -1500 simplefin -"]);
      expect(await asked()).toEqual([]);
    });

    it("a pending row is asked about once it has posted, and once only, whatever happens between", async () => {
      await run();
      await sync([item("p1", "11", -1500n, "PAGES AND CO", true)]);
      // Added and counted, not asked about: the hold may still go.
      expect(await rows()).toEqual(BOTH.map((r) => r.replace("02 -8450 simplefin", "02 -8450 csv")));
      expect(await countPurchaseQuestions(t.db)).toBe(0);
      // A sync that lists neither form, as between a hold and its posting.
      await sync([]);
      await sync([item("f1", "12", -1500n, "PAGES AND CO")]);
      expect(await asked()).toEqual(["Everyday: 10 Book = 12 PAGES AND CO"]);
      await answer(false);
      for (let i = 0; i < 2; i++) await sync([item("f1", "12", -1500n, "PAGES AND CO")]);
      expect(await asked()).toEqual([]);
      expect(await rows()).toHaveLength(3);
    });

    it("a hold that goes takes nothing of the history with it", async () => {
      await run();
      await sync([item("p1", "11", -1500n, "HOLD 991", true)]);
      const id = async (description: string) => (await t.db.select().from(transaction).where(eq(transaction.rawDescription, description)))[0]!.id;
      const [book] = await t.db.select().from(transaction).where(eq(transaction.date, "2026-10-10"));
      // A question of an earlier version about the pending row: neither shown nor answered.
      await t.db.insert(purchaseQuestion).values({ historyId: book!.id, bankId: await id("HOLD 991") });
      expect([await countPurchaseQuestions(t.db), await asked()]).toEqual([0, []]);
      for (const same of [true, false]) await expect(answerPurchaseQuestion(t.db, { historyId: book!.id, bankId: await id("HOLD 991"), same }, AUDIT, CLOCK)).rejects.toMatchObject({ status: 404, code: "not_asked" });
      await sync([]);
      expect(await rows()).toEqual(["02 -8450 csv Groceries", "10 -1500 csv Books"]);
      // Posted later under another text: asked about, and the answer keeps the category and the note.
      await sync([item("f1", "13", -1500n, "PAGES AND CO")]);
      const q = await answer(true);
      expect(await rows()).toEqual(["02 -8450 csv Groceries", "13 -1500 simplefin Books"]);
      expect((await t.db.select().from(transaction).where(eq(transaction.id, q.bank.id)))[0]).toMatchObject({ notes: "a gift" });
    });

    it("a pending row that posts with a tip: 13.00 is asked about only once it is the history's 15.00", async () => {
      await run();
      await sync([item("p1", "11", -1300n, "PAGES AND CO", true)]);
      expect(await asked()).toEqual([]);
      await sync([item("f1", "12", -1500n, "PAGES AND CO")]);
      expect(await asked()).toEqual(["Everyday: 10 Book = 12 PAGES AND CO"]);
      await answer(true);
      expect(await rows()).toEqual(["02 -8450 csv Groceries", "12 -1500 simplefin Books"]);
    });

    it("a pending row that posts as another amount is no question, and one about a row the bank corrects goes", async () => {
      await run();
      await sync([item("p1", "11", -1500n, "PAGES AND CO", true)]);
      await sync([item("p1", "11", -1700n, "PAGES AND CO", false)]);
      expect(await asked()).toEqual([]);
      await sync([item("p1", "11", -1700n, "PAGES AND CO"), item("p2", "12", -1500n, "KIOSK")]);
      expect(await countPurchaseQuestions(t.db)).toBe(1);
      await sync([item("p1", "11", -1700n, "PAGES AND CO"), item("p2", "12", -1600n, "KIOSK")]);
      expect(await asked()).toEqual([]);
    });

    it("a pending copy that named the history's row does not hide a posted row it did not match", async () => {
      await run();
      // Pending on the last day: the history's book. It then vanishes, and another text posts on the 13th.
      await sync([item("p1", "10", -1500n, "HOLD 991", true)]);
      expect(await rows()).toHaveLength(2);
      await sync([item("p1", "10", -1500n, "HOLD 991", true), item("f1", "13", -1500n, "PAGES AND CO")]);
      expect(await asked()).toEqual([]);
      await sync([item("f1", "13", -1500n, "PAGES AND CO")]);
      expect(await asked()).toEqual(["Everyday: 10 HOLD 991 = 13 PAGES AND CO"]);
    });

    it("a coffee every day that posts a day later: one coffee each, and only the last can be a question", async () => {
      // Bought on the 6th to the 10th, posted on the 7th to the 11th; the coffee of the 12th is new.
      await run(history(...["06", "07", "08", "09", "10"].map((d) => `${d},Everyday,Coffee,,Cafes,,,-4.00`)));
      await sync(["07", "08", "09", "10", "11", "13"].map((d) => item(`c${d}`, d, -400n, "SQ *CRNR 11")));
      // Five of the history and one new: six coffees, 24.00.
      while ((await countPurchaseQuestions(t.db)) > 0) {
        expect(await asked()).toEqual(["Everyday: 10 Coffee = 11 SQ *CRNR 11"]);
        await answer(true);
      }
      expect(await rows()).toEqual([...["07", "08", "09", "10", "11"].map((d) => `${d} -400 simplefin Cafes`), "13 -400 simplefin -"]);
    });

    // The history's coffees of the 1st to the 10th, 4.00 each, under the bank's own words.
    const DAYS = Array.from({ length: 10 }, (_, i) => String(i + 1).padStart(2, "0"));
    const coffees = (words = "CORNER COFFEE") => history(...DAYS.map((d) => `${d},Everyday,Coffee,${words},Cafes,,,-4.00`));
    const total = async () => (await rows()).length;

    for (const via of ["feed", "csv"] as const) {
      it(`${via}: a coffee paid in cash, which the bank does not have, does not swallow the one after the end`, async () => {
        // The bank has the 1st and the 3rd to the 11th. Ten of the history and the 11th's: eleven coffees, 44.00.
        await run(coffees());
        const bank = ["01", ...DAYS.slice(2), "11"];
        if (via === "feed") {
          await sync(bank.map((d) => item(`c${d}`, d, -400n, "CORNER COFFEE")));
          expect(await total()).toBe(11);
          // If it asks, about the last one only, and "two purchases" leaves the eleven.
          for (const q of await listPurchaseQuestions(t.db)) expect(q.bank.date).toBe("2026-10-11");
        } else {
          const list = mapped("csv2", bank.map((d) => [d, -400n, "CORNER COFFEE"]));
          const { suspects } = await matchCsvFile(t.db, everyday, list);
          await importCsvFile(t.db, { accountId: everyday, rows: list, importLogId: await log("csv") });
          // Added, or listed for the household to say; never dropped in silence.
          expect((await total()) + suspects.size).toBe(11);
        }
      });
    }

    it("a bank that lists fewer days than it was asked for: the coffees after the end are new", async () => {
      // Asked from July on, it lists the 4th to the 12th. Ten of the history, and the 11th and 12th: twelve coffees, 48.00.
      const list = ["04", "05", "06", "07", "08", "09", "10", "11", "12"].map((d) => item(`c${d}`, d, -400n, "CORNER COFFEE"));
      const { id } = await run(coffees());
      await sync(list);
      expect(await total()).toBe(12);
      // Nothing says whether this bank posts on the day or the next: the 11th's may be the 10th's.
      expect(await asked()).toEqual(["Everyday: 10 CORNER COFFEE = 11 CORNER COFFEE"]);
      await undoImport(t.db, id, AUDIT, { force: true });
      await t.db.delete(transaction);
      // Four purchases met once, each on its own day, say that it posts on the day. Sixteen rows, no question.
      const once = [["05", 1100, "SHOP A"], ["06", 1200, "SHOP B"], ["07", 1300, "SHOP C"], ["08", 1400, "SHOP D"]] as const;
      await run([coffees(), ...once.map(([d, c, words]) => `2026-10-${d},Everyday,Shop,${words},Things,,,-${c / 100}.00`)].join("\n"));
      await sync([...list, ...once.map(([d, c, words]) => item(words, d, BigInt(-c), words))]);
      expect(await total()).toBe(16);
      expect(await asked()).toEqual([]);
    });

    it("two shops with one price and a word in common keep their own categories", async () => {
      // Both 10.00: on one day, a day later, and with the bank's ids in either order.
      const cat = async (words: string) => (await t.db.select({ name: category.name }).from(transaction).innerJoin(category, eq(category.id, transaction.categoryId)).where(eq(transaction.rawDescription, words)))[0]?.name;
      for (const [books, fresh, theirBooks, theirFresh] of [["05", "05", "05", "05"], ["05", "06", "07", "06"], ["05", "05", "06", "05"]] as const) {
        for (const ids of [["a", "b"], ["b", "a"]] as const) {
          await t.db.delete(transaction);
          await run(history(`${books},Everyday,Books,AMAZON BOOKS,Books,,,-10.00`, `${fresh},Everyday,Fresh,AMAZON FRESH,Groceries,,,-10.00`, "10,Everyday,Fuel,,Car,,,-1.00"));
          await sync([item(ids[0], theirFresh, -1000n, "AMAZON FRESH"), item(ids[1], theirBooks, -1000n, "AMAZON BOOKS")]);
          expect([await cat("AMAZON BOOKS"), await cat("AMAZON FRESH"), await total()]).toEqual(["Books", "Groceries", 3]);
        }
      }
    });

    it("a row entered by hand does not take the bank's row from the history's", async () => {
      // The book of the 5th posts on the 6th, the day of a lunch of 15.00 entered by hand: two purchases, 30.00.
      await run(history("05,Everyday,Book,,Books,,,-15.00", "12,Everyday,Fuel,,Car,,,-40.00"));
      await t.db.insert(transaction).values({ accountId: everyday, date: "2026-10-06", amountCents: -1500n, rawDescription: "Lunch with Bob", source: "manual" });
      await sync([item("f1", "06", -1500n, "PAGES AND CO")]);
      expect(await rows()).toEqual(["06 -1500 manual -", "06 -1500 simplefin Books", "12 -4000 csv Car"]);
    });

    it("keeps an edit made on the bank's row", async () => {
      await run();
      await sync(FED);
      const [mine] = await t.db.insert(category).values({ groupId: (await t.db.select().from(category))[0]!.groupId, name: "Presents" }).returning();
      await t.db.update(transaction).set({ categoryId: mine!.id, categoryLocked: true, notes: "for Sam" }).where(eq(transaction.externalId, "f1"));
      const q = await answer(true);
      expect((await t.db.select().from(transaction).where(eq(transaction.id, q.bank.id)))[0]).toMatchObject({ categoryId: mine!.id, notes: "for Sam" });
    });
  });

  describe("splits and transfers", () => {
    it("one part of a joined row: that part becomes the bank's, the other stays the history's", async () => {
      // One shop on the 10th, 20.00 of books and 30.00 of clothes: one row of 50.00 until the bank shows a part.
      await run(history("10,Everyday,Market place,,Books,,,-20.00", "10,Everyday,Market place,,Clothing,,,-30.00"));
      await sync([item("f1", "11", -2000n, "MKTPL 77")]);
      const [q] = await listPurchaseQuestions(t.db);
      expect(q).toMatchObject({ part: true, history: { amountCents: "-5000" }, bank: { amountCents: "-2000" } });
      await answer(true);
      expect(await rows()).toEqual(["10 -3000 csv Clothing", "11 -2000 simplefin Books"]);
      expect(await t.db.select().from(split)).toEqual([]);
      await sync([item("f1", "11", -2000n, "MKTPL 77"), item("f2", "12", -3000n, "MKTPL 77")]);
      expect(await asked()).toHaveLength(1);
      await answer(true);
      expect(await rows()).toEqual(["11 -2000 simplefin Books", "12 -3000 simplefin Clothing"]);
    });

    it("a split of the bank's amount comes with the answer", async () => {
      await run(history("10,Everyday,Market place,,Books,,,-20.00", "10,Everyday,Market place,,Clothing,,,-30.00"));
      await sync([item("f1", "11", -5000n, "MKTPL 77")]);
      const q = await answer(true);
      expect(await rows()).toEqual(["11 -5000 simplefin -"]);
      expect((await t.db.select().from(split).where(eq(split.transactionId, q.bank.id))).map((s) => s.amountCents).sort()).toEqual([-2000n, -3000n]);
    });

    const MOVE = history("10,Everyday,To savings,,Transfer,,,-200.00", "10,Savings,From everyday,,Transfer,,,200.00");
    it("a transfer with both halves asked about is one answer", async () => {
      const savings = await newAccount("Savings", { type: "savings" });
      await run(MOVE);
      await sync([item("a", "11", -20000n, "XFER 1")]);
      await sync([item("b", "11", 20000n, "XFER 1")], savings);
      await pairTransfersInDb(t.db, { since: "2026-10-01", until: TODAY });
      expect(await rows()).toHaveLength(4);
      expect((await listPurchaseQuestions(t.db)).map((q) => q.withOtherHalf)).toEqual([true, true]);
      await answer(true);
      const left = await t.db.select().from(transaction);
      expect(left.map((r) => [r.externalId, r.isTransfer]).sort()).toEqual([["a", true], ["b", true]]);
      expect(new Set(left.map((r) => r.transferPairId)).size).toBe(1);
      expect(left[0]!.transferPairId).not.toBeNull();
      expect(await countPurchaseQuestions(t.db)).toBe(0);
    });

    for (const withLines of [false, true]) {
      it(`a bank's row that is half of a transfer gets no ${withLines ? "split lines" : "category"} from the answer`, async () => {
        const savings = await newAccount("Savings", { type: "savings" });
        // The history calls 200.00 spending; the bank shows both halves of a transfer.
        await run(withLines ? history("10,Everyday,Put aside,,Books,,,-50.00", "10,Everyday,Put aside,,Clothing,,,-150.00") : history("10,Everyday,Put aside,,Books,,,-200.00"));
        await sync([item("a", "11", -20000n, "XFER 1")]);
        await sync([item("b", "11", 20000n, "XFER 1")], savings);
        await pairTransfersInDb(t.db, { since: "2026-10-01", until: TODAY });
        await answer(true);
        const left = await t.db.select().from(transaction);
        expect(left.map((r) => [r.externalId, r.isTransfer, r.categoryId, r.transferPairId !== null]).sort()).toEqual([["a", true, null, true], ["b", true, null, true]]);
        expect(await t.db.select().from(split)).toEqual([]);
      });
    }

    it("a transfer with one half from the bank keeps its other half", async () => {
      await newAccount("Savings", { type: "savings" });
      await run(MOVE);
      await sync([item("a", "11", -20000n, "XFER 1")]);
      await answer(true);
      const left = await t.db.select().from(transaction);
      expect(left).toHaveLength(2);
      expect(left.every((r) => r.isTransfer && r.transferPairId !== null)).toBe(true);
      expect(left[0]!.transferPairId).toBe(left[1]!.transferPairId);
    });
  });

  describe("a bank's file", () => {
    for (const kind of ["csv", "ofx"] as const) {
      const bring = (importSuspects = false) => (kind === "csv" ? csv([BOOK], importSuspects) : ofx(importSuspects));
      it(`${kind}: lists the row and leaves it out; the feed's own row of it is then no question; undo takes it back`, async () => {
        await run();
        const before = await t.db.select().from(transaction).orderBy(transaction.id);
        const { importLogId, result } = await bring();
        expect(result).toMatchObject({ created: 0, suspects: 1 });
        expect(await rows()).toEqual(["02 -8450 csv Groceries", "10 -1500 csv Books"]);
        await undoImport(t.db, importLogId, AUDIT);
        expect((await t.db.select().from(transaction).orderBy(transaction.id)).map((r) => [r.id, r.rawDescription, r.externalId])).toEqual(before.map((r) => [r.id, r.rawDescription, r.externalId]));
        await bring();
        expect(await sync(FED)).toMatchObject({ created: 0 });
        expect(await asked()).toEqual([]);
        expect(await rows()).toEqual(ONE);
      });

      it(`${kind}: imported all the same it is another purchase, also for the feed`, async () => {
        await run();
        const { importLogId, result } = await bring(true);
        expect(result).toMatchObject({ created: 1 });
        expect(await rows()).toHaveLength(3);
        await sync(FED);
        expect(await rows()).toEqual(BOTH);
        expect(await asked()).toEqual([]);
        expect((await bring()).result).toMatchObject({ created: 0 });
        expect(importLogId).toBeTruthy();
      });
    }

    it("the preview changes nothing and names the history's row", async () => {
      await run();
      const { suspects } = await matchCsvFile(t.db, everyday, mapped("csv2", [BOOK]));
      expect([...suspects.values()].map((r) => [r.date, r.amountCents])).toEqual([["2026-10-10", -1500n]]);
      expect((await rows()).at(-1)).toBe("10 -1500 csv Books");
    });

    it("a second purchase in the same file is imported: one row of the history stands for one row", async () => {
      await run();
      expect((await csv([BOOK, ["12", -1500n, "OTHER SHOP"]])).result).toMatchObject({ created: 1, suspects: 1 });
      expect(await rows()).toHaveLength(3);
    });
  });

  it("linking a feed account asks about the row it brings", async () => {
    await run();
    const [conn] = await t.db.insert(connection).values({ type: "simplefin", name: "Bank" }).returning({ id: connection.id });
    const fed = await newAccount("Bank checking", { connectionId: conn!.id, externalId: "A1" });
    await sync(FED, fed);
    expect(await linkFeedAccount(t.db, { accountId: everyday, feedAccountId: fed })).toMatchObject({ merged: 1, moved: 1, unsure: 1 });
    expect(await rows()).toEqual(BOTH);
    await answer(true);
    expect(await rows()).toEqual(ONE);
  });

  describe("a newer export of the other app", () => {
    // The other app took the bank's day and text over since: the book is on the 11th now.
    const NEWER = history("02,Everyday,Weekly food,,Groceries,,,-84.50", "11,Everyday,Pages and Co,,Books,,,-15.00", "12,Everyday,Fuel,,Car,,,-40.00");
    it("lists the row it dates and names otherwise, and adds the new one", async () => {
      await run();
      const { preview, result } = await run(NEWER);
      expect(preview.counts).toMatchObject({ suspects: 1, fresh: 1 });
      expect(result).toMatchObject({ created: 1, suspects: 1 });
      expect(await rows()).toEqual(["02 -8450 csv Groceries", "10 -1500 csv Books", "12 -4000 csv Car"]);
    });
    it("adds it when the household says so", async () => {
      await run();
      expect((await run(NEWER, { importSuspects: true })).result).toMatchObject({ created: 2 });
      expect(await rows()).toHaveLength(4);
    });
  });

  describe("undoing the history", () => {
    it("before an answer: the bank's row stays and the question goes", async () => {
      const { id } = await run();
      await sync(FED);
      await undoImport(t.db, id, AUDIT);
      expect(await asked()).toEqual([]);
      expect((await rows()).filter((r) => r.includes("-1500"))).toEqual(["11 -1500 simplefin -"]);
      await sync(FED);
      expect((await rows()).filter((r) => r.includes("-1500"))).toHaveLength(1);
    });
    it("after 'the same purchase': the bank's one row stays", async () => {
      const { id } = await run();
      await sync(FED);
      await answer(true);
      await undoImport(t.db, id, AUDIT, { force: true });
      expect((await rows()).filter((r) => r.includes("-1500"))).toHaveLength(1);
      expect((await t.db.select().from(transaction).where(and(eq(transaction.accountId, everyday), eq(transaction.amountCents, -1500n))))[0]!.externalId).toBe("f1");
      // Read again, the preview lists both of its rows as probably there (the bank's texts are other ones), and nothing is added or asked.
      expect((await run()).result).toMatchObject({ created: 0, suspects: 2 });
      await sync(FED);
      expect((await rows()).filter((r) => r.includes("-1500"))).toHaveLength(1);
      expect(await asked()).toEqual([]);
    });
    it("after 'two purchases': the history's goes, the bank's stays", async () => {
      const { id } = await run();
      await sync(FED);
      await answer(false);
      await undoImport(t.db, id, AUDIT);
      expect((await rows()).filter((r) => r.includes("-1500"))).toEqual(["11 -1500 simplefin -"]);
      expect(await t.db.select().from(purchaseQuestion)).toEqual([]);
    });
  });
});
