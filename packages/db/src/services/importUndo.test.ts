import { readFileSync } from "node:fs";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mapOfxTrades, parseFixed8, parseOfx, type IsoDate, type MappedTrade } from "@meridian/shared";
import { account, auditLog, balanceSnapshot, category, connection, holdingSnapshot, importLog, investmentTxn, lot, price, security, transaction } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import type { AuditContext } from "./audit.js";
import { importHoldingSnapshot, rebuildImpliedPrices, type SnapshotPosition } from "./holdings.js";
import { undoImport } from "./importUndo.js";
import { importTrades, updateInvestmentTxn } from "./investmentTxns.js";
import { importCsvRows } from "./csvImport.js";

const TODAY = "2026-10-15";
const AUDIT: AuditContext = { userId: null, batchId: "00000000-0000-4000-8000-0000000006f1" };
const f8 = parseFixed8;
const fixture = readFileSync(new URL("../../../shared/src/__fixtures__/ofx/investment.ofx", import.meta.url));

/** Phase 6, lane O step O3: docs/design/phase-6/polish.md §2.7 and §2.8. */
describe.skipIf(!TEST_DATABASE_URL)("trades of two kinds of file, and undo", () => {
  let t: TestDb;
  let n = 0;
  let trades: MappedTrade[];
  beforeAll(async () => {
    t = await createTestDb();
    trades = (await mapOfxTrades(parseOfx(new Uint8Array(fixture)).statements[0]!, { today: TODAY })).trades;
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  const newAccount = async (values: Partial<typeof account.$inferInsert> = {}) =>
    (await t.db.insert(account).values({ name: `Brokerage ${++n}`, type: "brokerage", taxTreatment: "taxable", onBudget: false, ...values }).returning({ id: account.id }))[0]!.id;
  const newLog = async (accountId: string, kind: "ofx" | "csv" | "csv.trades" | "csv.positions" = "ofx") =>
    (await t.db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId }, stats: { created: 1 } }).returning({ id: importLog.id }))[0]!.id;
  const buy = (externalId: string, over: Partial<MappedTrade> = {}): MappedTrade => ({ ...trades.find((x) => x.externalId === "ofx:T1")!, externalId, ...over });
  const run = async (accountId: string, list: readonly MappedTrade[], source: "csv" | "ofx" = "ofx") => {
    const importLogId = await newLog(accountId, source === "ofx" ? "ofx" : "csv.trades");
    return { importLogId, result: await importTrades(t.db, { accountId, trades: list, source, importLogId, today: TODAY, ctx: AUDIT }) };
  };
  const rowsOf = (accountId: string) => t.db.select().from(investmentTxn).where(eq(investmentTxn.accountId, accountId)).orderBy(asc(investmentTxn.date), asc(investmentTxn.sequence), asc(investmentTxn.externalId));
  /** Everything an import of trades or positions can change in these accounts, without row ids and times. */
  const state = async (...accountIds: string[]) => {
    const out = [];
    for (const id of accountIds) {
      const ledger = await t.db.select().from(transaction).where(eq(transaction.accountId, id)).orderBy(asc(transaction.date), asc(transaction.amountCents));
      const lots = await t.db.select().from(lot).where(eq(lot.accountId, id)).orderBy(asc(lot.acquiredDate), asc(lot.costBasisCents));
      const positions = await t.db.select().from(holdingSnapshot).where(eq(holdingSnapshot.accountId, id)).orderBy(asc(holdingSnapshot.date), asc(holdingSnapshot.securityId));
      const balances = await t.db.select().from(balanceSnapshot).where(eq(balanceSnapshot.accountId, id)).orderBy(asc(balanceSnapshot.date));
      const [acct] = await t.db.select().from(account).where(eq(account.id, id));
      out.push({
        ledger: ledger.map((r) => [r.externalId, r.date, r.amountCents, r.isTransfer, r.categoryId, r.transferPairId]),
        trades: (await rowsOf(id)).map((r) => [r.externalId, r.date, r.type, r.quantity, r.amountCents, r.transferGroupId, r.counterpartyAccountId]),
        lots: lots.map((l) => [l.acquiredDate, l.quantity, l.costBasisCents]),
        positions: positions.map((p) => [p.date, p.securityId, p.quantity, p.price, p.valueCents, p.reportedCostBasisCents, p.source, p.importLogId]),
        balances: balances.map((b) => [b.date, b.balanceCents, b.availableCents, b.source]),
        account: [acct!.balanceCents, acct!.balanceDate],
      });
    }
    return out;
  };

  describe("a file that names its securities by number only (Phase 6 review, OFX-1)", () => {
    const whole = fixture.toString("latin1");
    const listless = whole.replace(/<SECLISTMSGSRSV1>[\s\S]*<\/SECLISTMSGSRSV1>/, "");
    const tradesOf = async (file: string) => (await mapOfxTrades(parseOfx(new TextEncoder().encode(file)).statements[0]!, { today: TODAY })).trades;
    const securitiesOf = async (id: string) => (await rowsOf(id)).map((r) => [r.externalId, r.securityId]);

    it("keeps the securities stored for its trades, for new rows of the same number too", async () => {
      const id = await newAccount();
      const known = trades.filter((x) => x.externalId !== "ofx:T1");
      await run(id, known);
      const before = await securitiesOf(id);
      const unlisted = await tradesOf(listless);
      expect(unlisted.filter((x) => x.securityUnlisted).length).toBeGreaterThan(3);
      const vti = trades.find((x) => x.externalId === "ofx:T1")!;
      const same = known.find((x) => x.ticker === vti.ticker)!;
      const count = async () => (await t.db.select({ id: security.id }).from(security)).length;
      const securities = await count();
      const { result } = await run(id, unlisted);
      // Before, every trade with a security was moved to a placeholder of its own.
      expect(result).toMatchObject({ created: 1, updated: 0, securitiesCreated: 0 });
      expect(await count()).toBe(securities);
      const after = new Map((await securitiesOf(id)).map(([ext, sec]) => [ext!, sec]));
      for (const [ext, sec] of before) expect(after.get(ext!), String(ext)).toBe(sec);
      expect(after.get("ofx:T1")).toBe(after.get(same.externalId));
    });
  });

  it("undo puts back the trades an import changed, with their lots, ledger rows and pairings", async () => {
    const id = await newAccount();
    await run(id, trades);
    const before = await state(id);
    // The institution corrects two rows: 100 shares become 90 at the same total, and a cash movement another amount.
    const cash = trades.find((x) => x.type === "transfer" && x.quantity === null)!;
    const corrected = trades.map((x) => (x.externalId === "ofx:T1" ? { ...x, quantity: f8("90") } : x === cash ? { ...x, amountCents: x.amountCents + 100n } : x));
    const { result, importLogId } = await run(id, corrected);
    expect(result).toMatchObject({ created: 0, updated: 2 });
    expect((await state(id))[0]!.lots).not.toEqual(before[0]!.lots);
    expect((await state(id))[0]!.ledger).not.toEqual(before[0]!.ledger);
    expect(await undoImport(t.db, importLogId, AUDIT)).toMatchObject({ removed: 0, rowsRestored: 2 });
    expect(await state(id)).toEqual(before);

    // A row edited by hand after the import keeps the household's value.
    const again = await run(id, corrected);
    const t1 = (await rowsOf(id)).find((r) => r.externalId === "ofx:T1")!;
    await updateInvestmentTxn(t.db, t1.id, { memo: "checked" }, { ...AUDIT, today: TODAY });
    await updateInvestmentTxn(t.db, t1.id, { quantity: f8("91") }, { ...AUDIT, today: TODAY });
    expect(await undoImport(t.db, again.importLogId, AUDIT)).toMatchObject({ rowsRestored: 1 });
    expect((await rowsOf(id)).find((r) => r.externalId === "ofx:T1")!.quantity).toBe("91.00000000");
  });

  it("100 shares at 50.00 with a commission of 25.00 is −502500, and one lot of that cost", async () => {
    const id = await newAccount();
    const { result } = await run(id, [buy("ofx:T1")]);
    expect(result).toMatchObject({ created: 1, alreadyThere: 0 });
    const [row] = await rowsOf(id);
    // 100 × 5000 + 2500 = 502500
    expect(row).toMatchObject({ type: "buy", quantity: "100.00000000", amountCents: -502500n, feeCents: 2500n, source: "ofx", externalId: "ofx:T1" });
    expect((await state(id))[0]!.lots).toEqual([["2026-09-03", "100.00000000", 502500n]]);
  });

  it("two buys from a CSV and three from an OFX file: two are there already, one is new", async () => {
    const id = await newAccount();
    await run(id, [buy("csvid:A"), buy("csvid:B", { sequence: 1 })], "csv");
    const three = ["1", "2", "3"].map((f, i) => buy(`ofx:${f}`, { sequence: i }));
    const { result } = await run(id, three);
    expect(result).toMatchObject({ created: 1, alreadyThere: 2, unchanged: 0 });
    expect((await state(id))[0]!.lots).toHaveLength(3);
    // The same file again: the third is known by its id, the other two are the CSV's.
    expect((await run(id, three)).result).toMatchObject({ created: 0, unchanged: 1, alreadyThere: 2 });
    // And a CSV with ids of another kind finds the OFX file's rows and the first CSV's.
    expect((await run(id, ["x", "y", "z"].map((f, i) => buy(`inv:${f}`, { sequence: i })), "csv")).result).toMatchObject({ created: 0, alreadyThere: 3 });
  });

  it("only an equal date, type, security, quantity and amount is the same trade; a manual row counts", async () => {
    const id = await newAccount();
    await run(id, [buy("ofx:1")]);
    await t.db.update(investmentTxn).set({ externalId: null, source: "manual", importLogId: null }).where(eq(investmentTxn.accountId, id));
    const others = [
      buy("ofx:2", { date: "2026-09-04" }),
      buy("ofx:3", { quantity: f8("99") }),
      buy("ofx:4", { amountCents: -502499n }),
      buy("ofx:5", { ticker: "ABC", name: "Another", cusip: null }),
      buy("ofx:6"),
    ];
    expect((await run(id, others)).result).toMatchObject({ created: 4, alreadyThere: 1 });
  });

  it("a split is compared by its ratio, and a reversal may be signed either way", async () => {
    const id = await newAccount();
    const split = trades.find((x) => x.type === "split")!;
    const reversal = trades.find((x) => x.externalId === "ofx:T6")!;
    await run(id, [{ ...split, externalId: "inv:s", quantity: f8("92") }, { ...reversal, externalId: "inv:r", amountCents: 100n }], "csv");
    expect((await run(id, [split, reversal])).result).toMatchObject({ created: 0, alreadyThere: 2 });
    expect((await run(id, [{ ...split, externalId: "ofx:other", splitNum: 3 }])).result.created).toBe(1);
  });

  it("undoing the trades of a statement restores the ledger, the trades and the lots; importing it again gives the same as before", async () => {
    const id = await newAccount();
    await run(id, [buy("csvid:old", { date: "2026-08-01" })], "csv");
    const before = await state(id);
    const { result, importLogId } = await run(id, trades);
    // T0 and T17 move cash: an account without a feed gets a ledger row for each.
    expect(result).toMatchObject({ created: 14, ledgerCreated: 2 });
    const after = await state(id);
    expect(after[0]!.ledger.map((r) => [r[2], r[3]])).toEqual([[600000n, true], [-10000n, true]]);
    expect(await undoImport(t.db, importLogId, AUDIT)).toEqual({ removed: 16, rowsRestored: 0, forgotten: 0, positionsRestored: false, balanceRestored: false });
    expect(await state(id)).toEqual(before);
    await expect(undoImport(t.db, importLogId, AUDIT)).rejects.toMatchObject({ status: 409, code: "already_undone" });
    await run(id, trades);
    expect(await state(id)).toEqual(after);
  });

  it("a bank row that a cash movement was linked to is not a transfer any more after the undo, with its category", async () => {
    const conn = (await t.db.insert(connection).values({ type: "simplefin", name: "Broker" }).returning({ id: connection.id }))[0]!.id;
    const id = await newAccount({ connectionId: conn, externalId: "INV-1" });
    const cat = (await t.db.insert(category).values({ name: "Odd deposits", bucket: "spending", position: 90 }).returning({ id: category.id }))[0]!.id;
    await t.db.insert(transaction).values({ accountId: id, externalId: "B1", source: "simplefin", date: "2026-09-03", amountCents: 600000n, rawDescription: "INCOMING", categoryId: cat });
    const before = await state(id);
    const { result, importLogId } = await run(id, trades);
    expect(result).toMatchObject({ linked: 1, ledgerCreated: 0 });
    expect((await state(id))[0]!.ledger).toEqual([["B1", "2026-09-03", 600000n, true, null, null]]);
    await undoImport(t.db, importLogId, AUDIT);
    expect(await state(id)).toEqual(before);
  });

  it("a cash row that is the household's own row by another path stays; only the recorded id is forgotten", async () => {
    const id = await newAccount();
    // Five days before the statement's date: too far for the link, near enough to be the same purchase.
    await importCsvRows(t.db, { accountId: id, rows: [{ rowIndex: 0, date: "2026-08-29", amountCents: 600000n, description: "ELECTRONIC FUNDS TRANSFER RECEIVED", externalId: "csvid:1" }], importLogId: await newLog(id, "csv") });
    await t.db.update(transaction).set({ source: "manual", isTransfer: false }).where(eq(transaction.accountId, id));
    const before = await state(id);
    const { importLogId, result } = await run(id, trades.filter((x) => x.externalId === "ofx:T0"));
    expect(result).toMatchObject({ created: 1, ledgerCreated: 0 });
    expect(await undoImport(t.db, importLogId, AUDIT)).toMatchObject({ removed: 1, forgotten: 1 });
    expect(await state(id)).toEqual(before);
  });

  it("rows worked on by hand stop the undo until it is forced, and are then audited one by one", async () => {
    const id = await newAccount();
    const { importLogId } = await run(id, [buy("ofx:1"), buy("ofx:2", { sequence: 1 })]);
    const [row] = await rowsOf(id);
    await updateInvestmentTxn(t.db, row!.id, { memo: "from the bonus" }, { ...AUDIT, today: TODAY });
    await expect(undoImport(t.db, importLogId, AUDIT)).rejects.toMatchObject({ status: 409, code: "edited_rows", message: expect.stringMatching(/^1 row/) });
    expect(await rowsOf(id)).toHaveLength(2);
    expect(await undoImport(t.db, importLogId, AUDIT, { force: true })).toMatchObject({ removed: 2 });
    expect(await rowsOf(id)).toHaveLength(0);
    expect(await t.db.select().from(auditLog).where(and(eq(auditLog.entityId, row!.id), eq(auditLog.action, "delete")))).toHaveLength(1);
  });

  it("a share transfer paired with another account's leg releases that leg, and the other account's lots follow", async () => {
    const [from, to] = [await newAccount(), await newAccount()];
    // Seven shares: the other tests' unpaired legs move five.
    const leg = { ...trades.find((x) => x.externalId === "ofx:T9")!, quantity: f8("7") };
    await run(from, [buy("ofx:1"), { ...leg, externalId: "ofx:out", kind: "transfer_out", transferDirection: "out" }]);
    const before = await state(from, to);
    const { importLogId, result } = await run(to, [leg]);
    expect(result.transfersPaired).toBe(1);
    // 7 of the 100 shares at 50.25 each: 351.75 of basis moves along.
    expect((await state(to))[0]!.lots).toEqual([["2026-09-03", "7.00000000", 35175n]]);
    await undoImport(t.db, importLogId, AUDIT);
    expect(await state(from, to)).toEqual(before);
  });

  describe("positions", () => {
    const newSecurity = async (ticker: string) => (await t.db.insert(security).values({ ticker, name: ticker, type: "etf", assetClass: "us_stock", priceMode: "implied" }).returning({ id: security.id }))[0]!.id;
    const position = (securityId: string, quantity: string, valueCents: bigint): SnapshotPosition => ({ securityId, quantity: f8(quantity), price: null, valueCents, reportedCostBasisCents: null });
    const write = async (accountId: string, date: IsoDate, positions: SnapshotPosition[], kind: "ofx" | "csv.positions" = "csv.positions") => {
      const importLogId = await newLog(accountId, kind);
      await t.db.transaction(async (tx) => {
        const r = await importHoldingSnapshot(tx, { accountId, date, source: "csv", importLogId, positions, today: TODAY });
        await rebuildImpliedPrices(tx, { securityIds: r.securityIds, dates: [date] });
      });
      return importLogId;
    };
    const implied = async (securityId: string) => (await t.db.select().from(price).where(eq(price.securityId, securityId)).orderBy(asc(price.date))).map((p) => [p.date, p.close]);

    it("undo puts back the day's rows, balance and implied prices, layer by layer", async () => {
      const id = await newAccount();
      const [a, b] = [await newSecurity(`PA${n}`), await newSecurity(`PB${n}`)];
      const empty = await state(id);
      const first = await write(id, "2026-10-10", [position(a, "10", 50000n)]);
      const afterFirst = await state(id);
      const second = await write(id, "2026-10-10", [position(a, "12", 72000n), position(b, "1", 100n)], "ofx");
      expect((await state(id))[0]).toMatchObject({ balances: [["2026-10-10", 72100n, null, "csv"]], account: [72100n, "2026-10-10"] });
      expect(await implied(a)).toEqual([["2026-10-10", "60.00000000"]]);
      await expect(undoImport(t.db, first, AUDIT)).rejects.toMatchObject({ status: 409, code: "superseded" });
      expect(await undoImport(t.db, second, AUDIT)).toEqual({ removed: 0, rowsRestored: 0, forgotten: 0, positionsRestored: true, balanceRestored: true });
      expect(await state(id)).toEqual(afterFirst);
      expect(await implied(a)).toEqual([["2026-10-10", "50.00000000"]]);
      expect(await implied(b)).toEqual([]);
      await undoImport(t.db, first, AUDIT);
      expect(await state(id)).toEqual(empty);
    });

    it("the account's balance goes back to the latest day that is left", async () => {
      const id = await newAccount();
      const a = await newSecurity(`PC${n}`);
      const late = await write(id, "2026-10-12", [position(a, "1", 300n)]);
      await write(id, "2026-10-11", [position(a, "1", 200n)]);
      expect((await state(id))[0]!.account).toEqual([300n, "2026-10-12"]);
      await undoImport(t.db, late, AUDIT);
      expect((await state(id))[0]!.account).toEqual([200n, "2026-10-11"]);
    });

    it("an import made before imports kept what they replaced is not undone, and neither is a sync", async () => {
      const id = await newAccount();
      await expect(undoImport(t.db, await newLog(id, "csv.positions"), AUDIT)).rejects.toMatchObject({ status: 409, code: "not_undoable" });
      const [sync] = await t.db.insert(importLog).values({ kind: "simplefin.sync", status: "ok" }).returning({ id: importLog.id });
      await expect(undoImport(t.db, sync!.id, AUDIT)).rejects.toMatchObject({ status: 400, code: "not_undoable" });
      await expect(undoImport(t.db, "00000000-0000-4000-8000-00000000dead", AUDIT)).rejects.toMatchObject({ status: 404 });
    });
  });
});
