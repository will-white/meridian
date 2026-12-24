import { type SimInput, SimSummary, type YearRow, YearTable, chargesOff, deflateYearTable } from "@meridian/shared";
import { describe, expect, it } from "vitest";
import { aggregate } from "../aggregate.js";
import { simulatePreparedPath, toSimOutput } from "../facade.js";
import { ZERO_YIELDS } from "../loopTestKit.js";
import { prepare } from "../prepare.js";
import { scoreChunk } from "../score.js";
import { simulateRun } from "../simulate.js";
import { BENCH_MODELS, benchWorkloadInput, chargedBenchInput } from "../testing/benchWorkload.js";
import { type SimInputOptions, account, buildSimInput, cashAccount, incomeStream } from "../testing/simInput.js";
import { dollarsToCentsBigInt } from "../units.js";

// Phase 5 step A7: the charges beside federal tax in the stored results (charges.md §10.1 to §10.3)
// and the year identity read from the stored table. 2027 figures: tier 2 of a single return costs
// 209.40 + 39.70 a month (CMS); the guideline for one is 15,960 (ASPE); 250% to 300% of it pays 8.66%
// to 10.22% of income (Rev. Proc. 2026-26); Colorado 3.7% to 25,000 and 4.2% to 100,000 (DR 1098).

const only = (on: Partial<ReturnType<typeof chargesOff>>) => ({ ...chargesOff(), ...on });
const entry = (o: Record<string, unknown> = {}) => ({ personId: "p1" as const, preMedicareAnnualCents: "0", preMedicareFrom: "2027-01", medicareFrom: "2026-01", medicareAnnualCents: "0", realGrowthBp: 0, inBase: false, medicarePartD: true, ...o });
/** 1,100 a month at 61, the rating age in 2027 of someone who turns 62 that year (the age at the start of the plan year). */
const quote = { benchmarkMonthlyCents: "110000", enrolledMonthlyCents: "110000", quotedAtAge: 61 };

function results(input: SimInput, k = 0) {
  const run = prepare(input);
  const out = toSimOutput(run, aggregate(run, simulateRun(run)), { elapsedMs: 0, threads: 0 });
  const table = simulatePreparedPath(run, k).table;
  // Both stored documents parse as they are.
  expect(SimSummary.parse(out.summary)).toEqual(out.summary);
  expect(YearTable.parse(table)).toEqual(table);
  return { out, table, rows: table.rows };
}
const person = (birthYear: number, age: number) => [{ birthYear, longevity: { mode: "fixed", age } as const }];
const plan = (o: Partial<SimInputOptions>): SimInput =>
  buildSimInput({ people: person(1965, 62), accounts: [cashAccount("cash", "20000000")], spending: { baseAnnualCents: "2000000" }, tax: ZERO_YIELDS, ...o });

