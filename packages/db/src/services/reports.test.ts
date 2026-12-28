import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addDays,
  CashFlowReport,
  cashFlowCsv,
  IncomeSpendingReport,
  incomeSpendingCsv,
  monthEnd,
  NetWorthReport,
  netWorthCsv,
  parseCsv,
  SpendingReport,
  spendingCsv,
  SubscriptionsReport,
  subscriptionsCsv,
  type Bucket,
} from "@meridian/shared";
import type { Db } from "../index.js";
import { account, balanceSnapshot, category, payee, recurring, split, tag, transaction, transactionTag } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { PLAN_SEED_TODAY, seedPlanFixture, type PlanSeed } from "../test/planSeed.js";
import { seedRandomLedger, type RandomLedger } from "../test/randomLedger.js";
import { netWorth } from "./dashboard.js";
import { getPlan } from "./plan.js";
import { listSubscriptions } from "./recurring.js";
import { cashFlowReport, incomeSpendingReport, netWorthBand, netWorthReport, spendingReport, subscriptionsReport } from "./reports.js";
import { listTransactions } from "./transactions.js";

/**
 * Phase 6, step R3: the report services against the design's [seed] tables
 * (docs/design/phase-6/polish.md §1.3 to §1.7), then their properties on a random ledger.
 */

const today = PLAN_SEED_TODAY;
const OCT = { from: "2026-10-01", to: "2026-10-31", today };
const SEP = { from: "2026-09-01", to: "2026-09-30", today };
const NOT_FOUND = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

