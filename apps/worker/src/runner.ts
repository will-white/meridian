import { utimesSync, writeFileSync } from "node:fs";
import { claimNextJob, completeJob, driverError, errorMessageOf, failJob, failOrphanedSimRuns, failOrphanedStudies, releaseJob, requeueStaleJobs, requeueStalledImports, requeueStalledSimJobs, JOB_LANES, type JobLane } from "@meridian/db";
import { errorMessageText } from "@meridian/shared";
import { retirementConfigOf } from "./env.js";
import { dispatchJob } from "./jobs/index.js";
import { WorkerStoppingError, type JobContext } from "./jobs/context.js";

/** An error that marks itself as not worth retrying (`SimplefinError`, `PriceFeedError`, or any `{ permanent: true }`). */
export function isPermanentError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const permanent = (err as { permanent?: unknown }).permanent;
  return typeof permanent === "boolean" && permanent;
}

/**
 * Audit a7-backup-deploy-secrets-18: the container's healthcheck reads this file's time. It is
 * written after every pass over the queue and every job, so it goes stale only when the runner
 * is stuck (or cannot reach the database). `at` is the file's time: the runner passes the last sign
 * of life of its quieter lane, so one stuck lane shows although the other goes on.
 */
export function heartbeatWriter(file: string | undefined): ((at?: Date) => void) | undefined {
  if (!file) return undefined;
  return (at = new Date()) => {
    try {
      writeFileSync(file, `${at.toISOString()}\n`);
      utimesSync(file, at, at);
    } catch {
      // The healthcheck reports a missing or stale file; the runner itself goes on.
    }
  };
}

/**
 * Drain the queue once: claim and run jobs one after another until none are due or the worker is
 * stopping (`ctx.stop`). Returns how many ran. `lane` limits it to one lane's jobs (all of them
 * without it), and `held` carries the ids of the jobs in progress while they run.
 */
export async function drainQueue(ctx: JobContext, beat?: () => void, o: { lane?: JobLane; held?: Set<string> } = {}): Promise<number> {
  let ran = 0;
  for (;;) {
    if (ctx.stop?.aborted) return ran;
    const job = await claimNextJob(ctx.db, ctx.config.workerId, o.lane);
    if (!job) return ran;
    ran++;
    o.held?.add(job.id);
    const started = Date.now();
    try {
      const result = await dispatchJob(ctx, job);
      await completeJob(ctx.db, job.id);
      ctx.log.info(`[job] ${job.type} ${job.id} done in ${Date.now() - started}ms ${result ? JSON.stringify(result, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)) : ""}`);
    } catch (err) {
      if (err instanceof WorkerStoppingError) {
        await releaseJob(ctx.db, job);
        ctx.log.info(`[job] ${job.type} ${job.id} put back in the queue: ${err.message}`);
        continue;
      }
      // Shown on the Connections page: sanitized and bounded, since an error can quote what a server sent.
      const message = errorMessageText(driverError(err));
      // Plan decision 18: retry unless the error says retrying cannot help.
      const retry = !isPermanentError(err);
      await failJob(ctx.db, job, message, { retry });
      ctx.log.error(`[job] ${job.type} ${job.id} failed (attempt ${job.attempts}/${job.maxAttempts}${retry ? "" : ", no retry"}): ${message}`);
    } finally {
      o.held?.delete(job.id);
    }
    beat?.();
  }
}

/**
 * Simulations and studies a dead worker left running (their row silent for two minutes: tried again at once),
 * history imports it left (after a minute, `requeueStalledImports`),
 * then other jobs a stopped worker left running (requeued after a backoff, or failed when their attempts are
 * spent), then the retirement runs and studies whose job failed that way while they were still active
 * (failed `worker_crashed`, since no job will finish them). `held` are the jobs this worker is running
 * now, which the sweep leaves alone: with two lanes it runs while they do.
 */
