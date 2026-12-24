import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, dayDiff, type IsoDate } from "@meridian/shared";
import type { Db } from "../index.js";
import * as schema from "../schema/index.js";
import { account, balanceSnapshot, transaction } from "../schema/index.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import { PLAN_SEED_TODAY, seedPlanFixture } from "../test/planSeed.js";
import { seededRandom, seedRandomLedger } from "../test/randomLedger.js";
import { projectForHousehold } from "./cashflow.js";
import { DASHBOARD_HORIZON_DAYS, getDashboard, latestBalances, type LatestBalance } from "./dashboard.js";
import { getPlan } from "./plan.js";

/** Phase 6 I4 (docs/design/phase-6/polish.md §5.2): the dashboard's reads are shared and faster, and give the same figures. */

/** The query `latestBalances` was before: every snapshot up to the day, sorted, the newest kept. */
async function byDistinctOn(db: Db, asOf: IsoDate, openOnly: boolean): Promise<Map<string, LatestBalance>> {
  const rows = await db
    .selectDistinctOn([balanceSnapshot.accountId], { accountId: balanceSnapshot.accountId, balanceCents: balanceSnapshot.balanceCents, date: balanceSnapshot.date, type: account.type })
    .from(balanceSnapshot)
    .innerJoin(account, eq(account.id, balanceSnapshot.accountId))
    .where(and(openOnly ? eq(account.closed, false) : undefined, lte(balanceSnapshot.date, asOf)))
    .orderBy(balanceSnapshot.accountId, desc(balanceSnapshot.date));
  return new Map(rows.map((r) => [r.accountId, { balanceCents: r.balanceCents, date: r.date, type: r.type }]));
}