describe.skipIf(!TEST_DATABASE_URL)("reports on the plan seed", () => {
  let t: TestDb;
  let db: Db;
  let S: PlanSeed;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    S = await seedPlanFixture(db);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("spending in October: 261649 against 238549 for the same days of September", async () => {
    const r = SpendingReport.parse(await spendingReport(db, OCT));
    expect(r.meta.windows).toEqual({ basis: { from: "2026-10-01", to: "2026-10-13" }, previous: { from: "2026-09-01", to: "2026-09-13" }, yearAgo: { from: "2025-10-01", to: "2025-10-13" }, partial: true });
    expect(r.rows.map((x) => [x.name, x.amountCents, x.previousCents, x.changeCents, x.changeBp, x.count])).toEqual([
      ["Rent", "180000", "180000", "0", 0, 1],
      // 35000 + 21000 − 1500, against Sep 3.
      ["Groceries", "54500", "30000", "24500", 8166, 3],
      ["Dining", "20000", "25000", "-5000", -2000, 2],
      // The first charge of September was on the 20th.
      ["Fuel", "5500", "0", "5500", null, 2],
      ["Netflix", "1649", "1549", "100", 645, 1],
      ["Old Hobby", "0", "2000", "-2000", -10000, 0],
    ]);
    expect(r.rows.find((x) => x.name === "Old Hobby")!.hidden).toBe(true);
    expect(r.rows.find((x) => x.name === "Rent")).toMatchObject({ kind: "category", id: S.categories.rent, bucket: "bills", groupName: "Housing" });
    expect(r.total).toMatchObject({ amountCents: "261649", previousCents: "238549", changeCents: "23100", changeBp: 968, monthCents: ["261649"] });
    expect(r.uncategorized).toEqual({ count: 1, cents: "-4500", outflowCents: "4500", inflowCents: "0" });
    // 180000 ÷ 261649 = 68.79 %.
    expect(r.rows[0]!.shareBp).toBe(6879);
    expect(r.meta.filtered).toBe(false);
  });

  it("the Visa alone: Dining 8000, Fuel 2500, uncategorized 4500; the card payment is a transfer", async () => {
    const r = await spendingReport(db, { ...OCT, accountIds: [S.accounts.visa] });
    expect(r.rows.map((x) => [x.name, x.amountCents])).toEqual([["Dining", "8000"], ["Fuel", "2500"]]);
    expect(r.uncategorized.cents).toBe("-4500");
    expect(r.meta).toMatchObject({ filtered: true, offBudgetSelected: false, accounts: [{ id: S.accounts.visa, name: "Visa" }] });
  });

  it("with savings: the goal's net transfers are its category's amount, and a line of their own by payee", async () => {
    const buckets: Bucket[] = ["bills", "spending", "savings"];
    const byCategory = await spendingReport(db, { ...OCT, buckets });
    // 50000 in − 20000 out.
    expect(byCategory.rows.find((x) => x.id === S.categories.emergencyFund)).toMatchObject({ amountCents: "30000", goalId: S.goals.emergencyFund, count: 2 });
    const byPayee = await spendingReport(db, { ...OCT, buckets, groupBy: "payee" });
    expect(byPayee.rows.find((x) => x.kind === "goal_transfers")).toMatchObject({ name: "Transfers to goals", id: null, amountCents: "30000", count: 2 });
    expect(byPayee.total).toEqual(byCategory.total);
    // The seed's rows carry no payee.
    expect(byPayee.rows.find((x) => x.kind === "no_payee")!.amountCents).toBe("261649");
  });

  it("income and spending: rates 4729 and −465, and 2997 for both months, not the mean 2132", async () => {
    const r = IncomeSpendingReport.parse(await incomeSpendingReport(db, { from: "2026-08-01", to: "2026-10-31", today }));
    expect(r.months.map((m) => [m.month, m.incomeCents, m.spentCents, m.keptCents, m.rateBp, m.goalsCents, m.partial])).toEqual([
      ["2026-08", "0", "7000", "-7000", null, "0", false],
      ["2026-09", "500000", "263548", "236452", 4729, "50000", false],
      ["2026-10", "250000", "261649", "-11649", -465, "30000", true],
    ]);
    expect(r.months[2]!.uncategorized).toEqual({ count: 1, cents: "-4500", outflowCents: "4500", inflowCents: "0" });
    const both = await incomeSpendingReport(db, { from: "2026-09-01", to: "2026-10-31", today });
    expect(both.total).toMatchObject({ incomeCents: "750000", spentCents: "525197", keptCents: "224803", rateBp: 2997, goalsCents: "80000" });
    // A range that cuts September marks it.
    expect((await incomeSpendingReport(db, { from: "2026-09-02", to: "2026-10-31", today })).months[0]!.partial).toBe(true);
  });

  it("cash flow: October takes 46149 from balances, September leaves 186452", async () => {
    const oct = CashFlowReport.parse(await cashFlowReport(db, OCT));
    expect(oct.throughCents).toBe("296149");
    expect(oct.leftOverCents).toBe("-46149");
    expect(new Map(oct.nodes.filter((n) => n.kind === "bucket").map((n) => [n.bucket, n.cents]))).toEqual(new Map([["bills", "181649"], ["savings", "30000"], ["spending", "80000"]]));
    expect(oct.nodes.find((n) => n.kind === "from_balances")!.cents).toBe("46149");
    const sep = await cashFlowReport(db, SEP);
    expect(sep.leftOverCents).toBe("186452");
    expect(sep.nodes.find((n) => n.kind === "uncategorized")).toBeUndefined();
  });

  it("net worth: 350000 at every month end from a year ago, 575000 today", async () => {
    const r = NetWorthReport.parse(await netWorthReport(db, { from: "2025-10-01", to: "2026-10-31", today }));
    // Twelve month ends from 2025-10-31 to 2026-09-30, and today.
    expect(r.points).toHaveLength(13);
    for (const p of r.points.slice(0, -1)) {
      expect(p.netWorthCents, p.date).toBe("350000");
      expect(p.bands.find((b) => b.band === "cash")!.cents).toBe("350000");
      expect(p.isToday).toBe(false);
    }
    const last = r.points[12]!;
    expect(last).toMatchObject({ date: today, isToday: true, netWorthCents: "575000", startedAccounts: [{ id: S.accounts.visa, name: "Visa" }], endedAccounts: [] });
    expect(new Map(last.bands.filter((b) => b.cents !== "0").map((b) => [b.band, b.cents]))).toEqual(new Map([["cash", "620000"], ["debts", "-45000"]]));
    expect(r.changeCents).toBe("225000");
    expect(last.netWorthCents).toBe((await netWorth(db, today)).todayCents.toString());
    // No month end and no today in the range: nothing to show.
    expect((await netWorthReport(db, { from: "2026-10-04", to: "2026-10-10", today })).points).toEqual([]);
  });

  it("net worth ignores tags and says so, and takes accounts", async () => {
    const [g] = await db.insert(tag).values({ name: "nw" }).returning({ id: tag.id });
    const r = await netWorthReport(db, { from: "2026-10-01", to: "2026-10-31", today, tagIds: [g!.id], accountIds: [S.accounts.savings] });
    expect(r.tagsIgnored).toBe(true);
    expect(r.meta.tags).toEqual([]);
    expect(r.points.map((p) => p.netWorthCents)).toEqual(["300000"]);
  });

  it("subscriptions: run rate 2454576 a year, 371197 paid in 2026", async () => {
    const r = SubscriptionsReport.parse(await subscriptionsReport(db, { from: "2026-01-01", to: "2026-12-31", today }));
    // Rent 180000 × 12 + Netflix 1549 × 12 + Internet 7999 × 12 + Car Insurance 45000 × 4.
    expect(r.runRate).toEqual({ yearlyCents: "2454576", monthlyCents: "204548", tagsIgnored: false });
    expect(BigInt(r.runRate.yearlyCents)).toBe(-(await listSubscriptions(db)).totalYearlyCents);
    // 360000 + 3198 + 7999.
    expect(r.paidCents).toBe("371197");
    expect(r.years).toEqual([{ year: 2026, cents: "371197", partial: true }]);
    expect(r.months.filter((m) => m.cents !== "0")).toEqual([{ month: "2026-09", cents: "189548" }, { month: "2026-10", cents: "181649" }]);
    expect(r.rows.map((x) => [x.name, x.yearlyCents, x.paidCents, x.count, x.priceChangeCents])).toEqual([
      ["Rent", "2160000", "360000", 2, "0"],
      ["Car Insurance", "180000", "0", 0, null],
      ["Internet", "95988", "7999", 1, "0"],
      ["Netflix", "18588", "3198", 2, "100"],
    ]);
    expect(r.trend).toBeNull();
    // The Netflix kind alone.
    const one = await subscriptionsReport(db, { from: "2026-01-01", to: "2026-12-31", today, categoryIds: [S.categories.netflix] });
    expect([one.runRate.yearlyCents, one.paidCents, one.rows.length, one.categories[0]!.name]).toEqual(["18588", "3198", 1, "Netflix"]);
    // No item is paid from the Visa.
    const visa = await subscriptionsReport(db, { from: "2026-01-01", to: "2026-12-31", today, accountIds: [S.accounts.visa] });
    expect([visa.runRate.yearlyCents, visa.paidCents, visa.rows.length]).toEqual(["0", "0", 0]);
  });

  it("refuses a backwards range, more than 132 months, and ids that do not exist", async () => {
    const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { status?: number; code?: string }) => `${e.status} ${e.code}`);
    expect(await code(spendingReport(db, { from: "2026-10-02", to: "2026-10-01", today }))).toBe("400 validation");
    expect(await code(spendingReport(db, { from: "2016-01-01", to: "2027-01-01", today }))).toBe("400 range_too_long");
    expect(await code(spendingReport(db, { from: "2016-01-01", to: "2026-12-31", today }))).toBe("ok");
    expect(await code(cashFlowReport(db, { ...OCT, accountIds: [NOT_FOUND] }))).toBe("404 not_found");
    expect(await code(netWorthReport(db, { ...OCT, tagIds: [NOT_FOUND] }))).toBe("404 not_found");
    expect(await code(subscriptionsReport(db, { ...OCT, categoryIds: [NOT_FOUND] }))).toBe("404 not_found");
    expect(await code(spendingReport(db, { ...OCT, buckets: ["income"] }))).toBe("400 validation");
  });
});

