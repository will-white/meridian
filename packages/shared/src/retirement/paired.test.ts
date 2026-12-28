import { describe, expect, it } from "vitest";
import { amountDistinct, pairedAmounts, pairedCounts, successDistinct, TIE_Z, Z95 } from "./paired.js";

describe("paired comparison (optimizers.md §2.2)", () => {
  it("counts the futures that only one of the two plans funds", () => {
    expect(pairedCounts([0, 0, 1, 1, 1], [1, 0, 1, 0, 1])).toEqual({ won: 1, lost: 1 });
    expect(() => pairedCounts([1], [1, 1])).toThrow(RangeError);
    expect(() => pairedCounts([], [])).toThrow(RangeError);
  });

  it("O3 McNemar: 40/19 → 20²/59 = 6.78 distinct; 29/21 → 0.98 and 5/0 → 16/5 = 3.2 not; 6/0 → 25/6 = 4.17 distinct; 0/0 not", () => {
    for (const [won, lost, distinct] of [[40, 19, true], [29, 21, false], [5, 0, false], [6, 0, true], [0, 0, false]] as const) {
      expect(successDistinct({ won, lost }), `${won}/${lost}`).toBe(distinct);
      expect(successDistinct({ won: lost, lost: won }), `${lost}/${won}`).toBe(distinct);
    }
  });

  it("O4 money: differences 100, 200, 300, 400 → mean 250, se √((300,000 − 250,000) / 12) = 64.55, nearest-rank median 200; distinct at both z", () => {
    const r = pairedAmounts([1000, 0, 50, 7], [1100, 200, 350, 407], { sampled: true });
    expect(r).toMatchObject({ mean: 250, median: 200, higherBp: 10_000 });
    expect(r.se).toBeCloseTo(64.5497, 4);
    expect(TIE_Z * r.se!).toBeCloseTo(166.27, 2);
    expect([amountDistinct(r, Z95), amountDistinct(r, TIE_Z)]).toEqual([true, true]);
    // 250 against 4 × 64.55 = 258.2.
    expect(amountDistinct(r, 4)).toBe(false);
  });

  it("ties are not ahead, the share truncates, and the inputs are left alone", () => {
    const a = Float64Array.of(5, 5, 9);
    const b = Float64Array.of(6, 5, 1);
    expect(pairedAmounts(a, b, { sampled: true })).toMatchObject({ median: 0, higherBp: 3333 });
    expect([[...a], [...b]]).toEqual([[5, 5, 9], [6, 5, 1]]);
  });

  it("without sampling, or with one path, there is no error and any difference counts", () => {
    const r = pairedAmounts([10, 20], [11, 20], { sampled: false });
    expect(r).toEqual({ mean: 0.5, median: 0, higherBp: 5000 });
    expect(amountDistinct(r, Z95)).toBe(true);
    expect(amountDistinct(pairedAmounts([1], [1], { sampled: true }), Z95)).toBe(false);
  });
});
