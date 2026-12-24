import { type ChargesSettingsInput, STATES_WITH_OWN_AGE_CURVE, STATE_TAX_MODULES, type SimInput } from "@meridian/shared";
import { describe, expect, it } from "vitest";
import { CARRY } from "./assess.js";
import { CM, CM_REC } from "./chargeYear.js";
import { type EngineHooks } from "./hooks.js";
import { AC, SP, YR, simulatePath } from "./loop.js";
import { ZERO_YIELDS, ac, fixedModel, runRealPath, sp, ti, to, yr } from "./loopTestKit.js";
import { prepare } from "./prepare.js";
import { PATH_SCALAR } from "./state.js";
import { createProductionState } from "./simulate.js";
import { CH, CH_REC, CI, CI_REC, loadChargeData, stateModule } from "./tax/charges/index.js";
import { TI, TO } from "./tax/layout.js";
import { account, buildSimInput, cashAccount, incomeStream } from "./testing/simInput.js";
import { TIER, buildTiers, createEngineHooks, createWithdrawalTiers } from "./withdrawals/index.js";

// Phase 5 step A3: the charges beside the federal tax in the year loop (docs/design/phase-5/
// charges.md §2). Tax year 2027 figures: IRMAA single tier 2 (141,000 to 177,000) 209.40 Part B and
// 39.70 Part D a month, 249.10 together; Colorado `current_law` 3.70% to 25,000, 4.20% to 100,000 of
// federal taxable income; standard deduction 16,600 single (the figures of data/tax, which name
// their sources). Prices stand still, so a later year repeats them.

const healthcare = (over: Partial<SimInput["spending"]["healthcare"][number]> = {}): SimInput["spending"]["healthcare"][number] => ({
  personId: "p1",
  preMedicareAnnualCents: "0",
  preMedicareFrom: "2027-01",
  medicareFrom: "2027-01",
  medicareAnnualCents: "0",
  realGrowthBp: 0,
  inBase: false,
  medicarePartD: true,
  ...over,
});
const only = (o: ChargesSettingsInput): ChargesSettingsInput => ({ irmaa: false, aca: "off", stateTax: false, ...o });
const real = (input: SimInput, hooks: EngineHooks = createEngineHooks()) => runRealPath(input, { hooks });
const ch = (d: { charges: Float64Array }, t: number, slot: number) => d.charges[t * CH_REC + slot]!;
const ci = (d: { chargeIn: Float64Array }, t: number, slot: number) => d.chargeIn[t * CI_REC + slot]!;
const prior = (year: number, dollars: number, filingStatus: "single" | "married_joint" = "single") => ({ year, filingStatus, magiCents: String(dollars * 100) });

