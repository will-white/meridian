import {
  candidateChange,
  chargesOff,
  COMBINED_PARTS,
  Z95,
  type CandidateLabel,
  type CombinedCondition,
  type CombinedFindings,
  type CombinedPart,
  type SimInput,
  type StudyInput,
  type StudyNote,
  type StudyResult,
} from "@meridian/shared";
import { EngineInputError } from "../errors.js";
import { dollarsToCents } from "../units.js";
import {
  candidateKey,
  type CandidateSpec,
  claimingCandidates,
  claimsOnFixedLife,
  conversionLabels,
  conversionSteps,
  conversionWindow,
  listOf,
  orderCandidates,
} from "./candidates.js";
import { climb, conclude, distinct, Field, holdOnFull, resolvedPlan, type ComparisonResult, type Entry, type ScoredEntry } from "./driver.js";
import { amountOf, ranked } from "./selection.js";
import { shifted, SHIFT_BP } from "./sensitivity.js";
import { pairView, type StudyRun, type Track } from "./track.js";

/**
 * The combined study (docs/improvements.md, "Combined retirement study"): claiming ages, withdrawal
 * order and conversion rule chosen together, against the plan as it is.
 *
 * All combinations are too many to run, so the search changes one part at a time from several starts,
 * looks at every pair of order and conversions at the best ages, and then steps from the best to
 * their neighbours, on few paths. Whatever it finds has to hold on the full count against its own
 * simpler versions, and then on fresh paths it was not chosen on.
 */

type Combined = Extract<CandidateLabel, { type: "combined" }>;
type Choices = { readonly [part in CombinedPart]: readonly Combined[] };

/** Paths of the broad search, and of the last steps around its best. */
const SEARCH_PATHS = 1_000;
const NARROW_PATHS = 2_000;
/** How many of the broad search's best start the last steps. */
const NARROWED = 20;
const FINALISTS = 8;
const MAX_SWEEPS = 6;
/**
 * The most combinations the steps may add from rule to rule, on few paths, around the best on more, and in the last
 * fine steps. Each has its own share, so that a long broad search cannot use up the fine one.
 */
const MAX_STEPS = { rules: 100, broad: 300, narrow: 120, fine: 60 } as const;
/** Combinations a progress bar expects before the search is done, and those of its last steps. */
const EXPECTED_TRIED = 550;
const EXPECTED_NARROW = 50;

const specOf = (label: Combined): CandidateSpec => ({ key: candidateKey(label), label });
const labelOf = (spec: CandidateSpec): Combined => spec.label as Combined;

/** `label` with one part taken from `from`. */
function withPart(label: Combined, part: CombinedPart, from: Combined): Combined {
  switch (part) {
    case "claiming":
      return { ...label, ages: from.ages };
    case "order":
      return { ...label, order: from.order };
    case "conversions":
      return { ...label, conversions: from.conversions };
  }
}

function changedParts(plan: Combined, label: Combined): CombinedPart[] {
  const key = candidateKey(plan);
  return COMBINED_PARTS.filter((part) => candidateKey(withPart(plan, part, label)) !== key);
}

const months = (age: Combined["ages"][number]) => age.years * 12 + age.months;

/** The plan with some of a choice's parts: every subset of `parts`, by bit mask. */
function versions(plan: Combined, choice: Combined, parts: readonly CombinedPart[]): Combined[] {
  return Array.from({ length: 1 << parts.length }, (_, mask) => parts.reduce((label, part, i) => ((mask & (1 << i)) === 0 ? label : withPart(label, part, choice)), plan));
}

/** The best that may be recommended, or, when every one fails too many futures, the one that fails the fewest. */
function lead(field: Field, among: readonly ScoredEntry[]): ScoredEntry {
  return field.best(1, among)[0] ?? ranked(field.run, field.must(field.naiveKey), among, "success")[0]!;
}

