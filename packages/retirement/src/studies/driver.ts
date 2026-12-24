import type { PlanIssue, ResolveResult, SimInput, StudyCandidate, StudyConfirm, StudyObjective, StudyResult, StudyStage } from "@meridian/shared";
import { Z95, TIE_Z } from "@meridian/shared";
import { EngineInputError } from "../errors.js";
import { type CandidateList, type CandidateSpec, changeOf } from "./candidates.js";
import { amountOf, breakEvenHeirBp, eligibleKeys, explain, pickWinner, ranked, verdictOf, type Scored } from "./selection.js";
import { pairView, type StudyRun, type Track } from "./track.js";

/** The stages of a comparison (optimizers.md §4): screen, refine, final, confirm. */

interface Entry extends CandidateSpec {
  readonly track?: Track;
  issue?: PlanIssue;
  stage?: StudyStage;
}
type ScoredEntry = Entry & Scored & { stage: StudyStage };

const isScored = (e: Entry): e is ScoredEntry => e.stage !== undefined;

/** The plan a resolve gave, or the first error that stopped it. */
export function resolvedPlan({ input, issues }: ResolveResult): { input: SimInput } | { issue: PlanIssue } {
  const issue = issues.find((i) => i.severity === "error");
  if (issue !== undefined) return { issue };
  if (input === undefined) throw new Error("a plan without errors did not resolve");
  return { input };
}

export interface ComparisonPlan {
  readonly list: CandidateList;
  readonly objective: StudyObjective;
  /** Paths of the first look; none: every candidate gets the full count at once. */
  readonly screenPaths?: number;
  /** How many of the best go on to the full count. */
  readonly finalists?: number;
  /** Variants of a good candidate, tried once for the best two. */
  readonly refine?: (spec: CandidateSpec) => readonly CandidateSpec[];
}

export type ComparisonResult = Pick<
  StudyResult,
  "objective" | "candidates" | "winnerKey" | "naiveKey" | "currentKey" | "confirm" | "verdict" | "reasons" | "breakEvenHeirBp"
>;

