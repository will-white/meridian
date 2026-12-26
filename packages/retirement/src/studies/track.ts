import {
  amountDistinct,
  isSampledPlan,
  pairedAmounts,
  pairedCounts,
  successDistinct,
  type PairedAmounts,
  type PairedCounts,
  type PairedDifference,
  type SimInput,
  type StudyInput,
  type StudyScore,
  type StudyStage,
} from "@meridian/shared";
import { digest, percentileIndex, wilson95 } from "../aggregate.js";
import { EngineInvariantError } from "../errors.js";
import { dollarsToCents, ratioToBp } from "../units.js";
import type { PathScores } from "../score.js";
import type { StudyDeps } from "./types.js";

/** A study's largest and smallest path count per plan (optimizers.md §4). */
export const MAX_STUDY_PATHS = 10_000;
export const MIN_STUDY_PATHS = 2_000;

/**
 * The seed of the fresh paths: another key, so another independent stream (P4). Each reserve choice is
 * checked on a stream of its own: the check's number, 1 and up, stands in the bits under the highest.
 */
export function freshSeed(seed: number, check = 0): number {
  return (seed ^ 0x8000_0000 ^ (check << 28)) >>> 0;
}

const FLOAT_COLUMNS = ["free", "deferred", "spend", "federalTax", "charges", "irmaa", "stateTax", "socialSecurity", "convertedReal"] as const;
const COUNT_COLUMNS = ["convertingYears", "taxFromPreTaxYears"] as const;
type FloatColumn = (typeof FLOAT_COLUMNS)[number];
type CountColumn = (typeof COUNT_COLUMNS)[number];

/** One plan and what is known of its first `paths` paths; extended, never recomputed. */
export class Track {
  paths = 0;
  success: Uint8Array = new Uint8Array(0);
  /** After-tax ending wealth (§2.1): free money in full, deferred money less the heirs' rate. */
  afterTax: Float64Array = new Float64Array(0);
  /** Lifetime after-tax income: spent plus left. */
  income: Float64Array = new Float64Array(0);
  private readonly floats = new Map<FloatColumn, Float64Array>(FLOAT_COLUMNS.map((c) => [c, new Float64Array(0)]));
  private readonly counts = new Map<CountColumn, Uint16Array>(COUNT_COLUMNS.map((c) => [c, new Uint16Array(0)]));

  constructor(
    readonly input: SimInput,
    /** What is left of a deferred dollar after the heirs' tax. */
    private readonly keep: number,
  ) {}

  append(s: PathScores, to: number): void {
    const n = to - this.paths;
    if (s.from !== this.paths || s.to !== to || s.success.length !== n || FLOAT_COLUMNS.some((c) => s[c].length !== n) || COUNT_COLUMNS.some((c) => s[c].length !== n)) {
      throw new EngineInvariantError("score_range", `asked for paths ${this.paths} to ${to}, got ${s.from} to ${s.to} with ${s.success.length} rows`);
    }
    const at = this.paths;
    const grown = <T extends Uint8Array | Uint16Array | Float64Array>(empty: T, old: T, more: T): T => {
      empty.set(old);
      empty.set(more, at);
      return empty;
    };
    this.success = grown(new Uint8Array(to), this.success, s.success);
    for (const c of FLOAT_COLUMNS) this.floats.set(c, grown(new Float64Array(to), this.floats.get(c)!, s[c]));
    for (const c of COUNT_COLUMNS) this.counts.set(c, grown(new Uint16Array(to), this.counts.get(c)!, s[c]));
    const afterTax = s.free.map((free, k) => free + this.keep * s.deferred[k]!);
    this.afterTax = grown(new Float64Array(to), this.afterTax, afterTax);
    this.income = grown(new Float64Array(to), this.income, afterTax.map((v, k) => v + s.spend[k]!));
    this.paths = to;
  }

