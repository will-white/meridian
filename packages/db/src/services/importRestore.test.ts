import { asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseFixed8, type MappedRow, type MappedTrade } from "@meridian/shared";
import { account, auditLog, category, importLog, investmentTxn, lotDisposal, lotPick, lot, payee, recurring, security, split, transaction } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import type { AuditContext } from "./audit.js";
import { importCsvFile } from "./csvImport.js";
import { importHoldingSnapshot } from "./holdings.js";
import { previewImportUndo, undoImport } from "./importUndo.js";
import { runInvestmentIncomeFeed } from "./investmentIncome.js";
import { createInvestmentTxn, importTrades } from "./investmentTxns.js";
import { setLotPicks } from "./lots.js";
import { setTransactionSplits, updateTransaction } from "./transactions.js";

const TODAY = "2026-10-15";
const AUDIT: AuditContext = { userId: null, batchId: "00000000-0000-4000-8000-0000000007b1" };
const f8 = parseFixed8;

/** Improvements, import lane: what an undo puts back, removes, and leaves, on cases worked out by hand. */
describe.skipIf(!TEST_DATABASE_URL)("what an import undo puts back", () => {
  let t: TestDb;
  let n = 0;
  let food: string;
  let home: string;
  beforeAll(async () => {
    t = await createTestDb();
    [food, home] = (await t.db.insert(category).values([{ name: "T Food" }, { name: "T Home" }]).returning({ id: category.id })).map((c) => c.id) as [string, string];
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  const newAccount = async (type: "checking" | "brokerage" = "checking") =>
    (await t.db.insert(account).values({ name: `Account ${++n}`, type, taxTreatment: type === "brokerage" ? "taxable" : "none" }).returning({ id: account.id }))[0]!.id;
  const newLog = async (accountId: string, kind: "csv" | "csv.trades" | "csv.positions" = "csv") => (await t.db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId } }).returning({ id: importLog.id }))[0]!.id;
  const row = (externalId: string, amountCents: bigint, over: Partial<MappedRow> = {}): MappedRow => ({ rowIndex: 0, date: "2026-10-05", description: `SHOP ${externalId}`, externalId: `csvid:${externalId}`, amountCents, ...over });
  const importRows = async (accountId: string, rows: MappedRow[]) => {
    const importLogId = await newLog(accountId);
    await importCsvFile(t.db, { accountId, rows, importLogId });
    return importLogId;
  };
  const byExternal = async (accountId: string, id: string) => (await t.db.select().from(transaction).where(eq(transaction.accountId, accountId))).find((r) => r.externalId === `csvid:${id}`)!;
  const linesOf = (id: string) => t.db.select().from(split).where(eq(split.transactionId, id)).orderBy(asc(split.amountCents));
  const undo = (id: string, force = false) => undoImport(t.db, id, AUDIT, { force });
  const payeeNames = async () => (await t.db.select({ name: payee.name }).from(payee)).map((p) => p.name);

  const trade = (externalId: string, type: "buy" | "sell", date: string, quantity: string, price: string, ticker: string): MappedTrade => {
    const gross = (BigInt(quantity) * BigInt(price.replace(".", ""))) as bigint;
    return { rowIndex: 0, sequence: 0, date, type, kind: type, ticker, name: `${ticker} fund`, cusip: null, quantity: f8(quantity), price: f8(price), amountCents: type === "buy" ? -gross : gross, feeCents: 0n, splitNum: null, splitDen: null, transferDirection: null, externalId: `csvid:${externalId}`, rawDescription: type, derived: [], warnings: [] };
  };
  const runTrades = async (accountId: string, trades: MappedTrade[]) => {
    const importLogId = await newLog(accountId, "csv.trades");
    await importTrades(t.db, { accountId, trades, importLogId, today: TODAY, ctx: AUDIT });
    return importLogId;
  };

  describe("split lines", () => {
    // −100.00 split into −60.00 food and −40.00 home. The bank corrects the row to −90.00: −60 − 40 is not −90, so the import drops the lines.
    const corrected = async () => {
      const id = await newAccount();
      await importRows(id, [row(`s${n}`, -10000n)]);
      const r = await byExternal(id, `s${n}`);
      await setTransactionSplits(t.db, r.id, [{ categoryId: food, amountCents: -6000n, memo: "lunch" }, { categoryId: home, amountCents: -4000n }]);
      const before = { row: (await byExternal(id, `s${n}`))!, lines: await linesOf(r.id) };
      const log = await importRows(id, [row(`s${n}`, -9000n)]);
      expect(await linesOf(r.id)).toEqual([]);
      expect((await byExternal(id, `s${n}`)).amountCents).toBe(-9000n);
      return { id, rowId: r.id, before, log };
    };

    it("come back with the amount they add up to", async () => {
      const c = await corrected();
      expect(await previewImportUndo(t.db, c.log, AUDIT)).toMatchObject({ rowsRestored: 1, splitsRestored: 1, splitsLost: 0 });
      expect(await undo(c.log)).toMatchObject({ removed: 0, rowsRestored: 1 });
      const [now] = await t.db.select().from(transaction).where(eq(transaction.id, c.rowId));
      expect({ ...now, updatedAt: null }).toEqual({ ...c.before.row, updatedAt: null });
      expect(await linesOf(c.rowId)).toEqual(c.before.lines);
    });

    it("stay gone when the household split the corrected row again: neither set is brought back over the other", async () => {
      const c = await corrected();
      // −50.00 − 40.00 = −90.00
      await setTransactionSplits(t.db, c.rowId, [{ categoryId: food, amountCents: -5000n }, { categoryId: home, amountCents: -4000n }]);
      expect(await previewImportUndo(t.db, c.log, AUDIT)).toMatchObject({ rowsRestored: 1, splitsRestored: 0, splitsLost: 1 });
      await undo(c.log);
      // The row is −100.00 again; lines of −90.00 cannot stay under it.
      expect((await t.db.select().from(transaction).where(eq(transaction.id, c.rowId)))[0]!.amountCents).toBe(-10000n);
      expect(await linesOf(c.rowId)).toEqual([]);
    });

    it("wait for a later import that corrected the row again", async () => {
      const c = await corrected();
      const later = await importRows(c.id, [row(c.before.row.externalId!.slice(6), -8000n)]);
      expect(await previewImportUndo(t.db, c.log, AUDIT)).toMatchObject({ rowsRestored: 0, rowsLeftToLater: 1, splitsRestored: 0, splitsLost: 0, laterImports: 1 });
      await undo(c.log);
      expect((await byExternal(c.id, c.before.row.externalId!.slice(6))).amountCents).toBe(-8000n);
      await undo(later);
      expect((await byExternal(c.id, c.before.row.externalId!.slice(6))).amountCents).toBe(-10000n);
      expect(await linesOf(c.rowId)).toEqual(c.before.lines);
    });
  });

  it("a category picked by hand after the import stays, while the bank's own values go back", async () => {
    const id = await newAccount();
    const one = await importRows(id, [row("cat", -2000n)]);
    const log = await importRows(id, [row("cat", -2500n)]);
    const r = await byExternal(id, "cat");
    await updateTransaction(t.db, r.id, { categoryId: food });
    await undo(log);
    expect(await byExternal(id, "cat")).toMatchObject({ amountCents: -2000n, categoryId: food, categoryLocked: true });
    // The first import made the row: it goes with the category, and the preview says so.
    expect(await previewImportUndo(t.db, one, AUDIT)).toMatchObject({ ledgerRemoved: 1, workedOn: 1 });
  });

  it("an import that only corrected a row leaves nothing behind once the row went with its own import", async () => {
    const id = await newAccount();
    const one = await importRows(id, [row("z1", -2000n, { description: "ONLY HERE" })]);
    const two = await importRows(id, [row("z1", -2500n, { description: "ONLY HERE" })]);
    expect(await previewImportUndo(t.db, one, AUDIT)).toMatchObject({ ledgerRemoved: 1, laterImports: 1, created: { payees: [expect.stringMatching(/only here/i)], kept: [] } });
    await undo(one);
    expect((await payeeNames()).some((x) => /only here/i.test(x))).toBe(false);
    expect(await previewImportUndo(t.db, two, AUDIT)).toMatchObject({ removed: 0, rowsRestored: 0, rowsChangedSince: 0, rowsLeftToLater: 0 });
  });

  it("a row whose amount was changed by hand after the import is left alone, and counted", async () => {
    const id = await newAccount();
    await importRows(id, [row("amt", -2000n)]);
    const log = await importRows(id, [row("amt", -2500n)]);
    const r = await byExternal(id, "amt");
    await t.db.update(transaction).set({ amountCents: -2600n }).where(eq(transaction.id, r.id));
    expect(await previewImportUndo(t.db, log, AUDIT)).toMatchObject({ rowsRestored: 0, rowsChangedSince: 1 });
    await undo(log);
    expect((await byExternal(id, "amt")).amountCents).toBe(-2600n);
  });

  describe("lots picked by hand", () => {
    it("come back when the lot they name does, and the gain with them", async () => {
      const id = await newAccount("brokerage");
      const buys = [trade("b1", "buy", "2026-08-03", "10", "10.00", "TAA"), trade("b2", "buy", "2026-09-01", "10", "20.00", "TAA")];
      const sale = trade("s1", "sell", "2026-10-01", "5", "30.00", "TAA");
      await runTrades(id, [...buys, sale]);
      const [, second] = await t.db.select().from(lot).where(eq(lot.accountId, id)).orderBy(asc(lot.acquiredDate));
      const [sold] = await t.db.select().from(investmentTxn).where(eq(investmentTxn.externalId, "csvid:s1"));
      await setLotPicks(t.db, sold!.id, [{ lotId: second!.id, quantity: f8("5") }], AUDIT);
      const picks = await t.db.select().from(lotPick).where(eq(lotPick.sellTxnId, sold!.id));
      const gain = async () => (await t.db.select({ basis: lotDisposal.basisCents, gain: lotDisposal.gainCents }).from(lotDisposal).where(eq(lotDisposal.closeTxnId, sold!.id)))[0];
      // 5 sold at 30.00 = 150.00. From the lot of 20.00: basis 100.00, gain 50.00.
      expect(await gain()).toEqual({ basis: 10000n, gain: 5000n });
      // The broker corrects the second buy to another fund: no lot of TAA costs 20.00 any more.
      const buy = await runTrades(id, [{ ...buys[1]!, ticker: "TBB", name: "TBB fund" }]);
      // First in, first out from the lot of 10.00: basis 50.00, gain 100.00.
      expect(await gain()).toEqual({ basis: 5000n, gain: 10000n });
      expect(await previewImportUndo(t.db, buy, AUDIT)).toMatchObject({ rowsRestored: 1, picksLost: 0, created: { securities: ["TBB"] } });
      await undo(buy);
      expect(await gain()).toEqual({ basis: 10000n, gain: 5000n });
      expect(await t.db.select().from(security).where(eq(security.ticker, "TBB"))).toEqual([]);
      // Corrected to a sale of another fund, the sale loses its picks.
      const other = await runTrades(id, [{ ...sale, ticker: "TBB", name: "TBB fund" }]);
      expect(await t.db.select().from(lotPick).where(eq(lotPick.sellTxnId, sold!.id))).toEqual([]);
      expect(await previewImportUndo(t.db, other, AUDIT)).toMatchObject({ rowsRestored: 1, picksRestored: 1, picksLost: 0 });
      await undo(other);
      expect(await gain()).toEqual({ basis: 10000n, gain: 5000n });
      expect(await t.db.select().from(lotPick).where(eq(lotPick.sellTxnId, sold!.id))).toEqual(picks);
    });

    it("on a purchase the import added go with it, and are counted beforehand", async () => {
      const id = await newAccount("brokerage");
      await runTrades(id, [trade("c1", "buy", "2026-08-03", "10", "10.00", "TCC"), trade("c2", "sell", "2026-10-01", "5", "30.00", "TCC")]);
      const log = await runTrades(id, [trade("c3", "buy", "2026-09-01", "10", "20.00", "TCC")]);
      const [, second] = await t.db.select().from(lot).where(eq(lot.accountId, id)).orderBy(asc(lot.acquiredDate));
      const [sold] = await t.db.select().from(investmentTxn).where(eq(investmentTxn.externalId, "csvid:c2"));
      await setLotPicks(t.db, sold!.id, [{ lotId: second!.id, quantity: f8("5") }], AUDIT);
      expect(await previewImportUndo(t.db, log, AUDIT)).toMatchObject({ tradesRemoved: 1, picksLost: 1 });
    });
  });

  it("a cash transfer gets its bank row back, although the income feed linked the trade to another row in between", async () => {
    const bank = await newAccount("brokerage");
    const cash: MappedTrade = { ...trade("l1", "buy", "2026-09-10", "1", "40.00", "TFF"), type: "transfer", kind: "transfer_out", ticker: null, name: null, quantity: null, price: null, amountCents: -4000n, transferDirection: "out" };
    await runTrades(bank, [cash]);
    const stored = async () => (await t.db.select().from(investmentTxn).where(eq(investmentTxn.externalId, "csvid:l1")))[0]!;
    const first = await stored();
    expect(first.ledgerTransactionId).not.toBeNull();
    const [paid] = await t.db.select().from(transaction).where(eq(transaction.id, first.ledgerTransactionId!));
    // The broker corrects it to a dividend of 40.00; the feed then writes a register row for that dividend.
    const log = await runTrades(bank, [{ ...cash, type: "dividend", kind: "dividend", ticker: "TFF", name: "TFF fund", amountCents: 4000n, transferDirection: null }]);
    await t.db.update(account).set({ investmentIncomeFeed: "create" }).where(eq(account.id, bank));
    await runInvestmentIncomeFeed(t.db);
    expect((await stored()).ledgerTransactionId).not.toBe(first.ledgerTransactionId);
    await undo(log);
    await runInvestmentIncomeFeed(t.db);
    expect({ ...(await stored()), updatedAt: null }).toEqual({ ...first, updatedAt: null });
    expect((await t.db.select().from(transaction).where(eq(transaction.accountId, bank))).map((r) => ({ ...r, updatedAt: null }))).toEqual([{ ...paid!, updatedAt: null }]);
  });

  describe("securities, payees and tags the import created", () => {
    it("a security goes when nothing uses it, and stays, named, when a trade by hand does", async () => {
      const id = await newAccount("brokerage");
      const log = await runTrades(id, [trade("d1", "buy", "2026-08-03", "10", "10.00", "TDD"), trade("d2", "buy", "2026-08-03", "10", "10.00", "TEE")]);
      const [used] = await t.db.select().from(security).where(eq(security.ticker, "TDD"));
      await createInvestmentTxn(t.db, { accountId: id, date: "2026-09-01", type: "buy", securityId: used!.id, quantity: f8("1"), price: f8("11.00") }, { ...AUDIT, today: TODAY });
      expect((await previewImportUndo(t.db, log, AUDIT)).created).toMatchObject({ securities: ["TEE"], kept: [{ kind: "security", name: "TDD", reason: "in_use" }] });
      await undo(log);
      expect((await t.db.select().from(security).where(inArray(security.ticker, ["TDD", "TEE"]))).map((s) => s.ticker)).toEqual(["TDD"]);
      expect(await t.db.select().from(auditLog).where(eq(auditLog.action, "delete")).then((rows) => rows.filter((a) => a.entity === "security" && a.entityId !== used!.id).length)).toBeGreaterThan(0);
    });

    it("a payee the household edited, or that an active bill names, stays; one a suggestion names goes", async () => {
      const id = await newAccount();
      const log = await importRows(id, [row("p1", -100n, { description: "PLAIN PAYEE" }), row("p2", -200n, { description: "EDITED PAYEE" }), row("p3", -300n, { description: "BILL PAYEE" }), row("p4", -400n, { description: "SUGGESTED PAYEE" })]);
      const made = new Map((await t.db.select({ id: payee.id, name: payee.name }).from(payee)).map((p) => [p.name.toUpperCase(), p]));
      await t.db.update(payee).set({ defaultCategoryId: food }).where(eq(payee.id, made.get("EDITED PAYEE")!.id));
      const bill = { cadence: "monthly" as const, expectedCents: -300n };
      await t.db.insert(recurring).values([
        { ...bill, payeeId: made.get("BILL PAYEE")!.id, name: "Bill", source: "detected", status: "active" },
        { ...bill, payeeId: made.get("SUGGESTED PAYEE")!.id, name: "Maybe", source: "detected", status: "suggested" },
      ]);
      const report = await previewImportUndo(t.db, log, AUDIT);
      expect(report.created.payees.map((x) => x.toUpperCase()).sort()).toEqual(["PLAIN PAYEE", "SUGGESTED PAYEE"]);
      expect(report.created.kept.map((k) => [k.name.toUpperCase(), k.reason]).sort()).toEqual([["BILL PAYEE", "in_use"], ["EDITED PAYEE", "edited"]]);
      await undo(log);
      expect((await payeeNames()).map((x) => x.toUpperCase())).toEqual(expect.arrayContaining(["BILL PAYEE", "EDITED PAYEE"]));
      expect((await payeeNames()).map((x) => x.toUpperCase())).not.toContain("PLAIN PAYEE");
    });

    it("a payee a later import uses too goes with the last of the two", async () => {
      const id = await newAccount();
      const first = await importRows(id, [row("q1", -100n, { description: "SHARED PLACE" })]);
      const second = await importRows(id, [row("q2", -700n, { description: "SHARED PLACE", date: "2026-10-09" })]);
      const has = async () => (await payeeNames()).some((x) => x.toUpperCase() === "SHARED PLACE");
      await undo(first);
      expect(await has()).toBe(true);
      await undo(second);
      expect(await has()).toBe(false);
    });
  });

  it("the preview changes nothing, says what an undo would, and refuses what it would refuse", async () => {
    const id = await newAccount("brokerage");
    const [s] = await t.db.insert(security).values({ name: "Preview fund", type: "fund", priceMode: "implied" }).returning({ id: security.id });
    const day = async (units: string) => {
      const importLogId = await newLog(id, "csv.positions");
      await t.db.transaction((tx) => importHoldingSnapshot(tx, { accountId: id, date: "2026-10-01", source: "csv", importLogId, today: TODAY, positions: [{ securityId: s!.id, quantity: f8(units), price: f8("1.00"), valueCents: BigInt(units) * 100n, reportedCostBasisCents: null }] }));
      return importLogId;
    };
    const first = await day("10");
    const second = await day("20");
    await expect(previewImportUndo(t.db, first, AUDIT)).rejects.toMatchObject({ status: 409, code: "superseded" });
    const all = () => t.db.execute(sql`select (select count(*) from audit_log)::int as audits, (select count(*) from job)::int as jobs, (select value_cents from holding_snapshot where account_id = ${id}::uuid) as value, (select stats from import_log where id = ${second}::uuid) as stats`);
    const before = await all();
    expect(await previewImportUndo(t.db, second, AUDIT)).toMatchObject({ positionsRestored: true, balanceRestored: true, day: "2026-10-01", removed: 0 });
    expect(await all()).toEqual(before);
    await undo(second);
    await undo(first);
    await expect(previewImportUndo(t.db, first, AUDIT)).rejects.toMatchObject({ status: 409, code: "already_undone" });
  });

  it("an import from before there was a journal is still undone, from the rows its log kept", async () => {
    const id = await newAccount();
    await importRows(id, [row("old", -2000n)]);
    const log = await importRows(id, [row("old", -2500n), row("old2", -100n, { description: "OLD PLACE" })]);
    const r = await byExternal(id, "old");
    const fields = (amountCents: string) => ({ date: r.date, amountCents, rawDescription: r.rawDescription, memo: null });
    await t.db.execute(sql`delete from import_change where import_log_id = ${log}::uuid`);
    await t.db.update(importLog).set({ rawPayload: { accountId: id, before: { updated: [{ id: r.id, was: fields("-2000"), left: fields("-2500") }] } } }).where(eq(importLog.id, log));
    expect(await previewImportUndo(t.db, log, AUDIT)).toMatchObject({ old: true, ledgerRemoved: 1, rowsRestored: 1 });
    expect(await undo(log)).toMatchObject({ removed: 1, rowsRestored: 1 });
    expect((await byExternal(id, "old")).amountCents).toBe(-2000n);
    expect((await payeeNames()).map((x) => x.toUpperCase())).toContain("OLD PLACE");
  });
});
