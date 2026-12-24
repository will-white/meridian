import { describe, expect, it } from "vitest";
import { compareRuns, isSampledPlan, planChanges, settingsChanges, settingsPairingReasons, type ComparedRun, type PairingReasonCode } from "./compare.js";
import type { SimInput } from "./input.js";
import { mergePatch } from "./mergePatch.js";
import { RetirementProfileDoc } from "./profile.js";
import { defaultRunSettings, type RunSettings } from "./settings.js";
import { fixtureProfileDoc, fixtureSimInput } from "./testFixtures.js";

const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const C = "a0000000-0000-4000-8000-000000000003";

/** Thousands of dollars to cents. */
const k = (v: number) => BigInt(v) * 100_000n;

function run(endings: readonly number[], o: Partial<ComparedRun> & { change?: (i: SimInput) => void } = {}): ComparedRun {
  const { change, ...rest } = o;
  const input = fixtureSimInput();
  change?.(input);
  return { input, engineVersion: "2.0.0", endingReal: endings.map(k), depletionYear: endings.map((e) => (e === 0 ? 2050 : -1)), ...rest };
}
const one = (a: ComparedRun, b: ComparedRun) => compareRuns([{ scenarioId: A, run: a }, { scenarioId: B, run: b }]);

describe("compareRuns (optimizers.md §11)", () => {
  it("O26: endings 10, 0, 30, 40 and 12, 5, 30, 38 thousand: won 1, lost 0, not distinct; mean +1,250, nearest-rank median 0", () => {
    const r = one(run([10, 0, 30, 40]), run([12, 5, 30, 38]));
    expect(r.pairing).toEqual({ paired: true, reasons: [] });
    expect(r.pairs).toHaveLength(1);
    expect(r.pairs[0]).toMatchObject({ scenarioId: B, success: { won: 1, lost: 0, distinct: false }, afterTax: null, taxesAndCharges: null });
    // Differences 2, 5, 0, −2: deviations from 1.25 squared are 0.5625 + 14.0625 + 1.5625 + 10.5625 = 26.75;
    // √(26.75 / 12) = 1.493039 thousand; 1.25 < 1.96 × 1.49. Two of four are higher.
    expect(r.pairs[0]!.ending).toEqual({ meanDiff: "125000", seCents: "149304", medianDiff: "0", higherBp: 5000, distinct: false });
  });

  it("after-tax ending wealth takes each scenario's own heirs' rate; taxes add the charges path by path", () => {
    const a = run([100, 100], { endingDeferredReal: [k(50), k(0)], lifetimeTaxReal: [k(20), k(30)], lifetimeChargesReal: [k(5), k(6)] });
    const b = run([100, 100], {
      endingDeferredReal: [k(50), k(0)],
      lifetimeTaxReal: [k(18), k(30)],
      lifetimeChargesReal: [k(6), k(6)],
      change: (i) => void (i.settings.wealth.heirTaxBp = 1200),
    });
    const [pair] = one(a, b).pairs;
    // 100 − 22% × 50 = 89 against 100 − 12% × 50 = 94, then 100 against 100: +5 and 0.
    expect(pair!.afterTax).toMatchObject({ meanDiff: "250000", medianDiff: "0", higherBp: 5000 });
    // 25 → 24 and 36 → 36.
    expect(pair!.taxesAndCharges).toMatchObject({ meanDiff: "-50000", medianDiff: "-100000", higherBp: 0 });
  });

  it("each condition of the pairing is needed, and is named with both values", () => {
    const cases: Array<[PairingReasonCode, ComparedRun, string, string]> = [
      ["baseline_differs", run([1, 2], { change: (i) => void Object.assign(i.meta, { baselineHash: "1".repeat(64), asOf: "2026-11-08" }) }), "2026-10-13", "2026-11-08"],
      ["start_differs", run([1, 2], { change: (i) => void Object.assign(i.plan, { startMonth: "2026-11", firstYearMonths: 2 }) }), "2026-10", "2026-11"],
      ["seed_differs", run([1, 2], { change: (i) => void (i.settings.seed = 7) }), "1", "7"],
      ["return_model_differs", run([1, 2], { change: (i) => void (i.settings.returnModel = { kind: "bootstrap", meanBlockYears: 5 }) }), "bootstrap", "bootstrap"],
      ["paths_differ", run([1, 2, 3]), "2", "3"],
      ["engine_differs", run([1, 2], { engineVersion: "1.1.0" }), "2.0.0", "1.1.0"],
      ["data_differs", run([1, 2], { change: (i) => void (i.data.version = "2027.1.0") }), "2026.11.1", "2027.1.0"],
    ];
    for (const [code, other, first, value] of cases) {
      expect(one(run([1, 2]), other), code).toEqual({ pairing: { paired: false, reasons: [{ code, scenarioId: B, first, other: value }] }, pairs: [] });
    }
    // Another life expectancy or a return shift leaves the market as it was.
    const same = run([1, 2], {
      change: (i) => {
        i.household.people[0]!.longevity = { mode: "fixed", age: 100 };
        i.settings.returnShift = { stocksBp: 100, bondsBp: 100, billsBp: 100 };
      },
    });
    expect(one(run([1, 2]), same).pairing.paired).toBe(true);
  });

  it("a scenario without a finished run, and one that pairs beside one that does not", () => {
    const missing = compareRuns([{ scenarioId: A, run: run([1]) }, { scenarioId: B }, { scenarioId: C, run: run([2]) }]);
    expect(missing.pairing).toEqual({ paired: false, reasons: [{ code: "run_missing", scenarioId: B }] });
    expect(missing.pairs.map((p) => p.scenarioId)).toEqual([C]);
    expect(compareRuns([{ scenarioId: A }, { scenarioId: B, run: run([1]) }])).toEqual({ pairing: { paired: false, reasons: [{ code: "run_missing", scenarioId: A }] }, pairs: [] });
  });

  it("without sampling there is no standard error; a mortality table is sampling", () => {
    const fixed = (i: SimInput) => void (i.settings.returnModel = { kind: "historical", cohorts: "auto" });
    const [pair] = one(run([1, 2], { change: fixed }), run([1, 3], { change: fixed })).pairs;
    expect(pair!.ending).toEqual({ meanDiff: "50000", medianDiff: "0", higherBp: 5000, distinct: true });
    const lives = run([1], { change: (i) => { fixed(i); i.household.people[0]!.longevity = { mode: "mortality", sex: "female", adjustYears: 0, maxAge: 110 }; } });
    expect([isSampledPlan(run([1], { change: fixed }).input), isSampledPlan(lives.input), isSampledPlan(fixtureSimInput())]).toEqual([false, true, true]);
  });
});

