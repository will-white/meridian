import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connection, enqueueJob, job, planStudy, putProfile, requestStudy, requestStudyCancel, STALE_JOB_MESSAGE, transaction, type AuditContext, type Db } from "@meridian/db";
import {
  createTestDb,
  FAKE_ENGINE_VERSION,
  fakePlannerEnv,
  fakeStudyResult,
  FIXTURE_START,
  renderAccountSet,
  RETIREMENT_SEED_NOW,
  RETIREMENT_SEED_TODAY,
  retirementFixtureDoc,
  seedRetirementFixture,
  TEST_DATABASE_URL,
  type TestDb,
} from "@meridian/db/testing";
import { SimulationCancelledError } from "@meridian/retirement/node";
import { addDays, encryptSecret, generateSecretsKey } from "@meridian/shared";
import type { WorkerConfig } from "./env.js";
import type { JobContext, StudyEngine } from "./jobs/context.js";
import { heartbeatWriter, startRunner, STOP_WAIT_MS } from "./runner.js";

/**
 * The runner's two lanes (docs/improvements.md, app lane) over a real queue: a study that does not
 * end until it is told to, with a Bridge that answers when it is told to.
 */

const env = fakePlannerEnv();
const q = { today: RETIREMENT_SEED_TODAY, now: RETIREMENT_SEED_NOW, env };
let batch = 0;
const audit = (): AuditContext => ({ userId: null, batchId: `00000000-0000-4000-b000-${String(++batch).padStart(12, "0")}` });
const secretsKey = generateSecretsKey();
const config: WorkerConfig = { databaseUrl: "unused", secretsKey, workerId: "test-worker", syncIntervalHours: 6, pollIntervalMs: 10, initialWindowDays: 93, overlapDays: 7, requestTimeoutMs: 5000 };

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(!TEST_DATABASE_URL)("the runner's two lanes", () => {
  let t: TestDb;
  let db: Db;
  let scenarioId: string;
  let connectionId: string;
  let clockMs = 0;
  /** What the Bridge does before it answers. */
  let bridge: () => Promise<void> | void = () => {};
  const syncDay = addDays(FIXTURE_START, 60);
  const dir = mkdtempSync(path.join(tmpdir(), "meridian-lanes-"));

  /** A studies' engine that reports progress until `release` opens or it is aborted, and counts how many run at once. */
  function studyUntil(release: Promise<void>, seen: { active: number; most: number; started: number } = { active: 0, most: 0, started: 0 }): StudyEngine {
    return {
      env,
      createPool: () => ({ score: async () => ({}) as never, close: async () => {} }),
      paths: (input) => input.settings.paths,
      async runStudy(input, deps) {
        seen.started++;
        seen.most = Math.max(seen.most, ++seen.active);
        let done = false;
        void release.then(() => (done = true));
        try {
          for (let k = 1; !done; k++) {
            clockMs += 1100; // past the progress throttle
            deps.onProgress({ donePaths: k, totalPaths: 100_000, stage: "screen" });
            if (aborted()) throw new SimulationCancelledError("cancelled");
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return fakeStudyResult(input.kind);
        } finally {
          seen.active--;
        }
      },
    };
  }
  /** The fake has no signal of its own (the pool holds it), so the tests that stop a study set this. */
  let aborted: () => boolean = () => false;

  const ctxOf = (studies: StudyEngine, o: Partial<JobContext> = {}): JobContext => ({
    db,
    config,
    client: {
      allowedHosts: ["bridge.example.test"],
      fetch: (async () => {
        await bridge();
        return new Response(JSON.stringify(renderAccountSet({ start: addDays(FIXTURE_START, -33), asOf: syncDay })), { status: 200 });
      }) as typeof fetch,
    },
    now: () => new Date(new Date(`${syncDay}T12:00:00Z`).getTime() + clockMs),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    studies,
    ...o,
  });
  const jobOf = async (id: string) => (await db.select().from(job).where(eq(job.id, id)))[0]!;
  const studyOf = async (id: string) => (await db.select().from(planStudy).where(eq(planStudy.id, id)))[0]!;
  async function ask(): Promise<{ studyId: string; jobId: string }> {
    const { study } = await requestStudy(db, { ...q, scenarioId, question: { kind: "claiming", params: { objective: "success" } }, refresh: false, force: true }, audit());
    return { studyId: study.id, jobId: (await studyOf(study.id)).jobId! };
  }
  /** Finished jobs of these types, two by two: did any two overlap in time? */
  async function overlaps(types: Array<(typeof job.$inferSelect)["type"]>): Promise<string[]> {
    const rows = await db.select().from(job).where(and(inArray(job.type, types), eq(job.status, "done"))).orderBy(asc(job.startedAt));
    return rows.slice(1).flatMap((b, i) => (b.startedAt! < rows[i]!.finishedAt! ? [`${rows[i]!.type} and ${b.type}`] : []));
  }

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    scenarioId = (await putProfile(db, { ...q, doc: retirementFixtureDoc(await seedRetirementFixture(db)), expectedRevision: 0 }, audit())).defaultScenarioId!;
    const accessUrlEnc = await encryptSecret("https://alice:s3cret@bridge.example.test/simplefin", secretsKey);
    connectionId = (await db.insert(connection).values({ type: "simplefin", name: "Bank", status: "ok", accessUrlEnc }).returning())[0]!.id;
  });
  beforeEach(async () => {
    clockMs = 0;
    bridge = () => {};
    aborted = () => false;
    await db.delete(planStudy);
    await db.delete(job);
  });
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await t?.cleanup();
  });

  it("a sync, and the detection it queues, finish while a study is still running", async () => {
    const release = gate();
    const { studyId, jobId } = await ask();
    const stop = startRunner(ctxOf(studyUntil(release.opened)), undefined);
    try {
      await until(async () => (await studyOf(studyId)).status === "running", "the study to start");
      const before = await db.$count(transaction);
      const sync = await enqueueJob(db, "simplefin.sync", { connectionId }, { dedupe: true });
      await until(async () => (await jobOf(sync.id)).status === "done", "the sync");
      await until(async () => (await db.select().from(job).where(eq(job.type, "recurring.detect")))[0]?.status === "done", "the detection");
      expect(await db.$count(transaction)).toBeGreaterThan(before + 50);
      expect((await studyOf(studyId)).status).toBe("running");
      expect(await jobOf(jobId)).toMatchObject({ status: "running", attempts: 1 });
      release.open();
      await until(async () => (await jobOf(jobId)).status === "done", "the study");
      expect((await studyOf(studyId)).status).toBe("done");
    } finally {
      release.open();
      await stop();
    }
  });

  it("one simulation at a time: a run asked during a study waits for it, while quick jobs go on", async () => {
    const release = gate();
    const seen = { active: 0, most: 0, started: 0 };
    const { jobId } = await ask();
    const stop = startRunner(ctxOf(studyUntil(release.opened, seen)), undefined);
    try {
      await until(() => seen.started === 1, "the first study");
      // A run's job: it names no run, so it fails as soon as it is claimed.
      const second = await enqueueJob(db, "retirement.simulate", { dedupeKey: "second" }, { maxAttempts: 1 });
      const quick = await enqueueJob(db, "rules.run", {});
      await until(async () => (await jobOf(quick.id)).status === "done", "the quick job");
      expect(await jobOf(second.id)).toMatchObject({ status: "queued", attempts: 0 });
      release.open();
      await until(async () => (await jobOf(second.id)).status === "failed", "the second simulation");
      expect((await jobOf(second.id)).startedAt!.getTime()).toBeGreaterThanOrEqual((await jobOf(jobId)).finishedAt!.getTime() - 5);
      expect(seen.most).toBe(1);
    } finally {
      release.open();
      await stop();
    }
  });

  it("jobs that write the ledger go one after another, and a request for a job in progress is not queued twice", async () => {
    const answer = gate();
    let asked = 0;
    bridge = () => (asked++, answer.opened);
    const sync = await enqueueJob(db, "simplefin.sync", { connectionId }, { dedupe: true });
    const stop = startRunner(ctxOf(studyUntil(answer.opened)), undefined);
    try {
      await until(() => asked === 1, "the request to the Bridge");
      expect(await enqueueJob(db, "simplefin.sync", { connectionId }, { dedupe: true })).toMatchObject({ id: sync.id, created: false });
      const rules = await enqueueJob(db, "rules.run", { scope: "all" });
      const reprocess = await enqueueJob(db, "simplefin.reprocess_transactions", {}, { maxAttempts: 1 });
      await new Promise((resolve) => setTimeout(resolve, 150)); // fifteen polls
      expect((await jobOf(rules.id)).status).toBe("queued");
      expect((await jobOf(reprocess.id)).status).toBe("queued");
      answer.open();
      await until(async () => (await db.$count(job, inArray(job.status, ["queued", "running"]))) === 0, "the queue to drain");
      expect((await jobOf(rules.id)).status).toBe("done");
      expect(await overlaps(["simplefin.sync", "rules.run", "recurring.detect", "simplefin.reprocess_transactions"])).toEqual([]);
    } finally {
      answer.open();
      await stop();
    }
  });

  it("the sweep of a free lane leaves this worker's own long jobs alone, and takes a dead worker's", async () => {
    const release = gate();
    const { studyId, jobId } = await ask();
    // The study starts first; its rows are then made to look as if it had been silent for 40 minutes.
    const silent = studyUntil(release.opened);
    const engine: StudyEngine = { ...silent, runStudy: async (input) => (await release.opened, fakeStudyResult(input.kind)) };
    const stop = startRunner(ctxOf(engine), undefined, 30);
    try {
      await until(async () => (await studyOf(studyId)).status === "running", "the study to start");
      const old = sql`now() - interval '40 minutes'`;
      await db.update(job).set({ startedAt: old }).where(eq(job.id, jobId));
      await db.update(planStudy).set({ progressAt: old }).where(eq(planStudy.id, studyId));
      const [dead] = await db.insert(job).values({ type: "rules.run", status: "running", lockedBy: "dead-worker", attempts: 1, startedAt: old }).returning();
      await until(async () => (await jobOf(dead!.id)).status === "queued", "the sweep");
      await new Promise((resolve) => setTimeout(resolve, 150)); // a few more sweeps
      expect(await jobOf(dead!.id)).toMatchObject({ status: "queued", lastError: `${STALE_JOB_MESSAGE}; tried again later` });
      expect(await jobOf(jobId)).toMatchObject({ status: "running", attempts: 1 });
      release.open();
      await until(async () => (await jobOf(jobId)).status === "done", "the study");
      expect(await jobOf(jobId)).toMatchObject({ attempts: 1 });
    } finally {
      release.open();
      await stop();
    }
  });

  it("after a crash in both lanes the next worker takes both jobs up, side by side", async () => {
    const release = gate();
    const { studyId, jobId } = await ask();
    const sync = await enqueueJob(db, "simplefin.sync", { connectionId }, { dedupe: true });
    const old = sql`now() - interval '40 minutes'`;
    await db.update(job).set({ status: "running", lockedBy: "dead-worker", attempts: 1, startedAt: old });
    await db.update(planStudy).set({ status: "running", engineVersion: FAKE_ENGINE_VERSION, startedAt: old, progressAt: old });
    const stop = startRunner(ctxOf(studyUntil(release.opened)), undefined);
    try {
      await until(async () => (await jobOf(jobId)).attempts === 2, "the study's second attempt");
      // The sync waits out the backoff of a failed attempt, as before; made due, it does not wait for the study.
      expect(await jobOf(sync.id)).toMatchObject({ status: "queued", attempts: 1 });
      await db.update(job).set({ runAt: sql`now()` }).where(eq(job.id, sync.id));
      await until(async () => (await jobOf(sync.id)).status === "done", "the sync");
      expect((await studyOf(studyId)).status).toBe("running");
    } finally {
      release.open();
      await stop();
    }
  });

  it("stopping the worker waits for both lanes: the study goes back without losing its attempt, the sync finishes, nothing more is claimed", async () => {
    const answer = gate();
    let asked = 0;
    bridge = () => (asked++, answer.opened);
    const { studyId, jobId } = await ask();
    const sync = await enqueueJob(db, "simplefin.sync", { connectionId }, { dedupe: true });
    let stopping = false;
    aborted = () => stopping;
    const stop = startRunner(ctxOf(studyUntil(new Promise(() => {}))), undefined);
    await until(() => asked === 1, "the sync");
    await until(async () => (await studyOf(studyId)).status === "running", "the study");
    const later = await enqueueJob(db, "rules.run", {});
    const at = Date.now();
    stopping = true;
    const stopped = stop();
    setTimeout(answer.open, 200);
    await stopped;
    expect(Date.now() - at).toBeGreaterThanOrEqual(190);
    expect(Date.now() - at).toBeLessThan(STOP_WAIT_MS);
    expect(await jobOf(jobId)).toMatchObject({ status: "queued", attempts: 0, lockedBy: null });
    expect((await studyOf(studyId)).status).toBe("queued");
    expect((await jobOf(sync.id)).status).toBe("done");
    expect(await jobOf(later.id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("a study is cancelled while a sync is in progress, and the sync is not disturbed", async () => {
    const answer = gate();
    let asked = 0;
    bridge = () => (asked++, answer.opened);
    const { studyId, jobId } = await ask();
    const sync = await enqueueJob(db, "simplefin.sync", { connectionId }, { dedupe: true });
    let cancelled = false;
    aborted = () => cancelled;
    const stop = startRunner(ctxOf(studyUntil(new Promise(() => {}))), undefined);
    try {
      await until(() => asked === 1, "the sync");
      await until(async () => (await studyOf(studyId)).status === "running", "the study");
      await requestStudyCancel(db, studyId, q);
      cancelled = true;
      await until(async () => (await studyOf(studyId)).status === "cancelled", "the cancellation");
      await until(async () => (await jobOf(jobId)).status === "done", "the study's job");
      expect(await jobOf(sync.id)).toMatchObject({ status: "running", attempts: 1 });
      answer.open();
      await until(async () => (await jobOf(sync.id)).status === "done", "the sync");
    } finally {
      answer.open();
      await stop();
    }
  });

  it("the heartbeat's time is the quieter lane's, so a stuck lane shows although the other goes on", async () => {
    const release = gate();
    const file = path.join(dir, "beat");
    const { studyId } = await ask();
    const began = Date.now();
    const stop = startRunner(ctxOf(studyUntil(release.opened)), heartbeatWriter(file));
    try {
      await until(async () => (await studyOf(studyId)).status === "running", "the study to start");
      await new Promise((resolve) => setTimeout(resolve, 400));
      // Dozens of passes of the quick lane later, the time is still the simulation lane's start.
      expect(Math.abs(statSync(file).mtimeMs - began)).toBeLessThan(200);
      release.open();
      await until(() => statSync(file).mtimeMs > began + 400, "both lanes' beats");
    } finally {
      release.open();
      await stop();
    }
  });
});
