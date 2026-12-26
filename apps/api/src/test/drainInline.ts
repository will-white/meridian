import { createDb, type Db } from "@meridian/db";

/**
 * One turn of the worker's queue with the simulations inline (0 threads), in a process of its own:
 * `node --import tsx src/test/drainInline.ts <now>` with DATABASE_URL. For the Phase 5 gate, which
 * runs every study inline as well as on threads. Not inside Vitest: its module transform makes the
 * inline engine about ten times slower. The runner is found by its file, since the API does not
 * depend on the worker app.
 */
interface WorkerRunner {
  drainQueue(ctx: Record<string, unknown> & { db: Db }): Promise<number>;
}

const now = new Date(process.argv[2]!);
const { drainQueue } = (await import(new URL("../../../worker/src/runner.ts", import.meta.url).href)) as WorkerRunner;
const { db, client } = createDb();
const LIMIT = 1_800_000;
try {
  await drainQueue({
    db,
    config: { databaseUrl: "unused", secretsKey: "unused", workerId: "gate-inline", syncIntervalHours: 6, pollIntervalMs: 10, initialWindowDays: 93, overlapDays: 7, requestTimeoutMs: 5000, retirement: { threads: 0, threadEntry: null, runMaxMs: LIMIT, studyMaxMs: LIMIT } },
    client: {},
    now: () => now,
    log: console,
  });
} finally {
  await client.end();
}
