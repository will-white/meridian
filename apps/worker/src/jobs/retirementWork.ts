import { errorMessageOf, type JobRow } from "@meridian/db";
import { EngineInputError, EngineInvariantError, EngineRuntimeError, SimulationCancelledError, SimulationWorkerError } from "@meridian/retirement/node";
import { ZodError } from "zod";
import { WorkerStoppingError, type JobContext } from "./context.js";

/**
 * What the two planner jobs share, `retirement.simulate` and `retirement.study`: the crash guard,
 * the throttled heartbeat and what an error means for the row they work on (seams C7).
 *
 * `EngineInputError` fails the row with its code, a cancellation cancels it and a timeout fails it
 * `timeout`, and the job completes. Any other error of an engine call (`EngineInvariantError`,
 * `EngineRuntimeError`, anything unexpected) fails the row `engine_error` and the job without a
 * retry, since the engine is a pure function of its input. `SimulationWorkerError` (a thread died)
 * and an error from anywhere else (a database write) are retried by the queue with the row left
 * `running`; on the job's last attempt the row is failed `worker_error` first. A worker that is
 * stopping gives the row and the job back without using up the attempt (review p4core-02).
 */

/** The row a planner job works on, and how it ends without a result. */
export interface PlannerWork {
  readonly noun: "run" | "study";
  readonly id: string;
  /** The time limit in milliseconds and the setting it comes from. */
  readonly maxMs: number;
  readonly maxMsSetting: string;
  /** Each says whether the row was still active. */
  fail(code: string, message: string): Promise<boolean>;
  cancel(): Promise<boolean>;
  release(): Promise<"queued" | "cancelled" | "inactive">;
}

export type Unfinished =
  | { outcome: "failed"; code: string }
  | { outcome: "cancelled" }
  /** The row was not active (already finished, cancelled before it began, or deleted): nothing to do. */
  | { outcome: "skipped" };

