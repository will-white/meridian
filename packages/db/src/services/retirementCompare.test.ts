import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ComparisonResponse, defaultRunSettings, RetirementProfileDoc, SimRunView, type RunSettings } from "@meridian/shared";
import { eq } from "drizzle-orm";
import { scenario, simRun, simRunSeries } from "../schema/index.js";
import { FAKE_ENDINGS, FAKE_ENGINE_VERSION, fakePlannerEnv, fakeRunResult, fakeSimSummary } from "../test/retirementFakes.js";
import { RETIREMENT_SEED_NOW, RETIREMENT_SEED_TODAY, retirementFixtureDoc, seedRetirementFixture } from "../test/retirementSeed.js";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "../test/db.js";
import type { AuditContext } from "./audit.js";
import { compareScenarios } from "./retirementCompare.js";
import { putProfile } from "./retirementProfile.js";
import { beginSimRun, completeSimRun, requestRun, type SimRunResult } from "./retirementRuns.js";
import { createScenario } from "./retirementScenarios.js";

/** Route 31's service: stored runs and their series read back, paired by the shared `compareRuns` (its own cases are in shared). */

const q = { today: RETIREMENT_SEED_TODAY, now: RETIREMENT_SEED_NOW, env: fakePlannerEnv() };
let batch = 0;
const ctx = (): AuditContext => ({ userId: null, batchId: `00000000-0000-4000-8000-${String(++batch).padStart(12, "0")}` });

