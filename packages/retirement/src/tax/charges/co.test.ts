import { describe, expect, it } from "vitest";
import { compileTaxLaw, fillPathTables } from "../compile.js";
import { federalTaxInto } from "../federalTax.js";
import { PROG_REC, TAX_IN, TAX_OUT, TAX_REC, TI, TO, taxOffset } from "../layout.js";
import { loadTaxData, TaxDataError } from "../taxData.js";
import { charge, law, record } from "./testKit.js";

// charges.md §6.3: Colorado's 2027 schedule 3.7% to 25,000, 4.2% to 100,000, 4.4% to 500,000,
// 7.4% to 750,000, 7.9% to 1,000,000, 8.4% above.

const L = law();

/** S1: ages 67 and 62; benefits 30,000 and 20,000, 42,500 taxable; pre-tax distributions 60,000 and 30,000. */
const S1 = (f = 1) => ({
  ci: { AGE_0: 67, AGE_1: 62, FRACTION: f },
  to: { AGI: 132500 * f, TAXABLE_INCOME: 91600 * f, TAXABLE_SS: 42500 * f, STD_DEDUCTION: 34900 * f },
  pp: [{ SS_GROSS: 30000 * f, TRAD_DIST: 60000 * f }, { SS_GROSS: 20000 * f, TRAD_DIST: 30000 * f }],
});
const single = { STATUS: 0, ALIVE_1: 0, HOUSEHOLD: 1 };

/** The federal result of 2027 for the inputs, so that a case starts from its return and not from typed intermediates. */
function federal2027(status: 0 | 1, x: Parameters<typeof record<typeof TI>>[2]): Float64Array {
  const l = compileTaxLaw(loadTaxData(), { startYear: 2027, years: 1, ruleSetId: "current_law" });
  const tax = new Float64Array(2 * TAX_REC);
  fillPathTables(l, new Float64Array(1), { chainedCpiWedge: 0, realWageGrowth: 0 }, tax, new Float64Array(PROG_REC));
  const out = new Float64Array(TAX_OUT);
  federalTaxInto(tax, taxOffset(0, status), record(TAX_IN, TI, { YEAR_FRACTION: 1, ...x }), out);
  return out;
}

