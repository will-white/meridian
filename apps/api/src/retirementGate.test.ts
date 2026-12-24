import { and, asc, eq, sql } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { z } from "zod";
import { auditLog, job, MAX_YEAR_TABLE_BYTES, planProfile, scenario, simRun, simRunPath, simRunSeries, type Db, planStudy } from "@meridian/db";
import { RETIREMENT_SEED_NOW, retirementFixtureDoc, seedRetirementFixture, type RetirementSeed } from "@meridian/db/testing";
import { DATA_VERSION, ENGINE_VERSION, simulatePath } from "@meridian/retirement";
import { runSimulation, type SimOutput } from "@meridian/retirement/node";
import {
  AccountView,
  DashboardView,
  decodeI16le,
  decodeI64le,
  defaultRunSettings,
  FanSeries,
  inputHash,
  OkResponse,
  ProfileResponse,
  RETIREMENT_API_PREFIX,
  RETIREMENT_ROUTES,
  RetirementProfileDoc,
  RunPathResponse,
  RunRequestResponse,
  ScenarioInputResponse,
  ScenarioView,
  SimInput,
  SimRunDetail,
  SimSummary,
  STORED_PERCENTILES,
  type RetirementProfileDocInput,
} from "@meridian/shared";
import { createTestApp, signInOwner, TEST_DATABASE_URL, viewerCookies, type CookieJar, type TestApp } from "./test/helpers.js";

/**
 * The Phase 4 gate, API side (docs/design/phase-4/strategies-outputs-web.md §7.10 item 2; seams
 * §11 step 31): the plumbing between the owner's data and the engine changes no figure.
 *
 * The planner fixture (inputs-and-data §7.0) is the household. Its profile and a second scenario are
 * saved through the API, a run of each is requested through the API, the worker's own queue runner
 * drains the jobs inline on this thread with the real engine, and everything the API then answers
 * is compared with the engine called directly on the frozen input: the four stored series, the
 * summary, the fan and the warnings with `runSimulation`; the seven stored year tables, and one
 * percentile that is not stored, with `simulatePath`. The engine itself is checked by hand cases
 * and against the independent calculator in packages/retirement/src/gate.test.ts.
 */

const R = RETIREMENT_API_PREFIX;
const NOW = RETIREMENT_SEED_NOW;
/** 65,000 a year in today's dollars: some of the scenario's paths run out of money and some do not. */
const EARLY_SPENDING = "6500000";

/** The part of the worker's runner this suite uses. */
interface WorkerRunner {
  drainQueue(ctx: { db: Db; config: Record<string, unknown>; client: Record<string, never>; now: () => Date; log: Record<"info" | "warn" | "error", (m: string) => void> }): Promise<number>;
}

/**
 * The worker's queue runner, as the worker process runs it. The API does not depend on the worker
 * app (its tsconfig ends at src), so the module is named by its file at run time.
 */
async function workerRunner(): Promise<WorkerRunner> {
  const file = new URL("../../worker/src/runner.ts", import.meta.url).pathname;
  return (await import(/* @vite-ignore */ file)) as WorkerRunner;
}

/** The response's JSON after checking it against a contract (a failed parse names the issues). */
function parsed<T extends z.ZodTypeAny>(schema: T, res: LightMyRequestResponse, status = 200): z.infer<T> {
  expect(res.statusCode, res.body.slice(0, 400)).toBe(status);
  const result = schema.safeParse(res.json());
  expect(result.success, `${res.body.slice(0, 400)} ${JSON.stringify(result.error?.issues ?? [])}`).toBe(true);
  return result.data as z.infer<T>;
}

