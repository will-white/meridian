import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { account, balanceSnapshot, enqueueJob, job, price, netWorthReport, valuationSeries, type Db, type JobRow } from "@meridian/db";
import { createTestDb, INV_SEED_NOW, seedInvestmentFixture, seedInvestmentLots, TEST_DATABASE_URL, type InvestmentSeed, type TestDb } from "@meridian/db/testing";
import { generateSecretsKey } from "@meridian/shared";
import type { WorkerConfig } from "../env.js";
import { drainQueue } from "../runner.js";
import type { JobContext } from "./context.js";
import { runInvestmentsValuationJob } from "./investmentsValuation.js";

/**
 * `investments.valuation` on the INV seed (plan decision 9): computed balance rows from the
 * chain after each account's last reported row through the expected price date, refreshing
 * the computed rows the account already carries before that row as well. Hand values
 * (views §7.0 / step 8): R is anchored on its 10-09 csv statement (1 810 000) and repriced
 * 1 816 000 on 10-12 and 1 820 000 on 10-13 (10-10 and 10-11 carry 10-09's closes). B's trades
 * begin on 2024-03-01, before its first reported row (2025-10-13): its past is written too, 957
 * days from the first trade through 10-13 less its 4 reported ones = 953 rows.
 */
const B_PAST = 953;

function fakeJob(payload: Record<string, unknown>): JobRow {
  const now = new Date();
  return { id: "00000000-0000-0000-0000-000000000000", type: "investments.valuation", payload, status: "running", runAt: now, attempts: 1, maxAttempts: 3, lockedBy: "test", lastError: null, createdAt: now, startedAt: now, finishedAt: null };
}