describe("netWorthBand", () => {
  it("goes by type, then tax treatment", () => {
    expect(netWorthBand("checking", "none")).toBe("cash");
    expect(netWorthBand("brokerage", "taxable")).toBe("taxable");
    expect(netWorthBand("401k", "pre_tax")).toBe("pretax");
    expect(netWorthBand("401k", "roth")).toBe("roth");
    expect(netWorthBand("hsa", "hsa")).toBe("hsa");
    expect(netWorthBand("529", "none")).toBe("other_investments");
    expect(netWorthBand("asset", "none")).toBe("property");
    expect(netWorthBand("loan", "none")).toBe("debts");
  });
});

describe.skipIf(!TEST_DATABASE_URL)("cases the seed does not have", () => {
  let t: TestDb;
  let db: Db;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("keeps a closed account up to its last activity: in on 2026-02-28, out on 2026-03-31", async () => {
    const [a, b, open] = await db
      .insert(account)
      .values([
        { name: "Closed by snapshot", type: "checking", taxTreatment: "none", closed: true },
        { name: "Closed by transaction", type: "savings", taxTreatment: "none", closed: true },
        { name: "Overdrawn", type: "checking", taxTreatment: "none" },
      ])
      .returning({ id: account.id });
    await db.insert(balanceSnapshot).values([
      { accountId: a!.id, date: "2026-01-10", balanceCents: 4000n, source: "manual" },
      { accountId: a!.id, date: "2026-03-10", balanceCents: 5000n, source: "manual" },
      { accountId: b!.id, date: "2026-01-05", balanceCents: 700n, source: "manual" },
      { accountId: open!.id, date: "2026-01-31", balanceCents: -900n, source: "manual" },
    ]);
    // Its last transaction, on April 2, carries the second account's 700 through March 31.
    await db.insert(transaction).values({ accountId: b!.id, source: "manual", date: "2026-04-02", amountCents: -700n, rawDescription: "CLOSING" });
    const r = await netWorthReport(db, { from: "2026-01-01", to: "2026-05-31", today: "2026-05-15" });
    expect(r.points.map((p) => [p.date, p.netWorthCents])).toEqual([
      ["2026-01-31", "3800"], // 4000 + 700 − 900
      ["2026-02-28", "3800"],
      ["2026-03-31", "-200"], // 700 − 900
      ["2026-04-30", "-900"],
      ["2026-05-15", "-900"],
    ]);
    expect(r.points[2]!.endedAccounts.map((x) => x.name)).toEqual(["Closed by snapshot"]);
    expect(r.points[3]!.endedAccounts.map((x) => x.name)).toEqual(["Closed by transaction"]);
    // An overdrawn checking account is negative cash, not a debt.
    expect(r.points[4]!.bands.filter((x) => x.cents !== "0")).toEqual([{ band: "cash", cents: "-900" }]);
    expect(r.points[4]!.netWorthCents).toBe((await netWorth(db, "2026-05-15")).todayCents.toString());
  });

  it("subscriptions: a trend needs 24 months, a cancelled item stays, a refund lowers what was paid", async () => {
    const [acct] = await db.insert(account).values({ name: "Subs", type: "checking", taxTreatment: "none" }).returning({ id: account.id });
    const [p] = await db.insert(payee).values({ name: "Paper" }).returning({ id: payee.id });
    const [item] = await db
      .insert(recurring)
      .values({ payeeId: p!.id, name: "Paper", accountId: acct!.id, cadence: "monthly", anchorDay: 5, expectedCents: -1200n, source: "manual", status: "cancelled" })
      .returning({ id: recurring.id });
    const charge = (date: string, amountCents: bigint) => ({ accountId: acct!.id, source: "manual" as const, date, amountCents, rawDescription: "PAPER", recurringId: item!.id });
    await db.insert(transaction).values([
      charge("2024-06-05", -1000n), // The year before: 2024-06 … 2025-05.
      charge("2025-05-31", -1000n),
      charge("2025-06-01", -1100n), // The last 12 complete months: 2025-06 … 2026-05.
      charge("2026-05-05", -1200n),
      charge("2026-05-20", 300n), // A refund.
      charge("2026-06-05", -1200n), // This month: in neither.
    ]);
    const q = { from: "2026-01-01", to: "2026-12-31" };
    const r = await subscriptionsReport(db, { ...q, today: "2026-06-10" });
    // 1100 + 1200 − 300 = 2000 against 2000.
    expect(r.trend).toEqual({ from: "2025-06-01", to: "2026-05-31", cents: "2000", previousCents: "2000", changeCents: "0", changeBp: 0 });
    expect(r.runRate.yearlyCents).toBe("0");
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ status: "cancelled", yearlyCents: null, paidCents: "2100", count: 3, firstCharge: { date: "2026-05-05", cents: "1200" }, priceChangeCents: "0" });
    // One day short of 24 months after the first charge.
    expect((await subscriptionsReport(db, { ...q, today: "2026-06-04" })).trend).toBeNull();
  });
});