  /** This plan's paths and, behind them, those of another run of it: one longer run, for statistics only. */
  followedBy(more: Track): Track {
    const out = new Track(this.input, this.keep);
    out.paths = this.paths + more.paths;
    const joined = <T extends Uint8Array | Uint16Array | Float64Array>(empty: T, a: T, b: T): T => {
      empty.set(a);
      empty.set(b, this.paths);
      return empty;
    };
    out.success = joined(new Uint8Array(out.paths), this.success, more.success);
    out.afterTax = joined(new Float64Array(out.paths), this.afterTax, more.afterTax);
    out.income = joined(new Float64Array(out.paths), this.income, more.income);
    for (const c of FLOAT_COLUMNS) out.floats.set(c, joined(new Float64Array(out.paths), this.floats.get(c)!, more.floats.get(c)!));
    for (const c of COUNT_COLUMNS) out.counts.set(c, joined(new Uint16Array(out.paths), this.counts.get(c)!, more.counts.get(c)!));
    return out;
  }

  successCount(paths = this.paths): number {
    let n = 0;
    for (let k = 0; k < paths; k++) n += this.success[k]!;
    return n;
  }

  /** The mean of a column over the first `paths` paths, in dollars. */
  mean(column: FloatColumn, paths = this.paths): number {
    return meanOf(this.floats.get(column)!, paths);
  }

  years(column: CountColumn): number {
    return this.counts.get(column)!.reduce((s, v) => s + v, 0);
  }

  /** Ending wealth before the heirs' tax. */
  ending(): Float64Array {
    const deferred = this.floats.get("deferred")!;
    return this.floats.get("free")!.map((v, k) => v + deferred[k]!);
  }

  score(): StudyScore {
    const { p10, p50 } = lowAndMedian(this.afterTax);
    const out: StudyScore = {
      paths: this.paths,
      successPaths: this.successCount(),
      afterTaxReal: { p10, p50, mean: dollarsToCents(meanOf(this.afterTax)) },
      freeMean: dollarsToCents(this.mean("free")),
      deferredMean: dollarsToCents(this.mean("deferred")),
      lifetimeIncomeMean: dollarsToCents(meanOf(this.income)),
      federalTaxMean: dollarsToCents(this.mean("federalTax")),
      chargesMean: dollarsToCents(this.mean("charges")),
      irmaaMean: dollarsToCents(this.mean("irmaa")),
      stateTaxMean: dollarsToCents(this.mean("stateTax")),
      socialSecurityMean: dollarsToCents(this.mean("socialSecurity")),
    };
    const convertingYears = this.years("convertingYears");
    if (convertingYears === 0) return out;
    return { ...out, convertedMean: dollarsToCents(this.mean("convertedReal")), convertingYears, taxFromPreTaxYears: this.years("taxFromPreTaxYears") };
  }
}

/** A mean summed in path order (§2.2). */
export function meanOf(values: Float64Array, n = values.length): number {
  let sum = 0;
  for (let k = 0; k < n; k++) sum += values[k]!;
  return sum / n;
}

/** The nearest-rank 10th and 50th percentiles, in cents. */
export function lowAndMedian(values: Float64Array): { p10: string; p50: string } {
  const sorted = values.slice().sort();
  const at = (bp: number) => dollarsToCents(sorted[percentileIndex(bp, sorted.length)]!);
  return { p10: at(1000), p50: at(5000) };
}

/** B against A on the paths both have. */
export interface Pair {
  readonly paths: number;
  readonly counts: PairedCounts;
  readonly amounts: PairedAmounts;
}

/** The amount a money comparison is about; claiming's default question is success, whose amounts are after-tax wealth. */
export type Amount = "afterTax" | "income";

/** What one study run shares: its path counts, its scoring calls and its progress. */
export class StudyRun {
  /** Paths of a full score. */
  readonly full: number;
  /** False when nothing is drawn at random: no fresh paths exist and no standard error. */
  readonly sampled: boolean;
  readonly heirTaxBp: number;
  private readonly requested: number;
  private readonly allAtOnce: boolean;
  private readonly digests: number[] = [];
  private done = 0;
  private remaining = 0;
  private stage: StudyStage = "fixed";

