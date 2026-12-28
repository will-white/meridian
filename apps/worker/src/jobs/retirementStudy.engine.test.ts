import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScenario, getStudy, planStudy, putProfile, requestStudy, type AuditContext, type Db } from "@meridian/db";
import { createTestDb, RETIREMENT_SEED_NOW, RETIREMENT_SEED_TODAY, retirementFixtureDoc, seedRetirementFixture, TEST_DATABASE_URL, type TestDb } from "@meridian/db/testing";
import { ENGINE_VERSION, realPlannerEnv } from "@meridian/retirement";
import { defaultRunSettings, StudyKind, type StudyQuestion, type StudyResult } from "@meridian/shared";
import { loadRetirementConfig, type WorkerConfig } from "../env.js";
import { drainQueue } from "../runner.js";

/**
 * Studies on the real engine through the job: one of each kind on two threads started from the
 * worker's bundled thread entry, and one of them inline as well, which must store the same result
 * (L5). The scenario asks for the fewest paths a study runs (2,000): this checks the wiring, not the
 * answers, which are the engine package's own cases.
 */

const APP_DIR = fileURLToPath(new URL("../../", import.meta.url));
const REPO_ROOT = path.join(APP_DIR, "..", "..");
const q = { today: RETIREMENT_SEED_TODAY, now: RETIREMENT_SEED_NOW, env: realPlannerEnv() };
let batch = 0;
const audit = (): AuditContext => ({ userId: null, batchId: `00000000-0000-4000-b000-${String(++batch).padStart(12, "0")}` });
const config: WorkerConfig = { databaseUrl: "unused", secretsKey: "unused", workerId: "test-worker", syncIntervalHours: 6, pollIntervalMs: 10, initialWindowDays: 93, overlapDays: 7, requestTimeoutMs: 5000 };
const QUESTIONS: Record<StudyKind, StudyQuestion> = {
  withdrawal_order: { kind: "withdrawal_order", params: {} },
  roth_conversion: { kind: "roth_conversion", params: { objective: "after_tax_wealth" } },
  claiming: { kind: "claiming", params: { objective: "success" } },
  safe_spending: { kind: "safe_spending", params: { targetBp: 9000 } },
  earliest_retirement: { kind: "earliest_retirement", params: { who: "p1", targetBp: 9000 } },
  sensitivity: { kind: "sensitivity", params: {} },
  combined: { kind: "combined", params: { objective: "after_tax_wealth" } },
};

describe.skipIf(!TEST_DATABASE_URL)("retirement.study on the real engine", () => {
  let t: TestDb;
  let db: Db;
  let scenarioId: string;
  let bundleDir: string;
  let threaded: WorkerConfig;
  const results = new Map<StudyKind, StudyResult>();
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };

  async function study(kind: StudyKind, cfg: WorkerConfig): Promise<StudyResult> {
    const { study: asked } = await requestStudy(db, { ...q, scenarioId, question: QUESTIONS[kind], refresh: false, force: true }, audit());
    logs.length = 0;
    await drainQueue({ db, config: cfg, client: {}, now: () => new Date(), log });
    const detail = await getStudy(db, asked.id, q);
    expect(detail, logs.join("\n")).toMatchObject({ status: "done", engineVersion: ENGINE_VERSION, current: true, errorCode: null });
    expect(detail.pathsDone).toBeGreaterThan(0);
    return detail.result!;
  }

  beforeAll(async () => {
    t = await createTestDb();
    db = t.db;
    await putProfile(db, { ...q, doc: retirementFixtureDoc(await seedRetirementFixture(db)), expectedRevision: 0 }, audit());
    scenarioId = (await createScenario(db, { name: "Small", settings: { ...defaultRunSettings(), paths: 2000 } }, q, audit())).id;
    const cache = path.join(APP_DIR, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    bundleDir = mkdtempSync(path.join(cache, "meridian-study-"));
    const outfile = path.join(bundleDir, "simThread.js");
    const built = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "bundle.mjs"), path.join(APP_DIR, "src", "simThread.ts"), outfile], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(built.status, built.stderr).toBe(0);
    threaded = { ...config, retirement: loadRetirementConfig({ RETIREMENT_THREADS: "2" }, { threadEntry: pathToFileURL(outfile) }).config };
  }, 120_000);
  afterAll(async () => {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
    await t?.cleanup();
  });

  for (const kind of StudyKind.options) {
    it(`${kind} on two threads`, async () => {
      const result = await study(kind, threaded);
      results.set(kind, result);
      expect(result.kind).toBe(kind);
      if (["withdrawal_order", "roth_conversion", "claiming", "combined"].includes(kind)) {
        expect(result.candidates.some((c) => c.key === result.winnerKey && c.status === "scored")).toBe(true);
        expect(result.verdict).toBeDefined();
      } else expect(result.answer?.kind).toBe(kind);
      // The combined study looks at a few hundred plans where the others look at a few dozen.
    }, kind === "combined" ? 600_000 : 180_000);
  }

  it("inline, the same question gives the same result", async () => {
    expect(await study("withdrawal_order", config)).toEqual(results.get("withdrawal_order"));
  }, 180_000);

  it("a study out of time fails and leaves neither a thread nor an active row", async () => {
    const before = process.getActiveResourcesInfo().filter((r) => r === "MessagePort" || r === "Worker").length;
    const { study: asked } = await requestStudy(db, { ...q, scenarioId, question: QUESTIONS.sensitivity, refresh: false, force: true }, audit());
    await drainQueue({ db, config: { ...threaded, retirement: { ...threaded.retirement, studyMaxMs: 1 } }, client: {}, now: () => new Date(), log });
    expect(await getStudy(db, asked.id, q)).toMatchObject({ status: "failed", errorCode: "timeout" });
    expect(process.getActiveResourcesInfo().filter((r) => r === "MessagePort" || r === "Worker")).toHaveLength(before);
    expect(await db.select().from(planStudy).where(eq(planStudy.status, "running"))).toEqual([]);
  }, 60_000);
});