describe("the charges of a stored year", () => {
  it("IRMAA by part, its tier and the return that set it: single, 66, 150,000 two years back", () => {
    const { out, rows } = results(
      plan({ people: person(1961, 66), spending: { healthcare: [entry()] }, charges: only({ irmaa: true }), priorMagi: [{ year: 2025, filingStatus: "single", magiCents: "15000000" }] }),
    );
    // 12 × 209.40 = 2,512.80 and 12 × 39.70 = 476.40.
    expect(rows[0]!.charges).toEqual({
      irmaaPartB: ["251280"], irmaaPartD: ["47640"], irmaaTier: 2, irmaaMagi: "15000000",
      marketplacePremium: "0", premiumTaxCredit: "0", stateTax: "0", total: "298920",
    });
    expect(out.summary.charges).toEqual({
      irmaa: true, aca: "off", stateTax: { state: "CO", modelled: false },
      lifetimeIrmaaRealP50: "298920", lifetimeMarketplaceNetRealP50: "0", lifetimeStateTaxRealP50: "0", lifetimeTotalRealP50: "298920",
    });
    expect([...out.lifetimeChargesRealCents!]).toEqual([298920n]);
  });

  it("the look-back income is absent while its return is unknown, and the plan's own from the third year", () => {
    const { rows } = results(
      plan({
        people: person(1961, 69),
        incomes: [incomeStream("pension", "pension", "3000000", "2020-01", { personId: "p1" })],
        spending: { healthcare: [entry()] },
        charges: only({ irmaa: true }),
        priorMagi: [{ year: 2026, filingStatus: "single", magiCents: "0" }],
      }),
    );
    // 2027 looks at 2025 (not entered), 2028 at 2026 (entered as 0), 2029 at the plan's own 2027.
    expect(rows.map((r) => r.charges!.irmaaMagi)).toEqual([undefined, "0", "3000000", "3000000"]);
  });

  it("nobody on Medicare: tier 0, whatever the income two years back", () => {
    const { rows } = results(
      plan({ spending: { healthcare: [entry({ medicareFrom: "2030-01" })] }, charges: only({ irmaa: true }), priorMagi: [{ year: 2025, filingStatus: "single", magiCents: "90000000" }] }),
    );
    expect(rows[0]!.charges).toMatchObject({ irmaaTier: 0, irmaaMagi: "90000000", total: "0" });
  });

  it("the marketplace: single, 62, a pension of 40,000: 250.63% of the guideline, 8.68% of income, 13,200.00 less 9,728.18", () => {
    // 40,000 / 15,960 = 2.5062657; 8.66% + 1.56% × 0.62657 / 50 = 8.67955%; of 40,000: 3,471.82.
    const { out, rows } = results(
      plan({
        incomes: [incomeStream("pension", "pension", "4000000", "2020-01", { personId: "p1" })],
        spending: { healthcare: [entry({ medicareFrom: "2030-01", marketplace: quote })] },
        charges: only({ aca: "current_law" }),
      }),
    );
    expect(rows[0]!.charges).toEqual({
      irmaaPartB: ["0"], irmaaPartD: ["0"], irmaaTier: 0, marketplacePremium: "1320000", premiumTaxCredit: "972818", stateTax: "0", total: "347182",
      aca: { months: 12, povertyRatioBp: 25063, applicableBp: 868, magiLimit: "6384000" },
    });
    expect(out.warnings.map((w) => w.code)).not.toContain("aca_below_poverty");
  });

  it("no credit below the poverty line: no applicable percentage, and the run counts the years", () => {
    const { out, rows } = results(plan({ people: person(1965, 63), spending: { healthcare: [entry({ medicareFrom: "2030-01", marketplace: quote })] }, charges: only({ aca: "current_law" }) }));
    expect(rows[0]!.charges).toMatchObject({ marketplacePremium: "1320000", premiumTaxCredit: "0", aca: { months: 12, povertyRatioBp: 0, magiLimit: "6384000" } });
    expect(rows[0]!.charges!.aca).not.toHaveProperty("applicableBp");
    expect(out.warnings).toContainEqual({
      code: "aca_below_poverty",
      message:
        "In 2 simulated years on 1 of 1 path a marketplace plan was paid for with an income below the poverty line, where no premium tax credit is allowed; the full premium was charged. Such a household may qualify for Medicaid, which is not modelled.",
    });
  });

  it("the illustrative credit has no income limit to show", () => {
    const { rows } = results(plan({ spending: { healthcare: [entry({ medicareFrom: "2030-01", marketplace: quote })] }, charges: only({ aca: "enhanced_restored" }) }));
    expect(rows[0]!.charges!.aca).not.toHaveProperty("magiLimit");
  });

  it("Colorado's lines, and the months before the drawdown: pay of 60,000 to June, its state tax 1,697.80 apart", () => {
    // 60,000 − 16,600 = 43,400 taxable: 25,000 × 3.7% + 18,400 × 4.2% = 1,697.80 (chargesLoop.test.ts).
    const { rows } = results(
      buildSimInput({
        people: [{ birthYear: 1965, retirementMonth: "2027-07", longevity: { mode: "fixed", age: 62 } }],
        accounts: [cashAccount("cash", "50000000")],
        incomes: [incomeStream("salary", "salary", "12000000", "2020-01", { personId: "p1", endMonth: "2027-07" })],
        spending: { baseAnnualCents: "4000000", startMonth: "2027-07" },
        tax: ZERO_YIELDS,
        charges: only({ stateTax: true }),
      }),
    );
    const row = rows[0]!;
    expect(row.charges).toMatchObject({
      stateTax: "169780", total: "169780",
      state: { code: "CO", base: "4340000", additions: "0", socialSecuritySubtraction: "0", retirementSubtraction: "0", taxable: "4340000" },
    });
    expect(row.preStart!.charges).toBe("169780");
    expect(cashGap(row)).toBe(0n);
  });

  it("a state without a module and a run with every charge off: no charges in the rows, and the summary says so", () => {
    for (const [charges, state] of [[only({ stateTax: true }), "NM"], [chargesOff(), "CO"]] as const) {
      const { out, rows } = results(plan({ charges, state }));
      expect(rows[0]).not.toHaveProperty("charges");
      expect(out.summary.charges).toMatchObject({ irmaa: false, aca: "off", stateTax: { state, modelled: false }, lifetimeTotalRealP50: "0" });
      expect(out.summary.charges!.stateTax).not.toHaveProperty("ruleSet");
    }
  });
});