describe("what changed", () => {
  it("plans: the leaves that differ, both ways", () => {
    const a = RetirementProfileDoc.parse(fixtureProfileDoc());
    const b = RetirementProfileDoc.parse(mergePatch(a, { people: { p1: { retirementAge: 62 } }, rothConversions: { conv1: null } }));
    expect(planChanges(a, a)).toEqual([]);
    expect(planChanges(a, b)).toEqual([{ path: "people.p1.retirementAge", before: 60, after: 62 }, { path: "rothConversions.conv1", before: a.rothConversions["conv1"] }]);
  });

  it("settings: a plain setting by its leaf, one with a kind as a whole", () => {
    const a = defaultRunSettings();
    const b = defaultRunSettings();
    b.seed = 9;
    b.wealth.heirTaxBp = 1200;
    b.withdrawalOrder = { kind: "bracket_fill", bracket: 1, cashReserveCents: "0" };
    b.returnShift = { stocksBp: -100, bondsBp: 0, billsBp: 0 };
    expect(settingsChanges(a, a)).toEqual([]);
    expect(settingsChanges(a, b)).toEqual([
      { path: "returnShift", after: b.returnShift },
      { path: "seed", before: 1, after: 9 },
      { path: "wealth.heirTaxBp", before: 2200, after: 1200 },
      { path: "withdrawalOrder", before: a.withdrawalOrder, after: b.withdrawalOrder },
    ]);
    expect(settingsChanges(b, a)).toContainEqual({ path: "returnShift", before: b.returnShift });
  });
});

describe("settingsPairingReasons (route 32)", () => {
  const base = defaultRunSettings();
  it("equal settings, or ones that differ in the plan only, warn of nothing", () => {
    expect(settingsPairingReasons(base, { ...base, conversions: { kind: "schedule" } }, B)).toEqual([]);
  });
  it("another seed, path count or return model is named; the historical model's path count is its own", () => {
    expect(settingsPairingReasons(base, { ...base, seed: base.seed + 1, paths: 5000 }, B)).toEqual([
      { code: "seed_differs", scenarioId: B, first: String(base.seed), other: String(base.seed + 1) },
      { code: "paths_differ", scenarioId: B, first: String(base.paths), other: "5000" },
    ]);
    const historical = { ...base, returnModel: { kind: "historical" } as RunSettings["returnModel"] };
    expect(settingsPairingReasons(historical, { ...historical, paths: 5000 }, B)).toEqual([]);
    expect(settingsPairingReasons(base, { ...historical, paths: 5000 }, B).map((r) => r.code)).toEqual(["return_model_differs"]);
  });
});
