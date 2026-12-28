import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { beginStudy, claimNextJob, job, planStudy, putProfile, requestStudy, requestStudyCancel, type AuditContext, type Db } from "@meridian/db";
import {
  createTestDb,
  fakePlannerEnv,
  fakeStudyResult,
  FAKE_ENGINE_VERSION,
  RETIREMENT_SEED_NOW,
  RETIREMENT_SEED_TODAY,
  retirementFixtureDoc,
  seedRetirementFixture,
  TEST_DATABASE_URL,
  type TestDb,
} from "@meridian/db/testing";
import { EngineInputError, SimulationCancelledError, SimulationWorkerError, type SimPool } from "@meridian/retirement/node";
import type { StudyDeps } from "@meridian/retirement/studies";
import type { StudyInput, StudyResult } from "@meridian/shared";
import type { WorkerConfig } from "../env.js";
import { drainQueue, sweepStaleJobs } from "../runner.js";
import type { JobContext, StudyEngine } from "./context.js";

/**
 * The `retirement.study` job through the runner's `drainQueue` with a fake engine: the lifecycle,
 * the study's one time limit, and the error mapping shared with `retirement.simulate` (whose own
 * cases are in retirementSimulate.test.ts). In every case the pool must be closed. The real engine
 * runs in retirementStudy.engine.test.ts.
 */

const env = fakePlannerEnv();
const q = { today: RETIREMENT_SEED_TODAY, now: RETIREMENT_SEED_NOW, env };
let batch = 0;
const audit = (): AuditContext => ({ userId: null, batchId: `00000000-0000-4000-a000-${String(++batch).padStart(12, "0")}` });
const config: WorkerConfig = { databaseUrl: "unused", secretsKey: "unused", workerId: "test-worker", syncIntervalHours: 6, pollIntervalMs: 10, initialWindowDays: 93, overlapDays: 7, requestTimeoutMs: 5000 };

type ScoreOptions = NonNullable<Parameters<SimPool["score"]>[2]>;
interface FakeStudies extends StudyEngine {
  readonly scores: ScoreOptions[];
  opened: number;
  closed: number;
}
/** `during` drives the study: it may call the deps the job gives the driver, or throw. */
function fakeStudies(during: (deps: StudyDeps, input: StudyInput) => Promise<void> | void = () => {}, o: { env?: typeof env; result?: StudyResult; score?: (opts: ScoreOptions) => Promise<void> } = {}): FakeStudies {
  const scores: ScoreOptions[] = [];
  const fake: FakeStudies = {
    env: o.env ?? env,
    scores,
    opened: 0,
    closed: 0,
    createPool: () => {
      fake.opened++;
      return {
        score: async (_input, _range, opts) => {
          scores.push(opts ?? {});
          await o.score?.(opts ?? {});
          return {} as never;
        },
        close: async () => {
          fake.closed++;
        },
      };
    },
    paths: (input) => input.settings.paths,
    async runStudy(input, deps) {
      await during(deps, input);
      return o.result ?? fakeStudyResult(input.kind);
    },
  };
  return fake;
}

