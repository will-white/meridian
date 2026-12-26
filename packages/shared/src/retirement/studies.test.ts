import { describe, expect, it } from "vitest";
import { looseWireFields } from "../wire.js";
import { canonicalJson } from "./freeze.js";
import { fixtureResolveArgs, fixtureResolveContext, fixtureSimInput } from "./testFixtures.js";
import { StudyInput, StudyKind, StudyQuestion, StudyResult } from "./studies.js";

const score = {
  paths: 10000,
  successPaths: 9000,
  afterTaxReal: { p10: "0", p50: "100", mean: "120" },
  freeMean: "100",
  deferredMean: "25",
  lifetimeIncomeMean: "500",
  federalTaxMean: "10",
  chargesMean: "5",
  irmaaMean: "1",
  stateTaxMean: "2",
  socialSecurityMean: "50",
};

describe("study documents (optimizers.md §6)", () => {
  it("one question per kind, with its defaults; another kind's option is refused", () => {
    const params = Object.fromEntries(StudyKind.options.map((kind) => [kind, StudyQuestion.parse({ kind, params: {} }).params]));
    expect(params).toEqual({
      withdrawal_order: {},
      roth_conversion: { objective: "after_tax_wealth" },
      claiming: { objective: "success" },
      safe_spending: { targetBp: 9000 },
      earliest_retirement: { who: "together", targetBp: 9000 },
      sensitivity: {},
      combined: { objective: "after_tax_wealth" },
    });
    // Each part's own study can rank by an objective of its own; the combined one takes them all.
    for (const objective of ["after_tax_wealth", "lifetime_income", "success"]) expect(StudyQuestion.safeParse({ kind: "combined", params: { objective } }).success, objective).toBe(true);
    expect(StudyQuestion.safeParse({ kind: "claiming", params: { objective: "after_tax_wealth" } }).success).toBe(false);
    expect(StudyQuestion.safeParse({ kind: "sensitivity", params: { targetBp: 9000 } }).success).toBe(false);
    for (const [targetBp, valid] of [[4999, false], [5000, true], [9900, true], [9901, false]] as const) {
      expect(StudyQuestion.safeParse({ kind: "safe_spending", params: { targetBp } }).success, String(targetBp)).toBe(valid);
    }
    // The body of route 25 embeds it.
    expect(looseWireFields(StudyQuestion)).toEqual([]);
  });

  it("the input freezes the resolved plan and what a changed plan is resolved from", () => {
    const { doc, overrides, settings, baseline } = fixtureResolveArgs();
    const { today, meta } = fixtureResolveContext();
    const input = { schemaVersion: 1, kind: "claiming", params: { objective: "success" }, base: fixtureSimInput(), source: { doc, overrides, settings, baseline, today, meta } };
    expect(StudyInput.parse(input)).toEqual(input);
    expect(() => canonicalJson(input)).not.toThrow();
    expect(StudyInput.safeParse({ ...input, extra: 1 }).success).toBe(false);
    expect(StudyInput.safeParse({ ...input, source: undefined }).success).toBe(false);
  });

  it("a result: a comparison, and a solver's answer", () => {
    const pair = { won: 12, lost: 0, meanDiff: "-5", seCents: "2", medianDiff: "3", betterBp: 6000, successDistinct: true, moneyDistinct: false };
    const result = {
      schemaVersion: 1,
      kind: "roth_conversion",
      objective: "after_tax_wealth",
      heirTaxBp: 2200,
      chargesModelled: { irmaa: true, aca: true, stateTax: true },
      digest: "0123abcd",
      candidates: [
        { key: "naive", label: { type: "no_conversions" }, status: "scored", stage: "final", score, eligible: true, tied: false },
        {
          key: "fill-1",
          label: { type: "conversions", rule: { kind: "fill", bracket: 1, underAcaLimit: false, shareBp: 10000, window: {} } },
          status: "scored",
          stage: "final",
          score: { ...score, convertedMean: "40", convertingYears: 5, taxFromPreTaxYears: 1 },
          vsNaive: pair,
          eligible: true,
          tied: true,
        },
        { key: "fill-2", label: { type: "schedule" }, status: "invalid", issue: { code: "x", severity: "error", path: "", message: "no" }, eligible: false, tied: false },
      ],
      winnerKey: "fill-1",
      naiveKey: "naive",
      confirm: { seed: 2147483649, paths: 10000, winner: score, naive: score, pair, others: [{ key: "fill-2", score, pair }] },
      verdict: "beats_naive",
      reasons: [{ code: "success_falls", data: { key: "fill-2", won: 1, lost: 12 } }],
      breakEvenHeirBp: -120,
      notes: ["no_sampling"],
    };
    expect(StudyResult.parse(result)).toEqual(result);
    expect(StudyResult.safeParse({ ...result, reasons: [{ code: "success_falls", data: { won: 1.5 } }] }).success).toBe(false);
    // A combined choice names all three parts; what they bring and depend on stands beside it.
    const label = { type: "combined", ages: [{ personId: "p1", years: 70, months: 0 }], order: { kind: "proportional", cashReserveCents: "0" }, conversions: { type: "no_conversions" } };
    const combined = {
      ...result,
      kind: "combined",
      candidates: [{ key: "naive", label, status: "scored", stage: "final", score, eligible: true, tied: false }],
      combined: {
        combinations: 13770,
        tried: 312,
        parts: [{ part: "order", alone: pair, added: pair, futures: -3, amount: "-5" }],
        conditions: [{ condition: "returns_up", status: "scored", pair }, { condition: "charges_off", status: "not_applicable", reason: "no_charges" }],
      },
    };
    expect(StudyResult.parse(combined)).toEqual(combined);
    const nested = { ...label, conversions: label };
    expect(StudyResult.safeParse({ ...combined, candidates: [{ ...combined.candidates[0], label: nested }] }).success).toBe(false);
    const solver = {
      schemaVersion: 1,
      kind: "safe_spending",
      heirTaxBp: 2200,
      chargesModelled: { irmaa: true, aca: true, stateTax: true },
      digest: "0123abcd",
      candidates: [],
      answer: {
        kind: "safe_spending",
        outcome: "found",
        targetBp: 9000,
        needPaths: 9000,
        planAnnualCents: "8000000",
        annualCents: "8430000",
        essentialAnnualCents: "5000000",
        band: { lowCents: "8370000", highCents: "8490000" },
        probes: [{ annualCents: "8430000", paths: 10000, successPaths: 9001 }],
        nonMonotone: false,
        confirm: { seed: 2147483649, answer: { paths: 10000, successPaths: 8980, ci95Bp: [8919, 9038] }, plan: { paths: 10000, successPaths: 9200 } },
      },
      reasons: [],
      notes: [],
    };
    expect(StudyResult.parse(solver)).toEqual(solver);
  });
});
