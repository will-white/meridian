import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, type IsoDate, type MappedRow, type MappedTrade } from "@meridian/shared";
import { account, category, householdSetting, importLog, investmentTxn, payee, rule, split, tag, transaction, transactionTag } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { seededRandom } from "../test/randomLedger.js";
import { PlanError, type AuditContext } from "./audit.js";
import { importCsvFile } from "./csvImport.js";
import { importHoldingSnapshot, rebuildImpliedPrices } from "./holdings.js";
import { journaled } from "./importJournal.js";
import { runInvestmentIncomeFeed } from "./investmentIncome.js";
import { previewImportUndo, undoImport, type UndoReport } from "./importUndo.js";
import { importTrades, updateInvestmentTxn } from "./investmentTxns.js";
import { setLotPicks } from "./lots.js";
import { importOfxBankRows } from "./ofxImport.js";
import { resolveSecurity } from "./securities.js";
import { setTransactionSplits, updateTransaction } from "./transactions.js";
import { pairTransfersInDb } from "./transfers.js";

const TODAY = "2026-10-15";
const FIRST = "2026-08-01";
const AUDIT: AuditContext = { userId: null, batchId: "00000000-0000-4000-8000-0000000007a1" };
const ONE = 100_000_000n;
/** More worlds for a long run: `UNDO_WORLDS=2000`; one of them again: `UNDO_SEED=<seed>`. */
/** Seeds to skip, for a long run over worlds not tried yet. */
const FROM = Number(process.env["UNDO_FROM"] ?? 0);
const WORLDS = Number(process.env["UNDO_WORLDS"] ?? 60);
const ONLY = process.env["UNDO_SEED"];

/**
 * Improvements, import lane: an undo restores exactly what was there. Every case makes a random
 * household (rows typed in, from the feed and from earlier files, with splits, tags, notes, hand
 * categories, transfer pairs, rules, trades with picked lots, share transfers, positions,
 * balances), dumps every table an import can touch, imports random files that repeat, correct and
 * add rows, and undoes them: the last one first, comparing after every step, or in a random
 * order, comparing at the end.
 */