describe("IRMAA in the loop", () => {
  it("H1 the surcharge is a cost of the year and an HSA pays it untaxed: single, 66, MAGI 150,000 two years back", () => {
    // 12 × 249.10 = 2,989.20. Medicare costs 8,000: HSA tier 2 = 8,000 + 2,989.20 = 10,989.20 and
    // tier 9 = 20,000 − 10,989.20 = 9,010.80. With no other need the year draws the 10,989.20.
    const input = buildSimInput({
      people: [{ birthYear: 1961, longevity: { mode: "fixed", age: 66 } }],
      accounts: [account("hsa", "hsa", "2000000", { type: "hsa" })],
      spending: { healthcare: [healthcare({ medicareAnnualCents: "800000" })] },
      tax: ZERO_YIELDS,
      charges: only({ irmaa: true }),
      priorMagi: [prior(2025, 150000)],
    });
    const tiers = createWithdrawalTiers(prepare(input).accountCount);
    const caps: number[] = [];
    const production = createEngineHooks();
    const { detail, ps } = real(input, {
      ...production,
      planWithdrawals: (view, decision, assess, w) => {
        buildTiers(view, tiers);
        caps.push(tiers.cap[TIER.HSA_MEDICAL]!, tiers.cap[TIER.HSA_REST]!);
        return production.planWithdrawals(view, decision, assess, w);
      },
    });
    expect(caps[0]).toBeCloseTo(10989.2, 6);
    expect(caps[1]).toBeCloseTo(9010.8, 6);
    expect(ch(detail, 0, CH.IRMAA_B_0) + ch(detail, 0, CH.IRMAA_D_0)).toBeCloseTo(2989.2, 8);
    expect(ci(detail, 0, CI.IRMAA_TIER)).toBe(2);
    expect(yr(detail, 0, YR.IRMAA_MAGI)).toBe(150000);
    expect(yr(detail, 0, YR.OTHER_CHARGES)).toBeCloseTo(2989.2, 8);
    expect(ac(detail, 0, 0, AC.WITHDRAWAL)).toBeCloseTo(10989.2, 2);
    expect(ti(detail, 0, TI.HSA_TAXABLE)).toBeCloseTo(0, 6);
    expect(ti(detail, 0, TI.PEN20_BASE)).toBeCloseTo(0, 6);
    expect(yr(detail, 0, YR.TAX)).toBe(0);
    expect(ps.pathScalars[PATH_SCALAR.IRMAA_REAL]).toBeCloseTo(2989.2, 8);
    expect(ps.pathScalars[PATH_SCALAR.ACA_NET_REAL]).toBe(0);
    expect(ps.pathScalars[PATH_SCALAR.STATE_TAX_REAL]).toBe(0);
  });

  it("H2 Medicare costs are qualified only for an HSA whose owner is 65: couple, p1 on Medicare, MAGI 500,000 two years back", () => {
    // Joint tier 4 of 2027: 12 × (446.70 + 102.20) = 6,586.80 for p1. Publication 969, "Insurance
    // premiums": an account beneficiary under 65 cannot count a spouse's Medicare premiums. The
    // income stays under the standard deduction, so only the 20% is due: x − 0.2x = the cost.
    const run = (o: { born2: number; hsa1?: number; medicare?: number; before?: number; roth?: number }) => {
      const input = buildSimInput({
        people: [
          { birthYear: 1960, birthMonth: 1, longevity: { mode: "fixed", age: 67 } },
          { birthYear: o.born2, birthMonth: 1, longevity: { mode: "fixed", age: 2027 - o.born2 } },
        ],
        accounts: [
          account("hsa2", "hsa", "5000000", { type: "hsa", owner: "p2" }),
          account("hsa1", "hsa", String((o.hsa1 ?? 0) * 100), { type: "hsa", owner: "p1" }),
          account("roth", "roth", String((o.roth ?? 0) * 100), { type: "roth" }),
        ],
        spending: {
          healthcare: [
            healthcare({ medicareAnnualCents: String((o.medicare ?? 0) * 100) }),
            healthcare({ personId: "p2", medicareFrom: "2031-01", preMedicareAnnualCents: String((o.before ?? 0) * 100) }),
          ],
        },
        tax: ZERO_YIELDS,
        charges: only({ irmaa: true }),
        priorMagi: [prior(2025, 500000, "married_joint")],
      });
      const { detail } = real(input);
      expect(ch(detail, 0, CH.IRMAA_B_0) + ch(detail, 0, CH.IRMAA_D_0)).toBeCloseTo(6586.8, 6);
      expect(sp(detail, 0, SP.SHORTFALL)).toBe(0);
      return { out: [0, 1, 2].map((a) => ac(detail, 0, a, AC.WITHDRAWAL)), penalty: to(detail, 0, TO.PEN20), taxed: ti(detail, 0, TI.HSA_TAXABLE) };
    };
    const close = (r: ReturnType<typeof run>, out: number[], taxed: number) => {
      out.forEach((x, a) => expect(r.out[a]!, `account ${a}`).toBeCloseTo(x, 1));
      expect(r.taxed).toBeCloseTo(taxed, 1);
      expect(r.penalty).toBeCloseTo(0.2 * taxed, 1);
    };
    // The owner is 66: untaxed. 61: 6,586.80 ÷ 0.8 = 8,233.50, and with 4,800 entered 11,386.80 ÷ 0.8 = 14,233.50.
    const old = run({ born2: 1961 });
    expect(old.out[0]).toBeCloseTo(6586.8, 2);
    expect(old.penalty).toBeCloseTo(0, 6);
    close(run({ born2: 1966 }), [8233.5, 0, 0], 8233.5);
    close(run({ born2: 1966, medicare: 4800 }), [14233.5, 0, 0], 14233.5);
    // Free Roth money pays before a penalized HSA dollar.
    close(run({ born2: 1966, roth: 100000 }), [0, 0, 6586.8], 0);
    // p1's own 5,000 pays Medicare first, p2's HSA p2's 3,000 before Medicare; the last 1,586.80
    // comes from p2's HSA at 0.8 on the dollar: 1,983.50.
    close(run({ born2: 1966, hsa1: 5000, before: 3000 }), [4983.5, 5000, 0], 1983.5);
  });

  it("I8 the look-back keeps the joint return for two years after a death: MAGI 150,000 each year, death in 2030", () => {
    // Both on Medicare; a pension of 150,000 that continues in full. 2031 and 2032 look back at the
    // joint returns of 2029 and 2030 (150,000 ≤ 224,000: tier 0), 2033 at the survivor's 2031
    // return: 141,000 < 150,000 ≤ 177,000, tier 2, 12 × 249.10 = 2,989.20.
    const input = buildSimInput({
      people: [
        { birthYear: 1960, longevity: { mode: "fixed", age: 70 } },
        { birthYear: 1960, longevity: { mode: "fixed", age: 74 } },
      ],
      accounts: [cashAccount("cash", "0")],
      incomes: [incomeStream("pension", "pension", "15000000", "2020-01", { personId: "p2", dollars: "nominal", cola: { mode: "none" } })],
      spending: { healthcare: [healthcare(), healthcare({ personId: "p2" })] },
      tax: ZERO_YIELDS,
      charges: only({ irmaa: true }),
      priorMagi: [prior(2025, 150000, "married_joint"), prior(2026, 150000, "married_joint")],
    });
    const { detail } = real(input);
    const years = [0, 1, 2, 3, 4, 5, 6];
    expect(years.map((t) => yr(detail, t, YR.FILING_STATUS))).toEqual([1, 1, 1, 1, 0, 0, 0]);
    expect(years.map((t) => ci(detail, t, CI.IRMAA_TIER))).toEqual([0, 0, 0, 0, 0, 0, 2]);
    years.slice(0, 6).forEach((t) => expect(yr(detail, t, YR.OTHER_CHARGES)).toBe(0));
    expect(yr(detail, 6, YR.OTHER_CHARGES)).toBeCloseTo(2989.2, 8);
    expect(ch(detail, 6, CH.IRMAA_B_0)).toBe(0); // the person who died
  });

  it("the returns entered decide the first two years, the plan's own years after that; an unknown return is no surcharge", () => {
    // 2027 looks at 2025 (nothing entered: 0), 2028 at 2026 (150,000: 2,989.20), 2029 at the plan's 2027 (0).
    const input = buildSimInput({
      people: [{ birthYear: 1960, longevity: { mode: "fixed", age: 69 } }],
      accounts: [cashAccount("cash", "10000000")],
      spending: { healthcare: [healthcare()] },
      tax: ZERO_YIELDS,
      charges: only({ irmaa: true }),
      priorMagi: [prior(2026, 150000)],
    });
    const { detail, ps } = real(input);
    expect([0, 1, 2].map((t) => Math.round(yr(detail, t, YR.OTHER_CHARGES) * 100))).toEqual([0, 298920, 0]);
    expect([0, 1, 2].map((t) => yr(detail, t, YR.IRMAA_MAGI))).toEqual([0, 150000, 0]);
    // A second path starts from the entered returns again, not from the first path's last years.
    expect([ps.carryStart[CARRY.MAGI_1], ps.carryStart[CARRY.MAGI_2]]).toEqual([150000, 0]);
  });

  it("I10 a first year from July: six months each, and the entered MAGI is not divided by the year fraction", () => {
    // Joint 300,000 in 2025: 282,000 < 300,000 ≤ 354,000, tier 2. 2 × 6 × 249.10 = 2,989.20.
    const input = buildSimInput({
      startMonth: 7,
      people: [
        { birthYear: 1960, longevity: { mode: "fixed", age: 67 } },
        { birthYear: 1960, longevity: { mode: "fixed", age: 67 } },
      ],
      accounts: [cashAccount("cash", "10000000")],
      spending: { healthcare: [healthcare({ preMedicareFrom: "2027-07", medicareFrom: "2027-07" }), healthcare({ personId: "p2", preMedicareFrom: "2027-07", medicareFrom: "2027-07" })] },
      tax: ZERO_YIELDS,
      charges: only({ irmaa: true }),
      priorMagi: [prior(2025, 300000, "married_joint")],
    });
    const { detail } = real(input);
    expect([ci(detail, 0, CI.MONTHS_B_0), ci(detail, 0, CI.MONTHS_B_1)]).toEqual([6, 6]);
    expect(yr(detail, 0, YR.OTHER_CHARGES)).toBeCloseTo(2989.2, 8);
    expect(sp(detail, 0, SP.FUNDED)).toBe(0);
    expect(ac(detail, 0, 0, AC.WITHDRAWAL)).toBeCloseTo(2989.2, 2);
  });
});

