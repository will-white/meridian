import { rankIndex } from "./percentile.js";

/**
 * Two plans on the same simulated futures, compared path by path (Phase 5 optimizers.md §2.2, P2).
 * The studies and the scenario comparison both use these rules; the unit of the amounts (dollars or
 * cents) is the caller's, and so is the rounding of what comes back.
 *
 * - Success: McNemar's test with the continuity correction on the futures only one plan funds.
 * - Money: the mean of the differences against its own standard error. Without sampling (every start
 *   year was run, or one fixed path) there is no error to compute, and any difference is a real one.
 *
 * Every sum runs in path order, so the results do not depend on how the paths were split.
 */

/** z for a two-sided 95% test (the engine's `WILSON_Z`; an engine test asserts that they are equal). */
export const Z95 = 1.959963984540054;
/** `invNorm(0.995)`: the stricter z between the candidates of a search, where many pairs are looked at (asserted likewise). */
export const TIE_Z = 2.5758293035489;
/**
 * `invNorm(0.9975)`: a reserve choice of a study is judged by this one, after the first choice failed
 * its check (asserted likewise). One chance in 400 each to pass without a gain, beside the first's one in 40.
 */
export const RESERVE_Z = 2.8070337683438114;

function checkPair(a: ArrayLike<unknown>, b: ArrayLike<unknown>): number {
  if (a.length !== b.length || a.length === 0) throw new RangeError(`not a pair of runs: ${a.length} and ${b.length} paths`);
  return a.length;
}

export interface PairedCounts {
  /** A fails and B succeeds. */
  readonly won: number;
  /** A succeeds and B fails. */
  readonly lost: number;
}

/** B against A, by each path's success (anything but 0). */
export function pairedCounts(a: ArrayLike<number>, b: ArrayLike<number>): PairedCounts {
  const n = checkPair(a, b);
  let won = 0;
  let lost = 0;
  for (let k = 0; k < n; k++) {
    if (a[k] === 0) won += b[k] === 0 ? 0 : 1;
    else if (b[k] === 0) lost++;
  }
  return { won, lost };
}

/** McNemar with continuity correction: `max(|won − lost| − 1, 0)² > z²(won + lost)`. */
export function successDistinct({ won, lost }: PairedCounts, z = Z95): boolean {
  const excess = Math.max(Math.abs(won - lost) - 1, 0);
  return excess * excess > z * z * (won + lost);
}

export interface PairedAmounts {
  /** The mean of B − A. */
  readonly mean: number;
  /** Its standard error; absent without sampling and for a single path. */
  readonly se?: number;
  /** The nearest-rank median of B − A. */
  readonly median: number;
  /** The share of paths in which B is above A, truncated. */
  readonly higherBp: number;
}

/** B against A, by each path's amount. */
export function pairedAmounts(a: ArrayLike<number>, b: ArrayLike<number>, o: { sampled: boolean }): PairedAmounts {
  const n = checkPair(a, b);
  const d = new Float64Array(n);
  let sum = 0;
  let higher = 0;
  for (let k = 0; k < n; k++) {
    d[k] = b[k]! - a[k]!;
    sum += d[k]!;
    if (d[k]! > 0) higher++;
  }
  const mean = sum / n;
  let squares = 0;
  for (let k = 0; k < n; k++) squares += (d[k]! - mean) * (d[k]! - mean);
  d.sort();
  const out = { mean, median: d[rankIndex(50, n)]!, higherBp: Math.floor((higher * 10_000) / n) };
  return o.sampled && n > 1 ? { ...out, se: Math.sqrt(squares / (n * (n - 1))) } : out;
}

/** `|mean| > z × se`; without a standard error, any difference. */
export function amountDistinct({ mean, se = 0 }: Pick<PairedAmounts, "mean" | "se">, z: number): boolean {
  return Math.abs(mean) > z * se;
}
