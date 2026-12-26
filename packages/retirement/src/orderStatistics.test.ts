import { describe, expect, it } from "vitest";
import { createRankScratch, selectRanks } from "./orderStatistics.js";

/** A small generator of its own (mulberry32), so the cases are the same on every run. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The ranks of p10, p25, p50, p75 and p90 (nearest rank), the first and the last. */
const ranksOf = (n: number) => [0, ...[1000, 2500, 5000, 7500, 9000].map((p) => Math.max(0, Math.ceil((p * n) / 10_000) - 1)), n - 1];

function select(values: readonly number[], ranks: readonly number[]): number[] {
  const out = new Float64Array(ranks.length);
  selectRanks(Float64Array.from(values), 0, values.length, ranks, out, createRankScratch(values.length));
  return Array.from(out);
}

describe("selectRanks", () => {
  it("by hand: ranks 0, 2 and 4 of 5, 1, 4, 2, 3 are 1, 3 and 5", () => {
    expect(select([5, 1, 4, 2, 3], [0, 2, 4])).toEqual([1, 3, 5]);
  });

  const shapes: Record<string, (r: () => number, i: number) => number> = {
    uniform: (r) => r(),
    "wealth-like, spread over many powers of ten": (r) => Math.exp(8 * (r() + r() + r() - 1.5)) * 1e5,
    "a third of the paths at exactly 0": (r) => (r() < 1 / 3 ? 0 : r() * 1e6),
    "one far outlier": (r, i) => (i === 7 ? 1e300 : r()),
    "one value throughout": () => 42.5,
    "few distinct values, repeated ranks": (r) => Math.floor(r() * 3),
    negative: (r) => r() * 200 - 150,
    ascending: (_r, i) => i,
    descending: (_r, i) => -i,
    "neighbouring doubles": (r) => 1 + Math.floor(r() * 4) * Number.EPSILON,
    "an infinity among them": (r, i) => (i === 3 ? Number.POSITIVE_INFINITY : r()),
    "a spread beyond the largest double": (r, i) => (i % 2 === 0 ? 1.7e308 : -1.7e308) * r(),
    "subnormal spread": (r) => Math.floor(r() * 100) * Number.MIN_VALUE,
  };
  for (const [name, shape] of Object.entries(shapes)) {
    it(`equals the sorted array at every rank asked for: ${name}`, () => {
      for (const n of [1, 2, 48, 49, 100, 1000, 10_000]) {
        const r = random(n);
        const values = Array.from({ length: n }, (_, i) => shape(r, i));
        const sorted = Float64Array.from(values).sort();
        const ranks = ranksOf(n);
        // + 0: the sign of a zero is not kept (the module's comment).
        expect(select(values, ranks).map((v) => v + 0)).toEqual(ranks.map((k) => sorted[k]! + 0));
      }
    });
  }

  it("leaves what lies outside the range alone", () => {
    const values = Float64Array.from({ length: 300 }, (_, i) => 300 - i);
    const out = new Float64Array(1);
    selectRanks(values, 100, 200, [0], out, createRankScratch(300));
    expect(out[0]).toBe(101);
    expect(Array.from(values.subarray(0, 100))).toEqual(Array.from({ length: 100 }, (_, i) => 300 - i));
    expect(Array.from(values.subarray(200))).toEqual(Array.from({ length: 100 }, (_, i) => 100 - i));
  });
});
