import { loadavg } from "node:os";
import { measureTenYears } from "./measure.js";

/**
 * The database side of the performance measurements (docs/design/phase-6/polish.md §5):
 *
 *   TEST_DATABASE_URL=postgres://… pnpm --filter @meridian/db bench
 *
 * It makes a database of its own on that server, fills it with ten generated years, prints the
 * median of seven runs of each call beside its budget, and drops the database. Timings mean
 * something on an idle machine only, so the load average is printed with them.
 */
const { counts, measurements } = await measureTenYears();
console.log(Object.entries(counts).map(([name, n]) => `${name} ${n.toLocaleString("en-US")}`).join(", "));
console.log(`load average ${loadavg().map((n) => n.toFixed(1)).join(" ")}\n`);
for (const m of measurements) {
  const verdict = m.budgetMs === null ? "" : `budget ${String(m.budgetMs).padStart(6)}  ${m.ms <= m.budgetMs ? "met" : "MISSED"}`;
  console.log(`${m.name.padEnd(40)} ${m.ms.toFixed(m.ms < 10 ? 2 : 0).padStart(8)} ms  ${verdict}`);
}
