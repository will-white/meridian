import { ComparisonResponse, type PairedMoney, type PairingReason } from "@meridian/shared";
import { exampleSimSummary } from "@meridian/shared/src/retirement/testFixtures.js";

/** A comparison for the tests: "Base plan" and "Convert", both run on 10/14/26. Amounts are made up. */
export const COMPARE_IDS = { base: "b0000000-0000-4000-8000-000000000001", convert: "b0000000-0000-4000-8000-000000000002", runBase: "d0000000-0000-4000-8000-000000000001", runConvert: "d0000000-0000-4000-8000-000000000002" } as const;

export const pairedMoney = (meanDiff: string, higherBp: number, distinct = true): PairedMoney => ({ meanDiff, seCents: "100", medianDiff: meanDiff, higherBp, distinct });

type Charges = { irmaa: string; marketplace: string; state: string };
function column(id: string, runId: string, name: string, figures: { successBp: number; ending: string; after: string; tax: string; charges: Charges }) {
  const run = {
    id: runId, scenarioId: id, scenarioName: name, status: "done", cancelRequested: false, stalled: false, paths: 10000, pathsDone: 10000, progressBp: 10000, seed: 1, returnModel: "bootstrap", strategy: "constant_real", taxRuleSet: "current_law",
    baselineAsOf: "2026-10-13", dataVersion: "2026.12.0", engineVersion: "2.0.0", threads: 1, inputHash: "0".repeat(64), successPaths: figures.successBp, successBp: figures.successBp, medianEndingRealCents: figures.ending, p10EndingRealCents: "0",
    errorCode: null, errorMessage: null, pinned: false, note: null, createdAt: "2026-10-14T12:00:00.000Z", startedAt: "2026-10-14T12:00:01.000Z", finishedAt: "2026-10-14T12:00:09.000Z", durationMs: 8000, current: true,
  };
  const base = exampleSimSummary();
  return {
    scenario: { id, name, notes: null, isDefault: name === "Base plan", archived: false, position: 0, revision: 1, updatedAt: "2026-10-14T12:00:00.000Z", changeCount: 0, latestRun: run, activeRunId: null },
    run,
    summary: {
      ...base,
      paths: 10000,
      successPaths: figures.successBp,
      endingWealthReal: { ...base.endingWealthReal, p50: figures.ending },
      endingAfterTaxReal: { p10: "0", p50: figures.after, p90: figures.after, mean: figures.after },
      heirTaxBp: 2200,
      lifetimeTaxesRealP50: figures.tax,
      charges: { irmaa: true, aca: "current_law", stateTax: { state: "CO", modelled: true, ruleSet: "current_law" }, lifetimeIrmaaRealP50: figures.charges.irmaa, lifetimeMarketplaceNetRealP50: figures.charges.marketplace, lifetimeStateTaxRealP50: figures.charges.state, lifetimeTotalRealP50: "0" },
    },
  };
}

/** The design's example: 24 more futures, federal tax 84,000 lower, IRMAA 3,200 higher. */
export function exampleComparison(patch: Partial<ComparisonResponse> = {}): ComparisonResponse {
  return ComparisonResponse.parse({
    scenarios: [
      column(COMPARE_IDS.base, COMPARE_IDS.runBase, "Base plan", { successBp: 9100, ending: "200000000", after: "170000000", tax: "40000000", charges: { irmaa: "500000", marketplace: "1000000", state: "3000000" } }),
      column(COMPARE_IDS.convert, COMPARE_IDS.runConvert, "Convert", { successBp: 9124, ending: "231000000", after: "215000000", tax: "31600000", charges: { irmaa: "820000", marketplace: "1000000", state: "2500000" } }),
    ],
    pairing: { paired: true, reasons: [] },
    pairs: [{ scenarioId: COMPARE_IDS.convert, success: { won: 31, lost: 7, distinct: true }, ending: pairedMoney("31000000", 7100), afterTax: pairedMoney("45000000", 9900), taxesAndCharges: pairedMoney("-8580000", 1200) }],
    changes: [{ scenarioId: COMPARE_IDS.convert, plan: [], settings: [{ path: "conversions", before: { kind: "schedule" }, after: { kind: "fill", bracket: 1, underAcaLimit: false, shareBp: 10000, window: { lastAge: 74 } } }] }],
    ...patch,
  });
}

/** The same runs, not paired for these reasons. */
export const unpaired = (reasons: Array<Omit<PairingReason, "scenarioId">>): ComparisonResponse =>
  exampleComparison({ pairs: [], pairing: { paired: false, reasons: reasons.map((r) => ({ ...r, scenarioId: COMPARE_IDS.convert })) } });