export interface CombinedOutcome extends ComparisonResult {
  readonly combined: CombinedFindings;
  readonly notes: StudyNote[];
}

export async function combinedStudy(run: StudyRun, frozen: Extract<StudyInput, { kind: "combined" }>): Promise<CombinedOutcome> {
  const { objective } = frozen.params;
  const claiming = claimingCandidates(frozen);
  const window = conversionWindow(frozen);
  const conversions = conversionLabels(frozen, window);
  const steps = conversionSteps(frozen, window);
  const agesOf = (spec: CandidateSpec) => (spec.label as Extract<CandidateLabel, { type: "claiming" }>).ages;
  const plan: Combined = { type: "combined", ages: agesOf(claiming.specs[0]!), order: frozen.source.settings.withdrawalOrder, conversions: conversions.current };
  const choices: Choices = {
    claiming: claiming.specs.map((s) => ({ ...plan, ages: agesOf(s) })),
    order: orderCandidates(frozen.source.settings).specs.map((s) => ({ ...plan, order: (s.label as Extract<CandidateLabel, { type: "order" }>).order })),
    conversions: listOf([conversions.none, conversions.current, ...conversions.rest]).map((s) => ({ ...plan, conversions: s.label as Combined["conversions"] })),
  };

  // ---- Search ----

  const { full } = run;
  const n1 = run.upTo(SEARCH_PATHS);
  const n2 = run.upTo(NARROW_PATHS);
  const field = new Field(run, objective, candidateKey(plan));
  // The last round (its finalists, the plan and the simpler versions), the confirmation, the parts and the conditions.
  const confirmBudget = (run.sampled ? 10 : 6) * full;
  const lastBudget = (FINALISTS + 7) * full + confirmBudget;
  const narrowBudget = NARROWED * (n2 - n1) + EXPECTED_NARROW * n2;
  const score = async (labels: readonly Combined[]): Promise<ScoredEntry[]> => {
    const specs = labels.map(specOf);
    const added = field.add(specs);
    run.begin("screen", Math.max(added.length, EXPECTED_TRIED - field.entries.length + added.length) * n1 + narrowBudget + lastBudget);
    await field.score(added, "screen", n1);
    const keys = new Set(specs.map((s) => s.key));
    return field.scored().filter((e) => keys.has(e.key));
  };
  /** One part after another, each time the best of that part's list with the others held, until a round changes nothing. */
  const sweep = async (from: Combined, order: readonly CombinedPart[], agesFrom: (at: Combined) => readonly Combined[]): Promise<void> => {
    let at = from;
    for (let round = 0; round < MAX_SWEEPS; round++) {
      const before = candidateKey(at);
      for (const part of order) {
        const line = await score([at, ...(part === "claiming" ? agesFrom(at) : choices[part]).map((c) => withPart(at, part, c))]);
        if (line.length > 0) at = labelOf(lead(field, line));
      }
      if (candidateKey(at) === before) return;
    }
  };
  await score([plan]);
  await sweep(plan, ["claiming", "conversions", "order"], () => choices.claiming);
  // From elsewhere one person's age at a time: with every pair again the three starts would cost more than all the rest.
  const oneAge = (at: Combined) => choices.claiming.filter((c) => c.ages.filter((age, i) => months(age) !== months(at.ages[i]!)).length <= 1);
  for (const ages of corners(choices.claiming)) await sweep({ ...plan, ages }, ["conversions", "claiming", "order"], oneAge);
  // The order and the conversions both decide what leaves pre-tax money in the same years, so one can hide what the other is worth: every pair of them at the best ages.
  const { ages } = labelOf(lead(field, field.scored()));
  await score(choices.order.flatMap(({ order }) => choices.conversions.map((c) => ({ ...c, ages, order }))));

  const near = (some: (label: Combined["conversions"]) => Combined["conversions"][], others: boolean) => (spec: CandidateSpec): CandidateSpec[] => {
    const label = labelOf(spec);
    return listOf([
      ...(others ? neighbouringAges(label.ages, choices.claiming).map((ages) => ({ ...label, ages })) : []),
      ...(others ? choices.order.map((o) => ({ ...label, order: o.order })) : []),
      ...some(label.conversions).map((c) => ({ ...label, conversions: c })),
    ]);
  };
  // The conversion rules around the best ones as the Roth study would find them, at the plan's ages and
  // order and at the best: variants of one good rule at many ages must not crowd out the others.
  for (const at of [plan, labelOf(lead(field, field.scored()))]) {
    const same = (label: Combined) => candidateKey({ ...label, conversions: plan.conversions }) === candidateKey({ ...at, conversions: plan.conversions });
    await climb(field, { steps: near(steps.near, false), among: (spec) => same(labelOf(spec)), beam: 2, beyond: 1, stage: "screen", paths: n1, limit: field.entries.length + MAX_STEPS.rules, after: narrowBudget + lastBudget });
  }
  await climb(field, { steps: near(steps.near, true), beam: 3, beyond: 1, stage: "screen", paths: n1, limit: field.entries.length + MAX_STEPS.broad, after: narrowBudget + lastBudget });

  // The best again on more paths, and the last steps from there.
  const broad = field.scored();
  const going = distinct(field.best(Infinity, broad), NARROWED);
  run.begin("refine", narrowBudget + lastBudget);
  await field.score([field.must(field.naiveKey), ...field.leading(1, broad), ...going], "refine", n2);
  const narrow = { stage: "refine", paths: n2, after: lastBudget } as const;
  await climb(field, { ...narrow, limit: field.entries.length + MAX_STEPS.narrow, steps: near(steps.near, true), beam: 2, beyond: 1 });
  await climb(field, { ...narrow, limit: field.entries.length + MAX_STEPS.fine, steps: near(steps.fine, false), beam: 1, beyond: 0 });

  // ---- The full count ----

  const known = field.scored().filter((e) => e.track.paths >= n2);
  const finalists = [...new Set<Entry>([field.must(field.naiveKey), ...distinct(field.best(Infinity, known), FINALISTS), ...(objective === "success" ? [] : field.safest(1, known)), ...field.leading(1, known)])];
  run.begin("final", lastBudget);
  await field.score(finalists, "final", full);
  // From the broad search too: the last steps stay near one rule, which is what fails here.
  await holdOnFull(field, field.scored(), 6 * full + confirmBudget);
  // Whatever leads must be worth each of its parts: its simpler versions stand beside it, and the simplest of a tie wins.
  const atFull = () => field.scored().filter((e) => e.track.paths === full);
  const leader = labelOf(lead(field, atFull()));
  const simpler = versions(plan, leader, changedParts(plan, leader)).map(specOf);
  field.add(simpler);
  const simplerKeys = new Set(simpler.map((s) => s.key));
  await field.score(field.entries.filter((e) => simplerKeys.has(e.key)), "final", full);

  const order = new Map(field.leading(Infinity, atFull()).map((e, i) => [e, changedParts(plan, labelOf(e)).length * 1000 + i]));
  const last = new Field(run, objective, field.naiveKey, [...order.keys()].sort((a, b) => order.get(a)! - order.get(b)!));
  const simplest = (some: readonly ScoredEntry[]) => {
    const merit = field.leading(Infinity, some);
    return COMBINED_PARTS.reduce<ScoredEntry[][]>((rows, _, n) => [...rows, merit.filter((e) => changedParts(plan, labelOf(e)).length === n + 1)], [merit.filter((e) => e.key === field.naiveKey)]).flat();
  };
  const reserves = { from: field, arrange: simplest, simpler: (choice: CandidateSpec) => versions(plan, labelOf(choice), changedParts(plan, labelOf(choice))).map(specOf) };
  const { result, winner, deciding, check } = await conclude(last, field.naiveKey, reserves, 6 * full);

  // ---- What the answer is made of, and what it rests on ----

  const chosen = labelOf(winner);
  const combined: CombinedFindings = {
    combinations: COMBINED_PARTS.reduce((n, part) => n * choices[part].length, 1),
    tried: field.scored().length,
    parts: await partsOf(last, plan, chosen, deciding, check),
    conditions: await conditionsOf(last, deciding, winner),
  };
  const notes: StudyNote[] = [...(claiming.specs.length === 1 ? (["no_claiming_choice"] as const) : []), ...(claimsOnFixedLife(frozen) ? (["fixed_life_expectancy"] as const) : [])];
  const reasons: StudyResult["reasons"] =
    window.birthYears.length === 0
      ? [{ code: "no_pre_tax", data: {} }]
      : window.years === 0
        ? [{ code: "no_window", data: { fromYear: window.fromYear, lastAge: window.lastAge } }]
        : [];
  return { ...result, reasons: [...reasons, ...result.reasons], combined, notes };
}

