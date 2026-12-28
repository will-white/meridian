import { beginStudy, cancelStudy, completeStudy, failStudy, releaseStudy, reportStudyProgress, StudyResultError, type JobRow } from "@meridian/db";
import { prepare, realPlannerEnv } from "@meridian/retirement";
import { createSimPool, SimulationCancelledError } from "@meridian/retirement/node";
import { runStudy, type StudyProgress } from "@meridian/retirement/studies";
import { createStudyResolver, StudyInput } from "@meridian/shared";
import { retirementConfigOf, type RetirementConfig } from "../env.js";
import type { JobContext, StudyEngine } from "./context.js";
import { failWork, payloadId, readInput, runPlannerJob, withHeartbeat, type PlannerWork, type Unfinished } from "./retirementWork.js";

/**
 * The `retirement.study` job (docs/design/phase-5/optimizers.md §7), queued by `requestStudy` only,
 * one job per study (payload `{ studyId, dedupeKey }`, two attempts). It follows
 * `retirement.simulate`: crash guard, claim, version and parse checks, throttled heartbeat, and the
 * same meaning of errors (`retirementWork.ts`).
 *
 * One thread pool serves every run of the study and is closed whatever happens. The time limit is
 * one for the whole study: each run gets what is left of it, and running out fails the study; it
 * never shortens the search (P3). An attempt after a crash starts from the beginning.
 */

/** The real engine, unless the context injects another. */
export const STUDY_ENGINE: StudyEngine = { env: realPlannerEnv(), createPool: createSimPool, paths: (input) => prepare(input).paths, runStudy };

export type RetirementStudyOutcome = { studyId: string } & ({ outcome: "done"; kind: string; paths: number; elapsedMs: number } | Unfinished);

async function study(ctx: JobContext, job: JobRow, work: PlannerWork, settings: RetirementConfig) {
  const engine = ctx.studies ?? STUDY_ENGINE;
  const { engineVersion, ...facts } = engine.env;

  const begun = await beginStudy(ctx.db, work.id, { engineVersion });
  if (begun.skipped) return { outcome: "skipped" as const };
  const read = await readInput(work, begun.dataVersion, facts.dataVersion, () => StudyInput.parse(begun.input));
  if ("unfinished" in read) return read.unfinished;
  const { input } = read;

  const startedAt = performance.now();
  /** The driver's last word: the paths of the runs that are complete, and the budget. */
  let last: StudyProgress = { donePaths: 0, totalPaths: 0, stage: "fixed" };
  const ran = await withHeartbeat(
    ctx,
    work,
    (p: StudyProgress) => reportStudyProgress(ctx.db, work.id, p),
    async (signal, onProgress) => {
      const pool = engine.createPool({ threads: settings.threads, ...(settings.threadEntry === null ? {} : { threadEntry: settings.threadEntry }) });
      try {
        return await engine.runStudy(input, {
          score: (plan, range) => {
            const maxRunMs = settings.studyMaxMs - (performance.now() - startedAt);
            if (maxRunMs <= 0) throw new SimulationCancelledError("timeout");
            return pool.score(plan, range, { signal, maxRunMs, onProgress: ({ donePaths }) => onProgress({ ...last, donePaths: last.donePaths + donePaths }) });
          },
          paths: engine.paths,
          resolve: createStudyResolver(input.source, facts),
          onProgress: (p) => {
            last = p;
            onProgress(p);
          },
        });
      } finally {
        await pool.close();
      }
    },
  );
  if ("unfinished" in ran) return ran.unfinished;

  const elapsedMs = Math.round(performance.now() - startedAt);
  const { donePaths: paths, stage } = last;
  try {
    if (!(await completeStudy(ctx.db, work.id, ran.output, { paths, stage, elapsedMs }))) return { outcome: "skipped" as const };
  } catch (err) {
    if (!(err instanceof StudyResultError)) throw err;
    return failWork(work, err.code, err.message);
  }
  ctx.log.info(`[retirement] study ${work.id} (job ${job.id}): ${input.kind}, ${paths} paths, ${elapsedMs} ms`);
  return { outcome: "done" as const, kind: input.kind, paths, elapsedMs };
}

export async function runRetirementStudyJob(ctx: JobContext, job: JobRow): Promise<RetirementStudyOutcome> {
  const studyId = payloadId(job, "studyId");
  const settings = retirementConfigOf(ctx.config);
  const work: PlannerWork = {
    noun: "study",
    id: studyId,
    maxMs: settings.studyMaxMs,
    maxMsSetting: "RETIREMENT_STUDY_MAX_MS",
    fail: (code, message) => failStudy(ctx.db, studyId, code, message),
    cancel: () => cancelStudy(ctx.db, studyId),
    release: () => releaseStudy(ctx.db, studyId),
  };
  return { studyId, ...(await runPlannerJob(ctx, job, work, () => study(ctx, job, work, settings))) };
}
