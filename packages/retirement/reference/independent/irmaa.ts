// Medicare's income-related monthly adjustment amounts for the independent calculator: my own
// transcription of the figures of r5.md §2.5, not a copy of packages/retirement/data, and written
// without reading packages/retirement/src/tax/charges/.
//
// Source: CMS fact sheet "2027 Medicare Parts A & B Premiums and Deductibles" of 17 November 2026
// (www.cms.gov/newsroom/fact-sheets/2027-medicare-parts-b-premiums-deductibles, retrieved
// 2026-12-24, SHA-256 c9892eaf131380537c15083ed33e25cdf56d0398a8c9065edbe69a9a8720855f).
// What happens after 2027 is the model's projection (r5.md §2.5), not a sourced figure.

import type { Filing } from "./law.js";

export const IRMAA_LAST_YEAR = 2027;

/** Upper bounds of tiers 0 to 4. A tier 5 starts AT the last bound; the others start above theirs. */
const BOUNDS_2027: Readonly<Record<Filing, readonly number[]>> = {
  single: [112_000, 141_000, 177_000, 212_000, 500_000],
  joint: [224_000, 282_000, 354_000, 424_000, 750_000],
};
/** Dollars a month of tiers 1 to 5, on top of the standard premium. */
const PART_B_2027: readonly number[] = [83.7, 209.4, 335.0, 460.6, 502.4];
const PART_D_2027: readonly number[] = [15.4, 39.7, 64.0, 88.3, 96.4];

const nearest = (v: number, step: number): number => Math.floor(v / step + 0.5) * step;

/**
 * The five bounds of a year. After 2027 the single ones are the published value times F, to the
 * nearest 1,000; the joint ones are twice those, 1.5 times for tier 5 (r5.md §2.5, corrected in C2).
 */
export function irmaaBounds(year: number, filing: Filing, factor: number): number[] {
  if (year < IRMAA_LAST_YEAR) throw new RangeError(`no IRMAA table transcribed for ${year}`);
  if (year === IRMAA_LAST_YEAR) return [...BOUNDS_2027[filing]];
  const single = BOUNDS_2027.single.map((v) => nearest(v * factor, 1_000));
  return filing === "single" ? single : single.map((v, k) => v * (k === 4 ? 1.5 : 2));
}

/** 0 for no surcharge, 1 to 5 otherwise. "Less than or equal to" the first four bounds, "less than" the fifth. */
export function irmaaTier(bounds: readonly number[], magi: number): number {
  let tier = 0;
  for (let k = 0; k < 4; k++) if (magi > (bounds[k] as number)) tier = k + 1;
  if (magi >= (bounds[4] as number)) tier = 5;
  return tier;
}

/** The monthly surcharge of Part B and Part D: the 2027 amount times `growth`, to the nearest 0.10. */
export function irmaaMonthly(tier: number, growth: number): { readonly partB: number; readonly partD: number } {
  if (tier === 0) return { partB: 0, partD: 0 };
  const dime = (v: number): number => Math.floor(v * growth * 10 + 0.5) / 10;
  return { partB: dime(PART_B_2027[tier - 1] as number), partD: dime(PART_D_2027[tier - 1] as number) };
}
