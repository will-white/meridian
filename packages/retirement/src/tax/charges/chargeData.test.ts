import { describe, expect, it } from "vitest";
import { TaxDataError } from "../taxData.js";
import { chargeFigureKeys, entryForYear, loadChargeData, type RawChargeData, rawChargeData, validateChargeData } from "./chargeData.js";
import { STATE_MODULES, stateModule } from "./state.js";

// The figures of charges.md §15, typed here a second time from the documents (read again on
// 2026-12-24), so that a slip in a data file fails.

const d = loadChargeData();
type Editable = { [K in keyof RawChargeData]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const edited = (change: (raw: Editable) => void) => {
  const raw = structuredClone(rawChargeData()) as Editable;
  change(raw);
  return () => validateChargeData(raw as RawChargeData);
};

describe("tax/irmaa.json", () => {
  it("2027 and 2026 are the CMS fact sheets' tables", () => {
    expect(d.irmaa.years["2027"]).toEqual({
      standardPartB: 209.4,
      thresholds: { single: [112000, 141000, 177000, 212000, 500000], mfj: [224000, 282000, 354000, 424000, 750000] },
      partB: [83.7, 209.4, 335, 460.6, 502.4],
      partD: [15.4, 39.7, 64, 88.3, 96.4],
    });
    expect(d.irmaa.years["2026"]).toEqual({
      standardPartB: 202.9,
      thresholds: { single: [109000, 137000, 171000, 205000, 500000], mfj: [218000, 274000, 342000, 410000, 750000] },
      partB: [81.2, 202.9, 324.6, 446.3, 487],
      partD: [14.5, 37.5, 60.4, 83.3, 91],
    });
  });

  it("the surcharges added to the standard premium are the fact sheets' printed totals", () => {
    const totals = (y: string) => d.irmaa.years[y]!.partB.map((b) => Math.round((b + d.irmaa.years[y]!.standardPartB) * 100) / 100);
    expect(totals("2027")).toEqual([293.1, 418.8, 544.4, 670, 711.8]);
    expect(totals("2026")).toEqual([284.1, 405.8, 527.5, 649.2, 689.9]);
  });
});

describe("tax/aca.json", () => {
  it("the bands of Rev. Proc. 2025-25 and 2026-26, and of Form 8962's Table 2", () => {
    const rows = (set: "current_law" | "enhanced_restored", y: string) => d.aca.ruleSets[set].bandsByYear[y]!.map((b) => [b.fromBp, b.toBp, b.startBp, b.endBp]);
    expect(rows("current_law", "2026")).toEqual([
      [0, 13300, 210, 210], [13300, 15000, 314, 419], [15000, 20000, 419, 660], [20000, 25000, 660, 844], [25000, 30000, 844, 996], [30000, 40000, 996, 996],
    ]);
    expect(rows("current_law", "2027")).toEqual([
      [0, 13300, 215, 215], [13300, 15000, 323, 430], [15000, 20000, 430, 678], [20000, 25000, 678, 866], [25000, 30000, 866, 1022], [30000, 40000, 1022, 1022],
    ]);
    expect(rows("enhanced_restored", "2026")).toEqual([[0, 15000, 0, 0], [15000, 20000, 0, 200], [20000, 25000, 200, 400], [25000, 30000, 400, 600], [30000, 40000, 600, 850]]);
    expect([d.aca.ruleSets.current_law.cliffRatioBp, d.aca.ruleSets.enhanced_restored.cliffRatioBp]).toEqual([40000, undefined]);
    expect(d.aca.ruleSets.enhanced_restored.illustrative).toBe(true);
  });

  it("the guidelines, whose published tables for two, and eight in 2026, follow from one and each", () => {
    const p = d.aca.povertyByCoverageYear;
    expect(p).toEqual({
      "2026": { contiguous: { one: 15650, each: 5500 } },
      "2027": { contiguous: { one: 15960, each: 5680 }, AK: { one: 19950, each: 7100 }, HI: { one: 18360, each: 6530 } },
    });
    const of = (g: { one: number; each: number }, n: number) => g.one + g.each * (n - 1);
    expect([of(p["2026"]!.contiguous, 2), of(p["2026"]!.contiguous, 8)]).toEqual([21150, 54150]);
    expect([p["2027"]!.contiguous, p["2027"]!.AK!, p["2027"]!.HI!].map((g) => of(g, 8))).toEqual([55720, 69650, 64070]);
  });

  it("the age curve: 44 ages, the CMS cells", () => {
    const c = d.aca.ageCurve;
    expect(Object.keys(c)).toHaveLength(44);
    expect([21, 25, 30, 40, 45, 50, 55, 60, 61, 62, 63, 64].map((a) => c[a])).toEqual([1000, 1004, 1135, 1278, 1444, 1786, 2230, 2714, 2810, 2873, 2952, 3000]);
    expect(d.aca.statesWithOwnCurve).toEqual(["AL", "DC", "MA", "MN", "MS", "OR", "UT"]);
  });
});

describe("tax/states/CO.json", () => {
  it("DR 1098's six brackets, the flat rate, the subtraction's ages and caps, the addback", () => {
    expect(d.colorado.ruleSets["current_law"]!.schedules).toEqual({
      "2026": [[0, 440]],
      "2027": [[0, 370], [25000, 420], [100000, 440], [500000, 740], [750000, 790], [1000000, 840]],
    });
    expect(d.colorado.ruleSets["flat_4_40"]!.schedules).toEqual({ "2026": [[0, 440]] });
    expect(d.colorado.retirement).toEqual({ fromAge: 55, cap: 20000, fullAge: 65, fullCap: 24000, ssFullAgi: { single: 75000, mfj: 95000 }, conversionsQualify: true });
    expect(d.colorado.deductionAddback).toEqual({ fromYear: 2026, agiOver: 300000, keep: { single: 1000, mfj: 2000 } });
  });

  it("the registry holds Colorado with both rule sets, the graduated one disputed; no other state, no inherited key", () => {
    expect(Object.keys(STATE_MODULES)).toEqual(["CO"]);
    expect(stateModule("CO")!.ruleSets(d).map((r) => [r.id, r.disputed])).toEqual([["current_law", true], ["flat_4_40", false]]);
    expect([stateModule("TX"), stateModule("toString")]).toEqual([undefined, undefined]);
  });
});

describe("provenance and refusals", () => {
  it("every figure has a mark; the unverified ones are exactly those the design lists", () => {
    const keys = chargeFigureKeys(d);
    const marks = { "tax/irmaa.json": d.irmaa.verification, "tax/aca.json": d.aca.verification, "tax/states/CO.json": d.colorado.verification };
    const unverified = Object.entries(marks).flatMap(([file, v]) => keys[file]!.filter((k) => v[k]!.status === "unverified").map((k) => `${file} ${k}`));
    expect(unverified).toEqual([
      "tax/irmaa.json indexing.topJointRatioBp", "tax/irmaa.json indexing.surchargeStep", "tax/aca.json povertyStep",
      "tax/states/CO.json retirement.notIndexed", "tax/states/CO.json retirement.conversionsQualify", "tax/states/CO.json deductionAddback.seniorDeduction",
    ]);
    for (const s of d.sources) expect(s.url, s.title).toMatch(/^https:\/\//);
    expect(Object.isFrozen(d.irmaa.years["2027"]!.partB)).toBe(true);
  });

  it.each<[string, (raw: Editable) => void, RegExp]>([
    ["an unknown field", (r) => (r.irmaa.extra = 1), /tax\/irmaa\.json/],
    ["a joint threshold that is not twice the single one", (r) => (r.irmaa.years["2027"].thresholds.mfj[1] = 283000), /twice the single/],
    ["a missing published year", (r) => delete r.irmaa.years["2027"], /must cover 2026, 2027/],
    ["surcharges out of order", (r) => (r.irmaa.years["2026"].partD[2] = 1), /ascend/],
    ["a gap between bands", (r) => (r.aca.ruleSets.current_law.bandsByYear["2027"][2].fromBp = 15100), /continue the one before/],
    ["bands that stop before the limit", (r) => r.aca.ruleSets.current_law.bandsByYear["2027"].pop(), /end at the income limit/],
    ["a missing age", (r) => delete r.aca.ageCurve["40"], /every age from 21 to 64/],
    ["a schedule that does not start at 0", (r) => (r.colorado.ruleSets.current_law.schedules["2027"][0][0] = 1), /start at 0/],
    ["a figure without a mark", (r) => delete r.colorado.verification["retirement.caps"], /no verification mark/],
    ["a mark for an unknown figure", (r) => (r.aca.verification.other = { status: "unverified", sources: [] }), /unknown figure/],
    ["a secondary mark with one source", (r) => r.colorado.verification["schedules.2026"].sources.pop(), /fewer than two sources/],
    ["a file the manifest does not list", (r) => (r.manifest.files = r.manifest.files.filter((f: { path: string }) => f.path !== "tax/aca.json")), /tax\/aca\.json is not listed/],
  ])("%s is refused", (_what, change, message) => {
    expect(edited(change)).toThrow(TaxDataError);
    expect(edited(change)).toThrow(message);
  });

  it("entryForYear holds the last entry for later years and refuses earlier ones", () => {
    expect([2026, 2027, 2060].map((y) => entryForYear({ "2026": "a", "2027": "b" }, y))).toEqual(["a", "b", "b"]);
    expect(() => entryForYear({ "2026": "a" }, 2025)).toThrow(RangeError);
  });
});