describe("state tax and the months before the drawdown", () => {
  it("accumulation: pay covers the state tax on wages, as it covers the federal tax; nothing is withdrawn for it", () => {
    // Wages 60,000, single, 50: federal taxable 43,400; Colorado 25,000 × 3.7% + 18,400 × 4.2% = 925 + 772.80 = 1,697.80.
    const input = buildSimInput({
      people: [{ birthYear: 1977, retirementMonth: "2028-01", longevity: { mode: "fixed", age: 50 } }],
      accounts: [cashAccount("cash", "1000000")],
      incomes: [incomeStream("salary", "salary", "6000000", "2020-01", { personId: "p1", endMonth: "2028-01" })],
      spending: { startMonth: "2028-01" },
      tax: ZERO_YIELDS,
      charges: only({ stateTax: true }),
    });
    const { detail, ps } = real(input);
    expect(yr(detail, 0, YR.PHASE)).toBe(0);
    expect(ch(detail, 0, CH.STATE_TAX)).toBeCloseTo(1697.8, 8);
    expect(yr(detail, 0, YR.CHARGES_BASELINE)).toBeCloseTo(1697.8, 8);
    expect(yr(detail, 0, YR.NET)).toBeCloseTo(0, 8);
    expect(ac(detail, 0, 0, AC.WITHDRAWAL)).toBe(0);
    expect(ps.pathScalars[PATH_SCALAR.STATE_TAX_REAL]).toBeCloseTo(1697.8, 8);
  });

  it("engine-01 with charges: retired from July 2027, the months before pay their own state tax and it stays out of the year's net", () => {
    // Pay of 120,000 a year to June = 60,000: its Colorado tax is the 1,697.80 above. A withdrawal of
    // pre-tax money for the 20,000 of the second half costs 4.2% on top (federal taxable income stays
    // under 100,000; at 62 the first 20,000 of it are Colorado's retirement subtraction).
    const input = buildSimInput({
      people: [{ birthYear: 1965, retirementMonth: "2027-07", longevity: { mode: "fixed", age: 62 } }],
      accounts: [account("ira", "pre_tax", "50000000")],
      incomes: [incomeStream("salary", "salary", "12000000", "2020-01", { personId: "p1", endMonth: "2027-07" })],
      spending: { baseAnnualCents: "4000000", startMonth: "2027-07" },
      tax: ZERO_YIELDS,
      charges: only({ stateTax: true }),
    });
    const { detail } = real(input);
    const w = ac(detail, 0, 0, AC.WITHDRAWAL);
    const state = ch(detail, 0, CH.STATE_TAX);
    expect(detail.preCharges[CH.STATE_TAX]).toBeCloseTo(1697.8, 8);
    expect(yr(detail, 0, YR.CHARGES_BASELINE)).toBeCloseTo(1697.8, 8);
    expect(w).toBeGreaterThan(20000);
    expect(state).toBeCloseTo(1697.8 + 0.042 * (w - 20000), 6);
    expect(w).toBeCloseTo(20000 + (yr(detail, 0, YR.TAX) - yr(detail, 0, YR.TAX_BASELINE)) + (state - 1697.8), 2);
  });

  it("engine-01 with charges: the months on Medicare before the drawdown pay their own surcharge", () => {
    // 66, on Medicare all year, drawdown from July: 6 of the 12 months of 249.10 are the first half's.
    const input = buildSimInput({
      people: [{ birthYear: 1961, retirementMonth: "2027-07", longevity: { mode: "fixed", age: 66 } }],
      accounts: [cashAccount("cash", "10000000")],
      spending: { startMonth: "2027-07", healthcare: [healthcare()] },
      tax: ZERO_YIELDS,
      charges: only({ irmaa: true }),
      priorMagi: [prior(2025, 150000)],
    });
    const { run, detail } = real(input);
    expect(run.charges.preMonths[CM.PART_B]).toBe(6);
    expect(yr(detail, 0, YR.OTHER_CHARGES)).toBeCloseTo(2989.2, 8);
    expect(yr(detail, 0, YR.CHARGES_BASELINE)).toBeCloseTo(1494.6, 8);
    expect(ac(detail, 0, 0, AC.WITHDRAWAL)).toBeCloseTo(1494.6, 2);
  });

  it("a penalized distribution earns no Colorado subtraction: 56, 30,000 from an IRA", () => {
    // 10% penalty (under 59½), so none of it is a subtraction: taxable 30,000 − 16,600 = 13,400 × 3.7% = 495.80.
    const input = buildSimInput({
      people: [{ birthYear: 1971, longevity: { mode: "fixed", age: 56 } }],
      accounts: [account("ira", "pre_tax", "3000000")],
      spending: { baseAnnualCents: "9000000" },
      tax: ZERO_YIELDS,
      charges: only({ stateTax: true }),
    });
    const { detail } = real(input);
    expect(to(detail, 0, TO.PEN10)).toBeCloseTo(3000, 8);
    expect(ch(detail, 0, CH.STATE_TAX)).toBeCloseTo(495.8, 8);
  });
});

