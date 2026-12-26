import type { PlanIssue, ResolveResult, SimInput, StudyCandidate, StudyConfirm, StudyObjective, StudyResult, StudyStage, StudyVerdict } from "@meridian/shared";
import { RESERVE_Z, Z95, TIE_Z } from "@meridian/shared";
import { EngineInputError } from "../errors.js";
import { type CandidateList, type CandidateSpec, changeOf, ruleFamily } from "./candidates.js";
import { amountOf, breakEvenHeirBp, eligibleKeys, explain, pickWinner, ranked, verdictOf, type Scored, type Selection } from "./selection.js";
import { type Pair, pairView, type StudyRun, type Track } from "./track.js";

/** The stages of a comparison (optimizers.md §4): screen, refine, final, confirm. */

export interface Entry extends CandidateSpec {
  readonly track?: Track;
  issue?: PlanIssue;
  stage?: StudyStage;
}
export type ScoredEntry = Entry & Scored & { stage: StudyStage };

const isScored = (e: Entry): e is ScoredEntry => e.stage !== undefined;

/** The plan a resolve gave, or the first error that stopped it. */
export function resolvedPlan({ input, issues }: ResolveResult): { input: SimInput } | { issue: PlanIssue } {
  const issue = issues.find((i) => i.severity === "error");
  if (issue !== undefined) return { issue };
  if (input === undefined) throw new Error("a plan without errors did not resolve");
  return { input };
}

/** The candidates of a comparison, scored one after another, and which of them are ahead. */
export class Field {
  private readonly byKey: Map<string, Entry>;

  constructor(
    readonly run: StudyRun,
    readonly objective: StudyObjective,
    readonly naiveKey: string,
    readonly entries: Entry[] = [],
  ) {
    this.byKey = new Map(entries.map((e) => [e.key, e]));
  }

  /** Adds those that are new, at most `limit`. */
  add(specs: readonly CandidateSpec[], limit = Infinity): Entry[] {
    const added: Entry[] = [];
    for (const spec of specs) {
      if (added.length >= limit) break;
      if (this.byKey.has(spec.key)) continue;
      const { patch, settings } = changeOf(spec, this.run.frozen.source.settings);
      const plan = resolvedPlan(this.run.deps.resolve(patch, settings));
      const entry: Entry = "issue" in plan ? { ...spec, issue: plan.issue } : { ...spec, track: this.run.track(plan.input) };
      this.byKey.set(spec.key, entry);
      added.push(entry);
    }
    this.entries.push(...added);
    return added;
  }

  /** Scores one candidate after another up to `paths`; one that cannot run is listed with its issue. */
  async score(some: readonly Entry[], stage: StudyStage, paths: number): Promise<void> {
    for (const e of some) {
      if (e.track === undefined || e.issue !== undefined) continue;
      try {
        await this.run.extend(e.track, paths);
        e.stage = stage;
      } catch (error) {
        if (!(error instanceof EngineInputError)) throw error;
        e.issue = { code: error.code, severity: "error", path: "settings", message: error.message };
      }
    }
  }

  scored(): ScoredEntry[] {
    return this.entries.filter(isScored);
  }

  /** Those of `specs` the field holds with a score. */
  find(specs: readonly CandidateSpec[]): ScoredEntry[] {
    return specs.flatMap(({ key }) => this.byKey.get(key) ?? []).filter(isScored);
  }

  /** Takes in candidates another field scored, and puts them all in order again when one is new. */
  adopt(some: readonly ScoredEntry[], arrange: Reserves["arrange"]): void {
    const added = some.filter((e) => !this.byKey.has(e.key));
    if (added.length === 0) return;
    for (const e of added) this.byKey.set(e.key, e);
    const invalid = this.entries.filter((e) => !isScored(e));
    this.entries.splice(0, this.entries.length, ...arrange([...this.scored(), ...added]), ...invalid);
  }

  /** Puts what was added after the first `count` in order of merit, invalid ones last: none is simpler than another, so of a tie the best stands first. */
  rankAfter(count: number): void {
    const later = this.entries.slice(count);
    const merit = this.leading(Infinity, later.filter(isScored));
    this.entries.splice(count, later.length, ...merit, ...later.filter((e) => !isScored(e)));
  }

