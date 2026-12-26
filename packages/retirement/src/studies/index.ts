/**
 * @meridian/retirement/studies: one question about one plan, answered with many small runs on the
 * same futures (Phase 5 optimizers.md). Pure: the scorer (`SimPool.score`), the resolver and the
 * progress callback are handed in, so a study has no clock, no threads and no state of its own.
 */

import type { StudyInput, StudyNote, StudyResult } from "@meridian/shared";
import { claimingCandidates, claimsOnFixedLife, conversionSteps, conversionWindow, isConversion, listOf, orderCandidates, rothCandidates } from "./candidates.js";
import { combinedStudy } from "./combined.js";
import { compareCandidates, type ComparisonResult } from "./driver.js";
import { solveEarliestRetirement } from "./earliestRetirement.js";
import { stateModule } from "../tax/charges/index.js";
import { solveSafeSpending } from "./safeSpending.js";
import { measureSensitivity } from "./sensitivity.js";
import { StudyRun } from "./track.js";
import type { StudyDeps } from "./types.js";

export type { PathRange, StudyDeps, StudyProgress } from "./types.js";
export { freshSeed, MAX_STUDY_PATHS, MIN_STUDY_PATHS } from "./track.js";

const ROTH_SCREEN_PATHS = 2_000;
const ROTH_FINALISTS = 6;
const CLAIMING_SCREEN_PATHS = 4_000;

type Outcome = Partial<ComparisonResult> & Pick<StudyResult, "answer" | "combined"> & { notes?: StudyNote[] };

async function rothStudy(run: StudyRun, frozen: Extract<StudyInput, { kind: "roth_conversion" }>): Promise<Outcome> {
  const window = conversionWindow(frozen);
  const steps = conversionSteps(frozen, window);
  const result = await compareCandidates(run, {
    list: rothCandidates(frozen, window),
    objective: frozen.params.objective,
    screenPaths: ROTH_SCREEN_PATHS,
    finalists: ROTH_FINALISTS,
    refine: { near: ({ label }) => listOf(isConversion(label) ? steps.near(label) : []), fine: ({ label }) => listOf(isConversion(label) ? steps.fine(label) : []) },
  });
  if (window.birthYears.length === 0) return { ...result, reasons: [{ code: "no_pre_tax", data: {} }, ...result.reasons] };
  if (window.years === 0) return { ...result, reasons: [{ code: "no_window", data: { fromYear: window.fromYear, lastAge: window.lastAge } }, ...result.reasons] };
  return result;
}

async function claimingStudy(run: StudyRun, frozen: Extract<StudyInput, { kind: "claiming" }>): Promise<Outcome> {
  const list = claimingCandidates(frozen);
  const result = await compareCandidates(run, { list, objective: frozen.params.objective, screenPaths: CLAIMING_SCREEN_PATHS, finalists: 5 });
  const notes: StudyNote[] = [...(list.specs.length === 1 ? (["no_claiming_choice"] as const) : []), ...(claimsOnFixedLife(frozen) ? (["fixed_life_expectancy"] as const) : [])];
  return { ...result, notes };
}

function answerOf(run: StudyRun, frozen: StudyInput): Promise<Outcome> {
  switch (frozen.kind) {
    case "withdrawal_order":
      return compareCandidates(run, { list: orderCandidates(frozen.source.settings), objective: "after_tax_wealth" });
    case "roth_conversion":
      return rothStudy(run, frozen as Extract<StudyInput, { kind: "roth_conversion" }>);
    case "claiming":
      return claimingStudy(run, frozen as Extract<StudyInput, { kind: "claiming" }>);
    case "combined":
      return combinedStudy(run, frozen as Extract<StudyInput, { kind: "combined" }>);
    case "safe_spending":
      return solveSafeSpending(run, frozen.params.targetBp).then((answer) => ({ answer }));
    case "earliest_retirement":
      return solveEarliestRetirement(run, frozen.params).then((answer) => ({ answer, notes: ["claiming_ages_unchanged"] }));
    case "sensitivity":
      return measureSensitivity(run).then((answer) => ({ answer }));
  }
}

/** What the driver must say about its fresh paths (§4). */
function samplingNotes(run: StudyRun, { base, kind }: StudyInput): StudyNote[] {
  if (!run.sampled) return ["no_sampling"];
  const market = base.settings.returnModel.kind;
  return kind !== "sensitivity" && (market === "historical" || market === "fixed") ? ["fresh_lifetimes_only"] : [];
}

/** The charges the engine computes for this plan, by the run summary's rule: a state without a module has no tax. */
function modelledCharges({ base }: StudyInput): StudyResult["chargesModelled"] {
  const { irmaa, aca, stateTax } = base.settings.charges;
  return { irmaa, aca: aca !== "off", stateTax: stateTax && stateModule(base.household.state) !== undefined };
}

/** Runs a study. The same frozen input and engine version give the same result, byte for byte, for any thread count. */
export async function runStudy(frozen: StudyInput, deps: StudyDeps): Promise<StudyResult> {
  const run = new StudyRun(frozen, deps);
  const { reasons = [], notes = [], answer, ...comparison } = await answerOf(run, frozen);
  run.finish();
  return {
    schemaVersion: 1,
    kind: frozen.kind,
    candidates: [],
    ...comparison,
    heirTaxBp: run.heirTaxBp,
    chargesModelled: modelledCharges(frozen),
    digest: run.digest(),
    ...(answer === undefined ? {} : { answer }),
    reasons,
    notes: [...samplingNotes(run, frozen), ...notes],
  };
}