/** Everyone as early as possible, everyone as late, and the first person late with the second early: where the plan's own ages may not lead. */
function corners(rows: readonly Combined[]): Combined["ages"][] {
  const extreme = (person: number, sign: 1 | -1) => rows.map((r) => r.ages[person]!).reduce((a, b) => (sign * (months(b) - months(a)) > 0 ? b : a));
  const people = rows[0]!.ages.map((_, i) => i);
  if (people.length === 0) return [];
  const early = people.map((i) => extreme(i, -1));
  const late = people.map((i) => extreme(i, 1));
  return [early, late, ...(people.length === 2 ? [[late[0]!, early[1]!]] : [])];
}

/** One person a step earlier or later in the list of ages that person can choose from. */
function neighbouringAges(ages: Combined["ages"], rows: readonly Combined[]): Combined["ages"][] {
  return ages.flatMap((own, i) => {
    const line = [...new Map(rows.map((r) => [months(r.ages[i]!), r.ages[i]!])).values()].sort((a, b) => months(a) - months(b));
    const at = line.findIndex((a) => months(a) === months(own));
    return [line[at - 1], line[at + 1]].flatMap((age) => (age === undefined ? [] : [ages.map((a, j) => (j === i ? age : a))]));
  });
}

/** Whole numbers whose sum is the rounded sum: each the step of the rounded running total of `numerators / denominator`. */
export function wholeShares(numerators: readonly bigint[], denominator: bigint): bigint[] {
  const round = (n: bigint) => (n >= 0n ? (2n * n + denominator) / (2n * denominator) : -((-2n * n + denominator) / (2n * denominator)));
  let sum = 0n;
  return numerators.map((n) => {
    const before = round(sum);
    sum += n;
    return round(sum) - before;
  });
}

