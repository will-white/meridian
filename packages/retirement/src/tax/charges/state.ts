/**
 * The state income tax modules (charges.md §3.1, §6.4). A module is a data file, a compile step and
 * one entry here. A state without an entry, one without an income tax included, is not modelled:
 * the caller warns and never shows its tax as 0 (decision C11).
 *
 * The one compiled function is Colorado's; `ChargeLaw.params[LP.STATE_ON]` multiplies its result by
 * 0 when no module runs. A second state adds a function reference to `ChargeLaw`, fixed for the run.
 */

import type { ChargeData } from "./chargeData.js";
import { type StateSchedules, compileColorado } from "./co.js";

export interface StateRuleSet {
  readonly id: string;
  readonly label: string;
  readonly disputed: boolean;
}

export interface StateModule {
  readonly code: string;
  readonly name: string;
  /** `ChargeLaw.stateKind`; 0 is no module. */
  readonly kind: number;
  readonly ruleSets: (data: ChargeData) => StateRuleSet[];
  readonly compile: (data: ChargeData, ruleSetId: string, o: { startYear: number; years: number; taborRateCutBp: number }, params: Float64Array) => StateSchedules;
}

export const STATE_NONE = 0;
export const STATE_COLORADO = 1;

export const STATE_MODULES: Readonly<Partial<Record<string, StateModule>>> = Object.freeze({
  CO: Object.freeze({
    code: "CO",
    name: "Colorado",
    kind: STATE_COLORADO,
    ruleSets: (data: ChargeData) => Object.entries(data.colorado.ruleSets).map(([id, s]) => ({ id, label: s.label, disputed: s.disputed })),
    compile: compileColorado,
  }),
});

/** The module of a two-letter state code, or undefined when the state is not modelled. */
export function stateModule(code: string): StateModule | undefined {
  return Object.hasOwn(STATE_MODULES, code) ? STATE_MODULES[code] : undefined;
}