  constructor(
    readonly frozen: StudyInput,
    readonly deps: StudyDeps,
  ) {
    const { settings } = frozen.base;
    this.requested = Math.min(MAX_STUDY_PATHS, Math.max(MIN_STUDY_PATHS, settings.paths));
    // The historical model's count comes from its start years: a part of them would be a biased sample.
    this.allAtOnce = settings.returnModel.kind === "historical";
    this.full = deps.paths(this.withPaths(frozen.base));
    this.sampled = isSampledPlan(frozen.base);
    this.heirTaxBp = settings.wealth.heirTaxBp;
  }

  private withPaths(input: SimInput): SimInput {
    return input.settings.paths === this.requested ? input : { ...input, settings: { ...input.settings, paths: this.requested } };
  }

  /** A stage's path count, at most the full one. */
  upTo(paths: number): number {
    return this.allAtOnce ? this.full : Math.min(paths, this.full);
  }

  track(input: SimInput): Track {
    return new Track(this.withPaths(input), (10_000 - this.heirTaxBp) / 10_000);
  }

  /** The same plan on the fresh paths of a check; `input` has the study's own seed. */
  freshTrack(input: SimInput, check = 0): Track {
    return this.track({ ...input, settings: { ...input.settings, seed: freshSeed(input.settings.seed, check) } });
  }

  /** Names the stage and what the study still expects to run, this stage included. */
  begin(stage: StudyStage, remaining: number): void {
    this.stage = stage;
    this.remaining = remaining;
    this.report();
  }

  finish(): void {
    this.remaining = 0;
    this.report();
  }

  private report(): void {
    this.deps.onProgress({ donePaths: this.done, totalPaths: this.done + Math.max(0, this.remaining), stage: this.stage });
  }

  /** Scores a plan's paths up to `to`; those it has are kept. */
  async extend(track: Track, to: number): Promise<void> {
    const from = track.paths;
    if (from >= to) return;
    track.append(await this.deps.score(track.input, { from, to }), to);
    this.digests.push(Number.parseInt(digest(track.afterTax.subarray(from, to), track.success.subarray(from, to)), 16));
    this.done += to - from;
    this.remaining -= to - from;
    this.report();
  }

  /** FNV-1a over the digests of every scoring call, in order. */
  digest(): string {
    return digest(this.digests, []);
  }

  /** How many of the full paths must succeed for a target. */
  need(targetBp: number): number {
    return Math.ceil((targetBp * this.full) / 10_000);
  }

  /** Success with Wilson's 95% interval; none without sampling. */
  success(track: Track): { paths: number; successPaths: number; ci95Bp?: [number, number] } {
    const successPaths = track.successCount();
    const out = { paths: track.paths, successPaths };
    if (!this.sampled) return out;
    const [low, high] = wilson95(successPaths, track.paths);
    return { ...out, ci95Bp: [ratioToBp(low), ratioToBp(high)] };
  }

  pair(a: Track, b: Track, amount: Amount): Pair {
    const paths = Math.min(a.paths, b.paths);
    const counts = pairedCounts(a.success.subarray(0, paths), b.success.subarray(0, paths));
    return { paths, counts, amounts: pairedAmounts(a[amount].subarray(0, paths), b[amount].subarray(0, paths), { sampled: this.sampled }) };
  }
}

export function pairView({ counts, amounts }: Pair, z: number): PairedDifference {
  const out: PairedDifference = {
    won: counts.won,
    lost: counts.lost,
    meanDiff: dollarsToCents(amounts.mean),
    medianDiff: dollarsToCents(amounts.median),
    betterBp: amounts.higherBp,
    successDistinct: successDistinct(counts),
    moneyDistinct: amountDistinct(amounts, z),
  };
  return amounts.se === undefined ? out : { ...out, seCents: dollarsToCents(amounts.se) };
}
