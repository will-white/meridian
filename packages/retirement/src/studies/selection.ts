import { amountDistinct, successDistinct, TIE_Z, Z95, type StudyObjective, type StudyResult, type StudyVerdict } from "@meridian/shared";
import { dollarsToCents, ratioToBp } from "../units.js";
import { type Amount, meanOf, type Pair, type StudyRun, type Track } from "./track.js";

/**
 * Which plan to recommend, whether it holds on fresh paths, and why (optimizers.md §2.3, §2.4, P4,
 * P6, P8). The list order (naive, the current plan, then simpler before more complex) breaks every
 * tie, so an answer never depends on timing.
 */

/** Two plans whose means differ by less than this share of the naive plan's are a practical tie. */
export const MATERIAL_BP = 10;

export interface Scored {
  readonly key: string;
  readonly track: Track;
}

/** The amount an objective ranks; for `success` it breaks ties and is what the pairs show. */
export function amountOf(objective: StudyObjective): Amount {
  return objective === "lifetime_income" ? "income" : "afterTax";
}

/** The later plan of a pair fails distinguishably more often. */
export function failsMore({ counts }: Pair): boolean {
  return successDistinct(counts) && counts.lost > counts.won;
}

export interface Selection<T extends Scored> {
  readonly leader: T;
  readonly winner: T;
  /** Keys of the plans the simulation cannot tell from the leader, the leader included. */
  readonly tied: ReadonlySet<string>;
  /** Keys of the plans that may be recommended. */
  readonly eligible: ReadonlySet<string>;
}

/** Best first by an objective: the mean, or the success count with the mean of after-tax wealth behind it. Equal plans keep list order. */
export function ranked<T extends Scored>(run: StudyRun, naive: Scored, list: readonly T[], objective: StudyObjective): T[] {
  // Differences from the naive plan on common paths, so plans scored on different counts compare.
  const gains = new Map(
    list.map((c) => {
      const pair = run.pair(naive.track, c.track, amountOf(objective));
      return [c, { success: (pair.counts.won - pair.counts.lost) / pair.paths, mean: pair.amounts.mean }] as const;
    }),
  );
  return [...list].sort((a, b) => {
    const x = gains.get(a)!;
    const y = gains.get(b)!;
    return (objective === "success" ? y.success - x.success : 0) || y.mean - x.mean;
  });
}

export function eligibleKeys(run: StudyRun, naive: Scored, list: readonly Scored[], objective: StudyObjective): Set<string> {
  return new Set(list.filter((c) => objective === "success" || !failsMore(run.pair(naive.track, c.track, amountOf(objective)))).map((c) => c.key));
}

/**
 * §2.3's selection. `finalists` (in list order, the naive plan among them) may win; the others in
 * `list` can only be shown as tied, judged on the paths they have.
 */
export function pickWinner<T extends Scored>(run: StudyRun, list: readonly T[], finalists: readonly T[], naive: T, objective: StudyObjective): Selection<T> {
  const eligible = eligibleKeys(run, naive, list, objective);
  const running = finalists.filter((c) => eligible.has(c.key));
  const leader = ranked(run, naive, running, objective)[0]!;
  const amount = amountOf(objective);
  const material = (Math.abs(meanOf(naive.track[amount])) * MATERIAL_BP) / 10_000;
  const sameAsLeader = (c: T): boolean => {
    if (c === leader) return true;
    const pair = run.pair(leader.track, c.track, amount);
    if (objective === "success") return !successDistinct(pair.counts);
    return !amountDistinct(pair.amounts, TIE_Z) || Math.abs(pair.amounts.mean) < material;
  };
  const tied = new Set(list.filter((c) => eligible.has(c.key) && sameAsLeader(c)).map((c) => c.key));
  const candidates = running.filter((c) => tied.has(c.key));
  const winner = objective !== "success" ? candidates[0]! : tied.has(naive.key) ? naive : ranked(run, naive, candidates, "after_tax_wealth")[0]!;
  return { leader, winner, tied, eligible };
}

/** §2.4: a winner that is not the naive plan, on the paths that decide. A gain must stand out by `z` errors; that no more futures fail is always judged at 95%. */
export function verdictOf(pair: Pair, objective: StudyObjective, z = Z95): StudyVerdict {
  const { counts, amounts } = pair;
  if (objective === "success") return successDistinct(counts, z) && counts.won > counts.lost ? "beats_naive" : "not_confirmed";
  if (!(amounts.mean > 0) || !amountDistinct(amounts, z) || failsMore(pair)) return "not_confirmed";
  return amounts.median > 0 ? "beats_naive" : "mixed";
}

/** The heirs' rate at which B and A leave the same after tax: `1 + Δfree / Δdeferred`, in basis points; none when both leave the same deferred money. */
export function breakEvenHeirBp(a: Track, b: Track): number | undefined {
  const paths = Math.min(a.paths, b.paths);
  const free = b.mean("free", paths) - a.mean("free", paths);
  const deferred = b.mean("deferred", paths) - a.mean("deferred", paths);
  if (deferred === 0) return undefined;
  // Far outside 0% to 100% the size says nothing; bounded so that it stays a safe integer.
  return ratioToBp(Math.max(-100, Math.min(100, 1 + free / deferred)));
}