describe.skipIf(!TEST_DATABASE_URL)("compareScenarios (optimizers.md §11)", () => {
  let t: TestDb;
  let base: string;
  let doc: RetirementProfileDoc;

  beforeAll(async () => {
    t = await createTestDb();
    doc = RetirementProfileDoc.parse(retirementFixtureDoc(await seedRetirementFixture(t.db)));
    base = (await putProfile(t.db, { ...q, doc, expectedRevision: 0 }, ctx())).defaultScenarioId!;
  });
  afterAll(async () => {
    await t?.cleanup();
  });

  async function finish(scenarioId: string, over: Partial<SimRunResult> = {}, engineVersion = FAKE_ENGINE_VERSION): Promise<string> {
    const { run } = await requestRun(t.db, { ...q, scenarioId, refresh: false, force: true }, ctx());
    await beginSimRun(t.db, run.id, { engineVersion, threads: 0 });
    expect(await completeSimRun(t.db, run.id, { ...fakeRunResult(), ...over }, {})).toBe(true);
    return run.id;
  }
  const make = async (name: string, change: (s: RunSettings) => void, edited?: RetirementProfileDoc) => {
    const settings = defaultRunSettings();
    change(settings);
    return (await createScenario(t.db, { name, settings, ...(edited && { doc: edited, profileRevision: 1 }) }, q, ctx())).id;
  };

  it("two to four different scenarios, each of which exists", async () => {
    const other = "b0000000-0000-4000-8000-000000000001";
    for (const scenarioIds of [[base], [base, base], [base, ...[2, 3, 4, 5].map((n) => other.slice(0, -1) + n)]]) {
      await expect(compareScenarios(t.db, { ...q, scenarioIds })).rejects.toMatchObject({ status: 400, code: "validation" });
    }
    await expect(compareScenarios(t.db, { ...q, scenarioIds: [base, other] })).rejects.toMatchObject({ status: 404 });
  });

  it("no finished run: the plans' changes are still listed", async () => {
    const early = structuredClone(doc);
    early.people.p1.retirementAge = 58;
    const id = await make("Retire at 58", (s) => void (s.wealth.heirTaxBp = 1200), early);
    const r = await compareScenarios(t.db, { ...q, scenarioIds: [base, id] });
    expect(ComparisonResponse.parse(r)).toEqual(r);
    expect(r.scenarios.map((s) => [s.scenario.id, s.run, s.summary])).toEqual([[base, null, null], [id, null, null]]);
    expect(r.pairing).toEqual({ paired: false, reasons: [{ code: "run_missing", scenarioId: base }, { code: "run_missing", scenarioId: id }] });
    expect(r.changes).toEqual([
      { scenarioId: id, plan: [{ path: "people.p1.retirementAge", before: 60, after: 58 }], settings: [{ path: "wealth.heirTaxBp", before: 2200, after: 1200 }] },
    ]);
  });

  it("the newest finished runs path by path: success, ending wealth, after the heirs' tax, taxes with charges", async () => {
    const id = await make("Heirs at 12%", (s) => void (s.wealth.heirTaxBp = 1200));
    // An older run of the first scenario with other endings does not count.
    await finish(base, { endingRealCents: BigInt64Array.from(FAKE_ENDINGS, (e) => e * 3n), summary: fakeSimSummary() });
    const deferred = BigInt64Array.from(FAKE_ENDINGS, (e) => e / 2n);
    const charges = BigInt64Array.from(FAKE_ENDINGS, () => 10n);
    const first = await finish(base, { endingDeferredRealCents: deferred, lifetimeChargesRealCents: charges });
    // The second scenario funds path 0, which the first does not, and ends every path 100 higher.
    const second = await finish(id, {
      successPaths: 9,
      summary: { ...fakeSimSummary(), successPaths: 9 },
      endingRealCents: BigInt64Array.from(FAKE_ENDINGS, (e) => e + 100n),
      depletionYear: Int16Array.of(-1, -1, 2047, -1, -1, -1, -1, -1, -1, -1),
      endingDeferredRealCents: deferred,
      lifetimeChargesRealCents: BigInt64Array.from(FAKE_ENDINGS, () => 7n),
      tables: fakeTables(),
    });
    const r = await compareScenarios(t.db, { ...q, scenarioIds: [base, id] });
    expect(ComparisonResponse.parse(r)).toEqual(r);
    expect(r.scenarios.map((s) => s.run!.id)).toEqual([first, second]);
    expect(SimRunView.parse(r.scenarios[0]!.run)).toMatchObject({ current: true, successPaths: 8 });
    expect(r.scenarios[1]!.summary!.successPaths).toBe(9);
    expect(r.pairing).toEqual({ paired: true, reasons: [] });
    // Equal differences have no spread, so every one of them is distinct.
    // After tax: 100 + (22% − 12%) of the deferred half: endings/20 = 0, 25, 0, 15, 60, 7.5, 35, 20, 45, 10, rounded per
    // path within a cent; their mean is 435 / 20 = 21.75, so 121.75 → 122.
    expect(r.pairs).toMatchObject([
      {
        scenarioId: id,
        success: { won: 1, lost: 0, distinct: false },
        ending: { meanDiff: "100", seCents: "0", medianDiff: "100", higherBp: 10000, distinct: true },
        afterTax: { meanDiff: "122", higherBp: 10000 },
        taxesAndCharges: { meanDiff: "-3", medianDiff: "-3", higherBp: 0, distinct: true },
      },
    ]);
  });

  it("a run stored without the newer series has null there; another engine version does not pair", async () => {
    const id = await make("Older", () => {});
    const runId = await finish(id);
    const r = await compareScenarios(t.db, { ...q, scenarioIds: [base, id] });
    expect(r.pairs).toMatchObject([{ scenarioId: id, afterTax: null, taxesAndCharges: null }]);
    await t.db.update(simRun).set({ engineVersion: "1.1.0" }).where(eq(simRun.id, runId));
    const old = await compareScenarios(t.db, { ...q, scenarioIds: [base, id] });
    expect(old.pairing.reasons).toEqual([{ code: "engine_differs", scenarioId: id, first: FAKE_ENGINE_VERSION, other: "1.1.0" }]);
    expect(old.scenarios[1]!.run!.current).toBe(false);
    // Series pruned meanwhile: the figures stay, nothing is paired.
    await t.db.delete(simRunSeries).where(eq(simRunSeries.runId, runId));
    expect((await compareScenarios(t.db, { ...q, scenarioIds: [base, id] })).pairing.reasons).toEqual([{ code: "run_missing", scenarioId: id }]);
  });

  it("changes that no longer apply to the profile leave plan null", async () => {
    const id = await make("Broken", () => {});
    await t.db.update(scenario).set({ overrides: { people: { p1: { birthMonth: 13 } } } }).where(eq(scenario.id, id));
    const r = await compareScenarios(t.db, { ...q, scenarioIds: [base, id] });
    expect(r.changes).toEqual([{ scenarioId: id, plan: null, settings: [] }]);
  });
});

/** The stored percentiles' tables for the second scenario's series: the fake's, of every path. */
function fakeTables(): SimRunResult["tables"] {
  return FAKE_ENDINGS.map((_, k) => ({ ...fakeRunResult().tables[0]!, pathIndex: k }));
}
