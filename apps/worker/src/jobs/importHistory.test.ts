import { account, enqueueJob, historyImportState, importLog, job, queueHistoryImport, transaction, type Db } from "@meridian/db";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "@meridian/db/testing";
import { guessHistoryMapping, HistoryMapping, parseCsv, type HistoryAccountChoice } from "@meridian/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkerConfig } from "../env.js";
import { drainQueue, sweepStaleJobs } from "../runner.js";
import type { JobContext } from "./context.js";

const csvText = "Date,Account,Payee,Category,Amount\n2026-01-05,Everyday,Shop,Food,-5.00\n2026-01-06,Everyday,Shop,Food,-6.00\n";
const mapping = HistoryMapping.parse(guessHistoryMapping(parseCsv(csvText))!.mapping);

describe.skipIf(!TEST_DATABASE_URL)("import.history", () => {
  let t: TestDb;
  let db: Db;
  let ctx: JobContext;
  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    ctx = { db, config: { workerId: "w" } as WorkerConfig, client: {}, now: () => new Date("2026-10-15T18:00:00Z"), log: { info: () => {}, warn: () => {}, error: () => {} } };
  });
  afterAll(async () => t?.cleanup());
  const queue = (accounts: HistoryAccountChoice[]) => queueHistoryImport(db, { csvText, mapping, accounts, categories: [], options: { excluded: "transfer", importSuspects: false } }, null);

  it("imports the queued file once, then looks for recurring payments", async () => {
    const id = await queue([{ name: "Everyday", action: "new", newName: "Everyday", type: "checking", closed: false }]);
    expect(await drainQueue(ctx)).toBe(2);
    expect(await historyImportState(db, id)).toMatchObject({ status: "ok", result: { created: 2, accountsCreated: 1 } });
    expect((await db.select().from(job)).map((j) => [j.type, j.status]).sort()).toEqual([["import.history", "done"], ["recurring.detect", "done"]]);
    // A job that comes again (its worker died after the commit) adds nothing.
    await enqueueJob(db, "import.history", { importLogId: id });
    await drainQueue(ctx);
    expect(await db.select().from(transaction)).toHaveLength(2);
  });

  it("a choice that cannot be is the import's answer, with nothing added", async () => {
    const id = await queue([]);
    await drainQueue(ctx);
    expect(await historyImportState(db, id)).toMatchObject({ status: "error", message: 'Say where the rows of "Everyday" go' });
    expect(await db.select().from(account)).toHaveLength(1);
  });

  it("a stopping worker puts it back, whole and without counting the attempt", async () => {
    const id = await queue([{ name: "Everyday", action: "new", newName: "Stopped", type: "checking", closed: false }]);
    const stop = new AbortController();
    // The job asks for the day before it reads the file.
    await drainQueue({ ...ctx, stop: stop.signal, now: () => (stop.abort(), ctx.now()) });
    expect((await db.select().from(job).where(eq(job.type, "import.history"))).filter((j) => j.payload["importLogId"] === id)).toMatchObject([{ status: "queued", attempts: 0 }]);
    expect(await db.select().from(account).where(eq(account.name, "Stopped"))).toEqual([]);
    await drainQueue(ctx);
    expect(await historyImportState(db, id)).toMatchObject({ status: "ok", result: { created: 2 } });
  });

  it("one whose worker died is taken up after a minute, not one that is still at work", async () => {
    const id = await queue([{ name: "Everyday", action: "new", newName: "Crashed", type: "checking", closed: false }]);
    const claimed = (secondsAgo: number) => db.update(job).set({ status: "running", attempts: 1, lockedBy: "gone", startedAt: new Date(Date.now() - secondsAgo * 1000) }).where(sql`${job.payload} ->> 'importLogId' = ${id}`);
    await claimed(30);
    expect(await sweepStaleJobs(ctx)).toMatchObject({ requeued: 0 });
    await claimed(90);
    // Its transaction holds the import's row.
    await db.transaction(async (tx) => {
      await tx.select().from(importLog).where(eq(importLog.id, id)).for("update");
      expect(await sweepStaleJobs(ctx)).toMatchObject({ requeued: 0 });
    });
    expect(await sweepStaleJobs(ctx)).toMatchObject({ requeued: 1 });
    await drainQueue(ctx);
    expect(await historyImportState(db, id)).toMatchObject({ status: "ok", result: { created: 2 } });
  });

  it("a failure is tried once more, then said", async () => {
    const id = await queue([{ name: "Everyday", action: "new", newName: "Everyday 2", type: "checking", closed: false }]);
    await db.update(importLog).set({ rawPayload: { csvText: 5 } }).where(eq(importLog.id, id));
    await drainQueue(ctx);
    expect(await historyImportState(db, id)).toMatchObject({ status: "running" });
    await db.update(job).set({ runAt: new Date(0) }).where(eq(job.status, "queued"));
    await drainQueue(ctx);
    expect(await historyImportState(db, id)).toMatchObject({ status: "error", message: expect.stringContaining("nothing was added") });
  });
});
