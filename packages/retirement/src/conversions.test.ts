import type { RunSettingsInput, SimInput } from "@meridian/shared";
import { describe, expect, it } from "vitest";
import { compileConversionRule } from "./conversionRule.js";
import { planClock } from "./clock.js";
import { AC, SP, YR } from "./loop.js";
import { ZERO_YIELDS, ac, runRealPath, sp, to, yr } from "./loopTestKit.js";
import { prepare, validateInput } from "./prepare.js";
import { TO, WN } from "./tax/layout.js";
import { type SimInputOptions, account, buildSimInput, cashAccount, incomeStream } from "./testing/simInput.js";
import { createEngineHooks } from "./withdrawals/index.js";

// Phase 5 step A5: conversions by a rule (docs/design/phase-5/optimizers.md §3.3, §10.3, O8 to O14
// and O19). Tax figures: data/tax/federal-2026.json and federal-2027.json (Rev. Proc. 2025-32 and
// 2026-35, primary): 2026 joint standard deduction 32,200, the 12% bracket ends at 100,800, tax there
// 2,480 + 12% × 76,000 = 11,600. Every return and price change is 0 and yields are 0, so a figure
// is one year's arithmetic. A fill may end up to 100 dollars below the exact amount, never above it.

const run = (input: SimInput) => runRealPath(input, { hooks: createEngineHooks() });
const roth = (owner: "p1" | "p2", balance = "0") => account(`roth_${owner}`, "roth", balance, { owner, type: "roth", synthetic: balance === "0" });
const fill = (o: Partial<Extract<NonNullable<RunSettingsInput["conversions"]>, { kind: "fill" }>>) => ({ kind: "fill" as const, ...o });
/** Within 100 below `exact`, never above it (half a cent for the withdrawal solver's tolerance). */
function under(actual: number, exact: number): void {
  expect(actual, `${actual} against ${exact}`).toBeLessThanOrEqual(exact + 0.01);
  expect(actual, `${actual} against ${exact}`).toBeGreaterThanOrEqual(exact - 100);
}

/** O8's couple: both born January 1964 and 62 in the one plan year 2026, retired, need 50,000, IRAs 1,000,000. */
function couple(o: { cash?: number; conversions?: RunSettingsInput["conversions"] } & Partial<SimInputOptions> = {}): SimInput {
  const { cash = 300000, conversions = fill({ bracket: 1 }), ...rest } = o;
  return buildSimInput({
    startYear: 2026,
    people: [
      { birthYear: 1964, longevity: { mode: "fixed", age: 62 } },
      { birthYear: 1964, longevity: { mode: "fixed", age: 62 } },
    ],
    accounts: [
      cashAccount("cash", String(cash * 100)),
      account("ira1", "pre_tax", "60000000", { owner: "p1" }),
      account("ira2", "pre_tax", "40000000", { owner: "p2" }),
      roth("p1"),
      roth("p2"),
    ],
    spending: { baseAnnualCents: "5000000" },
    tax: ZERO_YIELDS,
    conversions,
    ...rest,
  });
}
const converted = (d: ReturnType<typeof run>["detail"], t = 0) => yr(d, t, YR.CONVERSIONS);

