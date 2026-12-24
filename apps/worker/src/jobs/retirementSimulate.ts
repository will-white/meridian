import { beginSimRun, cancelSimRun, completeSimRun, failSimRun, releaseSimRun, reportSimProgress, SimRunResultError, storedPercentilePaths, type JobRow } from "@meridian/db";
import { DATA_VERSION, ENGINE_VERSION, simulatePath } from "@meridian/retirement";
import { runSimulation, type SimOutput, type SimProgress } from "@meridian/retirement/node";
import { upgradeSimInput, type SimInput, type YearTable } from "@meridian/shared";
import { retirementConfigOf, type RetirementConfig } from "../env.js";
import type { JobContext, SimEngine } from "./context.js";
import { engineFailure, failWork, payloadId, readInput, runPlannerJob, withHeartbeat, type PlannerWork, type Unfinished } from "./retirementWork.js";

/**
 * The `retirement.simulate` job (docs/design/phase-4/inputs-and-data.md §6.3; seams C7, C8, C10).
 *
 * Queued by `requestRun` only, one job per run (payload `{ runId, dedupeKey }`, two attempts):
 *
 * 1. Crash guard: an attempt beyond the job's last one fails the run `worker_crashed`.
 * 2. Claim (`beginSimRun`): a run whose cancellation was asked is cancelled instead, and the job
 *    skips; a run left `running` by an attempt that died restarts from path 0.
 * 3. Checks: a run frozen under another data version fails `data_version_changed`, a stored input
 *    that does not parse `bad_input` (retrying cannot help either).
 * 4. Run: `runSimulation` with `RETIREMENT_THREADS` (the bundled `dist/simThread.js`, or inline),
 *    the abort signal and `maxRunMs` from `RETIREMENT_RUN_MAX_MS` (the one timer, C7). Progress is
 *    written at most once a second, one write at a time; a write that finds the cancellation asked
 *    (or the run no longer running) aborts the run.
 * 5. The seven stored percentiles (C8): each distinct path is re-simulated alone with
 *    `simulatePath`, and its ending wealth and depletion year must equal the series' values
 *    (`not_reproducible` otherwise; the engine is deterministic, so a retry cannot help).
 * 6. Finish: `completeSimRun` with the series, the summary, the fan and the year tables.
 *
 * What an error means for the run is in `retirementWork.ts`, shared with the study job.
 */

/** The real engine, unless the context injects another. */
export const RETIREMENT_ENGINE: SimEngine = { ENGINE_VERSION, DATA_VERSION, runSimulation, simulatePath };

export type RetirementSimulateOutcome = { runId: string } & ({ outcome: "done"; paths: number; successPaths: number; elapsedMs: number; threads: number } | Unfinished);

/**
 * The stored percentiles' year tables (C8), one per distinct path, each checked against the run's
 * series. Returns the tables, or the first disagreement.
 */
function storedTables(sim: SimEngine, input: SimInput, output: SimOutput): { tables: YearTable[] } | { mismatch: string } {
  const tables: YearTable[] = [];
  const done = new Set<number>();
  for (const { percentile, pathIndex } of storedPercentilePaths(output.endingRealCents, output.depletionYear)) {
    if (done.has(pathIndex)) continue;
    done.add(pathIndex);
    const path = sim.simulatePath(input, pathIndex);
    const ending = output.endingRealCents[pathIndex]!;
    const depletion = output.depletionYear[pathIndex]!;
    if (path.pathIndex !== pathIndex || path.table.pathIndex !== pathIndex || path.endingRealCents !== ending || path.depletionYear !== depletion) {
      return {
        mismatch:
          `Path ${pathIndex} (percentile ${percentile}) re-simulated alone ends at ${path.endingRealCents} cents with depletion year ${path.depletionYear}; ` +
          `the run's series hold ${ending} and ${depletion}.`,
      };
    }
    tables.push(path.table);
  }
  return { tables };
}

/** Steps 2 to 6 once the crash guard has passed. */
async function simulateRun(ctx: JobContext, job: JobRow, work: PlannerWork, settings: RetirementConfig) {
  const sim = ctx.sim ?? RETIREMENT_ENGINE;
  const runId = work.id;
  const keep = { keep: settings.keepRuns };

  const begun = await beginSimRun(ctx.db, runId, { engineVersion: sim.ENGINE_VERSION, threads: settings.threads }, keep);
  if (begun.skipped) return { outcome: "skipped" as const };
  const read = await readInput(work, begun.dataVersion, sim.DATA_VERSION, () => upgradeSimInput(begun.input));
  if ("unfinished" in read) return read.unfinished;
  const { input } = read;

  const ran = await withHeartbeat(
    ctx,
    work,
    (p: SimProgress) => reportSimProgress(ctx.db, runId, p.donePaths, p.totalPaths),
    (signal, onProgress) =>
      sim.runSimulation(input, { threads: settings.threads, ...(settings.threadEntry === null ? {} : { threadEntry: settings.threadEntry }), signal, maxRunMs: settings.runMaxMs, onProgress }),
  );
  if ("unfinished" in ran) return ran.unfinished;
  const { output } = ran;

  let stored: ReturnType<typeof storedTables>;
  try {
    stored = storedTables(sim, input, output);
  } catch (err) {
    return engineFailure(ctx, work, err);
  }
  if ("mismatch" in stored) return failWork(work, "not_reproducible", stored.mismatch);

  try {
    if (!(await completeSimRun(ctx.db, runId, { ...output, tables: stored.tables }, keep))) return { outcome: "skipped" as const };
  } catch (err) {
    if (!(err instanceof SimRunResultError)) throw err;
    return failWork(work, err.code, err.message);
  }
  const { paths, successPaths, timing } = output;
  const elapsedMs = Math.round(timing.elapsedMs);
  ctx.log.info(`[retirement] run ${runId} (job ${job.id}): ${successPaths} of ${paths} paths funded, ${elapsedMs} ms on ${timing.threads === 0 ? "the job's thread" : `${timing.threads} threads`}`);
  return { outcome: "done" as const, paths, successPaths, elapsedMs, threads: timing.threads };
}

export async function runRetirementSimulateJob(ctx: JobContext, job: JobRow): Promise<RetirementSimulateOutcome> {
  const runId = payloadId(job, "runId");
  const settings = retirementConfigOf(ctx.config);
  const keep = { keep: settings.keepRuns };
  const work: PlannerWork = {
    noun: "run",
    id: runId,
    maxMs: settings.runMaxMs,
    maxMsSetting: "RETIREMENT_RUN_MAX_MS",
    fail: (code, message) => failSimRun(ctx.db, runId, code, message, keep),
    cancel: () => cancelSimRun(ctx.db, runId, keep),
    release: () => releaseSimRun(ctx.db, runId, keep),
  };
  return { runId, ...(await runPlannerJob(ctx, job, work, () => simulateRun(ctx, job, work, settings))) };
}