describe("Colorado hand cases (charges.md §6.3)", () => {
  it("S1 taxable 46,100, tax 1,811.20; 2,028.40 under flat_4_40", () => {
    const r = charge({ law: L, ...S1() });
    expect(r.STATE_SUB_SS).toBeCloseTo(42500, 8);
    expect(r.STATE_SUB_RETIREMENT).toBeCloseTo(3000, 8);
    expect(r.STATE_TAXABLE).toBeCloseTo(46100, 8);
    expect(r.STATE_TAX).toBeCloseTo(1811.2, 8); // 925 + 21,100 × 4.2%
    expect(r.TOTAL).toBeCloseTo(1811.2, 8);
    expect(charge({ law: law({ charges: { stateRuleSet: "flat_4_40" } }), ...S1() }).STATE_TAX).toBeCloseTo(2028.4, 8);
  });

  it("S1 the federal amounts it starts from are the engine's: AGI 132,500, deductions 34,900 and 6,000, taxable 91,600", () => {
    const to = federal2027(1, { TRAD_DIST: 90000, SS_GROSS: 50000, N_AGED: 1 });
    expect([to[TO.AGI], to[TO.TAXABLE_SS], to[TO.STD_DEDUCTION], to[TO.SENIOR_DEDUCTION], to[TO.TAXABLE_INCOME]]).toEqual([132500, 42500, 34900, 6000, 91600]);
  });

  it("S2 the 75,000 step at 62: 1,256.80 at the limit, 1,487.84 a dollar above", () => {
    const at = (agi: number, taxable: number) =>
      charge({ law: L, ci: { ...single, AGE_0: 62 }, to: { AGI: agi, TAXABLE_INCOME: taxable, TAXABLE_SS: 25500, STD_DEDUCTION: 16600 }, pp: [{ SS_GROSS: 30000 }] }).STATE_TAX;
    expect(at(75000, 58400)).toBeCloseTo(1256.8, 2); // 925 + 7,900 × 4.2%
    expect(at(75001, 58401)).toBeCloseTo(1487.84, 2); // 925 + 13,401 × 4.2%
  });

  it("the joint limit is 95,000", () => {
    const at = (agi: number) =>
      charge({ law: L, ci: { AGE_0: 62, AGE_1: 62 }, to: { AGI: agi, TAXABLE_INCOME: 80000, TAXABLE_SS: 30000 }, pp: [{ SS_GROSS: 40000 }] }).STATE_SUB_SS;
    expect([at(95000), at(95001)]).toEqual([30000, 20000]);
  });

  it("S3 the 300,000 addback: 33,200 − 2,000 = 31,200 a dollar above the limit, nothing at it; 1,372.80 at 4.4%", () => {
    const at = (agi: number) => charge({ law: L, ci: { AGE_0: 60, AGE_1: 60 }, to: { AGI: agi, TAXABLE_INCOME: 266800, STD_DEDUCTION: 33200 } });
    expect(at(300000).STATE_ADDITIONS).toBe(0);
    expect(at(300001).STATE_ADDITIONS).toBe(31200);
    expect(at(300001).STATE_TAX - at(300000).STATE_TAX).toBeCloseTo(1372.8, 8);
  });

  it("S4 a penalized withdrawal of 40,000 at 57: nothing subtracted, 865.80; at 60 without a penalty 125.80", () => {
    const at = (age: number, penalty: number) =>
      charge({ law: L, ci: { ...single, AGE_0: age }, to: { AGI: 40000, TAXABLE_INCOME: 23400, STD_DEDUCTION: 16600 }, pp: [{ TRAD_DIST: 40000, TRAD_PENALTY: penalty }] }).STATE_TAX;
    expect(at(57, 40000)).toBeCloseTo(865.8, 8); // 23,400 × 3.7%
    expect(at(60, 0)).toBeCloseTo(125.8, 8); // 3,400 × 3.7%
  });

  it("S5 a TABOR cut of 15 bp on S1: 25,000 × 3.55% + 21,100 × 4.05% = 1,742.05", () => {
    expect(charge({ law: law({ charges: { taborRateCutBp: 15 } }), ...S1() }).STATE_TAX).toBeCloseTo(1742.05, 8);
  });

  it("S6 half a year of S1: 905.60, every line halved", () => {
    const r = charge({ law: L, ...S1(0.5) });
    expect(r.STATE_TAX).toBeCloseTo(905.6, 8);
    expect(r.STATE_TAXABLE).toBeCloseTo(23050, 8);
  });

  it("S7 2026: 46,100 × 4.4% = 2,028.40 in both rule sets", () => {
    for (const stateRuleSet of ["current_law", "flat_4_40"]) {
      expect(charge({ law: law({ startYear: 2026, charges: { stateRuleSet } }), ...S1() }).STATE_TAX).toBeCloseTo(2028.4, 8);
    }
  });

  it("§6.2 the tax at each bracket end: 925; 4,075; 21,675; 40,175; 59,925 (DR 1098's base amounts), then 8.4%", () => {
    const tax = (taxable: number) => charge({ law: L, ci: { AGE_0: 40, AGE_1: 40 }, to: { TAXABLE_INCOME: taxable } }).STATE_TAX;
    const ends = [[25000, 925], [100000, 4075], [500000, 21675], [750000, 40175], [1000000, 59925], [1100000, 68325]] as const;
    for (const [x, t] of ends) expect(tax(x)).toBeCloseTo(t, 6);
  });
});