const sum = (xs: readonly string[]) => xs.reduce((s, x) => s + BigInt(x), 0n);

/** Sources less uses of a year's cash, from the stored row alone (shared `YearRow.preStart`), in cents. */
function cashGap(row: YearRow): bigint {
  const pre = row.preStart;
  const c = row.charges!;
  return (
    sum([row.income.total, row.withdrawals.total]) -
    (BigInt(row.tax.totalFederalCents) - BigInt(pre?.tax ?? "0")) -
    (BigInt(c.total) - BigInt(pre?.charges ?? "0")) -
    sum([row.tax.payrollTaxCents, row.contributions.employee, row.spending.funded, row.surplusSaved, pre?.takeHome ?? "0"])
  );
}

describe("a whole life with every charge and a conversion fill (chargedBenchInput)", () => {
  const input = chargedBenchInput(benchWorkloadInput(BENCH_MODELS.bootstrap, 100), true);
  const run = prepare(input);
  const out = toSimOutput(run, aggregate(run, simulateRun(run)), { elapsedMs: 0, threads: 0 });
  const tables = [0, 7, 19, 33, 58].map((k) => simulatePreparedPath(run, k).table);

  it("every year's parts add up to its total, nominal and in today's dollars", () => {
    let seen = 0;
    for (const table of tables) {
      for (const row of [...table.rows, ...deflateYearTable(table).rows]) {
        const c = row.charges!;
        expect(sum([...c.irmaaPartB, ...c.irmaaPartD, c.marketplacePremium, c.stateTax]) - BigInt(c.premiumTaxCredit), `${row.year}`).toBe(BigInt(c.total));
        if (c.irmaaTier > 0 && c.marketplacePremium !== "0") seen++;
      }
    }
    // The two are two years apart, so some years have a surcharge and a premium.
    expect(seen).toBeGreaterThan(0);
  });

  it("the year identity holds in the stored table: income and withdrawals pay tax, charges, payroll, contributions, spending and what is saved", () => {
    let checked = 0;
    for (const table of tables) {
      for (const row of table.rows) {
        // A year that could not pay its tax drops the unpaid part; an accumulation year pays from pay that is not spending.
        if (row.phase === "accumulation" || row.failed) continue;
        const gap = cashGap(row);
        // Ten figures, each rounded once: at most half a cent apiece.
        expect(gap >= -5n && gap <= 5n, `${row.year}: ${gap}`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("the series is the scorer's charges path by path, the medians are those of each part", () => {
    const scores = scoreChunk(run, 0, run.paths);
    expect([...out.lifetimeChargesRealCents!]).toEqual(Array.from(scores.charges, dollarsToCentsBigInt));
    const median = (v: ArrayLike<number>) => dollarsToCentsBigInt(Array.from(v).sort((a, b) => a - b)[49]!).toString();
    expect(out.summary.charges).toMatchObject({
      irmaa: true, aca: "current_law", stateTax: { state: "CO", modelled: true, ruleSet: "current_law" },
      lifetimeIrmaaRealP50: median(scores.irmaa), lifetimeTotalRealP50: median(scores.charges),
    });
    // The path's own table adds up to its series value, year by year in today's dollars.
    const table = tables[1]!;
    const total = deflateYearTable(table).rows.reduce((s, r) => s + BigInt(r.charges!.total), 0n);
    const gap = total - out.lifetimeChargesRealCents![7]!;
    expect(gap >= -BigInt(table.rows.length) && gap <= BigInt(table.rows.length), `${gap}`).toBe(true);
  });
});