/** An error a job raises itself; `permanent` tells the runner not to retry it. */
export class RetirementJobError extends Error {
  readonly code: string;
  readonly permanent: boolean;
  constructor(code: string, message: string, o: { permanent: boolean; cause?: unknown }) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.name = "RetirementJobError";
    this.code = code;
    this.permanent = o.permanent;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id of the row a job names in its payload. */
export function payloadId(job: JobRow, key: "runId" | "studyId"): string {
  const id = job.payload[key];
  if (typeof id !== "string" || !UUID.test(id)) throw new RetirementJobError("bad_payload", `job ${job.id} names no ${key === "runId" ? "run" : "study"} (payload.${key})`, { permanent: true });
  return id;
}

/** Fails the row with `code`; "skipped" when it was no longer active. */
export async function failWork(work: PlannerWork, code: string, message: string): Promise<Unfinished> {
  return (await work.fail(code, message)) ? { outcome: "failed", code } : { outcome: "skipped" };
}

/** A row frozen under another data version, or whose stored input does not parse: neither is helped by a retry. */
export async function readInput<T>(work: PlannerWork, frozenWith: string, dataVersion: string, parse: () => T): Promise<{ input: T } | { unfinished: Unfinished }> {
  if (frozenWith !== dataVersion) {
    return { unfinished: await failWork(work, "data_version_changed", `The ${work.noun} was frozen with data ${frozenWith}; this worker carries data ${dataVersion}. Request the ${work.noun} again.`) };
  }
  try {
    return { input: parse() };
  } catch (err) {
    const issue = err instanceof ZodError ? err.issues[0] : undefined;
    const why = issue === undefined ? `: ${errorMessageOf(err)}` : ` at ${issue.path.join(".") || "(root)"}: ${issue.message}`;
    return { unfinished: await failWork(work, "bad_input", `The stored input does not parse${why}.`) };
  }
}

/** What a failed engine call means: an outcome when the job completes, or an error to throw. */
export async function engineFailure(ctx: JobContext, work: PlannerWork, err: unknown): Promise<Unfinished> {
  if (err instanceof EngineInputError) return failWork(work, err.code, err.message);
  if (err instanceof SimulationCancelledError) {
    if (err.code === "timeout") {
      return failWork(work, "timeout", `The ${work.noun === "run" ? "simulation" : "study"} ran longer than ${Math.round(work.maxMs / 1000)} seconds (${work.maxMsSetting}) and was stopped.`);
    }
    if (ctx.stop?.aborted) {
      const released = await work.release();
      if (released === "queued") throw new WorkerStoppingError(`${work.noun === "run" ? "Run" : "Study"} ${work.id}`);
      return { outcome: released === "cancelled" ? "cancelled" : "skipped" };
    }
    return { outcome: (await work.cancel()) ? "cancelled" : "skipped" };
  }
  if (err instanceof SimulationWorkerError) throw err;
  const kind = err instanceof EngineInvariantError || err instanceof EngineRuntimeError ? `${err.name} ${err.code}: ` : "";
  const message = `${kind}${err instanceof Error ? err.message : String(err)}`;
  await work.fail("engine_error", message);
  throw new RetirementJobError("engine_error", `the engine failed ${work.noun} ${work.id}: ${message}`, { permanent: true, cause: err });
}

/** One progress write a second at most. */
export const PROGRESS_INTERVAL_MS = 1000;

/**
 * The throttled heartbeat: the first call writes, later ones only when the interval has passed since
 * the last write and no write is in flight. A write that answers "stop" aborts the engine; one that
 * fails is logged and the work goes on (the result's own writes decide).
 */
export function progressWriter<P>(ctx: JobContext, work: PlannerWork, controller: AbortController, write: (p: P) => Promise<boolean>) {
  let lastAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;
  return {
    onProgress(p: P): void {
      const now = ctx.now().getTime();
      if (inFlight !== null || now - lastAt < PROGRESS_INTERVAL_MS) return;
      lastAt = now;
      inFlight = write(p)
        .then(
          (stop) => {
            if (stop) controller.abort();
          },
          (err: unknown) => ctx.log.warn(`[retirement] ${work.noun} ${work.id}: progress not written: ${errorMessageOf(err)}`),
        )
        .finally(() => {
          inFlight = null;
        });
    },
    /** Waits for the write in flight, so nothing is still writing when the row finishes. */
    async settle(): Promise<void> {
      if (inFlight !== null) await inFlight;
    },
  };
}

/** Runs `engine` with a signal that aborts when the worker stops or the heartbeat says so, and waits for the last progress write. */
export async function withHeartbeat<P, T>(
  ctx: JobContext,
  work: PlannerWork,
  write: (p: P) => Promise<boolean>,
  engine: (signal: AbortSignal, onProgress: (p: P) => void) => Promise<T>,
): Promise<{ output: T } | { unfinished: Unfinished }> {
  const controller = new AbortController();
  const progress = progressWriter(ctx, work, controller, write);
  const onStop = () => controller.abort();
  ctx.stop?.addEventListener("abort", onStop, { once: true });
  if (ctx.stop?.aborted) onStop();
  let output: T;
  try {
    output = await engine(controller.signal, progress.onProgress);
  } catch (err) {
    await progress.settle();
    return { unfinished: await engineFailure(ctx, work, err) };
  } finally {
    ctx.stop?.removeEventListener("abort", onStop);
  }
  await progress.settle();
  return { output };
}

/** The crash guard before `body`, and the end of the row when the job's last attempt fails. */
export async function runPlannerJob<T>(ctx: JobContext, job: JobRow, work: PlannerWork, body: () => Promise<T>): Promise<T | Unfinished> {
  // The runner counts every claim, so an attempt beyond the last one is a job whose earlier attempts
  // stopped the worker itself.
  if (job.attempts > job.maxAttempts) {
    return failWork(work, "worker_crashed", `The worker stopped during each of the ${job.maxAttempts} attempts at this ${work.noun} (it was restarted, or ran out of memory).`);
  }
  try {
    return await body();
  } catch (err) {
    // A permanent error has failed the row already. Anything else is retried by the queue while the
    // row stays running; after the last attempt nothing would end it, so it is failed here first.
    const permanent = err instanceof RetirementJobError && err.permanent;
    if (!(err instanceof WorkerStoppingError) && !permanent && job.attempts >= job.maxAttempts) {
      try {
        await work.fail("worker_error", errorMessageOf(err));
      } catch (failErr) {
        ctx.log.error(`[retirement] ${work.noun} ${work.id}: could not record the failure: ${errorMessageOf(failErr)}`);
      }
    }
    throw err;
  }
}