export async function sweepStaleJobs(ctx: Pick<JobContext, "db" | "config" | "log">, held: ReadonlySet<string> = new Set()): Promise<{ requeued: number; failed: number; orphanedRuns: number; orphanedStudies: number }> {
  const sims = await requeueStalledSimJobs(ctx.db, [...held]);
  if (sims.requeued + sims.failed > 0) ctx.log.warn(`[runner] a worker stopped during ${sims.requeued + sims.failed} simulation(s) or studies: ${sims.requeued} requeued, ${sims.failed} failed (attempts spent)`);
  const imports = await requeueStalledImports(ctx.db, [...held]);
  if (imports.requeued + imports.failed > 0) ctx.log.warn(`[runner] a worker stopped during ${imports.requeued + imports.failed} history import(s): ${imports.requeued} requeued, ${imports.failed} failed (attempts spent)`);
  const stale = await requeueStaleJobs(ctx.db, 30, [...held]);
  if (stale.requeued + stale.failed > 0) ctx.log.warn(`[runner] a worker stopped during ${stale.requeued + stale.failed} job(s): ${stale.requeued} requeued after a backoff, ${stale.failed} failed (attempts spent)`);
  const orphaned = await failOrphanedSimRuns(ctx.db, { keep: retirementConfigOf(ctx.config).keepRuns });
  if (orphaned.length > 0) ctx.log.warn(`[runner] ${orphaned.length} retirement run(s) failed: their job failed while they were active (${orphaned.join(", ")})`);
  const studies = await failOrphanedStudies(ctx.db);
  if (studies.length > 0) ctx.log.warn(`[runner] ${studies.length} retirement stud${studies.length === 1 ? "y" : "ies"} failed: their job failed while they were active (${studies.join(", ")})`);
  return { requeued: sims.requeued + imports.requeued + stale.requeued, failed: sims.failed + imports.failed + stale.failed, orphanedRuns: orphaned.length, orphanedStudies: studies.length };
}

/** How long stopping waits for the job in progress: under Docker's 10 seconds before it kills, with room to close the database client. */
export const STOP_WAIT_MS = 4000;

/**
 * Poll the queue forever, in two lanes side by side (`JOB_LANES`): simulations and studies in one,
 * every other job in the other, each lane one job at a time. So a bank sync never waits behind a
 * study, two simulations never compete for the processors, and two jobs that write the ledger
 * never overlap. Whichever lane is free runs the stale sweep, once a minute.
 *
 * The returned function stops both: nothing more is claimed, a simulation or a history import in
 * progress goes back to the queue, and the promise resolves once the passes in progress have ended, or after
 * `STOP_WAIT_MS` (a job still running then is left to the stale sweep). `heartbeat` runs after each
 * pass that reached the database, with the time of the lane that has been silent longest.
 */
export function startRunner(ctx: JobContext, heartbeat: ((at: Date) => void) | undefined = heartbeatWriter(ctx.config.heartbeatFile), sweepEveryMs = 60_000): (waitMs?: number) => Promise<void> {
  const stopping = new AbortController();
  const runCtx: JobContext = { ...ctx, stop: stopping.signal };
  const held = new Set<string>();
  let lastStaleSweep = 0;
  const lastBeat = new Map<JobLane, number>(JOB_LANES.map((lane) => [lane, Date.now()]));
  const startLane = (lane: JobLane) => {
    const beat = () => {
      lastBeat.set(lane, Date.now());
      heartbeat?.(new Date(Math.min(...lastBeat.values())));
    };
    const state: { timer?: NodeJS.Timeout; running: Promise<void> } = { running: Promise.resolve() };
    const tick = async () => {
      if (stopping.signal.aborted) return;
      try {
        if (Date.now() - lastStaleSweep > sweepEveryMs) {
          lastStaleSweep = Date.now();
          await sweepStaleJobs(runCtx, held);
        }
        await drainQueue(runCtx, beat, { lane, held });
        beat();
      } catch (err) {
        ctx.log.error(`[runner] ${errorMessageOf(err)}`);
      } finally {
        if (!stopping.signal.aborted) state.timer = setTimeout(next, ctx.config.pollIntervalMs);
      }
    };
    const next = () => {
      state.running = tick();
    };
    next();
    return state;
  };
  const lanes = JOB_LANES.map(startLane);
  return async (waitMs = STOP_WAIT_MS) => {
    stopping.abort();
    for (const lane of lanes) clearTimeout(lane.timer);
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(lanes.map((lane) => lane.running)), new Promise<void>((resolve) => (limit = setTimeout(resolve, waitMs)))]);
    clearTimeout(limit);
  };
}