  must(key: string): ScoredEntry {
    const e = this.byKey.get(key)!;
    // The plan as it stands resolved when the study was asked for, and the naive plan takes away from it only.
    if (!isScored(e)) throw new EngineInputError(e.issue?.code ?? "study_plan_invalid", e.issue?.message ?? `the plan ${key} was not scored`);
    return e;
  }

  /** The best by the objective that may be recommended. */
  best(count: number, of: readonly ScoredEntry[] = this.scored()): ScoredEntry[] {
    const naive = this.must(this.naiveKey);
    const eligible = eligibleKeys(this.run, naive, of, this.objective);
    return ranked(this.run, naive, of.filter((e) => eligible.has(e.key)), this.objective).slice(0, count);
  }

  /**
   * The best that fund no fewer futures than the naive plan on the paths they have. A choice that lost
   * a few of 1,000 futures and won none is still allowed there, and too often refused on the full count.
   */
  safest(count: number, of: readonly ScoredEntry[] = this.scored()): ScoredEntry[] {
    const naive = this.must(this.naiveKey).track;
    return this.leading(count, of.filter((e) => !losesFutures(this.run.pair(naive, e.track, amountOf(this.objective)))));
  }

  /** The best by the objective whether or not they may be recommended. */
  leading(count: number, of: readonly ScoredEntry[] = this.scored()): ScoredEntry[] {
    return ranked(this.run, this.must(this.naiveKey), of, this.objective).slice(0, count);
  }
}

/** Of plans that did the same in every future, the first: two rules with ceilings that never bind apart are one choice. */
export function distinct(list: readonly ScoredEntry[], count: number): ScoredEntry[] {
  const out: ScoredEntry[] = [];
  for (const e of list) {
    if (out.length >= count) break;
    if (!out.some((o) => sameFutures(o.track, e.track))) out.push(e);
  }
  return out;
}

const losesFutures = ({ counts }: Pair): boolean => counts.lost > counts.won;

/** How many more go on to the full count at a time, and how often. */
const MORE = 4;
const MAX_ROUNDS = 6;
/** A rule refused in this many forms, and allowed in none, is not tried in another. */
const GIVEN_UP = 3;

/**
 * Good rules often share one ceiling, and what refuses one of them on the full count, a few futures
 * funded less, refuses them all: the first look has too few futures to see it. So while one of `known`
 * that was not run there is ahead of the best that stands (or of the naive plan, when none does), the
 * next go: one of each other rule first, and always the best that loses no future.
 * `after` is what the study still expects to run then.
 */
export async function holdOnFull(field: Field, known: readonly ScoredEntry[], after: number): Promise<void> {
  const { run, objective } = field;
  // More futures funded is that goal itself: nothing is refused.
  if (objective === "success") return;
  const { full } = run;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const there = field.scored().filter((e) => e.track.paths >= full);
    const stands = field.best(Infinity, there);
    const best = stands[0]!;
    const tried = new Map<string, number>();
    for (const e of there) tried.set(ruleFamily(e.label), (tried.get(ruleFamily(e.label)) ?? 0) + 1);
    const allowed = new Set(stands.map((e) => ruleFamily(e.label)));
    const givenUp = (family: string) => !allowed.has(family) && (tried.get(family) ?? 0) >= GIVEN_UP;
    const ahead = known.filter((e) => e.track.paths < full && !givenUp(ruleFamily(e.label)) && run.pair(best.track, e.track, amountOf(objective)).amounts.mean > 0);
    const waiting = distinct([...there, ...field.best(Infinity, ahead)], Infinity).filter((e) => e.track.paths < full);
    const next = new Set(field.safest(1, waiting));
    for (const others of [true, false]) {
      for (const e of waiting) {
        if (next.size >= MORE) break;
        const family = ruleFamily(e.label);
        if (others ? tried.has(family) : givenUp(family)) continue;
        tried.set(family, (tried.get(family) ?? 0) + 1);
        next.add(e);
      }
    }
    if (next.size === 0) return;
    run.begin("final", [...next].reduce((n, e) => n + full - e.track.paths, 0) + after);
    await field.score([...next], "final", full);
  }
}

function sameFutures(a: Track, b: Track): boolean {
  const n = Math.min(a.paths, b.paths);
  for (let k = 0; k < n; k++) if (a.afterTax[k] !== b.afterTax[k] || a.income[k] !== b.income[k] || a.success[k] !== b.success[k]) return false;
  return true;
}

