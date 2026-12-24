import { describe, expect, it } from "vitest";
import { irmaaYearFrom } from "./irmaa.js";
import { CI, CI_REC, CT, chargeOffset } from "./layout.js";
import { carry, law, record, table } from "./testKit.js";

// charges.md §4.3. The 2027 amounts are the CMS fact sheet's (data/tax/irmaa.json).

const T2027 = table(law());

function surcharge(magi: number, status: 0 | 1, months: { b: [number, number]; d?: [number, number] }, tab = T2027, t = 0) {
  const d = months.d ?? months.b;
  const ci = record(CI_REC, CI, { MONTHS_B_0: months.b[0], MONTHS_B_1: months.b[1], MONTHS_D_0: d[0], MONTHS_D_1: d[1] });
  irmaaYearFrom(tab, chargeOffset(t), carry(magi, status), ci);
  return { tier: ci[CI.IRMAA_TIER], total: ci[CI.IRMAA_B_0]! + ci[CI.IRMAA_B_1]! + ci[CI.IRMAA_D_0]! + ci[CI.IRMAA_D_1]!, ci };
}

describe("IRMAA hand cases (charges.md §4.3)", () => {
  it.each([
    // 24 person-months: 83.70 + 15.40 = 99.10; 209.40 + 39.70 = 249.10; 460.60 + 88.30 = 548.90; 502.40 + 96.40 = 598.80.
    ["I1", 224000, 0, 0],
    ["I2", 224000.01, 1, 2378.4],
    ["I3", 300000, 2, 5978.4],
    ["I4", 749999.99, 4, 13173.6],
    ["I5", 750000, 5, 14371.2],
  ])("%s joint MAGI %d: tier %i, %d", (_id, magi, tier, total) => {
    const r = surcharge(magi, 1, { b: [12, 12] });
    expect(r.tier).toBe(tier);
    expect(r.total).toBeCloseTo(total, 8);
  });

  it("I6 one turns 65 in September: 12 + 4 months × 249.10 = 3,985.60, by person and part", () => {
    const r = surcharge(300000, 1, { b: [12, 4] });
    expect(r.total).toBeCloseTo(3985.6, 8);
    expect(r.ci[CI.IRMAA_B_1]).toBeCloseTo(837.6, 8); // 4 × 209.40
    expect(r.ci[CI.IRMAA_D_1]).toBeCloseTo(158.8, 8); // 4 × 39.70
  });

  it("I7 no Part D: 24 × 209.40 = 5,025.60", () => {
    expect(surcharge(300000, 1, { b: [12, 12], d: [0, 0] }).total).toBeCloseTo(5025.6, 8);
  });

  it("I8 survivor, 150,000 every year, death in 2030: 0 in 2031 and 2032 (joint returns of 2029 and 2030), 2,989.20 in 2033", () => {
    expect(surcharge(150000, 1, { b: [12, 0] })).toMatchObject({ tier: 0, total: 0 });
    const r = surcharge(150000, 0, { b: [12, 0] }); // 141,000 < 150,000 ≤ 177,000: 12 × 249.10
    expect(r.tier).toBe(2);
    expect(r.total).toBeCloseTo(2989.2, 8);
  });

  it("I10 a plan from July 2027: 6 + 6 months × 249.10 = 2,989.20, the look-back MAGI not annualized again", () => {
    expect(surcharge(300000, 1, { b: [6, 6] }).total).toBeCloseTo(2989.2, 8);
  });

  it("every bound of both tables: at thresholds 1 to 4 the lower tier, one cent above the higher; the top tier starts at its threshold", () => {
    for (const [status, base] of [[0, CT.THR_SINGLE], [1, CT.THR_JOINT]] as const) {
      for (let k = 0; k < 4; k++) {
        expect(surcharge(T2027[base + k]!, status, { b: [1, 0] }).tier).toBe(k);
        expect(surcharge(T2027[base + k]! + 0.01, status, { b: [1, 0] }).tier).toBe(k + 1);
      }
      expect(surcharge(T2027[base + 4]! - 0.01, status, { b: [1, 0] }).tier).toBe(4);
      expect(surcharge(T2027[base + 4]!, status, { b: [1, 0] }).tier).toBe(5);
    }
  });
});

describe("the indexed table (charges.md §4.2)", () => {
  const slots = (tab: Float64Array, t: number, from: number) => Array.from(tab.subarray(chargeOffset(t) + from, chargeOffset(t) + from + 5));

  it("I9 2028 at 3% inflation and 2% real growth", () => {
    const tab = table(law({ years: 2, realGrowthBp: 200 }), 0.03);
    // 112,000 × 1.03 = 115,360; 141,000 → 145,230; 177,000 → 182,310; 212,000 → 218,360; 500,000 → 515,000.
    expect(slots(tab, 1, CT.THR_SINGLE)).toEqual([115000, 145000, 182000, 218000, 515000]);
    expect(slots(tab, 1, CT.THR_JOINT)).toEqual([230000, 290000, 364000, 436000, 772500]);
    // × 1.0506: 87.9352, 219.9956, 351.951, 483.9064, 527.8214; 16.1792, 41.7088, 67.2384, 92.7680, 101.2778.
    expect(slots(tab, 1, CT.IRMAA_B)).toEqual([87.9, 220, 352, 483.9, 527.8]);
    expect(slots(tab, 1, CT.IRMAA_D)).toEqual([16.2, 41.7, 67.2, 92.8, 101.3]);
    // 2027 is published: exact, whatever the prices.
    expect(slots(tab, 0, CT.IRMAA_B)).toEqual([83.7, 209.4, 335, 460.6, 502.4]);
    expect(slots(tab, 0, CT.THR_JOINT)).toEqual([224000, 282000, 354000, 424000, 750000]);
  });

  it("a plan from 2026 uses the 2026 table first, and one from 2029 is indexed over two years", () => {
    const early = table(law({ startYear: 2026, years: 2 }), 0.03);
    expect(slots(early, 0, CT.IRMAA_D)).toEqual([14.5, 37.5, 60.4, 83.3, 91]);
    expect(slots(early, 0, CT.THR_SINGLE)).toEqual([109000, 137000, 171000, 205000, 500000]);
    const late = table(law({ startYear: 2029, realGrowthBp: 200 }), 0.03);
    // 112,000 × 1.0609 = 118,820.8 → 119,000; 83.70 × 1.0506² = 83.70 × 1.10376036 = 92.3847 → 92.40.
    expect(late[CT.THR_SINGLE]).toBe(119000);
    expect(late[CT.IRMAA_B]).toBe(92.4);
  });

  it("switched off: no surcharge at any income, the thresholds still filled", () => {
    const tab = table(law({ charges: { irmaa: false } }));
    expect(surcharge(900000, 1, { b: [12, 12] }, tab).total).toBe(0);
    expect(tab[CT.THR_JOINT]).toBe(224000);
  });
});
