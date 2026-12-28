import { describe, expect, it } from "vitest";
import { TaxDataError } from "../taxData.js";
import { marketplaceYearInto } from "./aca.js";
import { ratingAge } from "./compile.js";
import { CI, CI_REC, CLIFF_NONE, CT, chargeOffset } from "./layout.js";
import { charge, law, record, table } from "./testKit.js";

// charges.md §5.4: coverage year 2027, contiguous states, a couple: FPL 15,960 + 5,680 = 21,640,
// 400% = 86,560. Benchmark and enrolled 2,000 a month for both, 12 months, 24,000.

const L = law({ charges: { stateTax: false } });
const BOTH = { MKT_BOTH: 12, BENCH_0: 1050, BENCH_1: 950, ENROLLED_0: 1050, ENROLLED_1: 950 };
const at = (magi: number, ci = {}, l = L) => charge({ law: l, ci: { ...BOTH, ...ci }, to: { MAGI_ACA: magi } });
const net = (r: { PREMIUM: number; CREDIT: number }) => r.PREMIUM - r.CREDIT;

describe("marketplace credit hand cases (charges.md §5.4)", () => {
  it.each([
    ["A2", 21640, 0.0215, 465.26, 23534.74],
    ["A3", 54100, 0.0866, 4685.06, 19314.94],
    ["A4", 70000, 0.1022, 7154, 16846],
    ["A5", 86560, 0.1022, 8846.43, 15153.57],
  ])("%s MAGI %d: rate %d, contribution %d, credit %d", (_id, magi, rate, contribution, credit) => {
    const r = at(magi);
    expect(r.APPLICABLE_RATE).toBeCloseTo(rate, 12);
    expect(r.CONTRIBUTION).toBeCloseTo(contribution, 2);
    expect(r.CREDIT).toBeCloseTo(credit, 2);
    expect(net(r)).toBeCloseTo(contribution, 2);
    expect(r.TOTAL).toBeCloseTo(contribution, 2);
    expect(r.CLIFF_ROOM).toBeCloseTo(86560 - magi, 8);
    expect(r.FPL_RATIO).toBeCloseTo(magi / 21640, 12);
  });

  it.each([["A1", 21639], ["A6", 86560.01]])("%s MAGI %d: no credit, the full 24,000", (_id, magi) => {
    const r = at(magi);
    expect([r.PREMIUM, r.CREDIT, r.CONTRIBUTION, r.APPLICABLE_RATE]).toEqual([24000, 0, 0, 0]);
    expect(r.CLIFF_ROOM).toBeCloseTo(86560 - magi, 8);
    // The room above the poverty line, below which the credit is lost: 21,640.
    expect(r.POVERTY_ROOM).toBeCloseTo(magi - 21640, 8);
  });

  it("A7 inside a band: 30,000 is 138.6322%, 3.23 + 1.07 × 5.6322 / 17 = 3.584495%, contribution 1,075.35", () => {
    const r = at(30000);
    expect(r.APPLICABLE_RATE).toBeCloseTo(0.03584495, 8);
    expect(r.CONTRIBUTION).toBeCloseTo(1075.35, 2);
  });

  it("the step at 133% is the law's: 2.15% just below, 3.23% at it", () => {
    // 1.33 × 21,640 = 28,781.20.
    expect(at(28781.19).APPLICABLE_RATE).toBeCloseTo(0.0215, 12);
    expect(at(28781.21).APPLICABLE_RATE).toBeCloseTo(0.0323, 6);
  });

  it("A8 a cheaper plan: enrolled 1,200 a month, below 2,000 − 390.42, so the credit is 14,400 and nothing is left to pay", () => {
    const r = at(54100, { ENROLLED_0: 630, ENROLLED_1: 570 });
    expect(r.CREDIT).toBeCloseTo(14400, 8);
    expect(net(r)).toBeCloseTo(0, 8);
  });

  it("A9 one reaches Medicare on 1 June: 5 months both, 7 only person 1", () => {
    // 5 × (2,000 − 390.4217) + 7 × (950 − 390.4217) = 8,047.89 + 3,917.05; premium 10,000 + 6,650.
    const r = at(54100, { MKT_BOTH: 5, MKT_ONLY_1: 7 });
    expect(r.CREDIT).toBeCloseTo(11964.94, 2);
    expect(r.PREMIUM).toBeCloseTo(16650, 8);
    expect(net(r)).toBeCloseTo(4685.06, 2);
  });

  it("A10 the age curve: 950 quoted at 60 (2.714) is 1,033.31 at 63 (2.952) and 1,050.11 at 64 (3.000)", () => {
    // Born 1963: 63 at the end of 2026, so rating age 63 in 2027 and 64 from 2028 on.
    const l = law({ years: 3, people: [{ birthYear: 1963, marketplace: { benchmarkMonthly: 950, enrolledMonthly: 800, quotedAtAge: 60 } }] });
    const tab = table(l);
    const ci = record(CI_REC, CI, {});
    marketplaceYearInto(l, tab, chargeOffset(0), ci);
    expect(ci[CI.BENCH_0]).toBeCloseTo(1033.31, 2);
    expect(ci[CI.ENROLLED_0]).toBeCloseTo((800 * 2.952) / 2.714, 8);
    expect([ci[CI.BENCH_1], ci[CI.ENROLLED_1]]).toEqual([0, 0]);
    marketplaceYearInto(l, tab, chargeOffset(1), ci);
    expect(ci[CI.BENCH_0]).toBeCloseTo(1050.11, 2);
    marketplaceYearInto(l, tab, chargeOffset(2), ci);
    expect(ci[CI.BENCH_0]).toBeCloseTo(1050.11, 2);
    expect([ratingAge(1963, 2027), ratingAge(2010, 2027), ratingAge(1950, 2027)]).toEqual([63, 21, 64]);
  });

  it("A10 prices: from the second plan year the quote grows with the price level and the real growth", () => {
    const l = law({ years: 3, realGrowthBp: 200, people: [{ birthYear: 1950, marketplace: { benchmarkMonthly: 1000, enrolledMonthly: 1000, quotedAtAge: 64 } }] });
    const tab = table(l, 0.03);
    // 1; 1.03 × 1.02 = 1.0506; 1.0506² = 1.10376036.
    expect([0, 1, 2].map((t) => tab[chargeOffset(t) + CT.PREMIUM_FACTOR]!)).toEqual([1, expect.closeTo(1.0506, 12), expect.closeTo(1.10376036, 12)]);
  });

  it("A11 a first year from July: period MAGI 27,050 is 54,100 a year; net 2,342.53, credit 9,657.47", () => {
    const r = at(27050, { MKT_BOTH: 6, FRACTION: 0.5 });
    expect(net(r)).toBeCloseTo(2342.53, 2);
    expect(r.CREDIT).toBeCloseTo(9657.47, 2);
    expect(r.CONTRIBUTION).toBeCloseTo(4685.06, 2); // annual
    expect(r.CLIFF_ROOM).toBeCloseTo(32460, 8); // annual
  });
});