describe.skipIf(!TEST_DATABASE_URL)("investments.valuation", () => {
  let t: TestDb;
  let db: Db;
  let S: InvestmentSeed;
  let ctx: JobContext;
  let now = INV_SEED_NOW;
  const config: WorkerConfig = { databaseUrl: "unused", secretsKey: generateSecretsKey(), workerId: "test-worker", syncIntervalHours: 6, pollIntervalMs: 10, initialWindowDays: 93, overlapDays: 7, requestTimeoutMs: 5000 };
  const rowsOf = (accountId: string) =>
    db
      .select({ date: balanceSnapshot.date, balanceCents: balanceSnapshot.balanceCents, source: balanceSnapshot.source })
      .from(balanceSnapshot)
      .where(eq(balanceSnapshot.accountId, accountId))
      .orderBy(asc(balanceSnapshot.date));

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    S = await seedInvestmentFixture(db);
    await seedInvestmentLots(db, S);
    ctx = { db, config, client: {}, now: () => now, log: { info: () => {}, warn: () => {}, error: () => {} } };
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("writes the Roth's computed rows after its 10-09 statement and the brokerage's past from its first trade", async () => {
    const outcome = await runInvestmentsValuationJob(ctx, fakeJob({ reason: "prices", dedupeKey: "investments.valuation" }));
    expect(outcome).toMatchObject({ reason: "prices", today: "2026-10-14", expectedThrough: "2026-10-13", through: "2026-10-13", accounts: 2, written: 2 + B_PAST, kept: 2, removed: 0 });
    expect(outcome.skipped).toEqual([]);
    expect(await rowsOf(S.accounts.roth)).toEqual([
      { date: "2025-10-13", balanceCents: 1500000n, source: "manual" },
      { date: "2026-10-09", balanceCents: 1810000n, source: "csv" },
      { date: "2026-10-10", balanceCents: 1810000n, source: "computed" },
      { date: "2026-10-11", balanceCents: 1810000n, source: "computed" },
      { date: "2026-10-12", balanceCents: 1816000n, source: "computed" },
      { date: "2026-10-13", balanceCents: 1820000n, source: "computed" },
    ]);
    // The brokerage's reported rows are untouched, and so is the account's own (reported) balance.
    const brokerage = await rowsOf(S.accounts.brokerage);
    expect(brokerage.filter((r) => r.source !== "computed").map((r) => r.source)).toEqual(["simplefin", "simplefin", "simplefin", "simplefin"]);
    expect(brokerage).toHaveLength(B_PAST + 4);
    expect(brokerage[0]).toMatchObject({ date: "2024-03-01", source: "computed" });
    // Net worth reads these rows: on every date they are what the investment pages show.
    const series = await valuationSeries(db, { accountIds: [S.accounts.brokerage], from: "2024-03-01", to: "2026-10-13", step: "day", today: "2026-10-14", now });
    const shown = new Map(series.dates.map((date, i) => [date, series.accounts[0]!.values[i]]));
    expect(brokerage.filter((r) => r.source === "computed" && shown.get(r.date) !== r.balanceCents)).toEqual([]);
    // The end of 2024, ten months before the first balance the feed reported: the report counts the brokerage, not 0.
    // 20 VTI and 100 VXUS at their purchase prices of 250 and 58 (no closes are stored for 2024): 5,000 + 5,800,
    // and the 2,000 of cash the trades do not explain, counted from the first trade (`cashGapOf`): the first statement
    // says 20,000 on 2025-10-13, when the positions are 20 × 260 + 100 × 60 + 25 × 272 = 18,000.
    const report = await netWorthReport(db, { from: "2024-12-01", to: "2024-12-31", today: "2026-10-14" });
    expect(report.points.map((p) => [p.date, p.netWorthCents])).toEqual([["2024-12-31", "1280000"]]);
    const [roth] = await db.select({ balanceCents: account.balanceCents, balanceDate: account.balanceDate }).from(account).where(eq(account.id, S.accounts.roth));
    expect(roth).toEqual({ balanceCents: 1810000n, balanceDate: "2026-10-09" });
    // Checking is not an investment account: no rows beyond the seed's.
    expect(await rowsOf(S.accounts.checking)).toEqual([{ date: "2026-10-13", balanceCents: 500000n, source: "manual" }]);
  });

  it("is idempotent, corrects a wrong computed row, and never overwrites a reported one", async () => {
    expect(await runInvestmentsValuationJob(ctx, fakeJob({ reason: "prices" }))).toMatchObject({ written: 0, kept: 4 + B_PAST, removed: 0 });

    await db
      .update(balanceSnapshot)
      .set({ balanceCents: 9999999n })
      .where(and(eq(balanceSnapshot.accountId, S.accounts.roth), eq(balanceSnapshot.date, "2026-10-12")));
    expect(await runInvestmentsValuationJob(ctx, fakeJob({ reason: "snapshot", accountId: S.accounts.roth }))).toMatchObject({ accounts: 1, written: 1, kept: 3 });
    expect((await rowsOf(S.accounts.roth)).find((r) => r.date === "2026-10-12")).toEqual({ date: "2026-10-12", balanceCents: 1816000n, source: "computed" });

    // A balance the owner entered for 10-11 becomes the last reported row: the row stays, and the window still covers
    // the computed rows around it (10-10, 10-12, 10-13). 10,000.00 is 8,100.00 below the positions priced that day
    // (18,100.00): the days after it carry that gap as negative cash (re-derived: 18,160.00 − 8,100.00 and
    // 18,200.00 − 8,100.00), so the series follows the reported balance instead of jumping back over it.
    await db
      .update(balanceSnapshot)
      .set({ balanceCents: 1000000n, source: "manual" })
      .where(and(eq(balanceSnapshot.accountId, S.accounts.roth), eq(balanceSnapshot.date, "2026-10-11")));
    const outcome = await runInvestmentsValuationJob(ctx, fakeJob({ reason: "reconcile", accountId: S.accounts.roth }));
    expect(outcome).toMatchObject({ accounts: 1, written: 2, kept: 1, removed: 0 });
    const rows = await rowsOf(S.accounts.roth);
    expect(rows.find((r) => r.date === "2026-10-11")).toEqual({ date: "2026-10-11", balanceCents: 1000000n, source: "manual" });
    expect(rows.find((r) => r.date === "2026-10-10")).toEqual({ date: "2026-10-10", balanceCents: 1810000n, source: "computed" });
    expect(rows.slice(-2)).toEqual([
      { date: "2026-10-12", balanceCents: 1006000n, source: "computed" },
      { date: "2026-10-13", balanceCents: 1010000n, source: "computed" },
    ]);
  });

  it("refreshes a computed row dated before a newer reported row when a close it depends on changes", async () => {
    // A reconcile commit on 10-13 makes that date's row reported (the chain still says 1 820 000; a distinct
    // value proves the guard). The computed rows of 10-10 and 10-12 stay this job's.
    await db
      .update(balanceSnapshot)
      .set({ balanceCents: 1825000n, source: "manual" })
      .where(and(eq(balanceSnapshot.accountId, S.accounts.roth), eq(balanceSnapshot.date, "2026-10-13")));
    // The overlap re-fetch (or a manual price) doubles VTI's 10-12 close: 310 → 620. R holds 20 VTI, so its
    // 10-12 value moves by 20 × 310 = +620 000: 1 006 000 → 1 626 000 (24 360.00 of positions less the 8 100.00
    // the 10-11 balance sits below them). 10-10 (10-09's closes) is unchanged.
    await db
      .update(price)
      .set({ close: "620" })
      .where(and(eq(price.securityId, S.securities.vti), eq(price.date, "2026-10-12")));
    const outcome = await runInvestmentsValuationJob(ctx, fakeJob({ reason: "prices", dedupeKey: "investments.valuation" }));
    expect(outcome).toMatchObject({ accounts: 2, written: 1, kept: 1 + B_PAST, removed: 0 });
    expect(outcome.skipped).toEqual([]);
    expect((await rowsOf(S.accounts.roth)).slice(-4)).toEqual([
      { date: "2026-10-10", balanceCents: 1810000n, source: "computed" },
      { date: "2026-10-11", balanceCents: 1000000n, source: "manual" },
      { date: "2026-10-12", balanceCents: 1626000n, source: "computed" },
      { date: "2026-10-13", balanceCents: 1825000n, source: "manual" },
    ]);
    // Running it again changes nothing.
    expect(await runInvestmentsValuationJob(ctx, fakeJob({ reason: "prices" }))).toMatchObject({ accounts: 2, written: 0, kept: 2 + B_PAST, removed: 0 });
    // Back to the fixture for the tests that follow: the 10-12 close, and 10-11 and 10-13 as the job's own rows
    // again (left reported, 10-13 would anchor a +5 000 cash plug and 10-11 a −810 000 one into every later
    // carry-forward).
    await db
      .update(price)
      .set({ close: "310" })
      .where(and(eq(price.securityId, S.securities.vti), eq(price.date, "2026-10-12")));
    await db
      .update(balanceSnapshot)
      .set({ balanceCents: 1810000n, source: "computed" })
      .where(and(eq(balanceSnapshot.accountId, S.accounts.roth), eq(balanceSnapshot.date, "2026-10-11")));
    await db
      .update(balanceSnapshot)
      .set({ balanceCents: 1820000n, source: "computed" })
      .where(and(eq(balanceSnapshot.accountId, S.accounts.roth), eq(balanceSnapshot.date, "2026-10-13")));
  });

  it("a payload naming an unknown or non-investment account is a skip, never a failure", async () => {
    expect(await runInvestmentsValuationJob(ctx, fakeJob({ reason: "snapshot", accountId: S.accounts.brokerage }))).toMatchObject({ accounts: 1, written: 0, skipped: [] });
    const ghost = "11111111-1111-4111-8111-111111111111";
    expect((await runInvestmentsValuationJob(ctx, fakeJob({ reason: "snapshot", accountId: ghost }))).skipped).toEqual([{ accountId: ghost, reason: "unknown_account" }]);
    expect((await runInvestmentsValuationJob(ctx, fakeJob({ reason: "snapshot", accountId: S.accounts.checking }))).skipped).toEqual([{ accountId: S.accounts.checking, reason: "unknown_account" }]);
  });

  it("two days later both accounts carry forward through the new expected close, and the queue runs it deduped", async () => {
    now = new Date("2026-10-16T18:00:00Z"); // Friday 14:00 in New York: the expected close is Thursday 10-15.
    await enqueueJob(db, "investments.valuation", { reason: "prices", dedupeKey: "investments.valuation" }, { dedupe: true });
    const again = await enqueueJob(db, "investments.valuation", { reason: "snapshot", dedupeKey: "investments.valuation" }, { dedupe: true });
    expect(again.created).toBe(false);
    expect(await drainQueue(ctx)).toBe(1);
    expect((await db.select().from(job))[0]).toMatchObject({ type: "investments.valuation", status: "done" });
    expect((await rowsOf(S.accounts.brokerage)).slice(-2)).toEqual([
      { date: "2026-10-14", balanceCents: 2705200n, source: "computed" },
      { date: "2026-10-15", balanceCents: 2705200n, source: "computed" },
    ]);
    expect((await rowsOf(S.accounts.roth)).slice(-2)).toEqual([
      { date: "2026-10-14", balanceCents: 1820000n, source: "computed" },
      { date: "2026-10-15", balanceCents: 1820000n, source: "computed" },
    ]);
  });
});