describe.skipIf(!TEST_DATABASE_URL)("Phase 4 gate: the household's plan through the API, the worker's job and the real engine", () => {
  let t: TestApp;
  let db: Db;
  let runner: WorkerRunner;
  let seed: RetirementSeed;
  let doc: RetirementProfileDocInput;
  let viewer: CookieJar;
  let baseId: string;
  let earlyId: string;
  let baseRun: string;
  let earlyRun: string;
  const logs: string[] = [];

  const get = (url: string, cookies?: CookieJar) => t.call({ method: "GET", url, ...(cookies ? { cookies } : {}) });
  const detail = async (runId: string, cookies?: CookieJar) => parsed(SimRunDetail, await get(`${R}/runs/${runId}`, cookies));
  const inputOf = async (runId: string) => parsed(SimInput, await get(`${R}/runs/${runId}/input`));
  const card = async (cookies?: CookieJar) => parsed(DashboardView, await get("/api/dashboard", cookies)).retirement;
  const request = async (scenarioId: string, payload: Record<string, unknown>, status: number) =>
    parsed(RunRequestResponse, await t.call({ method: "POST", url: `${R}/scenarios/${scenarioId}/runs`, payload }), status);

  /** The worker's turn: every due job, inline (no thread setting in the config). */
  async function drain(): Promise<void> {
    const log = (m: string) => void logs.push(m);
    const config = { databaseUrl: "unused", secretsKey: "unused", workerId: "gate-worker", syncIntervalHours: 6, pollIntervalMs: 10, initialWindowDays: 93, overlapDays: 7, requestTimeoutMs: 5000 };
    await runner.drainQueue({ db, config, client: {}, now: () => NOW, log: { info: log, warn: log, error: log } });
  }

  /** The stored series of a run, decoded. */
  async function storedSeries(runId: string) {
    const rows = await db.select().from(simRunSeries).where(eq(simRunSeries.runId, runId));
    const data = (kind: string) => rows.find((r) => r.kind === kind)!.data;
    expect(rows.map((r) => r.kind).sort()).toEqual(["depletion_year", "ending_deferred_real_cents", "ending_real_cents", "lifetime_charges_real_cents", "lifetime_spending_real_cents", "lifetime_tax_real_cents"]);
    return {
      endingRealCents: decodeI64le(data("ending_real_cents")),
      depletionYear: decodeI16le(data("depletion_year")),
      lifetimeTaxRealCents: decodeI64le(data("lifetime_tax_real_cents")),
      lifetimeSpendingRealCents: decodeI64le(data("lifetime_spending_real_cents")),
      endingDeferredRealCents: decodeI64le(data("ending_deferred_real_cents")),
      lifetimeChargesRealCents: decodeI64le(data("lifetime_charges_real_cents")),
    };
  }

  /** Everything the API and the tables hold of `runId` against the engine called directly on the run's frozen input. */
  async function expectDirectRun(runId: string): Promise<{ input: SimInput; direct: SimOutput }> {
    const input = await inputOf(runId);
    const direct = await runSimulation(input, { threads: 0 });
    const run = await detail(runId);
    expect(run).toMatchObject({ status: "done", paths: direct.paths, pathsDone: direct.paths, successPaths: direct.successPaths, engineVersion: ENGINE_VERSION, dataVersion: DATA_VERSION, current: true });
    expect(SimSummary.parse(run.summary)).toEqual(direct.summary);
    expect(run.summary!.digest).toBe(direct.summary.digest);
    expect(FanSeries.parse(run.fan)).toEqual(direct.fan);
    expect(run.warnings).toEqual(direct.warnings);
    // floor(funded × 10,000 ÷ paths), the headline's rule (strategies-outputs-web OUT-2).
    expect(run.successBp).toBe(Math.floor((direct.successPaths * 10_000) / direct.paths));

    const series = await storedSeries(runId);
    for (const key of ["endingRealCents", "depletionYear", "lifetimeTaxRealCents", "lifetimeSpendingRealCents", "endingDeferredRealCents", "lifetimeChargesRealCents"] as const) {
      expect(series[key].length, key).toBe(direct.paths);
      expect((series[key] as ArrayLike<number | bigint>)[0], key).toBe((direct[key] as ArrayLike<number | bigint>)[0]);
      const differs = Array.from({ length: direct.paths }, (_, i) => i).filter((i) => series[key][i] !== direct[key]![i]);
      expect(differs, key).toEqual([]);
    }

    // The path at percentile p: ending wealth ascending, then the earlier failure (never last), then the path's number.
    const failed = (k: number) => (direct.depletionYear[k] === -1 ? Number.POSITIVE_INFINITY : direct.depletionYear[k]!);
    const order = Array.from({ length: direct.paths }, (_, i) => i).sort((a, b) => {
      const x = direct.endingRealCents[a]!;
      const y = direct.endingRealCents[b]!;
      if (x !== y) return x < y ? -1 : 1;
      return failed(a) === failed(b) ? a - b : failed(a) - failed(b);
    });
    expect(run.storedPercentiles).toEqual([...STORED_PERCENTILES]);
    for (const percentile of [...STORED_PERCENTILES, 37]) {
      const path = parsed(RunPathResponse, await get(`${R}/runs/${runId}/paths/${percentile}`));
      const rank = Math.max(0, Math.ceil((percentile * direct.paths) / 100) - 1);
      const k = order[rank]!;
      expect(path, `percentile ${percentile}`).toMatchObject({ percentile, rank, pathIndex: k, source: percentile === 37 ? "resimulated" : "stored", endingRealCents: direct.endingRealCents[k]!.toString() });
      const own = simulatePath(input, k);
      expect(path.table, `percentile ${percentile}`).toEqual(own.table);
      expect(own.endingRealCents).toBe(direct.endingRealCents[k]);
      expect(path.table.rows.at(-1)!.ending.totalReal).toBe(path.endingRealCents);
    }
    return { input, direct };
  }

  beforeAll(async () => {
    runner = await workerRunner();
    // The default planner: the engine itself (createTestApp passes none).
    t = await createTestApp({ now: () => NOW });
    db = t.db.db;
    seed = await seedRetirementFixture(db);
    await signInOwner(t);
    viewer = await viewerCookies(t);
    doc = retirementFixtureDoc(seed);
  }, 120_000);
  afterAll(async () => {
    await t?.cleanup();
  });

  it("the profile and a scenario are saved through the API, and the dashboard asks for a first run", async () => {
    expect(await card()).toBeNull();
    const profile = parsed(ProfileResponse, await t.call({ method: "PUT", url: `${R}/profile`, payload: { doc, expectedRevision: 0 } }));
    expect(profile).toMatchObject({ exists: true, revision: 1, baselineStored: true });
    expect(profile.doc).toEqual(RetirementProfileDoc.parse(doc));
    expect(profile.issues.filter((i) => i.severity === "error")).toEqual([]);
    // HC-D1's hand figures, through the API: base 3,955,000 + 45,000, essential 2,400,000.
    expect(profile.effective).toMatchObject({ baseSpendingCents: "4000000", essentialSpendingCents: "2400000" });
    baseId = profile.defaultScenarioId!;

    // The scenario retires Alex at 58, spends far more than the ledger's 40,000 a year, and has its own run settings.
    const early = { ...doc, people: { ...doc.people, p1: { ...doc.people.p1, retirementAge: 58 } }, spending: { ...doc.spending, base: { mode: "manual" as const, annualCents: EARLY_SPENDING } } };
    const settings = { ...defaultRunSettings(), paths: 2_000, seed: 7, returnModel: { kind: "parametric", preset: "conservative" } };
    const sc = parsed(ScenarioView, await t.call({ method: "POST", url: `${R}/scenarios`, payload: { name: "Retire at 58", doc: early, profileRevision: 1, settings } }), 201);
    expect(sc).toMatchObject({ isDefault: false, overrides: { people: { p1: { retirementAge: 58 } }, spending: { base: { mode: "manual", annualCents: EARLY_SPENDING } } }, settings: { paths: 2_000, seed: 7 } });
    earlyId = sc.id;
    expect(await card()).toMatchObject({ state: "no_run", scenarioId: baseId });
  });

  it("a run of the default scenario: 10,000 paths through the worker's job, equal to the engine called directly", async () => {
    const asked = await request(baseId, {}, 202);
    expect(asked).toMatchObject({ created: true, reused: false, run: { status: "queued" } });
    baseRun = asked.run.id;
    expect(await card()).toMatchObject({ state: "running", active: { runId: baseRun, status: "queued" }, run: null });

    await drain();
    const [row] = await db.select().from(simRun).where(eq(simRun.id, baseRun));
    expect(row, logs.join("\n")).toMatchObject({ status: "done", threads: 0, errorCode: null });
    expect((await db.select().from(job).where(eq(job.id, row!.jobId!)))[0]).toMatchObject({ type: "retirement.simulate", status: "done", attempts: 1 });

    const { input, direct } = await expectDirectRun(baseRun);
    expect(input.settings).toMatchObject({ paths: 10_000, seed: 1, returnModel: { kind: "bootstrap", meanBlockYears: 10 } });
    // This household spends 40,000 a year of today's dollars and every path funds it; the scenario below has failures.
    expect(direct.paths).toBe(10_000);
  }, 300_000);

  it("the saved scenario's run carries its own changes and settings, and equals the engine too", async () => {
    earlyRun = (await request(earlyId, { refresh: false }, 202)).run.id;
    await drain();
    const { input, direct } = await expectDirectRun(earlyRun);
    expect(input.settings).toMatchObject({ paths: 2_000, seed: 7, returnModel: { kind: "parametric", preset: "conservative" } });
    expect(input.spending.baseAnnualCents).toBe(EARLY_SPENDING);
    expect(direct.paths).toBe(2_000);
    // Neither certain nor hopeless: the comparison had both kinds of path, and failure years with them.
    expect(direct.successPaths).toBeGreaterThan(0);
    expect(direct.successPaths).toBeLessThan(direct.paths);
    const base = await inputOf(baseRun);
    // Same birth month, an earlier retirement: 58 is the profile's age less the difference in years.
    const year = (i: SimInput) => Number(i.household.people[0]!.retirementMonth.slice(0, 4));
    expect(year(base) - year(input)).toBe(doc.people.p1.retirementAge - 58);
  }, 300_000);

  it("the input hash is stable: the same on every reading, reused without a new run, and repeated by a forced one with the same results", async () => {
    const [row] = await db.select().from(simRun).where(eq(simRun.id, baseRun));
    const input = await inputOf(baseRun);
    expect(await inputHash(input)).toBe(row!.inputHash);
    const now = parsed(ScenarioInputResponse, await get(`${R}/scenarios/${baseId}/input`));
    expect(now).toMatchObject({ inputHash: row!.inputHash, reusableRunId: baseRun });

    // Asking again recomputes the baseline from the live data (the default): nothing moved, so the finished run answers.
    const again = await request(baseId, {}, 200);
    expect(again).toMatchObject({ created: false, reused: true, run: { id: baseRun }, baselineChanges: [] });

    const forced = await request(baseId, { force: true }, 202);
    expect(forced.run.id).not.toBe(baseRun);
    await drain();
    const [second] = await db.select().from(simRun).where(eq(simRun.id, forced.run.id));
    expect(second).toMatchObject({ status: "done", inputHash: row!.inputHash, successPaths: row!.successPaths });
    expect(second!.summary).toEqual(row!.summary);
    expect(second!.fan).toEqual(row!.fan);
    expect(await storedSeries(forced.run.id)).toEqual(await storedSeries(baseRun));
    const tables = (runId: string) => db.select({ percentile: simRunPath.percentile, pathIndex: simRunPath.pathIndex, yearTable: simRunPath.yearTable }).from(simRunPath).where(eq(simRunPath.runId, runId)).orderBy(asc(simRunPath.percentile));
    expect(await tables(forced.run.id)).toEqual(await tables(baseRun));
    // The dashboard's run is the newest finished one of the default scenario.
    expect(await card()).toMatchObject({ state: "ready", run: { id: forced.run.id } });
    parsed(OkResponse, await t.call({ method: "DELETE", url: `${R}/runs/${forced.run.id}` }));
  }, 300_000);

  it("each stored year table is far below the 2 MB guard (seams C48), as Postgres holds it", async () => {
    const [size] = await db
      .select({ largest: sql<number>`max(octet_length(${simRunPath.yearTable}::text))::int`, tables: sql<number>`count(*)::int` })
      .from(simRunPath)
      .where(eq(simRunPath.runId, baseRun));
    expect(size!.tables).toBe(7);
    expect(size!.largest).toBeGreaterThan(10_000);
    expect(size!.largest).toBeLessThan(MAX_YEAR_TABLE_BYTES / 4);
  });

  it("the dashboard card shows the default scenario's run, with the engine's figures, to the owner and the viewer", async () => {
    const run = await detail(baseRun);
    const expected = {
      state: "ready",
      scenarioId: baseId,
      active: null,
      issues: 0,
      run: {
        id: baseRun,
        paths: 10_000,
        successPaths: run.summary!.successPaths,
        successBp: run.successBp,
        medianEndingRealCents: run.summary!.endingWealthReal.p50,
        p10EndingRealCents: run.summary!.endingWealthReal.p10,
        stale: { inputsChanged: false, engineChanged: false },
      },
    };
    expect(await card()).toMatchObject(expected);
    expect(await card(viewer)).toMatchObject(expected);
  });

  it("a viewer reads all of it and is refused every change; nothing is written", async () => {
    const [entry] = await db.select({ id: auditLog.id }).from(auditLog).where(and(eq(auditLog.entity, "scenario"), eq(auditLog.entityId, earlyId))).limit(1);
    /** An accepted body for each route the contract reserves to the owner, by the contract's number. */
    const bodies: Record<number, Record<string, unknown> | undefined> = {
      3: { doc, expectedRevision: 1 },
      4: { auditId: entry!.id, expectedRevision: 1 },
      6: {},
      8: { name: "By a viewer" },
      10: { expectedRevision: 1, name: "Renamed" },
      11: undefined,
      12: { auditId: entry!.id, expectedRevision: 1 },
      14: { force: true },
      19: undefined,
      20: { pinned: true },
      21: undefined,
      25: { kind: "claiming", params: {} },
      28: undefined,
      29: undefined,
      30: { candidateKey: "answer", name: "By a viewer" },
      32: { scenarioIds: [baseId, earlyId] },
    };
    const state = async () => ({
      profile: await db.select().from(planProfile),
      scenarios: await db.select().from(scenario).orderBy(asc(scenario.id)),
      runs: await db.select().from(simRun).orderBy(asc(simRun.id)),
      paths: await db.$count(simRunPath),
      series: await db.$count(simRunSeries),
      jobs: await db.$count(job),
      studies: await db.$count(planStudy),
      audit: await db.$count(auditLog),
    });
    const before = await state();

    const changes = RETIREMENT_ROUTES.filter((r) => r.role === "owner");
    expect(changes.map((r) => r.n)).toEqual(Object.keys(bodies).map(Number));
    for (const route of changes) {
      const url = `${R}${route.path.replace(":id", route.path.startsWith("/runs/") ? baseRun : earlyId)}`;
      const payload = bodies[route.n];
      const res = await t.call({ method: route.method, url, cookies: viewer, ...(payload === undefined ? {} : { payload }) });
      expect(res.statusCode, `${route.n} ${route.method} ${url}: ${res.body.slice(0, 200)}`).toBe(403);
      expect(res.json()).toMatchObject({ code: "viewer" });
    }

    for (const url of [`${R}/profile`, `${R}/scenarios`, `${R}/scenarios/${baseId}/input`, `${R}/runs?scenarioId=${baseId}`, `${R}/runs/${baseRun}/input`, `${R}/runs/${baseRun}/paths/50`]) {
      expect((await get(url, viewer)).statusCode, url).toBe(200);
    }
    // The same answers as the owner's, the re-simulated percentile included.
    expect(await detail(baseRun, viewer)).toEqual(await detail(baseRun));
    const p37 = `${R}/runs/${baseRun}/paths/37`;
    expect((await get(p37, viewer)).json()).toEqual((await get(p37)).json());
    expect(await state()).toEqual(before);
  });

  it("a balance changed through the API changes the next run's input, and the card says the last run is out of date until then", async () => {
    const before = await inputOf(baseRun);
    const [old] = await db.select({ inputHash: simRun.inputHash }).from(simRun).where(eq(simRun.id, baseRun));
    // Savings held 20,000.00; 5,000.00 more is recorded today.
    parsed(AccountView, await t.call({ method: "POST", url: `/api/accounts/${seed.accounts.S}/balances`, payload: { balanceCents: "2500000" } }));

    const asked = await request(baseId, {}, 202);
    expect(asked).toMatchObject({ created: true, reused: false });
    expect(asked.baselineChanges.length).toBeGreaterThan(0);
    // The last finished run no longer has the stored inputs.
    expect(await card()).toMatchObject({ active: { runId: asked.run.id }, run: { id: baseRun, stale: { inputsChanged: true } } });
    await drain();

    const after = await inputOf(asked.run.id);
    const savings = (i: SimInput) => i.accounts.find((a) => a.id === seed.accounts.S)!.balanceCents;
    expect([savings(before), savings(after)]).toEqual(["2000000", "2500000"]);
    const run = await detail(asked.run.id);
    expect(run.inputHash).toBe(await inputHash(after));
    expect(run.inputHash).not.toBe(old!.inputHash);
    // The same draws (seed 1) on 5,000.00 more: the median path ends with more.
    expect(BigInt(run.medianEndingRealCents!)).toBeGreaterThan(BigInt((await detail(baseRun)).medianEndingRealCents!));
    expect(await card()).toMatchObject({ state: "ready", active: null, run: { id: asked.run.id, stale: { inputsChanged: false, engineChanged: false } } });
  }, 300_000);
});