describe("a fill to the top of a bracket", () => {
  it("O8 cash pays: 100,800 + 32,200 = 133,000 converted, tax 11,600, 61,600 from cash", () => {
    const { detail, ps } = run(couple());
    const c = converted(detail);
    under(c, 133000);
    // The tax is 12% of each dollar below the top.
    expect(yr(detail, 0, YR.TAX)).toBeCloseTo(11600 - 0.12 * (133000 - c), 6);
    expect(ac(detail, 0, 0, AC.WITHDRAWAL)).toBeCloseTo(50000 + yr(detail, 0, YR.TAX), 2);
    expect(ps.wn[WN.CONVERSION_FILL_SHORT]).toBe(0);
    expect([ps.convertingYears, ps.taxFromPreTaxYears]).toEqual([1, 0]);
    // The money moved into the first person's Roth account, all of it, and opened the record's layer of the year.
    expect(ac(detail, 0, 3, AC.CONV_IN)).toBe(c);
    expect(ac(detail, 0, 1, AC.CONV_OUT)).toBeCloseTo(c, 6);
    expect(ac(detail, 0, 2, AC.CONV_OUT)).toBe(0);
  });

  it("O9 without cash the need and the tax come from the same accounts: 133,000 − 61,600 = 71,400", () => {
    const { detail, ps } = run(couple({ cash: 0 }));
    const c = converted(detail);
    under(c, 71400);
    expect(yr(detail, 0, YR.WITHDRAWAL_TOTAL)).toBeCloseTo(50000 + yr(detail, 0, YR.TAX), 2);
    expect(to(detail, 0, TO.ORD_TAXABLE)).toBeLessThanOrEqual(100800.01);
    expect([ps.convertingYears, ps.taxFromPreTaxYears]).toEqual([1, 1]);
  });

  it("O10 a pension of 30,000 takes its part of the bracket: 103,000, 31,600 from cash", () => {
    const { detail } = run(couple({ incomes: [incomeStream("pension", "pension", "3000000", "2020-01", { personId: "p1" })] }));
    under(converted(detail), 103000);
    expect(ac(detail, 0, 0, AC.WITHDRAWAL)).toBeCloseTo(20000 + yr(detail, 0, YR.TAX), 2);
    under(ac(detail, 0, 0, AC.WITHDRAWAL), 31600);
  });

  it("O11 benefits of 40,000, 34,000 of them taxable at the cap: 100,800 + 32,200 − 34,000 = 99,000", () => {
    // Provisional income 99,000 + 20,000 = 119,000: 0.85 × (119,000 − 44,000) + 6,000 = 69,750 > 34,000.
    // 1,666.70 a month each is close to 20,000 a year; the figures below use the exact sum.
    const input = couple({
      socialSecurity: {
        people: [
          { personId: "p1", mode: "receiving", monthlyCents: "166670", asOfYear: 2026, startedMonth: "2026-01" },
          { personId: "p2", mode: "receiving", monthlyCents: "166670", asOfYear: 2026, startedMonth: "2026-01" },
        ],
        spousal: false,
        survivor: false,
      },
    });
    const { detail } = run(input);
    const benefits = yr(detail, 0, YR.CASH_INCOME);
    expect(Math.abs(benefits - 40000)).toBeLessThan(40);
    expect(to(detail, 0, TO.TAXABLE_SS)).toBeCloseTo(0.85 * benefits, 6);
    under(converted(detail), 133000 - 0.85 * benefits);
  });

  it("O12 half the room: 66,500; taxable 34,300, tax 2,480 + 12% × 9,500 = 3,620", () => {
    const { detail } = run(couple({ conversions: fill({ bracket: 1, shareBp: 5000 }) }));
    const c = converted(detail);
    under(c, 66500);
    expect(to(detail, 0, TO.ORD_TAXABLE)).toBeCloseTo(c - 32200, 6);
    expect(yr(detail, 0, YR.TAX)).toBeCloseTo(3620 - 0.12 * (66500 - c), 6);
  });

  it("everything is converted when the bracket has more room than the accounts hold", () => {
    const { detail, ps } = run(couple({ accounts: [cashAccount("cash", "30000000"), account("ira1", "pre_tax", "5000000", { owner: "p1" }), roth("p1")] }));
    expect(converted(detail)).toBe(50000);
    expect(ps.wn[WN.CONVERSION_FILL_SHORT]).toBe(0);
  });

  it("a year without room converts nothing: a pension of 140,000 is above 133,000", () => {
    const { detail, ps } = run(couple({ incomes: [incomeStream("pension", "pension", "14000000", "2020-01", { personId: "p1" })] }));
    expect(converted(detail)).toBe(0);
    expect(ps.wn[WN.CONVERSION_FILL_SHORT]).toBe(0);
  });
});