describe.skipIf(!TEST_DATABASE_URL).each([11, 12])("report properties on a random ledger, seed %i", (seed) => {
  let t: TestDb;
  let db: Db;
  let L: RandomLedger;
  const Q = { from: "2025-05-01", to: "2026-10-31", today: "2026-10-20" };
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    L = await seedRandomLedger(db, { seed, from: "2024-03-01", to: "2026-11-15", rows: 1500 });
  });
  afterAll(async () => {
    await t?.cleanup();
  });
  const ALL: Bucket[] = ["bills", "spending", "savings"];

  it("equals the plan page: every bucket, every month, and uncategorized", async () => {
    const plan = await getPlan(db, { from: "2025-05", to: "2026-10", today: Q.today });
    const income = await incomeSpendingReport(db, Q);
    const spending = await spendingReport(db, { ...Q, buckets: ALL });
    const cells = new Map<string, bigint>();
    for (const [i, s] of plan.summary.entries()) {
      const m = income.months[i]!;
      expect(m.month).toBe(s.month);
      expect([m.incomeCents, m.billsCents, m.spendingCents, m.goalsCents].map(BigInt)).toEqual([s.actual.income, s.actual.bills, s.actual.spending, s.actual.savings]);
      expect([m.uncategorized.count, BigInt(m.uncategorized.cents)]).toEqual([s.uncategorized.count, s.uncategorized.cents]);
      cells.set(s.month, s.actual.bills + s.actual.spending + s.actual.savings);
    }
    expect(spending.total.monthCents.map(BigInt)).toEqual(spending.months.map((m) => cells.get(m)!));
    for (const r of spending.rows) expect(r.monthCents.reduce((a, c) => a + BigInt(c), 0n)).toBe(BigInt(r.amountCents));
  });

  it("the windows are reports of their own: the same figures as asking for those dates", async () => {
    for (const range of [Q, { ...Q, from: "2026-09-04", to: "2026-10-11" }]) {
      const r = await spendingReport(db, range);
      const { previous, yearAgo, basis } = r.meta.windows;
      expect(r.total.previousCents).toBe((await spendingReport(db, { ...previous, today: Q.today })).total.amountCents);
      expect(r.total.yearAgoCents).toBe((await spendingReport(db, { ...yearAgo, today: Q.today })).total.amountCents);
      expect(r.total.basisCents).toBe((await spendingReport(db, { ...basis, today: Q.today })).total.amountCents);
    }
  });

  it("payees and categories add up to the same total under any filter", async () => {
    for (const filter of [{}, { tagIds: L.tagIds.slice(0, 2) }, { accountIds: L.accountIds.slice(1, 3) }]) {
      for (const buckets of [ALL, ["spending"] as Bucket[]]) {
        const a = await spendingReport(db, { ...Q, ...filter, buckets });
        const b = await spendingReport(db, { ...Q, ...filter, buckets, groupBy: "payee" });
        expect(b.total).toEqual(a.total);
        expect(b.rows.reduce((s, r) => s + BigInt(r.amountCents), 0n)).toBe(BigInt(a.total.amountCents));
        expect(b.uncategorized).toEqual(a.uncategorized);
      }
    }
  });

  it("every row's figure and count are those of the register's list behind it", async () => {
    // The queries of the web's `spendingDrill` (apps/web/src/lib/reports.ts).
    const bucketOf = new Map((await db.select({ id: category.id, bucket: category.bucket }).from(category)).map((c) => [c.id, c.bucket]));
    const all = async (query: Omit<Parameters<typeof listTransactions>[1], "limit">) => {
      const items = [];
      let cursor: string | undefined;
      do {
        const page = await listTransactions(db, { ...query, limit: 200, ...(cursor === undefined ? {} : { cursor }) });
        items.push(...page.items);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      return items;
    };
    for (const filter of [{}, { tagIds: L.tagIds.slice(0, 2), accountIds: L.accountIds.slice(0, 3) }]) {
      for (const groupBy of ["category", "payee"] as const) {
        const r = await spendingReport(db, { ...Q, ...filter, buckets: ALL, groupBy });
        for (const row of r.rows) {
          const own: Partial<Parameters<typeof listTransactions>[1]> =
            row.kind === "category"
              ? row.goalId !== null
                ? { goalId: row.goalId }
                : { categoryId: row.id!, transfers: "exclude" as const }
              : row.kind === "goal_transfers"
                ? { goalTransfers: true }
                : { payeeId: row.id, buckets: ALL };
          const counts = (c: string | null) => (row.kind === "category" ? c === row.id : c !== null && bucketOf.get(c) !== "income");
          const items = await all({ from: Q.from, to: Q.to, planScope: true, ...filter, ...own });
          const sum = items.reduce((s, x) => s + (x.isTransfer ? x.amountCents : -(x.splits.length > 0 ? x.splits : [x]).filter((l) => counts(l.categoryId)).reduce((a, l) => a + l.amountCents, 0n)), 0n);
          expect([row.name, sum.toString(), items.length]).toEqual([row.name, row.amountCents, row.count]);
        }
      }
    }
  });

  it("the Sankey agrees with the income report over the same range", async () => {
    for (const filter of [{}, { tagIds: [L.tagIds[0]!] }]) {
      const flow = await cashFlowReport(db, { ...Q, ...filter });
      const { total } = await incomeSpendingReport(db, { ...Q, ...filter });
      const net = (bucket: Bucket) => flow.categories.filter((c) => c.bucket === bucket).reduce((s, c) => s + BigInt(c.cents), 0n).toString();
      expect([net("income"), net("bills"), net("spending"), net("savings")]).toEqual([total.incomeCents, total.billsCents, total.spendingCents, total.goalsCents]);
      expect(BigInt(flow.leftOverCents)).toBe(BigInt(total.keptCents) - BigInt(total.goalsCents) + BigInt(total.uncategorized.cents));
    }
  });

  it("net worth: the bands add up, and each point is the sum of the newest balances by then", async () => {
    await db.update(account).set({ closed: true }).where(eq(account.id, L.accountIds[1]!));
    const r = await netWorthReport(db, { from: "2024-03-01", to: "2026-10-31", today: Q.today });
    const snaps = await db.select().from(balanceSnapshot);
    const txns = await db.select({ accountId: transaction.accountId, date: transaction.date }).from(transaction);
    const lastOf = (id: string) => [...snaps, ...txns].filter((x) => x.accountId === id).map((x) => x.date).sort().pop()!;
    const accounts = await db.select().from(account);
    for (const p of r.points) {
      expect(p.bands.reduce((s, b) => s + BigInt(b.cents), 0n).toString()).toBe(p.netWorthCents);
      let expected = 0n;
      for (const a of accounts) {
        if (a.closed && (p.isToday || p.date > lastOf(a.id))) continue;
        const newest = snaps.filter((s) => s.accountId === a.id && s.date <= p.date).sort((x, y) => (x.date < y.date ? 1 : -1))[0];
        expected += newest?.balanceCents ?? 0n;
      }
      expect(p.netWorthCents, p.date).toBe(expected.toString());
    }
    expect(r.points[r.points.length - 1]!.netWorthCents).toBe((await netWorth(db, Q.today)).todayCents.toString());
    expect(r.points[0]!.date).toBe(monthEnd("2024-03"));
  });

  it("the CSV holds the page's rows and figures", async () => {
    const dollars = (c: string) => Number(c) / 100;
    const spending = await spendingReport(db, { ...Q, buckets: ALL });
    const csv = parseCsv(spendingCsv(spending));
    expect(csv).toHaveLength(spending.rows.length + 3);
    expect(csv.slice(1, -2).map((c) => [c[0], Number(c[4])])).toEqual(spending.rows.map((r) => [r.name, dollars(r.amountCents)]));
    expect(Number(csv[csv.length - 2]![4])).toBe(dollars(spending.total.amountCents));
    for (const line of csv) expect(line).toHaveLength(csv[0]!.length);
    const income = await incomeSpendingReport(db, Q);
    const i = parseCsv(incomeSpendingCsv(income));
    expect(i.slice(1, -1).map((c) => [c[0], Number(c[2]), Number(c[6])])).toEqual(income.months.map((m) => [m.month, dollars(m.incomeCents), dollars(m.keptCents)]));
    const flow = await cashFlowReport(db, Q);
    expect(parseCsv(cashFlowCsv(flow)).slice(1, flow.categories.length + 1).map((c) => [c[1], Number(c[3])])).toEqual(flow.categories.map((c) => [c.name, dollars(c.cents)]));
    const worth = await netWorthReport(db, { ...Q, today: addDays(Q.today, 0) });
    expect(parseCsv(netWorthCsv(worth)).slice(1).map((c) => [c[0], Number(c[9])])).toEqual(worth.points.map((p) => [p.date, dollars(p.netWorthCents)]));
    const subs = await subscriptionsReport(db, Q);
    expect(parseCsv(subscriptionsCsv(subs))).toHaveLength(subs.rows.length + 2);
  });

  it("counts every split line under its transaction's tag", async () => {
    const [g] = await db.insert(tag).values({ name: "only-this" }).returning({ id: tag.id });
    const [one] = await db.select({ id: category.id }).from(category).where(eq(category.name, "R Rent"));
    const [two] = await db.select({ id: category.id }).from(category).where(eq(category.name, "R Spending 01"));
    const [x] = await db.insert(transaction).values({ accountId: L.accountIds[0]!, source: "manual", date: "2026-10-02", amountCents: -1000n, rawDescription: "T" }).returning({ id: transaction.id });
    await db.insert(split).values([{ transactionId: x!.id, categoryId: one!.id, amountCents: -400n }, { transactionId: x!.id, categoryId: two!.id, amountCents: -500n }, { transactionId: x!.id, categoryId: null, amountCents: -100n }]);
    await db.insert(transactionTag).values({ transactionId: x!.id, tagId: g!.id });
    const r = await spendingReport(db, { ...Q, tagIds: [g!.id] });
    expect(r.rows.map((y) => y.amountCents)).toEqual(["500", "400"]);
    expect(r.uncategorized).toMatchObject({ count: 1, cents: "-100" });
  });
});