export interface Climb {
  /** The choices one step from another. */
  readonly steps: (spec: CandidateSpec) => readonly CandidateSpec[];
  /** Only the candidates this holds for are stepped from; every one when absent. */
  readonly among?: (spec: CandidateSpec) => boolean;
  /** How many of the best to step from in a round, and how many of the leaders that fail too many futures: a smaller step of such a rule may not. */
  readonly beam: number;
  readonly beyond: number;
  readonly stage: StudyStage;
  readonly paths: number;
  /** The most candidates the field may hold. */
  readonly limit: number;
  /** Paths the study still expects to run after this climb. */
  readonly after: number;
}

/** Steps from the best candidates to their neighbours, round after round, until none of the best has a neighbour left to try. */
export async function climb(field: Field, o: Climb): Promise<void> {
  const left = new Set<string>();
  for (;;) {
    // Only those with the climb's own count compare fairly.
    const known = field.scored().filter((e) => e.track.paths >= o.paths && (o.among?.(e) ?? true));
    const at = [...distinct(field.best(known.length, known), o.beam), ...field.leading(o.beyond, known)].filter((e) => !left.has(e.key));
    if (at.length === 0) return;
    for (const e of at) left.add(e.key);
    const added = field.add(at.flatMap(o.steps), o.limit - field.entries.length);
    field.run.begin(o.stage, added.length * o.paths + o.after);
    await field.score(added, o.stage, o.paths);
    if (field.entries.length >= o.limit) return;
  }
}

/** A search around the good candidates of the first look. */
export interface Refinement {
  readonly near: Climb["steps"];
  /** Small steps from the best one, last. */
  readonly fine: Climb["steps"];
}

/** The refinement steps from the two best at a time and from the leader; it ends long before the limit on any plan tried. */
const BEAM = 2;
const BEYOND = 1;
const MAX_REFINED = 160;
/** Variants a progress bar expects before any is known. */
const EXPECTED_VARIANTS = 45;

export interface ComparisonPlan {
  readonly list: CandidateList;
  readonly objective: StudyObjective;
  /** Paths of the first look; none: every candidate gets the full count at once. */
  readonly screenPaths?: number;
  /** How many of the best go on to the full count. */
  readonly finalists?: number;
  readonly refine?: Refinement;
}

export type ComparisonResult = Pick<
  StudyResult,
  "objective" | "candidates" | "winnerKey" | "naiveKey" | "currentKey" | "confirm" | "verdict" | "reasons" | "breakEvenHeirBp"
>;

export async function compareCandidates(run: StudyRun, plan: ComparisonPlan): Promise<ComparisonResult> {
  const { objective, list, refine } = plan;
  const field = new Field(run, objective, list.naiveKey);
  const first = field.add(list.specs);
  const { full } = run;
  const confirmBudget = run.sampled ? 4 * full : 0;
  if (plan.screenPaths === undefined) {
    run.begin("fixed", first.length * full + confirmBudget);
    await field.score(first, "fixed", full);
  } else {
    const n1 = run.upTo(plan.screenPaths);
    const finalists = plan.finalists ?? 4;
    const after = (finalists + 2) * (full - n1) + confirmBudget;
    run.begin("screen", (first.length + (refine === undefined ? 0 : EXPECTED_VARIANTS)) * n1 + after);
    await field.score(first, "screen", n1);
    if (refine !== undefined) {
      const around = { stage: "refine", paths: n1, limit: Math.max(MAX_REFINED, first.length), after } as const;
      await climb(field, { ...around, steps: refine.near, beam: BEAM, beyond: BEYOND });
      await climb(field, { ...around, steps: refine.fine, beam: 1, beyond: 0 });
      field.rankAfter(first.length);
    }
    const known = field.scored();
    const best = [...(refine === undefined ? field.best(finalists) : distinct(field.best(Infinity), finalists)), ...(objective === "success" ? [] : field.safest(1))];
    const chosen = new Set<Entry>([field.must(list.naiveKey), field.must(list.currentKey), ...best]);
    const going = field.entries.filter((e) => chosen.has(e));
    run.begin("final", going.length * (full - n1) + confirmBudget);
    await field.score(going, "final", full);
    await holdOnFull(field, known, confirmBudget);
  }
  return (await conclude(field, list.currentKey, { from: field, arrange: (some) => field.entries.filter((e): e is ScoredEntry => some.includes(e as ScoredEntry)) })).result;
}

