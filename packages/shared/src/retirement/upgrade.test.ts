import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { chargesOff } from "./charges.js";
import { canonicalJson, hashableInput } from "./freeze.js";
import { SimInput, upgradeSimInput } from "./input.js";
import { diffPatch, effectiveProfileDoc, overrideChanges } from "./mergePatch.js";
import { UnsupportedSchemaVersionError } from "./primitives.js";
import { RetirementProfileDoc, upgradeProfileDoc } from "./profile.js";
import { resolvePlan } from "./resolve.js";
import { deflateYearRow, SimSummary, upgradeSimSummary, upgradeYearTable, YearRow, YearTable, type YearCharges } from "./results.js";
import { defaultRunSettings, RunSettings, upgradeRunSettings } from "./settings.js";
import { exampleSimSummary, exampleYearRow, exampleYearTable, fixtureProfileDoc, fixtureResolveArgs, fixtureResolveContext, fixtureSimInput, forbiddenValuePaths } from "./testFixtures.js";

/**
 * Version 1 documents still open (Phase 5 plan, decisions 2 and 4; charges.md §10.4). The files of
 * `fixtures/v1/` were written by the Phase 4 schemas (commit 59752d7) from this package's test
 * fixtures; they are stored documents and are never written again.
 */
const stored = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`./fixtures/v1/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

const FUNCTIONS = [
  ["profile", upgradeProfileDoc, RetirementProfileDoc],
  ["settings", upgradeRunSettings, RunSettings],
  ["input", upgradeSimInput, SimInput],
  ["summary", upgradeSimSummary, SimSummary],
  ["yearTable", upgradeYearTable, YearTable],
] as const;

describe("upgrades from version 1", () => {
  it.each(FUNCTIONS)("%s: a stored version 1 becomes a valid version 2, which is then the identity; the stored one is untouched", (name, upgrade, schema) => {
    const raw = stored(name);
    const copy = structuredClone(raw);
    expect(raw["schemaVersion"]).toBe(1);
    // The current schema refuses it: writes stay strict.
    expect(schema.safeParse(raw).success).toBe(false);
    const v2 = upgrade(raw);
    expect(v2.schemaVersion).toBe(2);
    expect(forbiddenValuePaths(v2)).toEqual([]);
    expect(schema.parse(v2)).toEqual(v2);
    expect(upgrade(JSON.parse(JSON.stringify(v2)))).toEqual(v2);
    expect(raw).toEqual(copy);
  });

  it.each(FUNCTIONS)("%s: an unknown version, a non-document and a version 1 with an unknown or a version 2 field are refused", (name, upgrade) => {
    expect(() => upgrade({ ...stored(name), schemaVersion: 3 })).toThrow(UnsupportedSchemaVersionError);
    expect(() => upgrade(null)).toThrow(UnsupportedSchemaVersionError);
    expect(() => upgrade({ ...stored(name), extra: 1 })).toThrow(ZodError);
  });

  it("a version 1 document with a version 2 field was not written by version 1", () => {
    expect(() => upgradeProfileDoc({ ...stored("profile"), otherHouseholdMembers: 1 })).toThrow(ZodError);
    expect(() => upgradeRunSettings({ ...stored("settings"), wealth: {} })).toThrow(ZodError);
    expect(() => upgradeRunSettings({ ...stored("settings"), withdrawalOrder: { kind: "proportional" } })).toThrow(ZodError);
  });

  it("the profile gains empty charge fields and keeps everything else", () => {
    const v2 = upgradeProfileDoc(stored("profile"));
    expect(v2).toEqual(RetirementProfileDoc.parse(fixtureProfileDoc()));
    expect(v2.priorMagi).toEqual({});
    expect(v2.otherHouseholdMembers).toBe(0);
    expect(v2.spending.healthcare).toMatchObject({ marketplace: {}, medicare: { enrollment: "at_65", partD: true } });
  });

  it("C13: a scenario's settings gain every charge on; a frozen input gains every charge off", () => {
    expect(upgradeRunSettings(stored("settings"))).toEqual(defaultRunSettings());
    expect(upgradeRunSettings(stored("settings")).charges).toEqual({ irmaa: true, aca: "current_law", stateTax: true, stateRuleSet: "current_law", taborRateCutBp: 0 });
    const input = upgradeSimInput(stored("input"));
    expect(input.settings).toEqual({ ...defaultRunSettings(), charges: { irmaa: false, aca: "off", stateTax: false, stateRuleSet: "current_law", taborRateCutBp: 0 } });
    expect(input).toEqual({ ...fixtureSimInput(), settings: { ...defaultRunSettings(), charges: chargesOff() } });
    expect(input.household).toMatchObject({ priorMagi: [], otherMembers: 0 });
  });

  it("an old run is not what its scenario would freeze now: the charges differ", () => {
    expect(canonicalJson(hashableInput(upgradeSimInput(stored("input"))))).not.toBe(canonicalJson(hashableInput(fixtureSimInput())));
  });

  it("a summary and a year table of version 1 say nothing about charges (absent, not 0)", () => {
    const summary = upgradeSimSummary(stored("summary"));
    expect(summary).toEqual(exampleSimSummary());
    for (const key of ["charges", "endingAfterTaxReal", "heirTaxBp"]) expect(Object.hasOwn(summary, key), key).toBe(false);
    const table = upgradeYearTable(stored("yearTable"));
    expect(table).toEqual({ ...exampleYearTable(), rows: [{ ...exampleYearRow(), preStart: { takeHome: "100", tax: "10" } }] });
    expect(Object.hasOwn(table.rows[0]!, "charges")).toBe(false);
    expect(Object.hasOwn(table.rows[0]!.preStart!, "charges")).toBe(false);
  });
});

describe("a version 1 scenario over a version 1 profile", () => {
  /** Alex retires at 58 and one goal is dropped: a patch as Phase 4 stored it. */
  const patch = { people: { p1: { retirementAge: 58 } }, spending: { goals: { roof: null }, healthcare: { medicareAnnualCents: "700000" } } };

  it("shows its own edits and no invented ones", () => {
    const base = upgradeProfileDoc(stored("profile"));
    expect(overrideChanges(base, {})).toEqual([]);
    expect(overrideChanges(base, patch).map((c) => c.path).sort()).toEqual(["people.p1.retirementAge", "spending.goals.roof", "spending.healthcare.medicareAnnualCents"]);
    // The editor sends the whole effective document back: the stored patch comes out unchanged.
    const effective = effectiveProfileDoc(base, patch);
    if (!effective.ok) throw new Error(effective.message);
    expect(diffPatch(base, effective.doc)).toEqual(patch);
    expect(diffPatch(base, base)).toEqual({});
  });

  it("comparing with the stored document instead would invent edits (why the upgraded base is the one to use)", () => {
    expect(Object.keys(diffPatch(stored("profile"), upgradeProfileDoc(stored("profile"))))).not.toEqual([]);
  });

  it("resolves", () => {
    const r = resolvePlan(fixtureResolveArgs({ doc: upgradeProfileDoc(stored("profile")), overrides: patch, settings: upgradeRunSettings(stored("settings")) }), fixtureResolveContext());
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(r.input!.household.people[0]!.retirementMonth).toBe("2033-06");
  });
});

describe("the version 2 fields in the frozen input", () => {
  it("the two returns before the plan start in order, quotes with the plan bought written out, dependents and Part D", () => {
    const doc = RetirementProfileDoc.parse(fixtureProfileDoc());
    const quote = { benchmarkMonthlyCents: "110000", quotedAtAge: 60 };
    const edited = RetirementProfileDoc.parse({
      ...doc,
      otherHouseholdMembers: 2,
      // The plan starts in 2026: only 2024 and 2025 are looked back to.
      priorMagi: Object.fromEntries(["2025", "2023", "2024", "2026"].map((y) => [y, { filingStatus: "married_joint", magiCents: `${y}00` }])),
      spending: { ...doc.spending, healthcare: { ...doc.spending.healthcare, marketplace: { p1: quote, p2: { ...quote, enrolledMonthlyCents: "90000" } }, medicare: { partD: false } } },
    });
    const { input } = resolvePlan(fixtureResolveArgs({ doc: edited }), fixtureResolveContext());
    expect(input!.household).toMatchObject({
      otherMembers: 2,
      priorMagi: [
        { year: 2024, filingStatus: "married_joint", magiCents: "202400" },
        { year: 2025, filingStatus: "married_joint", magiCents: "202500" },
      ],
    });
    expect(input!.spending.healthcare.map((h) => [h.medicarePartD, h.marketplace])).toEqual([
      [false, { ...quote, enrolledMonthlyCents: "110000" }],
      [false, { ...quote, enrolledMonthlyCents: "90000" }],
    ]);
  });

  it("the profile's bounds: at most ten past returns, tax years as keys, quotes for ages 21 to 64", () => {
    const doc = RetirementProfileDoc.parse(fixtureProfileDoc());
    const ok = (o: object) => RetirementProfileDoc.safeParse({ ...doc, ...o }).success;
    const years = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [String(2010 + i), { filingStatus: "single", magiCents: "0" }]));
    expect([ok({ priorMagi: years(10) }), ok({ priorMagi: years(11) })]).toEqual([true, false]);
    expect(ok({ priorMagi: { last: { filingStatus: "single", magiCents: "0" } } })).toBe(false);
    expect([ok({ otherHouseholdMembers: 10 }), ok({ otherHouseholdMembers: 11 })]).toEqual([true, false]);
    const quoted = (quotedAtAge: number) => ok({ spending: { ...doc.spending, healthcare: { ...doc.spending.healthcare, marketplace: { p1: { benchmarkMonthlyCents: "1", quotedAtAge } } } } });
    expect([quoted(20), quoted(21), quoted(64), quoted(65)]).toEqual([false, true, true, false]);
  });
});

describe("a year's charges in today's dollars", () => {
  it("every amount is deflated at the start of the year and the parts still add up", () => {
    // Two people: 1,004.40 + 1,004.40 + 184.80 + 184.80 (I2's 2,378.40, charges.md §4.3) + premium
    // 24,000.00 − credit 19,314.94 (A3, §5.4) + state 1,811.20 (S1, §6.3) = 8,874.66.
    const charges: YearCharges = {
      irmaaPartB: ["100440", "100440"],
      irmaaPartD: ["18480", "18480"],
      irmaaTier: 1,
      irmaaMagi: "22400001",
      marketplacePremium: "2400000",
      premiumTaxCredit: "1931494",
      stateTax: "181120",
      total: "887466",
      aca: { months: 12, povertyRatioBp: 25000, applicableBp: 866, magiLimit: "8656000" },
      state: { code: "CO", base: "9160000", additions: "0", socialSecuritySubtraction: "4250000", retirementSubtraction: "300000", taxable: "4610000" },
    };
    const row = YearRow.parse({ ...exampleYearRow(), cpiStart: "1.100000000", cpiEnd: "1.127500000", charges, preStart: { takeHome: "1100", tax: "110", charges: "11" } });
    const real = deflateYearRow(row);
    expect(YearRow.parse(real)).toEqual(real);
    const c = real.charges!;
    // 887,466 ÷ 1.1 = 806,787.27.
    expect(c.total).toBe("806787");
    const sum = [...c.irmaaPartB, ...c.irmaaPartD, c.marketplacePremium, c.stateTax].reduce((s, v) => s + BigInt(v), 0n) - BigInt(c.premiumTaxCredit);
    expect(sum).toBe(806_787n);
    // 100,440 ÷ 1.1 = 91,309.09; 18,480 ÷ 1.1 = 16,800; 181,120 ÷ 1.1 = 164,654.55; 1,931,494 ÷ 1.1 = 1,755,903.64.
    expect([c.irmaaPartB, c.irmaaPartD, c.stateTax, c.premiumTaxCredit]).toEqual([["91309", "91309"], ["16800", "16800"], "164655", "1755904"]);
    // 2,400,000 ÷ 1.1 = 2,181,818.18; the rounded parts already sum to the total.
    expect(c.marketplacePremium).toBe("2181818");
    expect([c.irmaaTier, c.aca, c.state?.taxable]).toEqual([1, { months: 12, povertyRatioBp: 25000, applicableBp: 866, magiLimit: "7869091" }, "4190909"]);
    expect(real.preStart).toEqual({ takeHome: "1000", tax: "100", charges: "10" });
  });
});