describe.skipIf(!TEST_DATABASE_URL)("the dashboard's reads on a random ledger", () => {
  const FROM = "2024-02-01";
  const TO = "2026-10-13";
  let t: TestDb;
  let accountIds: string[];
  beforeAll(async () => {
    t = await createTestDb();
    ({ accountIds } = await seedRandomLedger(t.db, { seed: 61, from: FROM, to: TO, rows: 6000 }));
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("latestBalances equals the query it replaced on any day, with every account open", async () => {
    const next = seededRandom(7);
    // The day before the first possible snapshot, the last day, and 40 days between.
    const days = [addDays(FROM, -1), TO, ...Array.from({ length: 40 }, () => addDays(FROM, Math.floor(next() * dayDiff(FROM, TO))))];
    for (const day of days) {
      for (const openOnly of [true, false]) {
        const now = await latestBalances(t.db, day, openOnly);
        expect([...now], `${day} ${openOnly}`).toEqual([...(await byDistinctOn(t.db, day, openOnly))]);
      }
    }
  });

  it("with closed accounts it differs only by decision 4: a closed account counts up to its last activity", async () => {
    // Closed: the brokerage, and the savings account without its later transactions.
    const closed = accountIds.slice(2);
    try {
      await t.db.update(account).set({ closed: true }).where(inArray(account.id, closed));
      await t.db.delete(transaction).where(and(inArray(transaction.accountId, closed), sql`${transaction.date} > '2025-06-30'`));
      await t.db.delete(balanceSnapshot).where(and(inArray(balanceSnapshot.accountId, closed), sql`${balanceSnapshot.date} > '2025-03-31'`));
      const last = new Map<string, IsoDate>();
      for (const id of closed) {
        const [s] = await t.db.select({ d: sql<string>`max(${balanceSnapshot.date})::text` }).from(balanceSnapshot).where(eq(balanceSnapshot.accountId, id));
        const [x] = await t.db.select({ d: sql<string>`max(${transaction.date})::text` }).from(transaction).where(eq(transaction.accountId, id));
        last.set(id, s!.d > x!.d ? s!.d : x!.d);
      }
      const edges = [...last.values()].flatMap((d) => [d, addDays(d, 1)]);
      let dropped = 0;
      for (const day of ["2024-06-01", "2025-03-31", ...edges, "2025-10-13", TO]) {
        expect([...(await latestBalances(t.db, day, true))], day).toEqual([...(await byDistinctOn(t.db, day, true))]);
        const expected = [...(await byDistinctOn(t.db, day, false))].filter(([id]) => !last.has(id) || day <= last.get(id)!);
        dropped += (await byDistinctOn(t.db, day, false)).size - expected.length;
        expect([...(await latestBalances(t.db, day, false))], day).toEqual(expected);
      }
      expect(dropped).toBeGreaterThan(0);
    } finally {
      await t.db.update(account).set({ closed: false }).where(inArray(account.id, closed));
    }
  });

  it("a month's summary and cells do not depend on how many months follow it", async () => {
    for (const today of ["2026-10-13", "2026-01-30", "2025-12-31"]) {
      const month = today.slice(0, 7);
      const one = await getPlan(t.db, { from: month, to: month, today });
      const long = await getPlan(t.db, { from: month, to: addDays(today, 200).slice(0, 7), today });
      expect(long.months.length).toBeGreaterThan(5);
      expect(long.summary[0], today).toEqual(one.summary[0]);
      expect(long.zeroBased).toBe(one.zeroBased);
    }
  });

  it("deleting transactions finds their splits by split_transaction_idx, not by reading the table", async () => {
    await t.client.unsafe("analyze split");
    // The statement the foreign key's cascade runs for each deleted transaction.
    const plan = await t.client.unsafe(`explain delete from only split where transaction_id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'`);
    expect(plan.map((r) => String(r["QUERY PLAN"])).join("\n")).toContain("split_transaction_idx");
  });
});

describe.skipIf(!TEST_DATABASE_URL)("the dashboard reads the plan once", () => {
  let t: TestDb;
  let queries: Array<{ query: string; params: unknown[] }>;
  let db: Db;
  beforeAll(async () => {
    t = await createTestDb();
    await seedPlanFixture(t.db);
    queries = [];
    db = drizzle(t.client, { schema, logger: { logQuery: (query, params) => void queries.push({ query, params }) } }) as unknown as Db;
  });
  afterAll(async () => {
    await t?.cleanup();
  });
  /** `loadCategoryActuals`, told apart by its columns: the first day it reads from. */
  const actualsReads = () => queries.filter((q) => /sum\(case when "transaction"\."pending"/.test(q.query) && /group by coalesce\("split"\."category_id"/.test(q.query)).map((q) => q.params);

  it("getDashboard reads the ledger's actuals once; the averages of unplanned months read their three months", async () => {
    await getPlan(db, { from: "2026-10", to: "2026-10", today: PLAN_SEED_TODAY });
    expect(actualsReads()).toHaveLength(1); // The pattern finds the query.
    queries.length = 0;
    await getDashboard(db, { today: PLAN_SEED_TODAY });
    const reads = actualsReads();
    const months = reads.map((params) => params.filter((p) => typeof p === "string" && /^\d{4}-\d{2}-\d{2}/.test(p)).map((p) => String(p).slice(0, 10)));
    // The grid from the plan start through November; then July to September, because November has no explicit plan.
    expect(months).toEqual([
      ["2026-08-01", "2026-12-01"],
      ["2026-07-01", "2026-10-01"],
    ]);
  });

  it("the projection with the plan passed in equals the one that reads it, and a plan of other months is refused", async () => {
    const today = PLAN_SEED_TODAY;
    const plan = await getPlan(t.db, { from: "2026-10", to: "2026-11", today });
    expect(await projectForHousehold(t.db, { today, horizonDays: DASHBOARD_HORIZON_DAYS, plan })).toEqual(await projectForHousehold(t.db, { today, horizonDays: DASHBOARD_HORIZON_DAYS }));
    const short = await getPlan(t.db, { from: "2026-10", to: "2026-10", today });
    await expect(projectForHousehold(t.db, { today, horizonDays: DASHBOARD_HORIZON_DAYS, plan: short })).rejects.toThrow(/does not cover/);
  });
});