describe("Colorado's other rules (charges.md §6.1)", () => {
  const sub = (c: Omit<Parameters<typeof charge>[0], "law" | "to">) => charge({ law: L, to: { AGI: 200000, TAXABLE_INCOME: 150000 }, ...c }).STATE_SUB_RETIREMENT;

  it("the caps by age: 0 under 55, 20,000 from 55, 24,000 from 65; an unused cap does not pass to the spouse", () => {
    const at = (age: number) => sub({ ci: { AGE_0: age, AGE_1: 70 }, pp: [{ TRAD_DIST: 50000 }] });
    expect([at(54), at(55), at(64), at(65)]).toEqual([0, 20000, 20000, 24000]);
  });

  it("a conversion counts, a household pension is split between the living, and the dead have no cap", () => {
    expect(sub({ ci: { AGE_0: 60, AGE_1: 60 }, pp: [{ ROTH_CONV: 8000 }] })).toBe(8000);
    expect(sub({ ci: { AGE_0: 60, AGE_1: 60 }, pp: [{}, {}, { PENSION: 50000 }] })).toBe(40000);
    expect(sub({ ci: { ...single, AGE_0: 60, AGE_1: 60 }, pp: [{}, {}, { PENSION: 50000 }] })).toBe(20000);
  });

  it("exempt interest is added in full, and a negative taxable income is 0", () => {
    const r = charge({ law: L, ci: { AGE_0: 40, AGE_1: 40 }, to: { TAXABLE_INCOME: 10000 }, ti: { TAX_EXEMPT_INTEREST: 5000 } });
    expect(r.STATE_TAX).toBeCloseTo(555, 8);
    expect(charge({ law: L, ci: { AGE_0: 60, AGE_1: 60 }, to: { TAXABLE_INCOME: 1000 }, pp: [{ TRAD_DIST: 15000 }] }).STATE_TAXABLE).toBe(0);
  });

  it("a cut larger than a rate leaves 0; the last schedule holds after 2027", () => {
    expect(charge({ law: law({ charges: { taborRateCutBp: 440, stateRuleSet: "flat_4_40" } }), ...S1() }).STATE_TAX).toBe(0);
    const l = law({ years: 20 });
    expect(charge({ law: l, t: 19, ...S1() }).STATE_TAX).toBeCloseTo(1811.2, 8);
  });

  it("another state, or the tax switched off: kind 0 and nothing charged; an unknown rule set is refused", () => {
    for (const l of [law({ state: "TX" }), law({ charges: { stateTax: false } })]) {
      expect(l.stateKind).toBe(0);
      const r = charge({ law: l, ...S1() });
      expect([r.STATE_TAX, r.STATE_BASE, r.STATE_TAXABLE, r.TOTAL]).toEqual([0, 0, 0, 0]);
    }
    expect(() => law({ charges: { stateRuleSet: "nonsense" } })).toThrow(TaxDataError);
    expect(() => law({ charges: { stateRuleSet: "toString" } })).toThrow(TaxDataError);
  });
});

describe("the three together on real federal results (charges.md §7.4, the parts of K5 and K6)", () => {
  // Single, 62, Colorado, 2027, one pre-tax account, benchmark and enrolled 1,100 a month.
  const parts = (x: number) => {
    const to = federal2027(0, { TRAD_DIST: x });
    const r = charge({
      law: L,
      ci: { ...single, AGE_0: 62, MKT_ONLY_0: 12, BENCH_0: 1100, ENROLLED_0: 1100 },
      to: { AGI: to[TO.AGI]!, TAXABLE_INCOME: to[TO.TAXABLE_INCOME]!, STD_DEDUCTION: to[TO.STD_DEDUCTION]!, MAGI_ACA: to[TO.MAGI_ACA]! },
      pp: [{ TRAD_DIST: x }],
    });
    return { federal: to[TO.TOTAL]!, state: r.STATE_TAX, premium: r.PREMIUM - r.CREDIT, credit: r.CREDIT, net: x - to[TO.TOTAL]! - r.TOTAL };
  };
  it.each([
    [64500, 5492, 1046.8, 13200, 50000 - 5238.8],
    [63840, 5412.8, 1019.08, 6524.45, 50000 + 883.67],
    [62639.03, 5268.68, 968.64, 6401.71, 50000],
    [84589.84, 9499.26, 1890.57, 13200, 60000],
  ])("K5, K6 withdrawing %d: federal %d, Colorado %d, premium %d, %d left", (x, federal, state, premium, left) => {
    const r = parts(x);
    expect(r.federal).toBeCloseTo(federal, 2);
    expect(r.state).toBeCloseTo(state, 2);
    expect(r.premium).toBeCloseTo(premium, 2);
    expect(Math.abs(r.net - left)).toBeLessThan(0.011);
  });
});
