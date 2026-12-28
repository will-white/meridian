/**
 * Exact order statistics without a full sort (engine-and-returns §3.12: a reported percentile is one
 * path's own value). A run's fan needs five ranks of each of 3 × Y columns of N values; sorting each
 * column took most of the aggregation's time.
 *
 * `selectRanks` counts the values into equal bins between the smallest and the largest, moves the
 * values of the bins that hold a wanted rank together, and repeats there until a group is small
 * enough to sort. The bin of a value never falls as the value grows, so the value found at a rank is
 * the one a sort would put there, whatever the distribution. (Among equal zeros the sign may
 * differ from a sort's, which puts −0 first; both are 0 cents.)
 *
 * Each pass over the values is a function of its own on typed arrays only: V8 compiles it once and
 * keeps it, which matters where a run aggregates a single time.
 */

const BINS = 2048;
/** Groups up to this size are sorted. */
const SMALL = 48;

/** The scratch of `selectRanks` for up to `size` values. */
export interface RankScratch {
  readonly bin: Uint16Array;
  readonly count: Int32Array;
  readonly moved: Float64Array;
  /** The smallest and the largest value of a group. */
  readonly range: Float64Array;
}

export function createRankScratch(size: number): RankScratch {
  return { bin: new Uint16Array(size), count: new Int32Array(BINS), moved: new Float64Array(size), range: new Float64Array(2) };
}

/**
 * `out[j]` = the value at index `ranks[j]` of `values[from … to)` sorted ascending. `ranks` are
 * ascending indices below `to − from`. Reorders and overwrites `values[from … to)`.
 */
export function selectRanks(values: Float64Array, from: number, to: number, ranks: readonly number[], out: Float64Array, s: RankScratch): void {
  selectIn(values, from, to, ranks, 0, ranks.length, 0, out, s);
}

/** The smallest and the largest of `values[from … to)` into `range`; false when there is a NaN. */
function rangeOf(values: Float64Array, from: number, to: number, range: Float64Array): boolean {
  let nans = 0;
  range[0] = values[from]!;
  range[1] = values[from]!;
  for (let i = from; i < to; i++) {
    const v = values[i]!;
    const min: number = range[0]!;
    const max: number = range[1]!;
    // Stored in the loop: a store reached only after it threw V8's first compiled code away each time.
    range[0] = v < min ? v : min;
    range[1] = v > max ? v : max;
    nans += v === v ? 0 : 1;
  }
  return nans === 0;
}

/** Each value's bin (`scale` bins per unit above `min`), and the values per bin. */
function fillBins(values: Float64Array, from: number, to: number, min: number, scale: number, bin: Uint16Array, count: Int32Array): void {
  for (let i = from; i < to; i++) {
    const b = ((values[i]! - min) * scale) | 0;
    bin[i] = b;
    count[b] = count[b]! + 1;
  }
}

/** Moves the values of each bin b with `place[b] ≥ 0` to `place[b]`, `place[b] + 1`, …; the others stay behind. */
function moveBins(values: Float64Array, from: number, to: number, bin: Uint16Array, place: Int32Array, moved: Float64Array): void {
  for (let i = from; i < to; i++) {
    const b = bin[i]!;
    const p = place[b]!;
    if (p >= 0) {
      moved[p] = values[i]!;
      place[b] = p + 1;
    }
  }
}

/** Ranks `ranks[first … last) − below` of the values `[from, to)`. */
function selectIn(values: Float64Array, from: number, to: number, ranks: readonly number[], first: number, last: number, below: number, out: Float64Array, s: RankScratch): void {
  if (first >= last) return;
  const ordered = rangeOf(values, from, to, s.range);
  const min = s.range[0]!;
  const max = s.range[1]!;
  const scale = (BINS - 1) / (max - min);
  // A NaN, an infinite spread, one value throughout or a spread too small to divide by, or few values: a sort.
  if (to - from <= SMALL || !ordered || !(scale > 0) || scale === Number.POSITIVE_INFINITY) {
    const view = values.subarray(from, to);
    if (!ordered || max > min) view.sort();
    for (let j = first; j < last; j++) out[j] = view[ranks[j]! - below]!;
    return;
  }
  const { bin, count, moved } = s;
  count.fill(0);
  fillBins(values, from, to, min, scale, bin, count);
  // The groups of the bins that hold a rank, in order; count[b] becomes where bin b's values go, or −1.
  const groups: Array<{ at: number; end: number; first: number; last: number; below: number }> = [];
  let seen = 0;
  let at = from;
  let j = first;
  for (let b = 0; b < BINS; b++) {
    const c = count[b]!;
    count[b] = -1;
    const start = j;
    while (j < last && ranks[j]! - below < seen + c) j++;
    if (j > start) {
      count[b] = at;
      groups.push({ at, end: at + c, first: start, last: j, below: below + seen });
      at += c;
    }
    seen += c;
  }
  moveBins(values, from, to, bin, count, moved);
  values.set(moved.subarray(from, at), from);
  for (const g of groups) selectIn(values, g.at, g.end, ranks, g.first, g.last, g.below, out, s);
}