// ---- Reserve choices ----

/**
 * How many more choices are checked when the first does not hold on fresh paths, and how many are
 * looked at at a time to choose each. The first check lets a choice without a gain pass once in 40, each of
 * these once in 400 (`RESERVE_Z`): together no more than 3 in 100, however the choices were found.
 */
const MAX_RESERVES = 2;
const CONTENDERS = 8;
/**
 * How many times others are looked at while none of them stands on the full count. The rules that gain
 * most may all lose the same futures; it takes a smaller one then, further down the list.
 */
const MAX_LOOKS = 4;
/** The futures lost on net a reserve may show per this many looked at, and only when no choice shows none. */
const PATHS_PER_LOST = 10_000;

/** Where a reserve choice comes from. */
export interface Reserves {
  /** Everything the search scored, on however many paths. */
  readonly from: Field;
  /** Puts choices in the order that breaks a tie, simpler before more complex. */
  readonly arrange: (some: readonly ScoredEntry[]) => readonly ScoredEntry[];
  /** The simpler versions a choice has to be worth more than. */
  readonly simpler?: (choice: CandidateSpec) => readonly CandidateSpec[];
}

/** One check on fresh paths: every plan that ran on them. */
type FreshTracks = Map<ScoredEntry, Track>;

/**
 * The next choice to check after those in `tried` failed theirs, with the plans it was compared with.
 *
 * It is chosen on every path seen so far, the full count and the paths of the failed checks: those
 * decided about other choices, and this one is judged on paths of its own afterwards. A choice that
 * leads by luck falls back here. Because a loss of a few futures is what refuses good rules, and a
 * check may miss it, a reserve must fund no fewer futures than the naive plan on all of these paths
 * (when none does, one fewer in 10,000), and gain in the middle future too. When none of those looked
 * at does, the next ones are, `MAX_LOOKS` times at most. None: nothing found that is clearly better
 * than the naive plan.
 */
async function nextReserve(field: Field, reserves: Reserves, tried: readonly ScoredEntry[], checks: readonly FreshTracks[], after: number): Promise<{ selection: Selection<ScoredEntry>; looked: ScoredEntry[] } | undefined> {
  const { run, objective } = field;
  const { from, arrange, simpler } = reserves;
  const { full } = run;
  const amount = amountOf(objective);
  const naive = field.must(field.naiveKey);
  const promising = ({ counts, amounts }: Pair, allowed = 0) => (objective === "success" ? counts.won > counts.lost : counts.lost - counts.won <= allowed && amounts.mean > 0);

  const open = from.scored().filter((e) => e !== naive && !tried.includes(e) && promising(run.pair(naive.track, e.track, amount)));
  // What did as a failed choice did in every future is the same choice.
  const waiting = distinct([...tried, ...from.best(Infinity, open)], Infinity).filter((e) => !tried.includes(e));
  const looked: ScoredEntry[] = [];
  const families = new Map<string, number>();
  const count = (e: ScoredEntry) => void families.set(ruleFamily(e.label), (families.get(ruleFamily(e.label)) ?? 0) + 1);
  for (const e of tried) count(e);
  /** The next to look at. One of each other rule first: what refused a rule refuses its neighbours. After the first time, none of a rule refused in `GIVEN_UP` forms. */
  const nextLook = (): ScoredEntry[] => {
    const again = looked.length > 0;
    const next: ScoredEntry[] = [];
    for (const others of [true, false]) {
      for (const e of waiting) {
        if (next.length >= CONTENDERS) break;
        const known = families.get(ruleFamily(e.label)) ?? 0;
        if (looked.includes(e) || (others ? known > 0 : again && known >= GIVEN_UP)) continue;
        count(e);
        next.push(e);
        looked.push(e);
      }
    }
    return next;
  };

  const everything = new Map<ScoredEntry, Track>();
  /** Runs them on every path seen so far; those that fall behind on the full count go no further. */
  const look = async (some: readonly ScoredEntry[]): Promise<void> => {
    run.begin("final", some.reduce((n, e) => n + full - e.track.paths, 0) + some.length * checks.length * full + after);
    await from.score(some, "final", full);
    for (const e of some) {
      if (e.track.paths < full || (e !== naive && !promising(run.pair(naive.track, e.track, amount), full / PATHS_PER_LOST))) continue;
      let all = e.track;
      for (const [i, check] of checks.entries()) {
        const track = check.get(e) ?? run.freshTrack(e.track.input, i);
        check.set(e, track);
        await run.extend(track, full);
        all = all.followedBy(track);
      }
      everything.set(e, all);
    }
  };
  /** Those that may be the reserve on every path seen: with no future lost on net, or else with one in `PATHS_PER_LOST`. */
  const standing = (): ScoredEntry[] => {
    const all = everything.get(naive)!;
    const allowing = (allowed: number) =>
      [...everything].flatMap(([e, track]) => {
        const pair = run.pair(all, track, amount);
        return e !== naive && promising(pair, allowed) && (objective === "success" || pair.amounts.median > 0) ? [e] : [];
      });
    const none = allowing(0);
    return none.length > 0 ? none : allowing(all.paths / PATHS_PER_LOST);
  };
  const pick = (): Selection<ScoredEntry> => {
    const list = [naive, ...arrange(standing())].map((e) => ({ key: e.key, entry: e, track: everything.get(e)! }));
    const { leader, winner, tied, eligible } = pickWinner(run, list, list, list[0]!, objective);
    return { leader: leader.entry, winner: winner.entry, tied, eligible };
  };

  for (let i = 0; i < MAX_LOOKS; i++) {
    const next = nextLook();
    if (next.length === 0) break;
    await look(i === 0 ? [naive, ...next] : next);
    if (standing().length > 0) break;
  }
  if (looked.length === 0) return undefined;
  let selection = pick();
  if (selection.winner === naive) return undefined;
  if (simpler !== undefined) {
    const specs = simpler(selection.leader);
    await from.score(from.add(specs), "final", full);
    const versions = from.find(specs).filter((e) => !tried.includes(e) && !everything.has(e));
    await look(versions);
    looked.push(...versions);
    selection = pick();
  }
  return selection.winner === naive ? undefined : { selection, looked: looked.filter((e) => e.track.paths === full) };
}