describe.skipIf(!TEST_DATABASE_URL)("import, then undo, over random ledgers and files", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  /**
   * Every row of the tables an import can touch, without times of writing and the ids of rows that
   * are rewritten whole. The income feed's own rows are among those: the worker writes them again.
   * A lot is named by the purchase it came from: one that a file removes, or that is missing
   * between the two builds of accounts with transfers both ways, comes back with a new id, which
   * nothing but picks and other lots refers to.
   */
  const dump = async () => {
    const without: Record<string, string[]> = {
      transaction: [],
      split: [],
      transaction_tag: [],
      transaction_alias: [],
      transfer_dismissal: [],
      payee: [],
      tag: [],
      category: [],
      security: [],
      security_alias: [],
      security_allocation: [],
      investment_txn: [],
      lot: ["rebuilt_at"],
      lot_pick: [],
      lot_disposal: ["id", "rebuilt_at"],
      price: ["id"],
      holding_snapshot: ["id", "created_at"],
      balance_snapshot: ["id", "created_at"],
      account: [],
    };
    const out: Record<string, string[]> = {};
    for (const [table, drop] of Object.entries(without)) {
      const rows = await t.db.execute<{ row: string }>(sql`select (to_jsonb(x) - ${sql.raw(`array[${["updated_at", ...drop].map((c) => `'${c}'`).join(",")}]::text[]`)})::text as row from ${sql.identifier(table)} x`);
      out[table] = rows.map((r) => r.row).sort();
    }
    const fed = new Map<string, string>();
    out["transaction"] = out["transaction"]!.map((row) => {
      const { id, created_at, ...rest } = JSON.parse(row) as Record<string, string>;
      if (rest["source"] !== "investment") return row;
      fed.set(id!, rest["external_id"]!);
      return JSON.stringify(rest);
    });
    out["investment_txn"] = out["investment_txn"]!.map((row) => row.replace(/("ledger_transaction_id": ")([^"]+)/, (all, key: string, id: string) => (fed.has(id) ? `${key}${fed.get(id)!}` : all)));
    const lots = out["lot"]!.map((row) => JSON.parse(row) as Record<string, string>);
    const names = new Map(lots.map((l) => [l["id"]!, `${l["opened_by_txn_id"]}#${l["ordinal"]}`]));
    for (const table of ["lot", "lot_pick", "lot_disposal"]) out[table] = out[table]!.map((row) => row.replace(/"[0-9a-f-]{36}"/g, (id) => `"${names.get(id.slice(1, -1)) ?? id.slice(1, -1)}"`));
    return out;
  };
  const same = (now: Awaited<ReturnType<typeof dump>>, before: Awaited<ReturnType<typeof dump>>, what: string) => {
    for (const table of Object.keys(before)) {
      const missing = before[table]!.filter((r) => !now[table]!.includes(r));
      const extra = now[table]!.filter((r) => !before[table]!.includes(r));
      if (missing.length + extra.length > 0) throw new Error(`${what}: ${table}\n- ${missing.join("\n- ")}\n+ ${extra.join("\n+ ")}`);
    }
  };

  async function world(seed: number) {
    const next = seededRandom(seed);
    const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
    const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
    const chance = (p: number) => next() < p;
    const day = (): IsoDate => addDays(FIRST, int(0, 74));
    const db = t.db;
    await db.execute(sql`truncate account, category, payee, tag, security, rule, import_log, job, audit_log, household_setting restart identity cascade`);

    const cats = await db.insert(category).values(["Dining", "Groceries", "Travel", "Dividends"].map((name, i) => ({ name: `W ${name}`, bucket: i === 3 ? ("income" as const) : ("spending" as const) }))).returning({ id: category.id });
    const catIds = cats.map((c) => c.id);
    await db.insert(householdSetting).values({ id: 1, planStartMonth: "2026-08", investmentIncomeCategoryId: catIds[3]! });
    const newAccount = async (name: string, type: "checking" | "savings" | "credit" | "brokerage", values: Partial<typeof account.$inferInsert> = {}) =>
      (await db.insert(account).values({ name, type, taxTreatment: type === "brokerage" ? "taxable" : "none", onBudget: type !== "brokerage", ...values }).returning({ id: account.id }))[0]!.id;
    const banks = [await newAccount("Checking", "checking"), await newAccount("Savings", "savings", chance(0.5) ? { balanceCents: 12300n, balanceDate: "2026-08-15" } : {}), await newAccount("Card", "credit")];
    const brokers = [await newAccount("Broker A", "brokerage", { investmentIncomeFeed: pick(["off", "link", "create"] as const) }), await newAccount("Broker B", "brokerage", chance(0.5) ? { balanceCents: 900000n, balanceDate: "2026-08-20" } : {})];

    const names = ["CORNER CAFE", "KING MARKET", "CITY RAIL", "BOOK SHOP", "ONLINE TRANSFER", "RENT SHARE", "GYM CLUB", "PHONE CO"];
    await db.insert(payee).values([{ name: "Corner Cafe", defaultCategoryId: catIds[0]! }, { name: "King Market", defaultCategoryId: catIds[1]! }]);
    const tags = await db.insert(tag).values([{ name: "trip" }, { name: "shared" }]).returning({ id: tag.id });
    const rules = [
      { name: "market", conditions: { description: { op: "contains", value: "MARKET" } }, actions: { setCategoryId: catIds[1], addTags: ["shared", "food"] } },
      { name: "rail", conditions: { description: { op: "contains", value: "RAIL" } }, actions: { setPayee: "City Transit", setCategoryId: catIds[2] } },
      { name: "rent", conditions: { description: { op: "contains", value: "RENT" } }, actions: { markTransfer: false } },
      { name: "gym", conditions: { description: { op: "contains", value: "GYM" } }, actions: { markTransfer: true } },
    ];
    const active = rules.filter(() => chance(0.7)).map((r, position) => ({ ...r, position }));
    if (active.length > 0) await db.insert(rule).values(active);

    const amounts = [1000n, 2500n, 4000n, 12000n, 50000n];
    const amount = () => (chance(0.5) ? 1n : -1n) * pick(amounts);
    let ids = 0;
    const newLog = async (accountId: string, kind: "csv" | "ofx" | "csv.trades" | "csv.positions") => (await db.insert(importLog).values({ kind, status: "ok", rawPayload: { accountId } }).returning({ id: importLog.id }))[0]!.id;

    type Bank = MappedRow & { accountId: string };
    const listed: Bank[] = [];
    const bankRow = (accountId: string, prefix: string): Bank => ({ rowIndex: 0, accountId, date: day(), amountCents: amount(), description: pick(names), externalId: `${prefix}${++ids}`, ...(chance(0.3) ? { memo: `memo ${int(1, 3)}` } : {}) });
    /** A bank file: rows an earlier file had (as they were, or corrected), rows the ledger has under other ids, the other half of a row elsewhere, new ones. */
    const bankFile = async (accountId: string, prefix: "csvid:" | "ofx:"): Promise<MappedRow[]> => {
      const rows: Bank[] = [];
      for (const r of listed.filter((x) => x.accountId === accountId && x.externalId.startsWith(prefix))) {
        if (chance(0.4)) continue;
        const one = { ...r };
        const change = int(0, 4);
        if (change === 0) one.amountCents = amount();
        if (change === 1) one.date = addDays(one.date, one.date < "2026-10-10" ? 1 : -1);
        if (change === 2) one.description = `${one.description} 2`;
        if (change === 3) one.memo = "corrected";
        rows.push(one);
      }
      const stored = await db.select().from(transaction);
      for (let i = int(0, 5); i > 0; i--) {
        const like = stored.length > 0 && chance(0.6) ? pick(stored) : null;
        const fresh = bankRow(accountId, prefix);
        if (like && like.accountId === accountId) rows.push({ ...fresh, date: like.date, amountCents: like.amountCents, description: chance(0.7) ? like.rawDescription : fresh.description });
        else if (like) rows.push({ ...fresh, date: like.date, amountCents: -like.amountCents });
        else rows.push(fresh);
      }
      const byId = new Map(rows.map((r) => [r.externalId, r]));
      for (const r of byId.values()) {
        const at = listed.findIndex((x) => x.externalId === r.externalId);
        if (at < 0) listed.push(r);
      }
      return [...byId.values()].map(({ accountId: _a, ...r }, rowIndex) => ({ ...r, rowIndex }));
    };

    type Trade = MappedTrade & { accountId: string };
    const traded: Trade[] = [];
    const tickers = ["VTI", "BND", "QQQ", "ABC", "XYZ"];
    const share = (row: Trade, direction: "in" | "out"): Trade => ({ ...row, kind: direction === "in" ? "transfer_in" : "transfer_out", transferDirection: direction });
    const trade = (accountId: string): Trade => {
      const type = pick(["buy", "buy", "buy", "sell", "sell", "dividend", "reinvest", "split", "transfer", "transfer", "cash", "cash", "fee"] as const);
      const ticker = pick(tickers.slice(0, chance(0.8) ? 2 : 5));
      const quantity = BigInt(int(1, 12)) * ONE;
      const base = { rowIndex: 0, sequence: 0, accountId, date: day(), kind: "buy" as const, ticker, name: `${ticker} fund`, cusip: null, quantity: null, price: null, amountCents: 0n, feeCents: 0n, splitNum: null, splitDen: null, transferDirection: null, externalId: `csvid:t${++ids}`, rawDescription: type.toUpperCase(), derived: [], warnings: [] };
      const cents = (quantity / ONE) * 1000n;
      switch (type) {
        case "buy":
        case "reinvest":
          return { ...base, type, quantity, price: 10n * ONE, amountCents: -cents };
        case "sell":
          return { ...base, type, quantity, price: 10n * ONE, amountCents: cents };
        case "dividend":
          return { ...base, type, amountCents: pick(amounts) };
        case "fee":
          return { ...base, type, amountCents: -100n };
        case "split":
          return { ...base, type, splitNum: 2, splitDen: 1 };
        case "transfer":
          return share({ ...base, type, quantity }, pick(["in", "out"] as const));
        case "cash": {
          const cash = amount();
          return { ...base, type: "transfer", ticker: null, name: null, amountCents: cash, transferDirection: cash > 0n ? "in" : "out" };
        }
      }
    };
    const tradesFile = (accountId: string, fresh: number): MappedTrade[] => {
      const rows: Trade[] = [];
      for (const r of traded.filter((x) => x.accountId === accountId)) {
        if (chance(0.4)) continue;
        const other = trade(accountId);
        const change = int(0, 4);
        // The institution corrects a trade: another one under the same id, another day, another count, another security.
        if (change === 0) rows.push({ ...other, externalId: r.externalId });
        else if (change === 1) rows.push({ ...r, date: day() });
        else if (change === 2 && r.quantity !== null) rows.push({ ...r, quantity: BigInt(int(1, 12)) * ONE });
        else if (change === 3 && r.ticker !== null) rows.push({ ...r, ticker: other.ticker ?? "NEW", name: `${other.ticker ?? "NEW"} fund` });
        else rows.push(r);
      }
      for (let i = 0; i < fresh; i++) {
        const one = trade(accountId);
        const leg = traded.filter((x) => x.accountId !== accountId && x.type === "transfer" && x.quantity !== null);
        const like = leg.length > 0 && chance(0.5) ? pick(leg) : null;
        const mirrored = like ? share({ ...like, accountId, externalId: one.externalId }, like.transferDirection === "in" ? "out" : "in") : one;
        rows.push(mirrored);
        traded.push(mirrored);
      }
      return rows.map(({ accountId: _a, ...r }, rowIndex) => ({ ...r, rowIndex, sequence: rowIndex }));
    };

    const files = {
      csv: async () => {
        const accountId = pick(banks);
        const rows = await bankFile(accountId, "csvid:");
        const importLogId = await newLog(accountId, "csv");
        await importCsvFile(db, { accountId, rows, importLogId, importSuspects: chance(0.3) });
        return importLogId;
      },
      ofx: async () => {
        const accountId = pick(chance(0.85) ? banks : brokers);
        const rows = await bankFile(accountId, "ofx:");
        const importLogId = await newLog(accountId, "ofx");
        const balance = chance(0.6) ? { date: pick(["2026-09-30", "2026-10-10", "2026-10-12"]), amountCents: accountId === banks[2] ? -5000n : 1000n * BigInt(int(1, 9)) } : null;
        await importOfxBankRows(db, { accountId, mapping: { rows: rows.map((r) => ({ ...r, note: null })), corrections: [], errors: [], warnings: [], listedIds: new Set(rows.map((r) => r.externalId)), balance }, range: { start: FIRST, end: TODAY }, importLogId, balance, today: TODAY, importSuspects: chance(0.3) });
        return importLogId;
      },
      trades: async (fresh = int(0, 5)) => {
        const accountId = pick(brokers);
        const importLogId = await newLog(accountId, "csv.trades");
        await importTrades(db, { accountId, trades: tradesFile(accountId, fresh), importLogId, today: TODAY, ctx: AUDIT });
        return importLogId;
      },
      positions: async () => {
        const accountId = pick(brokers);
        const importLogId = await newLog(accountId, "csv.positions");
        const date = pick(["2026-09-30", "2026-10-10"]);
        const held = [...new Set([pick(tickers), pick(tickers), pick(["POS1", "POS2", "POS3"])])];
        const values = held.map((ticker) => ({ ticker, units: BigInt(int(1, 20)), dollars: BigInt(int(5, 15)) }));
        const setBalance = chance(0.7);
        await db.transaction((tx) =>
          journaled(tx, importLogId, async () => {
            const positions = [];
            for (const v of values) {
              const s = await resolveSecurity(tx, { ticker: v.ticker, name: `${v.ticker} fund` }, { createIfMissing: true, source: "csv" });
              positions.push({ securityId: s.id!, quantity: v.units * ONE, price: v.dollars * ONE, valueCents: v.units * v.dollars * 100n, reportedCostBasisCents: null });
            }
            const result = await importHoldingSnapshot(tx, { accountId, date, source: "csv", positions, importLogId, setBalance, today: TODAY });
            await rebuildImpliedPrices(tx, { securityIds: result.securityIds, dates: [date] });
          }),
        );
        return importLogId;
      },
    };

    // The household's ledger before the files under test.
    for (let i = int(4, 14); i > 0; i--) {
      const accountId = pick(banks);
      const row = bankRow(accountId, "x");
      const source = pick(["manual", "simplefin"] as const);
      const [r] = await db
        .insert(transaction)
        .values({ accountId, source, date: row.date, amountCents: row.amountCents, rawDescription: row.description, externalId: source === "simplefin" ? row.externalId : null, categoryId: chance(0.6) ? pick(catIds) : null, notes: chance(0.2) ? "asked about it" : null })
        .returning({ id: transaction.id });
      if (chance(0.3)) await db.insert(transactionTag).values({ transactionId: r!.id, tagId: pick(tags).id });
    }
    for (let i = int(0, 2); i > 0; i--) await files.csv();
    for (let i = int(0, 2); i > 0; i--) await files.ofx();
    for (let i = int(1, 3); i > 0; i--) await files.trades(int(3, 9));
    if (chance(0.6)) {
      // Two purchases to pick from and a sale that `handWork` can cover with either.
      const accountId = pick(brokers);
      const base = { ...trade(accountId), ticker: "VTI", name: "VTI fund", price: 10n * ONE, splitNum: null, splitDen: null, transferDirection: null };
      const own: Trade[] = [
        { ...base, type: "buy", kind: "buy", date: FIRST, quantity: 12n * ONE, amountCents: -12000n, externalId: `csvid:t${++ids}`, rawDescription: "BUY" },
        { ...base, type: "buy", kind: "buy", date: addDays(FIRST, 3), quantity: 12n * ONE, amountCents: -12000n, externalId: `csvid:t${++ids}`, rawDescription: "BUY" },
        { ...base, type: "sell", kind: "sell", date: "2026-10-09", quantity: 2n * ONE, amountCents: 2000n, externalId: `csvid:t${++ids}`, rawDescription: "SELL" },
      ];
      traded.push(...own);
      await importTrades(db, { accountId, trades: own.map(({ accountId: _a, ...r }, rowIndex) => ({ ...r, rowIndex, sequence: rowIndex })), importLogId: await newLog(accountId, "csv.trades"), today: TODAY, ctx: AUDIT });
    }
    if (chance(0.5)) await files.positions();
    const handWork = async () => {
      for (const r of await db.select().from(transaction)) {
        if (r.isTransfer || r.source === "investment" || r.amountCents % 1000n !== 0n || !chance(0.3)) continue;
        if (chance(0.5)) {
          await db.update(transaction).set({ categoryId: pick(catIds), categoryLocked: true }).where(eq(transaction.id, r.id));
          continue;
        }
        if ((await db.select().from(split).where(eq(split.transactionId, r.id))).length > 0) continue;
        await db.update(transaction).set({ categoryId: null, categoryLocked: chance(0.6) }).where(eq(transaction.id, r.id));
        await db.insert(split).values([{ transactionId: r.id, categoryId: pick(catIds), amountCents: r.amountCents / 4n, memo: "part" }, { transactionId: r.id, categoryId: pick(catIds), amountCents: r.amountCents - r.amountCents / 4n }]);
      }
      for (const s of await db.select().from(investmentTxn).where(and(eq(investmentTxn.type, "sell")))) {
        if (!chance(0.7)) continue;
        const lots = await db.execute<{ id: string; quantity: string }>(sql`select id::text as id, original_quantity::text as quantity from lot where account_id = ${s.accountId}::uuid and security_id = ${s.securityId}::uuid and acquired_date <= ${s.date} order by acquired_date desc limit 2`);
        for (const l of lots) {
          const quantity = BigInt(s.quantity!.split(".")[0]!) < BigInt(l.quantity.split(".")[0]!) ? BigInt(s.quantity!.split(".")[0]!) : BigInt(l.quantity.split(".")[0]!);
          const done = await setLotPicks(db, s.id, [{ lotId: l.id, quantity: quantity * ONE }], AUDIT).then(
            () => true,
            (err: unknown) => {
              if (err instanceof PlanError) return false;
              throw err;
            },
          );
          if (done) break;
        }
      }
    };
    await handWork();
    await runInvestmentIncomeFeed(db);
    // As every ingest leaves it: nothing more to pair.
    await db.transaction((tx) => pairTransfersInDb(tx));

    const kinds = ["csv", "ofx", "trades", "positions"] as const;
    return {
      next,
      int,
      runFile: async () => {
        const id = await files[pick(kinds)]();
        // The worker's pass after an import.
        await runInvestmentIncomeFeed(db);
        return id;
      },
    };
  }

  const undoAll = async (logs: string[], random: () => number) => {
    let open = [...logs];
    const order: string[] = [];
    while (open.length > 0) {
      const id = open[Math.floor(random() * open.length)]!;
      const outcome = await undoImport(t.db, id, AUDIT, { force: true }).then(
        () => "done",
        (err: unknown) => {
          // The positions of a day are undone last import first.
          if (err instanceof PlanError && err.code === "superseded") return "superseded";
          throw err;
        },
      );
      if (outcome === "done") {
        open = open.filter((x) => x !== id);
        order.push(String(logs.indexOf(id)));
      }
    }
    return order.join(",");
  };

  const seeds = ONLY ? [Number(ONLY)] : Array.from({ length: WORLDS }, (_, i) => FROM + i + 1);
  /** Every world is tried; the message names each that failed, with its first difference. */
  const inEachWorld = async (check: (seed: number) => Promise<void>) => {
    const failed: string[] = [];
    for (const seed of seeds) await check(seed).catch((err: unknown) => failed.push(`seed ${seed}: ${err instanceof Error ? (err.stack ?? err.message).slice(0, 2500) : String(err)}`));
    expect(failed.length, failed.slice(0, 5).join("\n\n")).toBe(0);
  };

  it(`the last import first, comparing after every undo (${seeds.length} worlds)`, async () => {
    const seen: Record<string, number> = {};
    const tally = (r: UndoReport) => {
      const counts = { ...r, securities: r.created.securities.length, payees: r.created.payees.length, tags: r.created.tags.length, kept: r.created.kept.length };
      for (const [k, v] of Object.entries(counts)) if (typeof v === "number" || typeof v === "boolean") seen[k] = (seen[k] ?? 0) + Number(v);
    };
    await inEachWorld(async (seed) => {
      const w = await world(seed);
      const steps: Array<{ id: string; before: Awaited<ReturnType<typeof dump>> }> = [];
      for (let i = w.int(1, 4); i > 0; i--) {
        const before = await dump();
        steps.push({ id: await w.runFile(), before });
      }
      while (steps.length > 0) {
        const { id, before } = steps.pop()!;
        const imported = await dump();
        const report = await previewImportUndo(t.db, id, AUDIT);
        same(await dump(), imported, "the preview changed something");
        tally(report);
        const outcome = await undoImport(t.db, id, AUDIT, { force: true });
        await runInvestmentIncomeFeed(t.db);
        expect(report).toMatchObject(outcome);
        same(await dump(), before, `import ${steps.length}`);
      }
    });
    // The worlds held what the undo is about.
    // What a few worlds would hardly miss, and what takes more of them (hand-worked cases: importRestore.test.ts).
    if (seeds.length >= 300) for (const k of ["splitsRestored", "picksRestored"]) expect(seen[k], k).toBeGreaterThan(0);
    if (seeds.length >= 60) for (const k of ["ledgerRemoved", "tradesRemoved", "rowsRestored", "categoriesRestored", "securities", "payees", "forgotten", "positionsRestored", "balanceRestored"]) expect(seen[k], k).toBeGreaterThan(0);
    // Nothing was edited after an import here, so nothing may be left out.
    expect(seen).toMatchObject({ rowsChangedSince: 0, splitsLost: 0, picksLost: 0, kept: 0 });
  }, 1_800_000);

  it(`several imports in a random order, comparing at the end (${seeds.length} worlds)`, async () => {
    await inEachWorld(async (seed) => {
      const w = await world(seed + 1_000_000);
      const before = await dump();
      const logs: string[] = [];
      for (let i = w.int(2, 5); i > 0; i--) logs.push(await w.runFile());
      const order = await undoAll(logs, w.next);
      await runInvestmentIncomeFeed(t.db);
      same(await dump(), before, `undone in the order ${order}`);
      expect(await t.db.execute(sql`select 1 from import_change where import_log_id in ${logs}`)).toHaveLength(0);
    });
  }, 1_800_000);

  it(`an undo after edits by hand keeps them and puts the rest back (${seeds.length} worlds)`, async () => {
    let edits = 0;
    await inEachWorld(async (seed) => {
      const w = await world(seed + 2_000_000);
      const ledger = async () => new Map((await t.db.select().from(transaction)).map((r) => [r.id, r]));
      const trades = async () => new Map((await t.db.select().from(investmentTxn)).map((r) => [r.id, r]));
      const linesOf = async (id: string) => (await t.db.select().from(split).where(eq(split.transactionId, id))).map((l) => `${l.id} ${l.categoryId} ${l.amountCents} ${l.memo}`).sort();
      const before = await ledger();
      const linesBefore = new Map<string, string[]>();
      for (const id of before.keys()) linesBefore.set(id, await linesOf(id));
      const tradesBefore = await trades();
      const log = await w.runFile();
      const after = await ledger();

      const cats = (await t.db.select({ id: category.id }).from(category)).map((c) => c.id);
      const pick = <T>(list: readonly T[]) => list[w.int(0, list.length - 1)]!;
      const touched = new Set<string>();
      const categorized = new Map<string, string>();
      const noted = new Set<string>();
      const splitted = new Map<string, bigint>();
      for (const r of after.values()) {
        if (!before.has(r.id) || r.source === "investment" || w.next() > 0.35) continue;
        const kind = w.int(0, 2);
        if (kind === 0) {
          const c = pick(cats);
          await updateTransaction(t.db, r.id, { categoryId: c });
          categorized.set(r.id, c);
        } else if (kind === 1 && !r.isTransfer) {
          await setTransactionSplits(t.db, r.id, [{ categoryId: pick(cats), amountCents: r.amountCents - 1n }, { categoryId: pick(cats), amountCents: 1n }]);
          splitted.set(r.id, r.amountCents);
        } else {
          await updateTransaction(t.db, r.id, { notes: "by hand" });
          noted.add(r.id);
        }
        edits++;
        touched.add(r.id);
      }
      const quantity = new Map<string, string>();
      for (const r of (await trades()).values()) {
        if (!tradesBefore.has(r.id) || r.type !== "buy" || w.next() > 0.2) continue;
        await updateInvestmentTxn(t.db, r.id, { quantity: 77n * ONE }, { ...AUDIT, today: TODAY });
        quantity.set(r.id, "77.00000000");
        // The register row a trade was or is linked to follows the trade.
        for (const link of [tradesBefore.get(r.id)!.ledgerTransactionId, r.ledgerTransactionId]) if (link) touched.add(link);
        edits++;
      }
      await undoImport(t.db, log, AUDIT, { force: true });

      const now = await ledger();
      const tradesNow = await trades();
      for (const [id, c] of categorized) expect(now.get(id)?.categoryId, "category by hand").toBe(c);
      for (const id of noted) expect(now.get(id)?.notes, "note by hand").toBe("by hand");
      for (const [id, q] of quantity) expect(tradesNow.get(id)?.quantity, "quantity by hand").toBe(q);
      for (const [id, amount] of splitted) if (now.get(id)!.amountCents === amount) expect(await linesOf(id), "split by hand").toHaveLength(2);

      // Whole pairs, whole share transfers, lines that add up.
      expect(await t.db.execute(sql`select transfer_pair_id from "transaction" where transfer_pair_id is not null group by 1 having count(*) <> 2`)).toHaveLength(0);
      expect(await t.db.execute(sql`select transfer_group_id from investment_txn where transfer_group_id is not null group by 1 having count(*) <> 2`)).toHaveLength(0);
      expect(await t.db.execute(sql`select t.id from "transaction" t join split s on s.transaction_id = t.id group by t.id having sum(s.amount_cents) <> t.amount_cents or bool_or(t.is_transfer)`)).toHaveLength(0);

      // Every other row is what it was; a pair with an edited row need not come back.
      const pairs = new Set([...touched].flatMap((id) => [before, after, now].map((m) => m.get(id)?.transferPairId ?? null)).filter((x) => x !== null));
      const near = (id: string) => touched.has(id) || [before, after, now].some((m) => pairs.has(m.get(id)?.transferPairId ?? ""));
      const plain = (r: object | undefined) => JSON.stringify(r, (k, v: unknown) => (k === "updatedAt" ? undefined : typeof v === "bigint" ? String(v) : v));
      for (const [id, r] of before) {
        if (near(id) || r.source === "investment") continue;
        // The former half of a row split by hand is free: the pairing rules may join it to this one.
        const half = now.get(id)?.transferPairId;
        if (half && [...now.values()].some((o) => o.id !== id && o.transferPairId === half && near(o.id))) continue;
        expect(plain(now.get(id)), "a row nobody edited").toBe(plain(r));
        expect(await linesOf(id), "its split lines").toEqual(linesBefore.get(id));
      }
      for (const r of now.values()) if (r.source !== "investment") expect(before.has(r.id), "a row the import added").toBe(true);
    });
    expect(edits).toBeGreaterThan(0);
  }, 1_800_000);
});