describe("rule sets, years and switches (charges.md §5.3, §8)", () => {
  it("enhanced_restored: no limit, 8.5% above 400%, 0 to 150%, and still nothing below the guideline", () => {
    const l = law({ charges: { stateTax: false, aca: "enhanced_restored" } });
    const high = at(100000, {}, l);
    expect(high.CONTRIBUTION).toBeCloseTo(8500, 8);
    expect(high.CLIFF_ROOM).toBe(CLIFF_NONE);
    expect(at(32460, {}, l).CONTRIBUTION).toBeCloseTo(0, 8); // 150%
    expect(at(54100, {}, l).APPLICABLE_RATE).toBeCloseTo(0.04, 12); // 250%
    // 351%: 6 + 2.5 × 51 / 100 = 7.275%; Form 8962's Table 2 prints 0.0728.
    expect(at(3.51 * 21640, {}, l).APPLICABLE_RATE).toBeCloseTo(0.07275, 10);
    expect(at(21639, {}, l).CREDIT).toBe(0);
  });

  it("no covered month, or the credit switched off: nothing is charged and no cliff is reported", () => {
    const none = at(50000, { MKT_BOTH: 0 });
    expect([none.TOTAL, none.PREMIUM, none.CREDIT, none.CLIFF_ROOM, none.POVERTY_ROOM]).toEqual([0, 0, 0, CLIFF_NONE, CLIFF_NONE]);
    const off = at(50000, {}, law({ charges: { stateTax: false, aca: "off" } }));
    expect([off.TOTAL, off.PREMIUM, off.CREDIT, off.CLIFF_ROOM, off.POVERTY_ROOM]).toEqual([0, 0, 0, CLIFF_NONE, CLIFF_NONE]);
  });

  it("2026 uses the 2025 guidelines and the 2026 percentages; 2028 indexes the guidelines to the next 10", () => {
    const l = law({ startYear: 2026, years: 3, charges: { stateTax: false } });
    const tab = table(l, 0.03);
    const y = (t: number, magi: number) => charge({ law: l, table: tab, t, ci: BOTH, to: { MAGI_ACA: magi } });
    // 300% of 21,150 = 63,450: 9.96%.
    expect(y(0, 63450).CONTRIBUTION).toBeCloseTo(6319.62, 8);
    // 15,960 × 1.03 = 16,438.8 → 16,440; 5,680 × 1.03 = 5,850.4 → 5,850.
    expect([tab[chargeOffset(2) + CT.FPL_ONE], tab[chargeOffset(2) + CT.FPL_EACH]]).toEqual([16440, 5850]);
    expect(y(2, 80000).CLIFF_ROOM).toBeCloseTo(4 * 22290 - 80000, 8);
    expect(y(2, 80000).APPLICABLE_RATE).toBeCloseTo(0.1022, 12);
  });

  it("Alaska and Hawaii: their own guidelines in 2027; a 2026 plan with a quote is refused, one without is not", () => {
    const people = [{ birthYear: 1965, marketplace: { benchmarkMonthly: 1000, enrolledMonthly: 1000, quotedAtAge: 61 } }];
    expect(table(law({ state: "AK" })).slice(CT.FPL_ONE, CT.FPL_EACH + 1)).toEqual(Float64Array.of(19950, 7100));
    expect(table(law({ state: "HI" })).slice(CT.FPL_ONE, CT.FPL_EACH + 1)).toEqual(Float64Array.of(18360, 6530));
    expect(() => law({ state: "AK", startYear: 2026, people })).toThrow(TaxDataError);
    expect(() => law({ state: "AK", startYear: 2026 })).not.toThrow();
    expect(() => law({ state: "AK", startYear: 2026, people, charges: { aca: "off" } })).not.toThrow();
  });

  it("a guideline that falling prices rounded to 0 gives no NaN: the full premium, no credit above it", () => {
    // 15,960 × 0.5^12 = 3.9 rounds to 0 (nearest 10). Plan 2027 to 2039 at −50% a year.
    const l = law({ years: 13 });
    const tab = table(l, -0.5);
    expect(tab[chargeOffset(12) + CT.FPL_ONE]).toBe(0);
    const r = charge({ law: l, table: tab, t: 12, ci: BOTH, to: { MAGI_ACA: 5 } });
    expect(Object.values(r).every(Number.isFinite)).toBe(true);
    expect([r.PREMIUM, r.CREDIT]).toEqual([24000, 0]);
    expect(Object.values(charge({ law: l, table: tab, t: 12, ci: {}, to: { MAGI_ACA: 0 } })).every(Number.isFinite)).toBe(true);
  });
});
