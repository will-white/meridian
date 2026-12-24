import { writeFileSync } from "node:fs";
import { claimNextJob, completeJob, driverError, errorMessageOf, failJob, failOrphanedSimRuns, failOrphanedStudies, releaseJob, requeueStaleJobs, requeueStalledSimJobs } from "@meridian/db";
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
 * is stuck (or cannot reach the database).
 */
export function heartbeatWriter(file: string | undefined): (() => void) | undefined {
  if (!file) return undefined;
  return () => {
    try {
      writeFileSync(file, `${new Date().toISOString()}\n`);
    } catch {
      // The healthcheck reports a missing or stale file; the runner itself goes on.
    }
  };
}

/** Drain the queue once: claim and run jobs until none are due or the worker is stopping (`ctx.stop`). Returns how many ran. */
export async function drainQueue(ctx: JobContext, beat?: () => void): Promise<number> {
  let ran = 0;
  for (;;) {
    if (ctx.stop?.aborted) return ran;
    const job = await claimNextJob(ctx.db, ctx.config.workerId);
    if (!job) return ran;
    ran++;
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
    }
    beat?.();
  }
}

/**
 * Simulations and studies a dead worker left running (their row silent for two minutes: tried again at once),
 * then other jobs a stopped worker left running (requeued after a backoff, or failed when their attempts are
 * spent), then the retirement runs and studies whose job failed that way while they were still active
 * (failed `worker_crashed`, since no job will finish them).
 */
export async function sweepStaleJobs(ctx: Pick<JobContext, "db" | "config" | "log">): Promise<{ requeued: number; failed: number; orphanedRuns: number; orphanedStudies: number }> {
  const sims = await requeueStalledSimJobs(ctx.db);
  if (sims.requeued + sims.failed > 0) ctx.log.warn(`[runner] a worker stopped during ${sims.requeued + sims.failed} simulation(s) or studies: ${sims.requeued} requeued, ${sims.failed} failed (attempts spent)`);
  const stale = await requeueStaleJobs(ctx.db, 30);
  if (stale.requeued + stale.failed > 0) ctx.log.warn(`[runner] a worker stopped during ${stale.requeued + stale.failed} job(s): ${stale.requeued} requeued after a backoff, ${stale.failed} failed (attempts spent)`);
  const orphaned = await failOrphanedSimRuns(ctx.db, { keep: retirementConfigOf(ctx.config).keepRuns });
  if (orphaned.length > 0) ctx.log.warn(`[runner] ${orphaned.length} retirement run(s) failed: their job failed while they were active (${orphaned.join(", ")})`);
  const studies = await failOrphanedStudies(ctx.db);
  if (studies.length > 0) ctx.log.warn(`[runner] ${studies.length} retirement stud${studies.length === 1 ? "y" : "ies"} failed: their job failed while they were active (${studies.join(", ")})`);
  return { requeued: sims.requeued + stale.requeued, failed: sims.failed + stale.failed, orphanedRuns: orphaned.length, orphanedStudies: studies.length };
}

/** How long stopping waits for the job in progress: under Docker's 10 seconds before it kills, with room to close the database client. */
export const STOP_WAIT_MS = 4000;

/**
 * Poll the queue forever. The returned function stops it: nothing more is claimed, a simulation in
 * progress goes back to the queue, and the promise resolves once the pass in progress has ended,
 * or after `STOP_WAIT_MS` (a job still running then is left to the stale sweep). `heartbeat` runs
 * after each pass that reached the database.
 */
export function startRunner(ctx: JobContext, heartbeat: (() => void) | undefined = heartbeatWriter(ctx.config.heartbeatFile)): (waitMs?: number) => Promise<void> {
  const stopping = new AbortController();
  const runCtx: JobContext = { ...ctx, stop: stopping.signal };
  let timer: NodeJS.Timeout | undefined;
  let lastStaleSweep = 0;
  const tick = async () => {
    if (stopping.signal.aborted) return;
    try {
      if (Date.now() - lastStaleSweep > 60_000) {
        lastStaleSweep = Date.now();
        await sweepStaleJobs(runCtx);
      }
      await drainQueue(runCtx, heartbeat);
      heartbeat?.();
    } catch (err) {
      ctx.log.error(`[runner] ${errorMessageOf(err)}`);
    } finally {
      if (!stopping.signal.aborted) timer = setTimeout(next, ctx.config.pollIntervalMs);
    }
  };
  let running: Promise<void> = Promise.resolve();
  const next = () => {
    running = tick();
  };
  next();
  return async (waitMs = STOP_WAIT_MS) => {
    stopping.abort();
    clearTimeout(timer);
    let limit: NodeJS.Timeout | undefined;
    await Promise.race([running, new Promise<void>((resolve) => (limit = setTimeout(resolve, waitMs)))]);
    clearTimeout(limit);
  };
}
