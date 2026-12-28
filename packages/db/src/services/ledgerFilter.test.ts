import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addMonths, bucketSign, monthEnd, monthRange, monthStart, type Bucket, type IsoDate, type MonthKey } from "@meridian/shared";
import type { Db } from "../index.js";
import { category, savingsGoal, split, tag, transaction, transactionTag } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { PLAN_SEED_TODAY, seedPlanFixture, type PlanSeed } from "../test/planSeed.js";
import { seedRandomLedger, type RandomLedger } from "../test/randomLedger.js";
import { getPlan, listPlanTransactions, loadCategoryActuals, loadGoalLinks, loadGoalNets, loadPayeeActuals, loadUncategorized } from "./plan.js";
import type { LedgerFilter } from "./planScope.js";
import { computeBaseline } from "./retirementBaseline.js";
import { countUncategorized, listTransactions, type ListTransactionsQuery, type TransactionListRow } from "./transactions.js";

/**
 * Phase 6, step R1: the filters of the three ledger loaders and the uncategorized split line
 * (docs/phase-6-plan.md, decisions 2 and 3; docs/design/phase-6/polish.md §1.1, S3).
 */

const sum = (list: Iterable<bigint>): bigint => [...list].reduce((a, b) => a + b, 0n);

/** Every register row of a query, page by page. */
async function allRows(db: Db, q: Omit<ListTransactionsQuery, "limit" | "cursor">): Promise<TransactionListRow[]> {
  const out: TransactionListRow[] = [];
  let cursor: string | undefined;
  do {
    const page = await listTransactions(db, { ...q, limit: 500, ...(cursor === undefined ? {} : { cursor }) });
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return out;
}

/** What a listed row contributes through the lines `counts` accepts. */
function contribution(row: TransactionListRow, counts: (categoryId: string | null) => boolean): bigint {
  const lines = row.splits.length > 0 ? row.splits : [{ categoryId: row.categoryId, amountCents: row.amountCents }];
  return sum(lines.filter((l) => counts(l.categoryId)).map((l) => l.amountCents));
}

describe.skipIf(!TEST_DATABASE_URL)("a split line without a category is uncategorized (decision 3)", () => {
  let t: TestDb;
  let S: PlanSeed;
  beforeAll(async () => {
    t = await createTestDb();
    S = await seedPlanFixture(t.db);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  /** −100.00 split 60.00 Groceries and 40.00 in a category that is then deleted, on `date`. */
  async function addSplit(date: IsoDate, description: string): Promise<string> {
    const [gone] = await t.db.insert(category).values({ name: `Gone ${description}`, bucket: "spending" }).returning({ id: category.id });
    const [row] = await t.db.insert(transaction).values({ accountId: S.accounts.checking, source: "manual", date, amountCents: -10000n, rawDescription: description, categoryLocked: true }).returning({ id: transaction.id });
    await t.db.insert(split).values([
      { transactionId: row!.id, categoryId: S.categories.groceries, amountCents: -6000n },
      { transactionId: row!.id, categoryId: gone!.id, amountCents: -4000n },
    ]);
    await t.db.delete(category).where(eq(category.id, gone!.id));
    return row!.id;
  }

  it("counts −100 split 60 Groceries / 40 null as 6000 and one uncategorized row of 4000, everywhere", async () => {
    // December 2026 is empty in the seed, so the figures are the split's alone.
    const id = await addSplit("2026-12-05", "WAREHOUSE CLUB");
    const lines = await t.db.select({ categoryId: split.categoryId }).from(split).where(eq(split.transactionId, id));
    expect(lines.filter((l) => l.categoryId === null)).toHaveLength(1);

    const actuals = await loadCategoryActuals(t.db, "2026-12-01", "2027-01-01");
    expect(actuals).toEqual([{ categoryId: S.categories.groceries, month: "2026-12", signedCents: -6000n, pendingSignedCents: 0n, count: 1 }]);
    expect(await loadUncategorized(t.db, "2026-12-01", "2027-01-01")).toEqual([{ month: "2026-12", count: 1, signedCents: -4000n, outflowCents: 4000n, inflowCents: 0n }]);

    const plan = await getPlan(t.db, { from: "2026-12", to: "2026-12", today: PLAN_SEED_TODAY });
    expect(plan.summary[0]!.uncategorized).toEqual({ count: 1, cents: -4000n });
    expect(plan.summary[0]!.actual.spending).toBe(6000n);

    // The badge's list, and the register's own filter.
    const drill = await listPlanTransactions(t.db, { month: "2026-12", uncategorized: true });
    expect(drill.items.map((r) => r.id)).toEqual([id]);
    expect((await allRows(t.db, { uncategorized: true, from: "2026-12-01" })).map((r) => r.id)).toEqual([id]);
    // The dashboard's review count: the seed's Amazon row and this one.
    expect(await countUncategorized(t.db)).toBe(2);
  });

  it("counts a row with two lost lines once, and leaves a fully categorized split alone", async () => {
    const [row] = await t.db.insert(transaction).values({ accountId: S.accounts.checking, source: "manual", date: "2027-01-05", amountCents: -900n, rawDescription: "TWO LOST" }).returning({ id: transaction.id });
    await t.db.insert(split).values([
      { transactionId: row!.id, categoryId: null, amountCents: -1000n },
      { transactionId: row!.id, categoryId: null, amountCents: 300n },
      { transactionId: row!.id, categoryId: S.categories.dining, amountCents: -200n },
    ]);
    const [whole] = await t.db.insert(transaction).values({ accountId: S.accounts.checking, source: "manual", date: "2027-01-06", amountCents: -500n, rawDescription: "WHOLE" }).returning({ id: transaction.id });
    await t.db.insert(split).values([
      { transactionId: whole!.id, categoryId: S.categories.dining, amountCents: -200n },
      { transactionId: whole!.id, categoryId: S.categories.fuel, amountCents: -300n },
    ]);
    // −1000 + 300 = −700 net: 1000 out, 300 in, one transaction.
    expect(await loadUncategorized(t.db, "2027-01-01", "2027-02-01")).toEqual([{ month: "2027-01", count: 1, signedCents: -700n, outflowCents: 1000n, inflowCents: 300n }]);
    expect((await allRows(t.db, { uncategorized: true, from: "2027-01-01" })).map((r) => r.id)).toEqual([row!.id]);
  });

  it("does not call an off-budget row uncategorized for its feed line", async () => {
    // The register without plan scope shows it; the plan's list does not.
    await t.db.execute(`update account set on_budget = false where id = '${S.accounts.visa}'`);
    try {
      expect(await loadUncategorized(t.db, "2026-10-01", "2026-11-01")).toEqual([]);
      expect(await allRows(t.db, { uncategorized: true, planScope: true, from: "2026-10-01", to: "2026-10-31" })).toEqual([]);
      expect((await allRows(t.db, { uncategorized: true, from: "2026-10-01", to: "2026-10-31" })).map((r) => r.id)).toEqual([S.transactions.amazon]);
    } finally {
      await t.db.execute(`update account set on_budget = true where id = '${S.accounts.visa}'`);
    }
  });

  it("gives the retirement baseline the same figure", async () => {
    // Window of the 12 complete months before March 2027. The ledger opens on 2026-08-20, so its
    // first full month is September: Amazon 4500 (Oct), the lost line 4000 (Dec), 1000 out and 300 in (Jan).
    const b = await computeBaseline(t.db, { today: "2027-03-10", now: new Date("2027-03-10T18:00:00Z") });
    expect(b.spending.uncategorized).toEqual({ count: 3, outflowCents: "9500", inflowCents: "300" });
  });
});

describe.skipIf(!TEST_DATABASE_URL)("filters on the plan seed", () => {
  let t: TestDb;
  let S: PlanSeed;
  beforeAll(async () => {
    t = await createTestDb();
    S = await seedPlanFixture(t.db);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("keeps the Visa's rows: Dining 8000, Fuel 2500, uncategorized 4500, and no card payment", async () => {
    const filter = { accountIds: [S.accounts.visa] };
    const actuals = await loadCategoryActuals(t.db, "2026-10-01", "2026-11-01", filter);
    expect(new Map(actuals.map((a) => [a.categoryId, a.signedCents]))).toEqual(new Map([[S.categories.dining, -8000n], [S.categories.fuel, -2500n]]));
    expect(await loadUncategorized(t.db, "2026-10-01", "2026-11-01", filter)).toEqual([{ month: "2026-10", count: 1, signedCents: -4500n, outflowCents: 4500n, inflowCents: 0n }]);
    expect(await loadGoalNets(t.db, "2026-10-01", "2026-11-01", await loadGoalLinks(t.db), filter)).toEqual([]);
  });

  it("counts a row with two of the tags once, on every line of a split, and treats an empty list as no filter", async () => {
    const [a, b] = await t.db.insert(tag).values([{ name: "seed-a" }, { name: "seed-b" }]).returning({ id: tag.id });
    const rows = await t.db.select({ id: transaction.id }).from(transaction).where(and(eq(transaction.rawDescription, "TAPHOUSE"), eq(transaction.date, "2026-10-09")));
    await t.db.insert(transactionTag).values([a!.id, b!.id].map((tagId) => ({ transactionId: rows[0]!.id, tagId })));
    const [s] = await t.db.insert(transaction).values({ accountId: S.accounts.checking, source: "manual", date: "2026-10-04", amountCents: -300n, rawDescription: "TAGGED SPLIT" }).returning({ id: transaction.id });
    await t.db.insert(split).values([
      { transactionId: s!.id, categoryId: S.categories.fuel, amountCents: -100n },
      { transactionId: s!.id, categoryId: S.categories.groceries, amountCents: -200n },
    ]);
    await t.db.insert(transactionTag).values({ transactionId: s!.id, tagId: b!.id });
    const by = async (tagIds: string[]) => new Map((await loadCategoryActuals(t.db, "2026-10-01", "2026-11-01", { tagIds })).map((x) => [x.categoryId, x.signedCents]));
    expect(await by([a!.id, b!.id])).toEqual(new Map([[S.categories.dining, -12000n], [S.categories.fuel, -100n], [S.categories.groceries, -200n]]));
    expect(await by([a!.id])).toEqual(new Map([[S.categories.dining, -12000n]]));
    expect((await by([])).get(S.categories.dining)).toBe(-20000n);
    expect((await allRows(t.db, { tagIds: [a!.id, b!.id] })).map((r) => r.id).sort()).toEqual([rows[0]!.id, s!.id].sort());
  });

  it("finds rows by payee and rows without one", async () => {
    await t.db.update(transaction).set({ payeeId: S.payees.netflix }).where(eq(transaction.categoryId, S.categories.netflix));
    expect(await allRows(t.db, { payeeId: S.payees.netflix })).toHaveLength(2);
    const none = await allRows(t.db, { payeeId: null });
    expect(none.length).toBeGreaterThan(20);
    expect(none.every((r) => r.payeeId === null)).toBe(true);
  });

  it("lists the goals' transfer legs: 50000 in and 20000 out in October", async () => {
    const legs = await allRows(t.db, { goalTransfers: true, from: "2026-10-01", to: "2026-10-31" });
    expect(legs.map((r) => r.amountCents).sort()).toEqual([-20000n, 50000n].sort());
    expect(legs.every((r) => r.accountId === S.accounts.savings)).toBe(true);
  });
});

describe.skipIf(!TEST_DATABASE_URL).each([1, 2, 3])("equality rule on a random ledger, seed %i", (seed) => {
  const FROM = "2025-03-01";
  const TO = "2026-10-31";
  const lo = FROM;
  const hi = "2026-11-01";
  const months: MonthKey[] = monthRange("2025-03", "2026-10");
  let t: TestDb;
  let L: RandomLedger;
  let bucketOf: Map<string, Bucket>;
  beforeAll(async () => {
    t = await createTestDb();
    L = await seedRandomLedger(t.db, { seed, from: FROM, to: TO, rows: 900 });
    bucketOf = new Map((await t.db.select({ id: category.id, bucket: category.bucket }).from(category)).map((c) => [c.id, c.bucket]));
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  /** Per "category|month", the amount in the bucket's direction, goals' transfers included. */
  async function figures(filter?: LedgerFilter): Promise<Map<string, bigint>> {
    const goals = await t.db.select({ id: savingsGoal.id, categoryId: savingsGoal.categoryId }).from(savingsGoal);
    const out = new Map<string, bigint>();
    const add = (k: string, cents: bigint) => out.set(k, (out.get(k) ?? 0n) + cents);
    for (const a of await loadCategoryActuals(t.db, lo, hi, filter)) add(`${a.categoryId}|${a.month}`, bucketSign(bucketOf.get(a.categoryId)!) * a.signedCents);
    for (const g of await loadGoalNets(t.db, lo, hi, await loadGoalLinks(t.db), filter)) add(`${goals.find((x) => x.id === g.goalId)!.categoryId}|${g.month}`, g.signedCents);
    for (const u of await loadUncategorized(t.db, lo, hi, filter)) add(`none|${u.month}`, u.signedCents);
    return out;
  }

  it("equals the plan page for every category, bucket and month", async () => {
    const f = await figures();
    const plan = await getPlan(t.db, { from: months[0]!, to: months[months.length - 1]!, today: "2026-10-20" });
    for (const s of plan.summary) {
      expect(s.uncategorized.cents, s.month).toBe(f.get(`none|${s.month}`) ?? 0n);
      for (const bucket of ["income", "bills", "savings", "spending"] as const) {
        const total = sum([...f].filter(([k]) => k.endsWith(`|${s.month}`) && bucketOf.get(k.split("|")[0]!) === bucket).map(([, v]) => v));
        expect(s.actual[bucket], `${bucket} ${s.month}`).toBe(total);
      }
    }
    // Not vacuous: something of every kind is there.
    expect([...f.keys()].filter((k) => k.startsWith("none|")).length).toBeGreaterThan(5);
  });

  it("is partitioned by accounts: single-account figures add up to the unfiltered ones", async () => {
    const whole = await figures();
    const parts = new Map<string, bigint>();
    for (const accountId of L.accountIds) for (const [k, v] of await figures({ accountIds: [accountId] })) parts.set(k, (parts.get(k) ?? 0n) + v);
    const nonZero = (m: Map<string, bigint>) => new Map([...m].filter(([, v]) => v !== 0n).sort());
    expect(nonZero(parts)).toEqual(nonZero(whole));
  });

  it("payees partition the actuals", async () => {
    const byBucket = (rows: Array<{ bucket: string; month: string; signedCents: bigint; count: number }>) => {
      const out = new Map<string, { cents: bigint; count: number }>();
      for (const r of rows) {
        const s = out.get(`${r.bucket}|${r.month}`) ?? { cents: 0n, count: 0 };
        out.set(`${r.bucket}|${r.month}`, { cents: s.cents + r.signedCents, count: s.count + r.count });
      }
      return out;
    };
    const whole = byBucket((await loadCategoryActuals(t.db, lo, hi)).map((a) => ({ ...a, bucket: bucketOf.get(a.categoryId)! })));
    expect(whole.size).toBeGreaterThan(12);
    expect(byBucket(await loadPayeeActuals(t.db, lo, hi))).toEqual(whole);
  });

  it("equals the register list behind each figure, under account and tag filters", async () => {
    const m = months[7]!;
    const range = { from: monthStart(m), to: monthEnd(m) };
    const [mLo, mHi] = [monthStart(m), monthStart(addMonths(m, 1))];
    const filters: LedgerFilter[] = [{}, { accountIds: [L.accountIds[0]!, L.accountIds[3]!] }, { tagIds: L.tagIds.slice(0, 2) }, { accountIds: [L.accountIds[1]!], tagIds: [L.tagIds[2]!] }];
    for (const filter of filters) {
      const list = (q: Partial<ListTransactionsQuery>) => allRows(t.db, { ...q, ...range, planScope: true, ...(filter as Partial<ListTransactionsQuery>) });
      const actuals = new Map((await loadCategoryActuals(t.db, mLo, mHi, filter)).map((a) => [a.categoryId, a.signedCents]));
      for (const categoryId of bucketOf.keys()) {
        const rows = await list({ categoryId, transfers: "exclude" });
        expect(sum(rows.map((r) => contribution(r, (c) => c === categoryId)))).toBe(actuals.get(categoryId) ?? 0n);
      }
      const [u] = await loadUncategorized(t.db, mLo, mHi, filter);
      const none = await list({ uncategorized: true });
      expect(none).toHaveLength(u?.count ?? 0);
      expect(sum(none.map((r) => contribution(r, (c) => c === null)))).toBe(u?.signedCents ?? 0n);
      // A payee's bills and spending. Off-budget accounts can only count their feed line, which is income.
      const payees = (await loadPayeeActuals(t.db, mLo, mHi, filter)).filter((p) => ["bills", "spending"].includes(p.bucket));
      for (const payeeId of [...L.payeeIds, null]) {
        const rows = await list({ payeeId, buckets: ["bills", "spending"] });
        const inBucket = (c: string | null) => c !== null && ["bills", "spending"].includes(bucketOf.get(c)!);
        expect(sum(rows.map((r) => contribution(r, inBucket)))).toBe(sum(payees.filter((p) => p.payeeId === payeeId).map((p) => p.signedCents)));
      }
      const legs = await list({ goalTransfers: true });
      expect(sum(legs.map((r) => r.amountCents))).toBe(sum((await loadGoalNets(t.db, mLo, mHi, await loadGoalLinks(t.db), filter)).map((g) => g.signedCents)));
    }
  });
});