async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(!TEST_DATABASE_URL)("retirement.study with a fake engine (optimizers.md §7)", () => {
  let t: TestDb;
  let db: Db;
  let scenarioId: string;
  let clockMs = 0;
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
  const ctxOf = (studies: StudyEngine, o: Partial<JobContext> = {}): JobContext => ({ db, config, client: {}, now: () => new Date(RETIREMENT_SEED_NOW.getTime() + clockMs), log, studies, ...o });

  async function ask(): Promise<{ studyId: string; jobId: string }> {
    const { study } = await requestStudy(db, { ...q, scenarioId, question: { kind: "claiming", params: { objective: "success" } }, refresh: false, force: true }, audit());
    return { studyId: study.id, jobId: (await rowOf(study.id)).jobId! };
  }
  const rowOf = async (id: string) => (await db.select().from(planStudy).where(eq(planStudy.id, id)))[0]!;
  const jobOf = async (id: string) => (await db.select().from(job).where(eq(job.id, id)))[0]!;
  async function drain(ctx: JobContext): Promise<unknown[]> {
    logs.length = 0;
    await drainQueue(ctx);
    return logs.flatMap((line) => {
      const m = /^\[job\] retirement\.study \S+ done in \d+ms (\{.*\})$/.exec(line);
      return m ? [JSON.parse(m[1]!) as unknown] : [];
    });
  }

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    scenarioId = (await putProfile(db, { ...q, doc: retirementFixtureDoc(await seedRetirementFixture(db)), expectedRevision: 0 }, audit())).defaultScenarioId!;
  });
  beforeEach(async () => {
    clockMs = 0;
    await db.delete(planStudy);
    await db.delete(job);
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  it("one pool, the frozen question, a resolver on its source, progress within a run, then the answer", async () => {
    const { studyId, jobId } = await ask();
    let given: StudyInput | undefined;
    const fake = fakeStudies(
      async (deps, input) => {
        given = input;
        expect(deps.paths(input.base)).toBe(input.base.settings.paths);
        expect(deps.resolve({ people: { p1: { retirementAge: 58, retirementMonth: null } } }).input!.household.people[0]!.retirementMonth).not.toBe(input.base.household.people[0]!.retirementMonth);
        deps.onProgress({ donePaths: 1000, totalPaths: 4000, stage: "screen" });
        await until(async () => (await rowOf(studyId)).pathsDone === 1000, "the driver's progress");
        clockMs = 2000;
        await deps.score(input.base, { from: 0, to: 1000 });
        await until(async () => (await rowOf(studyId)).pathsDone === 1250, "the progress within a run");
        clockMs = 4000;
        deps.onProgress({ donePaths: 1500, totalPaths: 2000, stage: "final" });
        // Within the second: not written, but stored with the answer.
        deps.onProgress({ donePaths: 2000, totalPaths: 2000, stage: "confirm" });
      },
      { score: async (opts) => opts.onProgress?.({ donePaths: 250, totalPaths: 1000, elapsedMs: 1 }) },
    );
    expect(await drain(ctxOf(fake))).toEqual([{ studyId, outcome: "done", kind: "claiming", paths: 2000, elapsedMs: expect.any(Number) }]);
    const row = await rowOf(studyId);
    expect(given).toEqual(row.input);
    expect(row).toMatchObject({ status: "done", engineVersion: FAKE_ENGINE_VERSION, pathsDone: 2000, pathsTotal: 2000, stage: "confirm", result: fakeStudyResult("claiming") });
    expect(await jobOf(jobId)).toMatchObject({ status: "done", attempts: 1 });
    expect([fake.opened, fake.closed]).toEqual([1, 1]);
  });

  it("the time limit is the whole study's: each run gets what is left, and none starts after it", async () => {
    const { studyId } = await ask();
    const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 60));
    const fake = fakeStudies(
      async (deps, input) => {
        for (;;) await deps.score(input.base, { from: 0, to: 10 });
      },
      { score: wait },
    );
    expect(await drain(ctxOf(fake, { config: { ...config, retirement: { studyMaxMs: 200 } } }))).toEqual([{ studyId, outcome: "failed", code: "timeout" }]);
    const limits = fake.scores.map((s) => s.maxRunMs!);
    expect(limits.length).toBeGreaterThanOrEqual(2);
    expect(limits[0]).toBeLessThanOrEqual(200);
    for (let i = 1; i < limits.length; i++) expect(limits[i]! - limits[i - 1]!).toBeLessThanOrEqual(-55); // each waited 60 ms; timers may fire a little early
    expect(limits.at(-1)).toBeGreaterThan(0);
    expect((await rowOf(studyId)).errorMessage).toBe("The study ran longer than 0 seconds (RETIREMENT_STUDY_MAX_MS) and was stopped.");
    expect(fake.closed).toBe(1);
  });

  it("a cancellation reaches the running engine through the heartbeat", async () => {
    const { studyId } = await ask();
    const fake = fakeStudies(async (deps, input) => void (await deps.score(input.base, { from: 0, to: 10 })), {
      score: async (opts) => {
        await requestStudyCancel(db, studyId, q);
        clockMs = 2000;
        opts.onProgress?.({ donePaths: 1, totalPaths: 10, elapsedMs: 1 });
        await until(async () => opts.signal!.aborted, "the abort");
        throw new SimulationCancelledError("cancelled");
      },
    });
    expect(await drain(ctxOf(fake))).toEqual([{ studyId, outcome: "cancelled" }]);
    expect(await rowOf(studyId)).toMatchObject({ status: "cancelled", errorCode: null });
    expect(fake.closed).toBe(1);
    // Cancelled while queued: the job finds nothing to do.
    const queued = await ask();
    await requestStudyCancel(db, queued.studyId, q);
    const idle = fakeStudies();
    expect(await drain(ctxOf(idle))).toEqual([{ studyId: queued.studyId, outcome: "skipped" }]);
    expect(idle.opened).toBe(0);
  });

  it("a worker that stops gives the study and its attempt back", async () => {
    const { studyId, jobId } = await ask();
    const stop = new AbortController();
    const fake = fakeStudies(() => {
      stop.abort();
      throw new SimulationCancelledError("cancelled");
    });
    await drain(ctxOf(fake, { stop: stop.signal }));
    expect(await rowOf(studyId)).toMatchObject({ status: "queued", startedAt: null });
    expect(await jobOf(jobId)).toMatchObject({ status: "queued", attempts: 0 });
    expect(fake.closed).toBe(1);
  });

  it("errors: the engine's own code, an unexpected one without a retry, a result that cannot be stored; the pool is closed each time", async () => {
    const cases: Array<{ fake: FakeStudies; code: string; jobStatus: string }> = [
      { fake: fakeStudies(() => { throw new EngineInputError("bad_allocation", "no"); }), code: "bad_allocation", jobStatus: "done" },
      { fake: fakeStudies(() => { throw new TypeError("x is undefined"); }), code: "engine_error", jobStatus: "failed" },
      { fake: fakeStudies(undefined, { result: { ...fakeStudyResult("claiming"), heirTaxBp: 0.5 } }), code: "result_invalid", jobStatus: "done" },
    ];
    for (const { fake, code, jobStatus } of cases) {
      const { studyId, jobId } = await ask();
      await drain(ctxOf(fake));
      expect(await rowOf(studyId)).toMatchObject({ status: "failed", errorCode: code, result: null });
      expect(await jobOf(jobId)).toMatchObject({ status: jobStatus, attempts: 1 });
      expect([fake.opened, fake.closed]).toEqual([1, 1]);
    }
  });

  it("a dead thread is retried from the start, and the second death fails the study worker_error", async () => {
    const { studyId, jobId } = await ask();
    const fake = fakeStudies(() => {
      throw new SimulationWorkerError("a simulation thread exited with code 1");
    });
    await drain(ctxOf(fake));
    expect(await rowOf(studyId)).toMatchObject({ status: "running" });
    expect(await jobOf(jobId)).toMatchObject({ status: "queued", attempts: 1 });
    await db.update(job).set({ runAt: sql`now()` }).where(eq(job.id, jobId));
    await drain(ctxOf(fake));
    expect(await rowOf(studyId)).toMatchObject({ status: "failed", errorCode: "worker_error" });
    expect(fake.closed).toBe(2);
  });

  it("before the engine: another data version, an input that does not parse, attempts spent", async () => {
    const versions = await ask();
    const newer = fakeStudies(undefined, { env: { ...env, dataVersion: "2027.1.0" } });
    expect(await drain(ctxOf(newer))).toEqual([{ studyId: versions.studyId, outcome: "failed", code: "data_version_changed" }]);
    expect((await rowOf(versions.studyId)).errorMessage).toMatch(/^The study was frozen with data /);
    const again = await ask();
    await db.update(planStudy).set({ input: { schemaVersion: 1, kind: "claiming", params: {} } }).where(eq(planStudy.id, again.studyId));
    const fake = fakeStudies();
    expect(await drain(ctxOf(fake))).toEqual([{ studyId: again.studyId, outcome: "failed", code: "bad_input" }]);
    const spent = await ask();
    await db.update(job).set({ attempts: 2 }).where(eq(job.id, spent.jobId));
    expect(await drain(ctxOf(fake))).toEqual([{ studyId: spent.studyId, outcome: "failed", code: "worker_crashed" }]);
    expect(fake.opened + newer.opened).toBe(0);
  });

  it("a worker that died: tried again after two minutes of silence, failed worker_crashed after its last attempt", async () => {
    const { studyId, jobId } = await ask();
    const silent = async (attempts: number) => {
      await claimNextJob(db, "dead-worker");
      await beginStudy(db, studyId, { engineVersion: FAKE_ENGINE_VERSION });
      const at = sql`now() - interval '3 minutes'`;
      await db.update(job).set({ attempts, startedAt: at }).where(eq(job.id, jobId));
      await db.update(planStudy).set({ progressAt: at }).where(eq(planStudy.id, studyId));
      return sweepStaleJobs(ctxOf(fakeStudies()));
    };
    expect(await silent(1)).toEqual({ requeued: 1, failed: 0, orphanedRuns: 0, orphanedStudies: 0 });
    expect(await silent(2)).toEqual({ requeued: 0, failed: 1, orphanedRuns: 0, orphanedStudies: 1 });
    expect(await rowOf(studyId)).toMatchObject({ status: "failed", errorCode: "worker_crashed" });
    // Nothing blocks the next study.
    expect((await rowOf((await ask()).studyId)).status).toBe("queued");
  });
});