/** A comparison's answer and the plans on the paths that decide it: the fresh ones, or the full count where nothing is drawn. */
export interface Conclusion {
  readonly result: ComparisonResult;
  readonly winner: ScoredEntry;
  readonly deciding: ReadonlyMap<string, Track>;
  /** The number of the check whose fresh paths decide (`freshSeed`). */
  readonly check: number;
}

/**
 * Picks among the candidates on the full count, runs the pick again on fresh paths, and gives the
 * verdict with its reasons. A pick that does not hold there makes way for a reserve choice, checked
 * on other fresh paths by a stricter measure; when no reserve holds either, the first pick stands
 * as not confirmed.
 */
export async function conclude(field: Field, currentKey: string, reserves: Reserves, after = 0): Promise<Conclusion> {
  const { run, objective, entries } = field;
  const { full } = run;
  const amount = amountOf(objective);
  const naive = field.must(field.naiveKey);
  const current = field.must(currentKey);
  const all = field.scored();
  const finalists = all.filter((e) => e.track.paths === full);
  const first = pickWinner(run, all, finalists, naive, objective);

  const checks: FreshTracks[] = [];
  /** One choice, the naive and the current plan and the runner-up on the next fresh paths. */
  const checked = async (selection: Selection<ScoredEntry>, among: readonly ScoredEntry[]) => {
    const { winner, tied, eligible } = selection;
    const check = checks.length;
    const outside = among.filter((e) => eligible.has(e.key) && !tied.has(e.key) && e !== naive && e !== current);
    const runnerUp = ranked(run, naive, outside, objective)[0];
    const again = [...new Set([winner, naive, current, ...(runnerUp === undefined ? [] : [runnerUp])])];
    run.begin("confirm", again.length * full + after);
    const fresh: FreshTracks = new Map();
    checks.push(fresh);
    for (const e of again) {
      const track = run.freshTrack(e.track.input, check);
      fresh.set(e, track);
      await run.extend(track, full);
    }
    const against = (e: ScoredEntry) => run.pair(fresh.get(naive)!, fresh.get(e)!, amount);
    const pair = against(winner);
    const verdict = winner === naive ? "naive_best" : verdictOf(pair, objective, check === 0 ? Z95 : RESERVE_Z);
    return { check, selection, winner, again, fresh, pair, against, verdict };
  };

  let selection = first;
  let check = 0;
  let confirm: StudyConfirm | undefined;
  let decisive = { naive: naive.track, winner: first.winner.track };
  let deciding = new Map(finalists.map((e) => [e.key, e.track]));
  let verdict: StudyVerdict = first.winner === naive ? "naive_best" : verdictOf(run.pair(decisive.naive, decisive.winner, amount), objective);
  let failed: Awaited<ReturnType<typeof checked>>[] = [];
  if (run.sampled) {
    let decides = await checked(first, finalists);
    if (decides.verdict === "not_confirmed") {
      const tries = [decides];
      while (tries.length <= MAX_RESERVES) {
        const next = await nextReserve(field, reserves, tries.map((t) => t.winner), checks, 4 * full + after);
        if (next === undefined) break;
        field.adopt(next.looked, reserves.arrange);
        const reserve = await checked(next.selection, next.looked);
        tries.push(reserve);
        if (reserve.verdict !== "beats_naive") continue;
        decides = reserve;
        break;
      }
      failed = tries.filter((t) => t !== decides);
    }
    const { winner, again, fresh, against } = decides;
    ({ selection, check, verdict } = decides);
    deciding = new Map([...fresh].map(([e, track]) => [e.key, track]));
    decisive = { naive: fresh.get(naive)!, winner: fresh.get(winner)! };
    const view = (e: ScoredEntry) => ({ score: fresh.get(e)!.score(), pair: pairView(against(e), Z95) });
    confirm = {
      seed: decisive.winner.input.settings.seed,
      paths: full,
      winner: decisive.winner.score(),
      naive: decisive.naive.score(),
      pair: view(winner).pair,
      others: again.filter((e) => e !== winner && e !== naive).map((e) => ({ key: e.key, ...view(e) })),
      ...(failed.length === 0 ? {} : { failed: failed.map((t) => ({ key: t.winner.key, seed: t.fresh.get(t.winner)!.input.settings.seed, pair: pairView(t.pair, Z95) })) }),
    };
  }

  const { winner, tied } = selection;
  // Who may be recommended is said of every candidate, on the full count or the paths it has.
  const eligible = failed.length === 0 && check === 0 ? first.eligible : eligibleKeys(run, naive, field.scored(), objective);
  const pair = run.pair(decisive.naive, decisive.winner, amount);
  const breakEven = winner === naive || run.frozen.kind === "claiming" ? undefined : breakEvenHeirBp(decisive.naive, decisive.winner);
  const candidates = entries.map((e): StudyCandidate => {
    const { key, label } = e;
    if (!isScored(e)) return { key, label, status: "invalid", ...(e.issue === undefined ? {} : { issue: e.issue }), eligible: false, tied: false };
    const base = { key, label, status: "scored" as const, stage: e.stage, score: e.track.score(), eligible: eligible.has(key), tied: tied.has(key) };
    return e === naive ? base : { ...base, vsNaive: pairView(run.pair(naive.track, e.track, amount), TIE_Z) };
  });
  const notHeld = (confirm?.failed ?? []).map(({ key, seed, pair: { won, lost, meanDiff, seCents, medianDiff, successDistinct } }, i): StudyResult["reasons"][number] => ({
    code: "check_failed",
    // What refused it: `moreFail`, more futures without enough; `medianDiffCents`, a clear gain that the middle future has no part in; else no clear gain.
    data: { key, seed, moreFail: objective !== "success" && successDistinct && lost > won, won, lost, meanDiffCents: meanDiff, ...(seCents === undefined ? {} : { seCents }), ...(failed[i]!.verdict === "mixed" ? { medianDiffCents: medianDiff } : {}) },
  }));
  const reasons = explain(run, { list: field.scored(), naive, current, selection: { ...selection, eligible }, objective, verdict, fresh: confirm === undefined ? undefined : pair });
  const result: ComparisonResult = {
    objective,
    candidates,
    winnerKey: winner.key,
    naiveKey: naive.key,
    currentKey: current.key,
    ...(confirm === undefined ? {} : { confirm }),
    verdict,
    // Why another choice than the search's leader is named comes first.
    reasons: check === 0 ? [...reasons, ...notHeld] : [...notHeld, ...reasons],
    ...(breakEven === undefined ? {} : { breakEvenHeirBp: breakEven }),
  };
  return { result, winner, deciding, check };
}
