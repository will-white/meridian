import type { ResolveResult, RunSettings, SimInput, StudyStage } from "@meridian/shared";
import type { PathScores } from "../score.js";

/**
 * What a study needs from outside (optimizers.md §3.6, §4). The driver is pure: it reads no clock
 * and starts no thread, so the same frozen input gives the same `StudyResult` byte for byte.
 */

export interface PathRange {
  readonly from: number;
  readonly to: number;
}

export interface StudyProgress {
  readonly donePaths: number;
  /** The budget still expected; it may fall when a search ends early. Equal to `donePaths` at the end. */
  readonly totalPaths: number;
  readonly stage: StudyStage;
}

export interface StudyDeps {
  /** Runs the paths of a plan (`SimPool.score`): path k depends on the input and k only, so two ranges join without a seam. An `EngineInputError` marks a candidate invalid; any other error fails the study. */
  score(input: SimInput, range: PathRange): Promise<PathScores>;
  /** The engine's own path count for an input (`prepare(input).paths`): the historical and the fixed model decide it themselves. */
  paths(input: SimInput): number;
  /** The scenario's effective document with a merge patch and other settings, resolved again (`createStudyResolver`); pure. */
  resolve(patch: Record<string, unknown>, settings?: RunSettings): ResolveResult;
  onProgress(p: StudyProgress): void;
}