describe("the other ceilings", () => {
  // 2027: joint standard deduction 33,200, the 24% bracket ends at 416,650. Joint income limits
  // without a surcharge 224,000 and in the first tier 282,000 (charges.md §4.3; CMS 2027).
  const planned = (birthYear: number, conversions: RunSettingsInput["conversions"]) => {
    const medicareFrom = `${birthYear + 65}-01`;
    const person = { birthYear, longevity: { mode: "fixed", age: 2027 - birthYear } as const };
    return couple({
      startYear: 2027,
      people: [person, person],
      conversions,
      spending: {
        baseAnnualCents: "5000000",
        healthcare: (["p1", "p2"] as const).map((personId) => ({ personId, preMedicareAnnualCents: "0", preMedicareFrom: "2027-01", medicareFrom, medicareAnnualCents: "0", realGrowthBp: 0, inBase: false, medicarePartD: true })),
      },
      charges: { irmaa: true, aca: "off", stateTax: false },
    });
  };

  it("O13 at 63 the surcharge two years later caps it: 224,000 in tier 0, 282,000 in tier 1; at 60 only the bracket does: 416,650 + 33,200 = 449,850", () => {
    under(converted(run(planned(1964, fill({ bracket: 3, irmaaTier: 0 }))).detail), 224000);
    under(converted(run(planned(1964, fill({ bracket: 3, irmaaTier: 1 }))).detail), 282000);
    under(converted(run(planned(1967, fill({ bracket: 3, irmaaTier: 0 }))).detail), 449850);
  });

  it("a tier alone converts nothing while nobody is due Medicare in two years", () => {
    under(converted(run(planned(1964, fill({ irmaaTier: 0 }))).detail), 224000);
    expect(converted(run(planned(1967, fill({ irmaaTier: 0 }))).detail)).toBe(0);
  });

  it("the marketplace credit's limit: single, 62, 400% of 15,960 = 63,840, where the 22% bracket reaches 109,125 + 16,600 = 125,725", () => {
    const single = (conversions: RunSettingsInput["conversions"]) =>
      buildSimInput({
        people: [{ birthYear: 1965, longevity: { mode: "fixed", age: 62 } }],
        accounts: [cashAccount("cash", "30000000"), account("ira", "pre_tax", "50000000"), roth("p1")],
        spending: {
          baseAnnualCents: "3000000",
          healthcare: [
            {
              personId: "p1", preMedicareAnnualCents: "0", preMedicareFrom: "2027-01", medicareFrom: "2030-01", medicareAnnualCents: "0", realGrowthBp: 0, inBase: false, medicarePartD: true,
              marketplace: { benchmarkMonthlyCents: "110000", enrolledMonthlyCents: "110000", quotedAtAge: 62 },
            },
          ],
        },
        tax: ZERO_YIELDS,
        charges: { irmaa: false, aca: "current_law", stateTax: false },
        conversions,
      });
    const capped = run(single(fill({ bracket: 2, underAcaLimit: true }))).detail;
    under(converted(capped), 63840);
    under(converted(run(single(fill({ bracket: 2 }))).detail), 125725);
  });

  it("O14 no conversion whose tax would draw on the IRA with a penalty: single, 57, 5,000 in a taxable account, need 4,000", () => {
    // Tax of at most 1,000: 10% of 10,000 above the deduction of 16,100, so at most 26,100.
    const input = buildSimInput({
      startYear: 2026,
      people: [{ birthYear: 1969, longevity: { mode: "fixed", age: 57 } }],
      accounts: [account("brokerage", "taxable", "500000", { basisCents: "500000" }), account("ira", "pre_tax", "50000000"), roth("p1")],
      spending: { baseAnnualCents: "400000" },
      tax: ZERO_YIELDS,
      conversions: fill({ bracket: 1 }),
    });
    const { detail, ps } = run(input);
    const c = converted(detail);
    expect(c).toBeLessThanOrEqual(26100);
    expect(c).toBeGreaterThan(20000);
    expect(yr(detail, 0, YR.TAX)).toBeLessThanOrEqual(1000);
    expect(to(detail, 0, TO.PEN10)).toBe(0);
    expect(ac(detail, 0, 1, AC.WITHDRAWAL)).toBe(0);
    // The search halves toward the penalty and stops after six amounts, short of the edge by what it says.
    expect(ps.wn[WN.CONVERSION_FILL_SHORT]).toBeGreaterThanOrEqual(26100 - c);
  });

  it("a year that is short without a conversion converts nothing, so what there is pays for spending", () => {
    const { detail } = run(couple({ cash: 0, spending: { baseAnnualCents: "200000000" } }));
    expect(converted(detail)).toBe(0);
    expect(sp(detail, 0, SP.SHORTFALL)).toBeGreaterThan(0);
    expect(yr(detail, 0, YR.WITHDRAWAL_TOTAL)).toBeCloseTo(1000000, 6);
  });
});