/**
 * Shapley values: `values[mask]` is what the parts in `mask` do together (0 for none), and a part's
 * share is the average of what it adds over every order in which the parts could be added. As
 * numerators over `count!`, so that nothing is rounded here.
 */
export function shapley(values: readonly bigint[], count: number): { numerators: bigint[]; denominator: bigint } {
  const factorial = (n: number): bigint => (n < 2 ? 1n : BigInt(n) * factorial(n - 1));
  const size = (mask: number): number => (mask === 0 ? 0 : (mask & 1) + size(mask >> 1));
  const numerators = Array.from({ length: count }, (_, i) =>
    values.reduce((sum, value, mask) => {
      if ((mask & (1 << i)) !== 0) return sum;
      const before = size(mask);
      return sum + factorial(before) * factorial(count - 1 - before) * (values[mask | (1 << i)]! - value);
    }, 0n),
  );
  return { numerators, denominator: factorial(count) };
}

/** What each changed part does alone and its share of the whole, on the paths that decide. */
async function partsOf(field: Field, plan: Combined, choice: Combined, deciding: ReadonlyMap<string, Track>, check: number): Promise<CombinedFindings["parts"]> {
  const { run } = field;
  const parts = changedParts(plan, choice);
  const naive = deciding.get(field.naiveKey)!;
  const amount = amountOf(field.objective);
  const tracks: Track[] = [];
  for (const version of versions(plan, choice, parts)) {
    let track = deciding.get(candidateKey(version));
    if (track === undefined) {
      const { patch, settings } = candidateChange(version, run.frozen.source.settings);
      const resolved = resolvedPlan(run.deps.resolve(patch, settings));
      if ("issue" in resolved) return [];
      track = run.sampled ? run.freshTrack(resolved.input, check) : run.track(resolved.input);
      if ((await scoredOr(run, track)) !== undefined) return [];
    }
    tracks.push(track);
  }
  const pairs = tracks.map((track) => run.pair(naive, track, amount));
  const whole = tracks.length - 1;
  const share = (values: bigint[]) => {
    const { numerators, denominator } = shapley(values, parts.length);
    return wholeShares(numerators, denominator);
  };
  const futures = share(pairs.map(({ counts }) => BigInt(counts.won - counts.lost)));
  const amounts = share(pairs.map(({ amounts: { mean } }) => BigInt(dollarsToCents(mean))));
  return parts.map((part, i) => ({
    part,
    alone: pairView(pairs[1 << i]!, Z95),
    added: pairView(run.pair(tracks[whole ^ (1 << i)]!, tracks[whole]!, amount), Z95),
    futures: Number(futures[i]!),
    amount: amounts[i]!.toString(),
  }));
}

