import { z } from "zod";
import { CentsString } from "../wire.js";
import type { SimInput } from "./input.js";
import { diffPatch, isPlainObject, jsonEqual, overrideChanges, type OverrideChange } from "./mergePatch.js";
import { amountDistinct, pairedAmounts, pairedCounts, successDistinct, Z95 } from "./paired.js";
import type { RetirementProfileDoc } from "./profile.js";
import { NEVER_DEPLETED } from "./results.js";
import type { RunSettings } from "./settings.js";

/**
 * Scenario comparison (Phase 5 optimizers.md §11): each scenario's newest finished run beside the
 * first one's, path by path when both saw the same simulated futures from the same starting point,
 * and what differs between the plans. Pure: `packages/db`'s `retirementCompare.ts` reads the runs
 * and their series.
 *
 * Money is integer cents. The mean difference is exact and rounded half away from zero once; only
 * the standard error and its test are floating point.
 */

/** Why two runs cannot be compared path by path. */
export const PairingReasonCode = z.enum([
  /** The scenario has no finished run. */
  "run_missing",
  "baseline_differs",
  "start_differs",
  "seed_differs",
  "return_model_differs",
  "paths_differ",
  "engine_differs",
  "data_differs",
]);
export type PairingReasonCode = z.infer<typeof PairingReasonCode>;

export const PairingReason = z.object({
  code: PairingReasonCode,
  /** The scenario that does not pair with the first one. */
  scenarioId: z.string().uuid(),
  /** What the first scenario's run has and what this one has: a date (`baseline_differs`), a month, a seed, a model's kind, a count or a version. */
  first: z.string().optional(),
  other: z.string().optional(),
});
export type PairingReason = z.infer<typeof PairingReason>;

/** A scenario's amount less the first scenario's, over the same futures, today's dollars. */
export const PairedMoney = z.object({
  meanDiff: CentsString,
  /** Absent without sampling: every start year was run with fixed lifetimes. */
  seCents: CentsString.optional(),
  medianDiff: CentsString,
  /** Share of futures in which this scenario's amount is the higher one (for taxes, the worse one). */
  higherBp: z.number().int(),
  distinct: z.boolean(),
});
export type PairedMoney = z.infer<typeof PairedMoney>;

export const ComparisonPair = z.object({
  scenarioId: z.string().uuid(),
  /** Futures funded only here (`won`) and only in the first scenario (`lost`). */
  success: z.object({ won: z.number().int(), lost: z.number().int(), distinct: z.boolean() }),
  ending: PairedMoney,
  /** Ending wealth less the heirs' tax, each scenario at its own rate; null when a run has no such series. */
  afterTax: PairedMoney.nullable(),
  /** Federal tax plus surcharges, the net marketplace premium and state tax; null when a run has no such series. */
  taxesAndCharges: PairedMoney.nullable(),
});
export type ComparisonPair = z.infer<typeof ComparisonPair>;

export const RunPairing = z.object({
  /** Every scenario pairs with the first one. */
  paired: z.boolean(),
  /** What stands in the way, by scenario. */
  reasons: z.array(PairingReason),
});
export type RunPairing = z.infer<typeof RunPairing>;

/** A finished run as the comparison reads it. */
export interface ComparedRun {
  readonly input: SimInput;
  readonly engineVersion: string;
  /** Per path, in today's cents. */
  readonly endingReal: ArrayLike<bigint>;
  readonly depletionYear: ArrayLike<number>;
  readonly endingDeferredReal?: ArrayLike<bigint> | undefined;
  readonly lifetimeTaxReal?: ArrayLike<bigint> | undefined;
  readonly lifetimeChargesReal?: ArrayLike<bigint> | undefined;
}

export interface ComparedScenario {
  readonly scenarioId: string;
  /** Its newest finished run. */
  readonly run?: ComparedRun | undefined;
}

/** What keeps `other` from being compared with `first` path by path. Life expectancies and return shifts may differ: the market is still the same. */
function pairingReasons(first: ComparedRun, other: ComparedRun, scenarioId: string): PairingReason[] {
  const out: PairingReason[] = [];
  const a = first.input;
  const b = other.input;
  const check = (code: PairingReasonCode, same: boolean, firstValue: string, otherValue: string) => {
    if (!same) out.push({ code, scenarioId, first: firstValue, other: otherValue });
  };
  check("baseline_differs", a.meta.baselineHash === b.meta.baselineHash, a.meta.asOf, b.meta.asOf);
  check("start_differs", a.plan.startYear === b.plan.startYear && a.plan.firstYearMonths === b.plan.firstYearMonths, a.plan.startMonth, b.plan.startMonth);
  check("seed_differs", a.settings.seed === b.settings.seed, String(a.settings.seed), String(b.settings.seed));
  check("return_model_differs", jsonEqual(a.settings.returnModel, b.settings.returnModel), a.settings.returnModel.kind, b.settings.returnModel.kind);
  check("paths_differ", first.endingReal.length === other.endingReal.length, String(first.endingReal.length), String(other.endingReal.length));
  check("engine_differs", first.engineVersion === other.engineVersion, first.engineVersion, other.engineVersion);
  check("data_differs", a.data.version === b.data.version, a.data.version, b.data.version);
  return out;
}

