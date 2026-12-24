/**
 * Scoring paths without year arrays (Phase 5 optimizers.md §2.1, §3.6): what a study needs of each
 * path, in columns, and nothing of the fan, the percentiles or the cents. `SimPool.score` (src/node)
 * runs it on the pool's threads with the rules of a whole run.
 *
 * All amounts are today's dollars (nominal ÷ the price level at the start of the year, ending
 * wealth ÷ the level after the last one), summed over the path's years.
 */

import type { PreparedRun } from "./prepare.js";
import { createProductionState } from "./simulate.js";
import { simulatePath } from "./loop.js";
import { PATH_FLAG, PATH_SCALAR, type PathState } from "./state.js";

/** Columns for paths `[from, to)`: index `k − from` holds path k. */
export interface PathScores {
  readonly from: number;
  readonly to: number;
  /** 1 when no year fell below its floor. */
  readonly success: Uint8Array;
  /** Ending wealth in cash, taxable and Roth accounts (`endReal − deferred`). */
  readonly free: Float64Array;
  /** Ending wealth in pre-tax and HSA accounts, which heirs owe income tax on. */
  readonly deferred: Float64Array;
  /** Spending funded over the drawdown years. */
  readonly spend: Float64Array;
  readonly federalTax: Float64Array;
  /** Every charge beside the federal tax: IRMAA, the marketplace's net premium and the state tax (charges.md §10.2). */
  readonly charges: Float64Array;
  readonly irmaa: Float64Array;
  readonly stateTax: Float64Array;
  readonly socialSecurity: Float64Array;
  /** Converted to Roth. */
  readonly convertedReal: Float64Array;
  /** Years with a conversion. */
  readonly convertingYears: Uint16Array;
  /**
   * Of those, the years whose conversion tax was paid from pre-tax money: tax was due, pre-tax
   * money was withdrawn beyond the RMDs, and no cash (above the plan's reserve) or taxable money
   * was left to pay it with.
   */
  readonly taxFromPreTaxYears: Uint16Array;
}

export function createPathScores(from: number, to: number): PathScores {
  const n = to - from;
  return {
    from,
    to,
    success: new Uint8Array(n),
    free: new Float64Array(n),
    deferred: new Float64Array(n),
    spend: new Float64Array(n),
    federalTax: new Float64Array(n),
    charges: new Float64Array(n),
    irmaa: new Float64Array(n),
    stateTax: new Float64Array(n),
    socialSecurity: new Float64Array(n),
    convertedReal: new Float64Array(n),
    convertingYears: new Uint16Array(n),
    taxFromPreTaxYears: new Uint16Array(n),
  };
}

/**
 * Whether `[from, to)` can be scored. A historical run is one path per start year and stands or
 * falls as a whole, so its only range is all of them (optimizers.md §3.6).
 */
export function checkScoreRange(run: PreparedRun, from: number, to: number): void {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to > run.paths) {
    throw new RangeError(`score: [${from}, ${to}) is not a range of the run's ${run.paths} paths`);
  }
  if (run.model.kind === "historical" && (from !== 0 || to !== run.paths)) {
    throw new RangeError(`score: a historical run is scored whole, [0, ${run.paths}), not [${from}, ${to})`);
  }
}

function recordScore(out: PathScores, i: number, ps: PathState): void {
  const sc = ps.pathScalars;
  const deferred = sc[PATH_SCALAR.END_DEFERRED_REAL]!;
  out.success[i] = ps.flags & PATH_FLAG.SUCCESS ? 1 : 0;
  out.free[i] = sc[PATH_SCALAR.END_REAL]! - deferred;
  out.deferred[i] = deferred;
  out.spend[i] = sc[PATH_SCALAR.SPEND_REAL]!;
  out.federalTax[i] = sc[PATH_SCALAR.TAXES_REAL]!;
  const irmaa = sc[PATH_SCALAR.IRMAA_REAL]!;
  out.irmaa[i] = irmaa;
  const stateTax = sc[PATH_SCALAR.STATE_TAX_REAL]!;
  out.stateTax[i] = stateTax;
  out.charges[i] = irmaa + sc[PATH_SCALAR.ACA_NET_REAL]! + stateTax;
  out.socialSecurity[i] = sc[PATH_SCALAR.SOCIAL_SECURITY_REAL]!;
  out.convertedReal[i] = sc[PATH_SCALAR.CONVERTED_REAL]!;
  out.convertingYears[i] = ps.convertingYears;
  out.taxFromPreTaxYears[i] = ps.taxFromPreTaxYears;
}

/** Scores paths `[from, from + count)` on `ps` (default: production hooks), which must have been created for `run`. */
export function scoreChunk(run: PreparedRun, from: number, count: number, ps: PathState = createProductionState(run)): PathScores {
  if (ps.run !== run) throw new RangeError("the path state was created for another run");
  const out = createPathScores(from, from + count);
  for (let i = 0; i < count; i++) {
    simulatePath(ps, from + i);
    recordScore(out, i, ps);
  }
  return out;
}

const COLUMNS = ["success", "free", "deferred", "spend", "federalTax", "charges", "irmaa", "stateTax", "socialSecurity", "convertedReal", "convertingYears", "taxFromPreTaxYears"] as const;

/** Copies a chunk's columns into the scores of a range that holds it. */
export function addScores(out: PathScores, chunk: PathScores): void {
  const o = chunk.from - out.from;
  if (o < 0 || chunk.to > out.to) throw new RangeError(`scores of [${chunk.from}, ${chunk.to}) do not belong to [${out.from}, ${out.to})`);
  for (const name of COLUMNS) out[name].set(chunk[name], o);
}
