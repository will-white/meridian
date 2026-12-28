import { ceilDiv, truncDiv, Z95, type SafeSpendingAnswer, type SimInput } from "@meridian/shared";
import type { StudyRun, Track } from "./track.js";

/**
 * The highest base spending that enough futures fund (optimizers.md §5.4). Success is not proved
 * monotone in spending (cliffs, guardrails), so the answer promises two things only: it meets the
 * target, and 100 dollars a year more does not.
 */

/** 100 dollars a year. */
const STEP = 10_000n;
const COARSE_PATHS = 2_000;
const COARSE_MOVES = 12;
/** What a search is expected to run, for the progress line: full scores. */
const EXPECTED_FULL_PROBES = 12;

const RULES_THAT_FOLLOW_THE_PLAN = new Set(["constant_dollar", "guardrails", "floor_ceiling"]);

const down = (cents: bigint): bigint => truncDiv(cents, STEP) * STEP;
const up = (cents: bigint): bigint => ceilDiv(cents, STEP) * STEP;
const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const quarterMore = (cents: bigint): bigint => larger(down((cents * 5n) / 4n), down(cents) + STEP);

/** Other base spending, with the essential part in proportion; nothing else moves. */
export function withSpending(input: SimInput, annualCents: bigint): SimInput {
  const base = BigInt(input.spending.baseAnnualCents);
  const essential = truncDiv(BigInt(input.spending.essentialAnnualCents) * annualCents, base);
  return { ...input, spending: { ...input.spending, baseAnnualCents: annualCents.toString(), essentialAnnualCents: essential.toString() } };
}

/** Amounts on the grid with `S(low) ≥ need > S(high)`, or that no such pair exists. */
type Bracket = { low: bigint; high: bigint } | "even_zero_fails" | "beyond_search";

