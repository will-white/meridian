import { expect, it } from "vitest";
import { TEST_DATABASE_URL } from "../src/test/db.js";
import { measureTenYears } from "./measure.js";

/**
 * The budgets with a factor of 2, on request only (`PERF=1`): on a shared machine a timing test
 * fails for reasons that are not in the code. The normal run checks what makes the calls fast
 * instead (src/services/dashboardPerf.test.ts).
 */
it.skipIf(!process.env["PERF"] || !TEST_DATABASE_URL)(
  "ten years stay within twice the budgets",
  async () => {
    const { measurements } = await measureTenYears();
    const missed = measurements.filter((m) => m.budgetMs !== null && m.ms > 2 * m.budgetMs).map((m) => `${m.name.trim()}: ${Math.round(m.ms)} ms, budget ${m.budgetMs}`);
    expect(missed).toEqual([]);
  },
  300_000,
);