export async function compareCandidates(run: StudyRun, plan: ComparisonPlan): Promise<ComparisonResult> {
  const { objective, list } = plan;
  const amount = amountOf(objective);
  const { settings } = run.frozen.source;
  const entries: Entry[] = [];

  /** Scores one candidate after another up to `paths`; one that cannot run is listed with its issue. */
  const scoreAll = async (some: readonly Entry[], stage: StudyStage, paths: number): Promise<void> => {
    for (const e of some) {
      if (e.track === undefined || e.issue !== undefined) continue;
      try {
        await run.extend(e.track, paths);
        e.stage = stage;
      } catch (error) {
        if (!(error instanceof EngineInputError)) throw error;
        e.issue = { code: error.code, severity: "error", path: "settings", message: error.message };
      }
    }
  };
  const add = (specs: readonly CandidateSpec[]): Entry[] => {
    const known = new Set(entries.map((e) => e.key));
    const added = specs
      .filter((s) => !known.has(s.key))
      .map((spec): Entry => {
        const { patch, settings: changed } = changeOf(spec, settings);
        const plan = resolvedPlan(run.deps.resolve(patch, changed));
        return "issue" in plan ? { ...spec, issue: plan.issue } : { ...spec, track: run.track(plan.input) };
      });
    entries.push(...added);
    return added;
  };
  const scored = (): ScoredEntry[] => entries.filter(isScored);
  const must = (key: string): ScoredEntry => {
    const e = entries.find((c) => c.key === key)!;
    // The plan as it stands resolved when the study was asked for, and the naive plan takes away from it only.
    if (!isScored(e)) throw new EngineInputError(e.issue?.code ?? "study_plan_invalid", e.issue?.message ?? `the plan ${key} was not scored`);
    return e;
  };
  /** The best by the objective that may be recommended. */
  const best = (count: number, of: (e: ScoredEntry) => boolean = () => true): ScoredEntry[] => {
    const naive = must(list.naiveKey);
    const eligible = eligibleKeys(run, naive, scored(), objective);
    return ranked(run, naive, scored().filter((e) => eligible.has(e.key) && of(e)), objective).slice(0, count);
  };

  const first = add(list.specs);
  const { full } = run;
  const confirmBudget = run.sampled ? 4 * full : 0;
  if (plan.screenPaths === undefined) {
    run.begin("fixed", first.length * full + confirmBudget);
    await scoreAll(first, "fixed", full);
  } else {
    const n1 = run.upTo(plan.screenPaths);
    const finalists = plan.finalists ?? 4;
    const finalBudget = (finalists + 2) * (full - n1) + confirmBudget;
    run.begin("screen", (first.length + (plan.refine === undefined ? 0 : 8)) * n1 + finalBudget);
    await scoreAll(first, "screen", n1);
    if (plan.refine !== undefined) {
      const variants = add(best(2, (e) => plan.refine!(e).length > 0).flatMap((e) => plan.refine!(e)));
      run.begin("refine", variants.length * n1 + finalBudget);
      await scoreAll(variants, "refine", n1);
    }
    const chosen = new Set([must(list.naiveKey), must(list.currentKey), ...best(finalists)]);
    const going = entries.filter((e) => chosen.has(e as ScoredEntry));
    run.begin("final", going.length * (full - n1) + confirmBudget);
    await scoreAll(going, "final", full);
  }

  const naive = must(list.naiveKey);
  const current = must(list.currentKey);
  const all = scored();
  const finalists = all.filter((e) => e.track.paths === full);
  const selection = pickWinner(run, all, finalists, naive, objective);
  const { winner, tied, eligible } = selection;

  let confirm: StudyConfirm | undefined;
  let decisive = { naive: naive.track, winner: winner.track };
  if (run.sampled) {
    const outside = finalists.filter((e) => eligible.has(e.key) && !tied.has(e.key) && e !== naive && e !== current);
    const runnerUp = ranked(run, naive, outside, objective)[0];
    const again = [...new Set([winner, naive, current, ...(runnerUp === undefined ? [] : [runnerUp])])];
    run.begin("confirm", again.length * full);
    const fresh = new Map<ScoredEntry, Track>();
    for (const e of again) {
      const track = run.freshTrack(e.track.input);
      fresh.set(e, track);
      await run.extend(track, full);
    }
    decisive = { naive: fresh.get(naive)!, winner: fresh.get(winner)! };
    const view = (e: ScoredEntry) => ({ score: fresh.get(e)!.score(), pair: pairView(run.pair(decisive.naive, fresh.get(e)!, amount), Z95) });
    confirm = {
      seed: decisive.winner.input.settings.seed,
      paths: full,
      winner: decisive.winner.score(),
      naive: decisive.naive.score(),
      pair: view(winner).pair,
      others: again.filter((e) => e !== winner && e !== naive).map((e) => ({ key: e.key, ...view(e) })),
    };
  }

  const pair = run.pair(decisive.naive, decisive.winner, amount);
  const verdict = winner === naive ? "naive_best" : verdictOf(pair, objective);
  const breakEven = winner === naive || run.frozen.kind === "claiming" ? undefined : breakEvenHeirBp(decisive.naive, decisive.winner);
  const candidates = entries.map((e): StudyCandidate => {
    const { key, label } = e;
    if (!isScored(e)) return { key, label, status: "invalid", ...(e.issue === undefined ? {} : { issue: e.issue }), eligible: false, tied: false };
    const base = { key, label, status: "scored" as const, stage: e.stage, score: e.track.score(), eligible: eligible.has(key), tied: tied.has(key) };
    return e === naive ? base : { ...base, vsNaive: pairView(run.pair(naive.track, e.track, amount), TIE_Z) };
  });
  return {
    objective,
    candidates,
    winnerKey: winner.key,
    naiveKey: naive.key,
    currentKey: current.key,
    ...(confirm === undefined ? {} : { confirm }),
    verdict,
    reasons: explain(run, { list: all, naive, current, selection, objective, verdict, fresh: confirm === undefined ? undefined : pair }),
    ...(breakEven === undefined ? {} : { breakEvenHeirBp: breakEven }),
  };
}