/** Runs a plan at the full count; the engine's message when it cannot run. */
async function scoredOr(run: StudyRun, track: Track): Promise<string | undefined> {
  try {
    await run.extend(track, run.full);
    return undefined;
  } catch (error) {
    if (!(error instanceof EngineInputError)) throw error;
    return error.message;
  }
}

/** The choice against the plan once more, both under another assumption, on the paths that decide. */
async function conditionsOf(field: Field, deciding: ReadonlyMap<string, Track>, winner: ScoredEntry): Promise<CombinedFindings["conditions"]> {
  const { run } = field;
  if (winner.key === field.naiveKey) return [];
  const withoutCharges = (input: SimInput) => {
    const { irmaa, aca, stateTax } = input.settings.charges;
    if (!irmaa && aca === "off" && !stateTax) return { reason: "no_charges" as const };
    const { irmaa: noIrmaa, aca: noAca, stateTax: noState } = chargesOff();
    return { input: { ...input, settings: { ...input.settings, charges: { ...input.settings.charges, irmaa: noIrmaa, aca: noAca, stateTax: noState } } } };
  };
  const changes: readonly [CombinedCondition, (input: SimInput) => ReturnType<typeof shifted>][] = [
    ["returns_up", (input) => shifted(input, SHIFT_BP)],
    ["returns_down", (input) => shifted(input, -SHIFT_BP)],
    ["charges_off", withoutCharges],
  ];
  run.begin("confirm", 2 * changes.length * run.full);
  const out: CombinedFindings["conditions"] = [];
  for (const [condition, change] of changes) {
    const pair = [deciding.get(field.naiveKey)!, deciding.get(winner.key)!].map((track) => change(track.input));
    const tracks: Track[] = [];
    let failed: string | undefined;
    let reason: string | undefined;
    for (const changed of pair) {
      if ("reason" in changed) reason = changed.reason;
      else if ("invalid" in changed) failed ??= changed.invalid;
      else {
        const track = run.track(changed.input);
        failed ??= await scoredOr(run, track);
        tracks.push(track);
      }
    }
    if (reason !== undefined) out.push({ condition, status: "not_applicable", reason });
    else if (failed !== undefined) out.push({ condition, status: "invalid", reason: failed });
    else out.push({ condition, status: "scored", pair: pairView(run.pair(tracks[0]!, tracks[1]!, amountOf(field.objective)), Z95) });
  }
  return out;
}