describe("who converts, and when", () => {
  it("O19 the person whose RMDs start first goes first: born 1964 and 1955, 500,000 and 40,000, 133,000 a year: 40,000 and 93,000", () => {
    const input = couple({
      people: [
        { birthYear: 1964, longevity: { mode: "fixed", age: 62 } },
        { birthYear: 1955, longevity: { mode: "fixed", age: 71 } },
      ],
      accounts: [cashAccount("cash", "30000000"), account("ira1", "pre_tax", "50000000", { owner: "p1" }), account("ira2", "pre_tax", "4000000", { owner: "p2" }), roth("p1"), roth("p2")],
      conversions: { kind: "level", annualCents: "13300000" },
    });
    expect(Array.from(prepare(input).conversionRule.order)).toEqual([1, 0]);
    const { detail } = run(input);
    expect([ac(detail, 0, 1, AC.CONV_OUT), ac(detail, 0, 2, AC.CONV_OUT)]).toEqual([93000, 40000]);
    expect([ac(detail, 0, 3, AC.CONV_IN), ac(detail, 0, 4, AC.CONV_IN)]).toEqual([93000, 40000]);
    expect(converted(detail)).toBe(133000);
  });

  /** One person with cash and an IRA; the years with a conversion. */
  const years = (o: Partial<SimInputOptions> & { birthYear: number; to: number }) => {
    const { birthYear, to: last, ...rest } = o;
    const input = buildSimInput({
      people: [{ birthYear, longevity: { mode: "fixed", age: last - birthYear }, ...(rest.people?.[0] ?? {}) }],
      accounts: [cashAccount("cash", "100000000"), account("ira", "pre_tax", "100000000"), roth("p1")],
      tax: ZERO_YIELDS,
      conversions: fill({ bracket: 1 }),
      ...rest,
    });
    const { detail } = run(input);
    return Array.from({ length: detail.rows }, (_, t) => t).filter((t) => converted(detail, t) > 0).map((t) => input.plan.startYear + t);
  };

  it("by default from the first full drawdown year through the year before the first RMD (73 for 1955, 75 for 1960)", () => {
    expect(years({ birthYear: 1955, to: 2030 })).toEqual([2027]);
    expect(years({ birthYear: 1960, to: 2037 })).toEqual([2027, 2028, 2029, 2030, 2031, 2032, 2033, 2034]);
    // A plan from July leaves its half year alone; one that retires in July 2028 starts with that year.
    expect(years({ birthYear: 1960, to: 2030, startMonth: 7 })).toEqual([2028, 2029, 2030]);
    expect(years({ birthYear: 1965, to: 2030, spending: { startMonth: "2028-07" } })).toEqual([2028, 2029, 2030]);
  });

  it("a window of the plan's own: from a year, through an age, past the first RMD; a fill waits for the drawdown and a level amount does not", () => {
    expect(years({ birthYear: 1955, to: 2032, conversions: fill({ bracket: 1, window: { fromYear: 2028, lastAge: 75 } }) })).toEqual([2028, 2029, 2030]);
    const working = { birthYear: 1965, to: 2031, spending: { startMonth: "2030-01" } };
    expect(years({ ...working, conversions: fill({ bracket: 1, window: { fromYear: 2028 } }) })).toEqual([2030, 2031]);
    expect(years({ ...working, conversions: { kind: "level", annualCents: "1000000", window: { fromYear: 2028 } } })).toEqual([2028, 2029, 2030, 2031]);
    expect(years({ ...working, conversions: { kind: "level", annualCents: "1000000" } })).toEqual([2030, 2031]);
  });

  it("a level amount keeps its value in today's dollars, and the RMD never leaves as a conversion", () => {
    // 3% inflation: 10,000, 10,300, 10,609. At 73 (born 1955, 2028) the RMD is taken first.
    const input = buildSimInput({
      people: [{ birthYear: 1955, longevity: { mode: "fixed", age: 74 } }],
      accounts: [cashAccount("cash", "10000000"), account("ira", "pre_tax", "3000000"), roth("p1")],
      tax: ZERO_YIELDS,
      returnModel: { kind: "fixed", series: [{ stocksPpm: 0, bondsPpm: 0, billsPpm: 0, inflationPpm: 30000 }] },
      conversions: { kind: "level", annualCents: "1000000", window: { lastAge: 80 } },
    });
    const { detail } = run(input);
    expect(converted(detail, 0)).toBe(10000);
    // 2028: 20,000 left, RMD 20,000 / 26.5 = 754.72; 10,300 converted; 2029: 8,945.28 left, less the RMD / 25.5.
    expect(converted(detail, 1)).toBeCloseTo(10300, 8);
    const left = 20000 - 20000 / 26.5 - 10300;
    expect(converted(detail, 2)).toBeCloseTo(left - left / 25.5, 6);
  });

  it("a survivor without a Roth account of their own converts what they inherit into the one they took over", () => {
    const input = couple({
      people: [
        { birthYear: 1964, longevity: { mode: "fixed", age: 62 } },
        { birthYear: 1964, longevity: { mode: "fixed", age: 63 } },
      ],
      accounts: [cashAccount("cash", "30000000"), account("ira1", "pre_tax", "60000000", { owner: "p1" }), roth("p1", "100000")],
      conversions: { kind: "level", annualCents: "2000000" },
    });
    const { detail } = run(input);
    expect([converted(detail, 0), converted(detail, 1)]).toEqual([20000, 20000]);
    expect(ac(detail, 1, 2, AC.CONV_IN)).toBe(20000);
  });

  it("the rule replaces the profile's list; with pre-tax money and no Roth account it is refused; a level amount in a partial first year is flagged", () => {
    const list = [{ year: 2026, personId: "p1" as const, amountCents: "100", dollars: "today" as const }];
    expect(prepare(couple({ rothConversions: list })).conversions.count).toBe(0);
    expect(prepare(couple({ rothConversions: list, conversions: { kind: "schedule" } })).conversions.count).toBe(1);
    const noRoth = couple({ accounts: [cashAccount("cash", "0"), account("ira1", "pre_tax", "100", { owner: "p1" })] });
    expect(validateInput(noRoth).map((i) => i.code)).toEqual(["conversion_no_roth"]);
    const lump = (conversions: RunSettingsInput["conversions"]) => prepare(couple({ startMonth: 7, conversions })).warnings.map((w) => w.code);
    expect(lump({ kind: "level", annualCents: "100", window: { fromYear: 2026 } })).toContain("first_year_lump");
    expect(lump({ kind: "level", annualCents: "100" })).not.toContain("first_year_lump");
    expect(lump(fill({ bracket: 1, window: { fromYear: 2026 } }))).not.toContain("first_year_lump");
  });

  it("who is due Medicare follows the plan's dates: someone who enrolls at 67 is not due at 63", () => {
    const input = couple({
      people: [{ birthYear: 1963, longevity: { mode: "fixed", age: 68 } }],
      accounts: [cashAccount("cash", "0"), account("ira", "pre_tax", "100"), roth("p1")],
      spending: { healthcare: [{ personId: "p1", preMedicareAnnualCents: "0", preMedicareFrom: "2026-01", medicareFrom: "2030-03", medicareAnnualCents: "0", realGrowthBp: 0, inBase: false, medicarePartD: true }] },
    });
    const rule = compileConversionRule(input, planClock(input.plan), Int16Array.of(2), Uint8Array.of(75), 0);
    // 2026 looks at 2028, 2027 at 2029, 2028 at 2030.
    expect(Array.from(rule.medicareDue)).toEqual([0, 0, 1, 1, 1, 1]);
  });
});
