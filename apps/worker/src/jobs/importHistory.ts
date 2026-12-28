import { setImmediate as nextTurn } from "node:timers/promises";
import { enqueueJob, errorMessageOf, failHistoryImport, getHouseholdSetting, householdToday, PlanError, runHistoryImport, type JobRow } from "@meridian/db";
import type { HistoryRunResult } from "@meridian/shared";
import { WorkerStoppingError, type JobContext } from "./context.js";

/**
 * `import.history`: the history of another budgeting app, queued by `POST /api/import/app/commit`
 * with its file in the import log. One transaction: a worker that dies leaves nothing behind and
 * the job runs again, and one that is stopping gives it back to the queue. What the file or the choices make impossible is the import's answer, not a
 * job to try again.
 */
export async function runImportHistoryJob(ctx: JobContext, job: JobRow): Promise<HistoryRunResult | { skipped: true } | { refused: string }> {
  const importLogId = String(job.payload["importLogId"]);
  const today = householdToday(await getHouseholdSetting(ctx.db), ctx.now());
  try {
    const pause = async () => {
      await nextTurn();
      if (ctx.stop?.aborted) throw new WorkerStoppingError("the worker is stopping");
    };
    const result = await runHistoryImport(ctx.db, importLogId, { today, pause });
    if (!result) return { skipped: true };
    await enqueueJob(ctx.db, "recurring.detect", { reason: "ledger" }, { dedupe: true });
    return result;
  } catch (err) {
    if (err instanceof WorkerStoppingError) throw err;
    const refused = err instanceof PlanError;
    if (refused || job.attempts >= job.maxAttempts) await failHistoryImport(ctx.db, importLogId, refused ? err.message : `The import failed, and nothing was added: ${errorMessageOf(err)}`);
    if (refused) return { refused: err.message };
    throw err;
  }
}