describe("the months of a plan (chargeYear.ts)", () => {
  it("counts Medicare from its month and marketplace cover from preMedicareFrom to it, the overlap of both people, and Part D by the flag", () => {
    const quote = { benchmarkMonthlyCents: "110000", enrolledMonthlyCents: "100000", quotedAtAge: 60 };
    const input = buildSimInput({
      people: [
        { birthYear: 1963, longevity: { mode: "fixed", age: 66 } },
        { birthYear: 1964, longevity: { mode: "fixed", age: 66 } },
      ],
      accounts: [cashAccount("cash", "0")],
      spending: {
        healthcare: [
          healthcare({ preMedicareFrom: "2027-04", medicareFrom: "2028-04", marketplace: quote }),
          healthcare({ personId: "p2", preMedicareFrom: "2027-10", medicareFrom: "2029-03", marketplace: quote, medicarePartD: false }),
        ],
      },
      charges: {},
    });
    const m = prepare(input).charges.months;
    const row = (t: number) => Array.from(m.subarray(t * CM_REC, t * CM_REC + CM.MARKET_BOTH + 1));
    // B, B, D, D, market, market, both.
    expect(row(0)).toEqual([0, 0, 0, 0, 9, 3, 3]);
    expect(row(1)).toEqual([9, 0, 9, 0, 3, 12, 3]);
    expect(row(2)).toEqual([12, 10, 12, 0, 0, 2, 0]);
  });
});

