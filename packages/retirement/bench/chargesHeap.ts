/**
 * The heap check of the charges (docs/design/phase-5/charges.md §3.1) in a process of its own:
 *
 *   node --expose-gc --import tsx bench/chargesHeap.ts [--calls 100000]
 *
 * Prints one JSON line. After a warm-up, `calls` evaluations of `irmaaYearFrom`,
 * `marketplaceYearInto` and `chargesInto`, mixing incomes below, at and above each cliff, and then
 * `calls / 100` fills of a 30-year table, must leave the heap unchanged and run no garbage
 * collection. Run by `src/tax/charges/charges.heap.test.ts`.
 */

import { PerformanceObserver } from "node:perf_hooks";
import { PR, PROG_REC, TAX_IN, TAX_OUT, TI, TO } from "../src/tax/layout.js";
import { marketplaceYearInto } from "../src/tax/charges/aca.js";
import { loadChargeData } from "../src/tax/charges/chargeData.js";
import { chargesInto } from "../src/tax/charges/charges.js";
import { compileChargeLaw, fillChargeTables } from "../src/tax/charges/compile.js";
import { irmaaYearFrom } from "../src/tax/charges/irmaa.js";
import { CARRY_MAGI_2, CARRY_STATUS_2, CH, CH_REC, CI, CI_REC, CPP, CT_REC, chargeOffset } from "../src/tax/charges/layout.js";

const at = process.argv.indexOf("--calls");
const calls = at >= 0 ? Number(process.argv[at + 1]) : 100_000;
const gc = (globalThis as { gc?: () => void }).gc;
if (typeof gc !== "function") {
  console.error("bench/chargesHeap.ts needs node --expose-gc");
  process.exit(2);
}

const years = 30;
const law = compileChargeLaw(loadChargeData(), {
  startYear: 2026,
  years,
  state: "CO",
  realGrowthBp: 150,
  charges: { irmaa: true, aca: "current_law", stateTax: true, stateRuleSet: "current_law", taborRateCutBp: 10 },
  people: [
    { birthYear: 1964, marketplace: { benchmarkMonthly: 1100.5, enrolledMonthly: 900.25, quotedAtAge: 62 } },
    { birthYear: 1966, marketplace: { benchmarkMonthly: 1000.5, enrolledMonthly: 1000.5, quotedAtAge: 60 } },
  ],
});
const prog = new Float64Array(years * PROG_REC);
const priceFactor = new Float64Array(years).fill(1.0271);
for (let t = 0, F = 1; t < years; t++) {
  if (t > 1) F *= 1.0271;
  prog[t * PROG_REC + PR.CPI_FACTOR] = F;
}
const table = new Float64Array(years * CT_REC);
fillChargeTables(law, priceFactor, prog, table);

// Incomes on both sides of every step: the guideline, 133%, 400%, Colorado's 95,000 and 300,000, each IRMAA tier.
const incomes = [12000.5, 21150, 28000.25, 60000.5, 84600, 84600.01, 95000, 95001.5, 150000.5, 218000, 218000.01, 300000, 300001.5, 420000.5, 750000, 1200000.5];
const cases = incomes.map((income, k) => {
  const t = (k * 7) % years;
  const partial = k === 5;
  const f = partial ? 0.25 : 1;
  const ci = new Float64Array(CI_REC);
  const covered = k % 3;
  ci.set([[58, 67, 64][covered]!, [52, 62, 70][covered]!, 1, k % 4 === 3 ? 0 : 1], CI.AGE_0);
  ci.set([covered === 0 ? 12 : 0, covered === 1 ? 5 : 0, covered === 1 ? 7 : 0], CI.MKT_BOTH);
  ci.set([covered * 6, covered * 6, covered * 6, 0], CI.MONTHS_B_0);
  ci[CI.HOUSEHOLD] = 2;
  ci[CI.STATUS] = k % 4 === 3 ? 0 : 1;
  ci[CI.FRACTION] = f;
  const pp = new Float64Array(3 * CPP.REC);
  pp.set([0, 9000.5 * f, 20000.5 * f, 24000.5 * f, 15000.5 * f, 0, 0, 0, 0, k % 2 ? 5000.5 * f : 0]);
  pp[CPP.REC + CPP.SS_GROSS] = 12000.5 * f;
  pp[2 * CPP.REC + CPP.PENSION] = 7000.5 * f;
  const to = new Float64Array(TAX_OUT);
  to[TO.AGI] = income * f;
  to[TO.MAGI_ACA] = income * f;
  to[TO.TAXABLE_INCOME] = Math.max(0, income - 34900.5) * f;
  to[TO.STD_DEDUCTION] = 34900.5 * f;
  to[TO.TAXABLE_SS] = 0.85 * 36001 * f;
  const ti = new Float64Array(TAX_IN);
  ti[TI.TAX_EXEMPT_INTEREST] = 1234.5 * f;
  const carry = new Float64Array(6);
  carry[CARRY_MAGI_2] = income;
  carry[CARRY_STATUS_2] = k % 4 === 3 ? 0 : 1;
  return { off: chargeOffset(t), ci, pp, to, ti, carry };
});
const out = new Float64Array(CH_REC);
const sink = new Float64Array(1);

let next = 0;
function run(n: number): void {
  for (let i = 0; i < n; i++) {
    const c = cases[next]!;
    irmaaYearFrom(table, c.off, c.carry, c.ci);
    marketplaceYearInto(law, table, c.off, c.ci);
    chargesInto(law, table, c.off, c.ci, c.pp, c.to, c.ti, out);
    sink[0] = sink[0]! + out[CH.TOTAL]!;
    next = next + 1 === cases.length ? 0 : next + 1;
  }
}
/** Batches of 100 calls and one table fill, so that the measured code is the optimized function. */
function batches(n: number): void {
  for (let i = 0; i < n; i++) {
    run(100);
    fillChargeTables(law, priceFactor, prog, table);
  }
}

batches(3000);
await new Promise((r) => setTimeout(r, 50));
batches(3000);
gc();
gc();
const entries: PerformanceEntry[] = [];
const observer = new PerformanceObserver((list) => entries.push(...list.getEntries()));
observer.observe({ entryTypes: ["gc"] });
const t0 = performance.now();
const before = process.memoryUsage().heapUsed;
batches(calls / 100);
const heapDelta = process.memoryUsage().heapUsed - before;
const ms = performance.now() - t0;
await new Promise((r) => setTimeout(r, 20));
entries.push(...observer.takeRecords());
observer.disconnect();
console.log(JSON.stringify({ calls, heapDelta, gcCount: entries.length, ms, total: sink[0] }));
