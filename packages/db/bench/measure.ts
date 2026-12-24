import { performance } from "node:perf_hooks";
import { addMonths } from "@meridian/shared";
import { createTestDb } from "../src/test/db.js";
import { importLog } from "../src/schema/index.js";
import { cashFlowReport, getDashboard, getPlan, importCsvRows, incomeSpendingReport, latestBalances, listTransactions, loadCategoryActuals, netWorth, netWorthReport, projectForHousehold, spendingReport, subscriptionsReport, undoImport } from "../src/index.js";
import { seedTenYears, TEN_YEARS_FROM, TEN_YEARS_TODAY, type TenYears } from "./seedTenYears.js";

/** What docs/design/phase-6/polish.md §5 measures at ten years, against the budgets of §5.3. */
export interface Measurement {
  name: string;
  ms: number;
  /** Null: shown for reference, no budget of its own. */
  budgetMs: number | null;
}

const IMPORT_ROWS = 5000;

async function median(run: () => Promise<unknown>, runs: number, warmUps: number): Promise<number> {
  for (let i = 0; i < warmUps; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(runs / 2)]!;
}

/** Makes its own database on TEST_DATABASE_URL, fills it, measures, and drops it. */
export async function measureTenYears({ runs = 7, warmUps = 2 } = {}): Promise<{ counts: TenYears["counts"]; measurements: Measurement[] }> {
  const t = await createTestDb();
  try {
    const { db } = t;
    const S = await seedTenYears(db);
    await t.client.unsafe("vacuum analyze");
    const today = TEN_YEARS_TODAY;
    const month = today.slice(0, 7);
    const measurements: Measurement[] = [];
    const time = async (name: string, budgetMs: number | null, run: () => Promise<unknown>) => void measurements.push({ name, budgetMs, ms: await median(run, runs, warmUps) });

    await time("getPlan, 6 months", 400, () => getPlan(db, { from: addMonths(month, -4), to: addMonths(month, 1), today }));
    await time("getPlan, 24 months", 400, () => getPlan(db, { from: addMonths(month, -21), to: addMonths(month, 2), today }));
    await time("  loadCategoryActuals, 10 years", null, () => loadCategoryActuals(db, TEN_YEARS_FROM, "2027-01-01"));
    await time("getDashboard", 500, () => getDashboard(db, { today }));
    await time("  projectForHousehold, 30 days", null, () => projectForHousehold(db, { today, horizonDays: 30 }));
    await time("  netWorth", null, () => netWorth(db, today));
    await time("  latestBalances", null, () => latestBalances(db, today, true));
    await time("listTransactions, newest 50", null, () => listTransactions(db, { limit: 50 }));
    await time("listTransactions, one cell", 50, () => listTransactions(db, { categoryId: S.spendingIds[3]!, from: `${month}-01`, to: `${month}-31`, planScope: true, transfers: "exclude", limit: 200 }));
    await time("listTransactions, text without a hit", null, () => listTransactions(db, { q: "no such text", limit: 50 }));

    // The reports: the last twelve months with their comparisons, and ten years.
    for (const [label, budget, from] of [["12 months", 250, `${addMonths(month, -11)}-01`], ["120 months", 500, `${addMonths(month, -119)}-01`]] as const) {
      const q = { today, from, to: `${month}-31` };
      const buckets = ["bills", "spending"] as const;
      await time(`spending by category, ${label}`, budget, () => spendingReport(db, { ...q, groupBy: "category", buckets: [...buckets] }));
      await time(`spending by payee, ${label}`, budget, () => spendingReport(db, { ...q, groupBy: "payee", buckets: [...buckets] }));
      await time(`income and savings rate, ${label}`, budget, () => incomeSpendingReport(db, q));
      await time(`cash flow, ${label}`, budget, () => cashFlowReport(db, q));
      await time(`net worth report, ${label}`, budget, () => netWorthReport(db, q));
      await time(`subscriptions, ${label}`, budget, () => subscriptionsReport(db, q));
    }

    // Once each: an import changes the ledger, and its undo puts it back.
    const [log] = await db.insert(importLog).values({ kind: "csv", status: "ok", stats: {} }).returning({ id: importLog.id });
    const rows = Array.from({ length: IMPORT_ROWS }, (_, i) => ({
      rowIndex: i,
      date: `2026-${String(1 + (i % 11)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
      amountCents: BigInt(-(100_000 + i)),
      description: `BENCH IMPORT ${i % 200}`,
      externalId: `csv:bench-${i}`,
    }));
    let start = performance.now();
    const imported = await importCsvRows(db, { accountId: S.checkingId, rows, importLogId: log!.id });
    measurements.push({ name: `import of ${IMPORT_ROWS} rows`, budgetMs: 10_000, ms: performance.now() - start });
    if (imported.created !== IMPORT_ROWS) throw new Error(`the import made ${imported.created} rows, not ${IMPORT_ROWS}`);
    start = performance.now();
    await undoImport(db, log!.id, { userId: null, batchId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301" });
    measurements.push({ name: "  undo of that import", budgetMs: null, ms: performance.now() - start });
    return { counts: S.counts, measurements };
  } finally {
    await t.cleanup();
  }
}