describe("the shared lists of states are the data files'", () => {
  it("STATE_TAX_MODULES and STATES_WITH_OWN_AGE_CURVE", () => {
    const data = loadChargeData();
    expect(STATES_WITH_OWN_AGE_CURVE).toEqual(data.aca.statesWithOwnCurve);
    for (const [code, info] of Object.entries(STATE_TAX_MODULES)) {
      const m = stateModule(code);
      expect(m, code).toBeDefined();
      const sets = m!.ruleSets(data);
      expect(info.ruleSets).toEqual(sets.map((r) => r.id));
      expect(info.disputed).toEqual(sets.filter((r) => r.disputed).map((r) => r.id));
      expect(info.name).toBe(m!.name);
    }
    // And no module that shared does not list.
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      expect(stateModule(code) !== undefined, code).toBe(code in STATE_TAX_MODULES);
    }
  });
});

describe("a path's charges start again with every path", () => {
  it("the same path gives the same bits a second time on the same state, whose carried income and totals the first run left behind", () => {
    const input = buildSimInput({
      people: [{ birthYear: 1962, longevity: { mode: "fixed", age: 80 } }],
      accounts: [account("ira", "pre_tax", "150000000")],
      spending: { baseAnnualCents: "9000000", healthcare: [healthcare()] },
      returnModel: fixedModel([0.05, 0.02, 0.01, 0.03]),
      charges: {},
      priorMagi: [prior(2025, 250000), prior(2026, 150000)],
    });
    const ps = createProductionState(prepare(input));
    simulatePath(ps, 0);
    const first = Array.from(ps.pathScalars);
    simulatePath(ps, 0);
    expect(Array.from(ps.pathScalars)).toEqual(first);
    expect(first[PATH_SCALAR.IRMAA_REAL]).toBeGreaterThan(0);
    expect(first[PATH_SCALAR.STATE_TAX_REAL]).toBeGreaterThan(0);
  });
});