export async function solveSafeSpending(run: StudyRun, targetBp: number): Promise<SafeSpendingAnswer> {
  const input = run.frozen.base;
  const plan = BigInt(input.spending.baseAnnualCents);
  const answer = { kind: "safe_spending" as const, targetBp, planAnnualCents: plan.toString() };
  const notApplicable = (reason: string): SafeSpendingAnswer => ({ ...answer, outcome: "not_applicable", reason, probes: [], nonMonotone: false });
  if (!RULES_THAT_FOLLOW_THE_PLAN.has(input.settings.strategy.kind)) return notApplicable("rule_sets_spending");
  if (plan === 0n) return notApplicable("no_base_spending");

  const { full } = run;
  const coarse = run.upTo(COARSE_PATHS);
  const need = run.need(targetBp);
  const probes = new Map<bigint, Track>();
  /** Success count at an amount over the first `paths` paths. */
  const successes = async (amount: bigint, paths: number): Promise<number> => {
    let track = probes.get(amount);
    if (track === undefined) {
      track = run.track(withSpending(input, amount));
      probes.set(amount, track);
    }
    await run.extend(track, paths);
    return track.successCount(paths);
  };

  // Coarse: from the plan's own amount by a quarter or a fifth until the target is crossed, then to within 1%.
  run.begin("coarse", 12 * coarse + (EXPECTED_FULL_PROBES + 2) * full);
  const coarseNeed = Math.ceil((targetBp * coarse) / 10_000);
  const enough = async (amount: bigint) => (await successes(amount, coarse)) >= coarseNeed;
  let low = plan;
  let high = plan;
  /** Where the search upward gives up: twelve quarters more. */
  let cap = plan;
  for (let move = 0; move < COARSE_MOVES; move++) cap = quarterMore(cap);
  if (await enough(plan)) {
    for (let move = 0; move < COARSE_MOVES; move++) {
      high = quarterMore(low);
      if (!(await enough(high))) break;
      low = high;
    }
  } else {
    for (let move = 0; move < COARSE_MOVES && high > 0n; move++) {
      const next = down((high * 4n) / 5n);
      low = next < high ? next : 0n;
      if (await enough(low)) break;
      high = low;
    }
    if (low === high) low = 0n;
  }
  while (high - low > larger(STEP, low / 100n)) {
    const middle = down((low + high) / 2n);
    if (middle <= low || middle >= high) break;
    if (await enough(middle)) low = middle;
    else high = middle;
  }

  // Fine: the full count, on the 100-dollar grid.
  run.begin("fine", EXPECTED_FULL_PROBES * full + 2 * full);
  /** Widens around a guess until the wanted count is crossed. */
  const bracketAround = async (guess: bigint, want: number): Promise<Bracket> => {
    const meets = async (amount: bigint) => (await successes(amount, full)) >= want;
    let reach = larger(STEP, up((guess * 3n) / 100n));
    let lo = larger(0n, down(guess) - reach);
    let hi = down(guess) + reach;
    while (!(await meets(lo))) {
      if (lo === 0n) return "even_zero_fails";
      hi = lo;
      reach *= 2n;
      lo = larger(0n, lo - reach);
    }
    while (await meets(hi)) {
      if (hi >= cap) return "beyond_search";
      lo = hi;
      reach *= 2n;
      hi += reach;
    }
    return { low: lo, high: hi };
  };
  const highest = async (guess: bigint, want: number): Promise<bigint | "even_zero_fails" | "beyond_search"> => {
    const bracket = await bracketAround(guess, want);
    if (typeof bracket === "string") return bracket;
    let { low: lo, high: hi } = bracket;
    while (hi - lo > STEP) {
      const middle = down((lo + hi) / 2n);
      if ((await successes(middle, full)) >= want) lo = middle;
      else hi = middle;
    }
    return lo;
  };

  const found = await highest(low, need);
  let band: SafeSpendingAnswer["band"];
  if (typeof found === "bigint" && run.sampled) {
    const p = targetBp / 10_000;
    const margin = Math.ceil(Z95 * Math.sqrt(full * p * (1 - p)));
    const [strict, loose] = [await highest(found, Math.min(full, need + margin)), await highest(found, Math.max(0, need - margin))];
    // Around the answer even where success is not monotone.
    const lowest = typeof strict === "bigint" ? strict : 0n;
    band = {
      lowCents: (lowest < found ? lowest : found).toString(),
      highCents: larger(found, typeof loose === "bigint" ? loose : cap).toString(),
    };
  }

  let confirm: SafeSpendingAnswer["confirm"];
  if (typeof found === "bigint" && run.sampled) {
    run.begin("confirm", 2 * full);
    const fresh = async (amount: bigint) => {
      const track = run.freshTrack(withSpending(input, amount));
      await run.extend(track, full);
      return { success: run.success(track), seed: track.input.settings.seed };
    };
    const [at, own] = [await fresh(found), await fresh(plan)];
    confirm = { seed: at.seed, answer: at.success, plan: own.success };
  }

  const tried = [...probes].sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    ...answer,
    outcome: typeof found === "bigint" ? "found" : found,
    needPaths: need,
    ...(typeof found === "bigint"
      ? { annualCents: found.toString(), essentialAnnualCents: withSpending(input, found).spending.essentialAnnualCents }
      : {}),
    ...(band === undefined ? {} : { band }),
    probes: tried.map(([amount, track]) => ({ annualCents: amount.toString(), paths: track.paths, successPaths: track.successCount() })),
    nonMonotone: outOfOrder(tried.map(([, track]) => track)),
    ...(confirm === undefined ? {} : { confirm }),
  };
}

/** Some plan succeeds more often than one listed before it, counted on the paths both have. */
export function outOfOrder(tracks: readonly Track[]): boolean {
  return [...new Set(tracks.map((t) => t.paths))].some((paths) => {
    let least = paths;
    return tracks.some((t) => {
      if (t.paths < paths) return false;
      const n = t.successCount(paths);
      if (n > least) return true;
      least = n;
      return false;
    });
  });
}