type Reasons = StudyResult["reasons"];

export interface Explained<T extends Scored> {
  readonly list: readonly T[];
  readonly naive: T;
  readonly current: T;
  readonly selection: Selection<T>;
  readonly objective: StudyObjective;
  readonly verdict: StudyVerdict;
  /** The winner against the naive plan on the fresh paths, when they were run. */
  readonly fresh?: Pair | undefined;
}

/** The reasons behind a verdict, each with the numbers it rests on (§2.4). */
export function explain<T extends Scored>(run: StudyRun, e: Explained<T>): Reasons {
  const out: Reasons = [];
  const { naive, objective, selection, verdict } = e;
  const { winner, leader, tied, eligible } = selection;
  const amount = amountOf(objective);
  const against = (c: T): Pair => run.pair(naive.track, c.track, amount);
  const numbers = ({ counts, amounts }: Pair) => ({
    won: counts.won,
    lost: counts.lost,
    meanDiffCents: dollarsToCents(amounts.mean),
    ...(amounts.se === undefined ? {} : { seCents: dollarsToCents(amounts.se) }),
  });
  const others = ranked(run, naive, e.list.filter((c) => c !== naive), objective);
  const best = others[0];

  // The best that was refused, when it is ahead of the choice made: a choice few futures were run for says less than one on the full count.
  const full = others.filter((c) => c.track.paths === naive.track.paths);
  const refused = (best !== undefined && !eligible.has(best.key) ? [best] : full).find((c) => !eligible.has(c.key));
  if (refused !== undefined && against(refused).amounts.mean > Math.max(0, winner === naive ? 0 : run.pair(naive.track, winner.track, amount).amounts.mean)) {
    const { counts } = against(refused);
    out.push({ code: "success_falls", data: { key: refused.key, won: counts.won, lost: counts.lost, fresh: false } });
  }
  if (winner !== naive && e.fresh !== undefined && verdict !== "beats_naive") {
    const data = { key: winner.key, ...numbers(e.fresh), fresh: true };
    if (verdict === "mixed") out.push({ code: "median_not_ahead", data: { ...data, medianDiffCents: dollarsToCents(e.fresh.amounts.median) } });
    else out.push({ code: objective !== "success" && failsMore(e.fresh) ? "success_falls" : "within_noise", data });
  } else if (verdict === "mixed") {
    const pair = against(winner);
    out.push({ code: "median_not_ahead", data: { key: winner.key, ...numbers(pair), medianDiffCents: dollarsToCents(pair.amounts.median), fresh: false } });
  }
  if (leader !== naive && tied.has(naive.key)) out.push({ code: "within_noise", data: { key: leader.key, ...numbers(against(leader)), fresh: false } });

  const allowed = (c: T) => eligible.has(c.key);
  const closest = full.find(allowed) ?? others.find(allowed);
  if (closest !== undefined && winner === naive) {
    // Never of one that is ahead: it was refused on the full count, or not run on it.
    if (leader === naive && (objective === "success" || against(closest).amounts.mean <= 0)) out.push({ code: "naive_leads", data: { key: closest.key, ...numbers(against(closest)) } });
    const paths = Math.min(naive.track.paths, closest.track.paths);
    const rate = breakEvenHeirBp(naive.track, closest.track);
    if (objective === "after_tax_wealth" && rate !== undefined && closest.track.mean("deferred", paths) < naive.track.mean("deferred", paths) && run.heirTaxBp < rate) {
      out.push({ code: "heir_rate_below_break_even", data: { key: closest.key, heirTaxBp: run.heirTaxBp, breakEvenBp: rate } });
    }
    const federal = closest.track.mean("federalTax", paths) - naive.track.mean("federalTax", paths);
    const charges = closest.track.mean("charges", paths) - naive.track.mean("charges", paths);
    if (federal < 0 && federal + charges > 0) {
      out.push({ code: "charges_eat_it", data: { key: closest.key, federalTaxDiffCents: dollarsToCents(federal), chargesDiffCents: dollarsToCents(charges) } });
    }
  }
  // The recommended conversions, or the best ones when none is recommended.
  const converting = run.frozen.kind !== "roth_conversion" && run.frozen.kind !== "combined" ? undefined : [winner, ...others].find((c) => c.track.years("convertingYears") > 0);
  if (converting !== undefined) {
    const years = converting.track.years("convertingYears");
    const fromPreTax = converting.track.years("taxFromPreTaxYears");
    if (2 * fromPreTax > years) out.push({ code: "tax_from_pre_tax", data: { key: converting.key, years: fromPreTax, convertingYears: years } });
  }
  if (e.current === winner) out.push({ code: "already_best", data: { key: winner.key } });
  return out;
}