/**
 * What in the run settings keeps two plans about to run from being compared path by path. The path
 * count counts only where the settings decide it (the historical model runs every start year).
 */
export function settingsPairingReasons(first: RunSettings, other: RunSettings, scenarioId: string): PairingReason[] {
  const out: PairingReason[] = [];
  if (first.seed !== other.seed) out.push({ code: "seed_differs", scenarioId, first: String(first.seed), other: String(other.seed) });
  if (!jsonEqual(first.returnModel, other.returnModel)) out.push({ code: "return_model_differs", scenarioId, first: first.returnModel.kind, other: other.returnModel.kind });
  else if (first.returnModel.kind !== "historical" && first.paths !== other.paths) out.push({ code: "paths_differ", scenarioId, first: String(first.paths), other: String(other.paths) });
  return out;
}

/** True when a run's futures are drawn at random: a sampled market, or lifetimes from a mortality table. */
export function isSampledPlan(input: SimInput): boolean {
  const { kind } = input.settings.returnModel;
  return (kind !== "historical" && kind !== "fixed") || input.household.people.some((p) => p.longevity.mode !== "fixed");
}

const roundDiv = (n: bigint, d: bigint): bigint => (n < 0n ? -((-n * 2n + d) / (2n * d)) : (n * 2n + d) / (2n * d));

function pairedMoney(a: readonly bigint[], b: readonly bigint[], sampled: boolean): PairedMoney {
  const stats = pairedAmounts(a.map(Number), b.map(Number), { sampled });
  const sum = b.reduce((s, v, k) => s + v - a[k]!, 0n);
  const out: PairedMoney = {
    meanDiff: roundDiv(sum, BigInt(a.length)).toString(),
    medianDiff: BigInt(stats.median).toString(),
    higherBp: stats.higherBp,
    distinct: amountDistinct(stats, Z95),
  };
  return stats.se === undefined ? out : { ...out, seCents: BigInt(Math.round(stats.se)).toString() };
}

/** Ending wealth after the heirs' tax on pre-tax and HSA money, per path in cents (§2.1). */
function afterTax(run: ComparedRun): bigint[] | undefined {
  const deferred = run.endingDeferredReal;
  if (deferred === undefined) return undefined;
  const heirs = BigInt(run.input.settings.wealth.heirTaxBp);
  return Array.from(run.endingReal, (ending, k) => ending - roundDiv(deferred[k]! * heirs, 10_000n));
}

function taxesAndCharges(run: ComparedRun): bigint[] | undefined {
  const { lifetimeTaxReal: tax, lifetimeChargesReal: charges } = run;
  return tax === undefined || charges === undefined ? undefined : Array.from(tax, (v, k) => v + charges[k]!);
}

/**
 * Compares every scenario's run with the first one's. A scenario that does not pair has its reasons
 * and no entry in `pairs`, so its figures stand beside the others without a verdict on the difference.
 */
export function compareRuns(scenarios: readonly ComparedScenario[]): { pairing: RunPairing; pairs: ComparisonPair[] } {
  const reasons: PairingReason[] = scenarios.filter((s) => s.run === undefined).map((s) => ({ code: "run_missing", scenarioId: s.scenarioId }));
  const pairs: ComparisonPair[] = [];
  const first = scenarios[0]?.run;
  for (const { scenarioId, run } of scenarios.slice(1)) {
    if (first === undefined || run === undefined) continue;
    const apart = pairingReasons(first, run, scenarioId);
    if (apart.length > 0) {
      reasons.push(...apart);
      continue;
    }
    const sampled = isSampledPlan(first.input) || isSampledPlan(run.input);
    const money = (of: (r: ComparedRun) => bigint[] | undefined): PairedMoney | null => {
      const [a, b] = [of(first), of(run)];
      return a === undefined || b === undefined ? null : pairedMoney(a, b, sampled);
    };
    const funded = (r: ComparedRun) => Array.from(r.depletionYear, (y) => (y === NEVER_DEPLETED ? 1 : 0));
    const success = pairedCounts(funded(first), funded(run));
    pairs.push({
      scenarioId,
      success: { ...success, distinct: successDistinct(success) },
      ending: pairedMoney(Array.from(first.endingReal), Array.from(run.endingReal), sampled),
      afterTax: money(afterTax),
      taxesAndCharges: money(taxesAndCharges),
    });
  }
  return { pairing: { paired: reasons.length === 0, reasons }, pairs };
}

// ---- What changed ----

/** What differs between two effective profile documents, as a scenario's own changes are listed. */
export function planChanges(before: RetirementProfileDoc, after: RetirementProfileDoc): OverrideChange[] {
  return overrideChanges(before, diffPatch(before, after));
}

/**
 * What differs between two scenarios' run settings, leaf by leaf, except that a setting with a
 * `kind` (return model, spending rule, withdrawal order, conversions) is one change holding both
 * whole values: its parts mean nothing without the kind.
 */
export function settingsChanges(before: RunSettings, after: RunSettings): OverrideChange[] {
  const a: Record<string, unknown> = before;
  const b: Record<string, unknown> = after;
  const patch = diffPatch(a, b);
  return Object.keys(patch).flatMap((key) => {
    const value = b[key];
    return isPlainObject(value) && "kind" in value ? [{ path: key, before: a[key], after: value }] : overrideChanges(a, { [key]: patch[key] });
  });
}
