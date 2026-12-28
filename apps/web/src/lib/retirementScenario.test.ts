import { AuditEntryView, defaultRunSettings, diffPatch, overrideChanges, RetirementProfileDoc, RunSettings, type ScenarioSummary } from "@meridian/shared";
import { fixtureBaseline, fixtureProfileDoc, IDS } from "@meridian/shared/src/retirement/testFixtures.js";
import { describe, expect, it } from "vitest";
import { setAt } from "./retirementForms.js";
import { formOf, isDirty } from "./retirementProfileForm.js";
import { changeNames, pickScenario, resetChange, scenarioHistoryRows, settingsRows, yearTableFileName } from "./retirementScenario.js";

const doc = RetirementProfileDoc.parse(fixtureProfileDoc());
const names = changeNames(doc, fixtureBaseline());
const RULE_SETS = [{ id: "current_law", label: "Current law" }];

const entry = (before: unknown, after: unknown, action = "update") => AuditEntryView.parse({ id: "e0000000-0000-4000-8000-000000000001", at: "2026-10-14T12:00:00.000Z", username: "robin", entity: "scenario", entityId: IDS.scenario, action, before, after, batchId: "e0000000-0000-4000-8000-000000000002", userId: "e0000000-0000-4000-8000-000000000003" });
const stored = (patch: Record<string, unknown> = {}) => ({ name: "Base plan", notes: null, isDefault: true, archived: false, position: 0, overrides: {}, settings: defaultRunSettings(), ...patch });
const rows = (before: unknown, after: unknown, action?: string) => scenarioHistoryRows([entry(before, after, action)], doc, names, RULE_SETS)[0]!;

describe("a scenario's change chips", () => {
  it("Reset puts one value back to the profile's and leaves the other changes", () => {
    const edited = setAt(setAt(doc, "people.p1.retirementAge", 62), "people.p1.name", "Alex Q");
    const back = resetChange(formOf(edited), doc, "people.p1.retirementAge");
    expect(back.doc.people.p1.retirementAge).toBe(doc.people.p1.retirementAge);
    expect(back.doc.people.p1.name).toBe("Alex Q");
    expect(isDirty(back)).toBe(true);
  });

  it("a part of a value that only holds together as a whole takes the whole back", () => {
    const other = doc.spending.base.mode === "live" ? { mode: "manual", annualCents: "9000000" } : { mode: "live" };
    const edited = setAt(doc, "spending.base", other);
    expect(RetirementProfileDoc.safeParse(edited).success).toBe(true);
    const paths = overrideChanges(doc, diffPatch(doc, edited)).map((c) => c.path);
    for (const path of paths) {
      const back = resetChange(formOf(edited), doc, path);
      expect(RetirementProfileDoc.safeParse(back.doc).success).toBe(true);
      expect(back.doc.spending.base).toEqual(doc.spending.base);
    }
  });
});

describe("the scenario shown on Results", () => {
  const s = (id: string, isDefault: boolean) => ({ id, isDefault }) as ScenarioSummary;
  it("is the one asked for, else the default, else the first", () => {
    const items = [s("a", false), s("b", true)];
    expect(pickScenario(items, "a")?.id).toBe("a");
    expect(pickScenario(items, "gone")?.id).toBe("b");
    expect(pickScenario([s("a", false)], undefined)?.id).toBe("a");
    expect(pickScenario([], "a")).toBeUndefined();
  });
});

describe("the run settings in words", () => {
  it("every choice, the paths only where the model has them", () => {
    const base = settingsRows(defaultRunSettings(), RULE_SETS);
    expect(Object.fromEntries(base.map((r) => [r.label, r.value]))).toMatchObject({ "Cash to keep on hand": "$0.00 in today's dollars", "Tax rule set": "Current law", "Payroll tax": "Subtracted from wages", Paths: "10,000", Seed: "1" });
    const historical = settingsRows(RunSettings.parse({ ...defaultRunSettings(), returnModel: { kind: "historical", cohorts: "wrap" } }), RULE_SETS);
    expect(historical.find((r) => r.label === "Paths")!.value).toBe("One per historical start year");
  });
});

describe("the scenario's history", () => {
  it("an entry whose settings were stored in version 1 still says what changed", () => {
    const { charges: _c, conversions: _r, wealth: _w, ...rest } = defaultRunSettings();
    const v1 = { ...rest, schemaVersion: 1 };
    expect(rows(stored({ settings: v1 }), stored({ settings: { ...v1, seed: 7 } })).lines).toEqual(["Seed: 1 → 7"]);
    expect(rows(stored({ settings: v1 }), stored({ settings: { ...v1, schemaVersion: 9 } })).lines).toEqual(["Changed the run settings"]);
  });

  it("a changed value, a run setting and a rename read before and after, and can be reverted", () => {
    const row = rows(stored(), stored({ name: "Early", overrides: { people: { p1: { retirementAge: 62 } } }, settings: { ...defaultRunSettings(), seed: 7 } }));
    expect(row.revertible).toBe(true);
    expect(row.username).toBe("robin");
    expect(row.lines).toHaveLength(3);
    expect(row.lines[0]).toBe("Renamed: Base plan → Early");
    expect(row.lines[1]).toContain("62");
    expect(row.lines[2]).toBe("Seed: 1 → 7");
  });

  it("a change taken back, and one changed again", () => {
    const at = (age: number) => stored({ overrides: { people: { p1: { retirementAge: age } } } });
    expect(rows(at(62), stored()).lines[0]).toMatch(/^Back to the profile: .*62/);
    expect(rows(at(62), at(63)).lines[0]).toMatch(/63.*\(was: .*62/);
  });

  it("creation, the default and the archive are listed but not reverted: a revert puts back values, not the list", () => {
    expect(rows(null, stored(), "create")).toMatchObject({ lines: ["Created"], revertible: false });
    expect(rows(stored({ isDefault: false }), stored())).toMatchObject({ lines: ["Made the default scenario"], revertible: false });
    expect(rows(stored({ archived: false }), stored({ archived: true }))).toMatchObject({ lines: ["Archived"], revertible: false });
  });

  it("settings stored in an older shape still show as a change", () => {
    expect(rows(stored({ settings: { old: 1 } }), stored()).lines).toEqual(["Changed the run settings"]);
  });
});

describe("the CSV's file name", () => {
  it("holds the scenario, the percentile and the unit, in plain characters", () => {
    expect(yearTableFileName("Retire at 62 / less!", 10, "today")).toBe("meridian-retire-at-62-less-p10-todays-dollars.csv");
    expect(yearTableFileName("Привет", 50, "nominal")).toBe("meridian-p50-nominal.csv");
  });
});
