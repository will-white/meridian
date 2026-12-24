import { z } from "zod";
import { bp } from "./primitives.js";
import { RuleSetId } from "./tax.js";

/**
 * The switches of the charges that are not federal tax (charges.md §9.2, C13): Medicare's income
 * surcharges (IRMAA), the marketplace premium with its tax credit, and state income tax. Stored in
 * `RunSettings.charges`. A run whose results carry no `charges` was made without them.
 */

/** `current_law`: the 400% limit; `enhanced_restored`: the 2021 to 2025 table, an illustration and not the law (C7). */
export const AcaRuleSet = z.enum(["current_law", "enhanced_restored"]);
export type AcaRuleSet = z.infer<typeof AcaRuleSet>;
/** `RunSettings.charges.aca`: a rule set, or `off`. */
export const AcaSetting = z.enum(["off", ...AcaRuleSet.options]);
export type AcaSetting = z.infer<typeof AcaSetting>;

export const ChargesSettings = z
  .object({
    irmaa: z.boolean().default(true),
    aca: AcaSetting.default("current_law"),
    stateTax: z.boolean().default(true),
    /** A rule set of the household's state (`STATE_TAX_MODULES`); the resolver checks it. */
    stateRuleSet: RuleSetId.default("current_law"),
    /** Taken off every state rate in every year; no TABOR cut is assumed (C10). */
    taborRateCutBp: bp(0, 100).default(0),
  })
  .strict();
export type ChargesSettings = z.infer<typeof ChargesSettings>;
export type ChargesSettingsInput = z.input<typeof ChargesSettings>;

/** Every charge off: what a frozen version 1 input means (C13). A fresh object on every call. */
export function chargesOff(): ChargesSettings {
  return { irmaa: false, aca: "off", stateTax: false, stateRuleSet: "current_law", taborRateCutBp: 0 };
}

export interface StateTaxModuleInfo {
  readonly name: string;
  /** The first one is the default. */
  readonly ruleSets: readonly string[];
  /** Rule sets that rest on a law under challenge in court (warning `state_schedule_disputed`). */
  readonly disputed: readonly string[];
}

/**
 * The states whose income tax the engine models (C11: any other state is a warning, never a 0).
 * This package cannot import the engine, so an engine test asserts that this equals its data files.
 */
export const STATE_TAX_MODULES: Readonly<Record<string, StateTaxModuleInfo>> = {
  CO: { name: "Colorado", ruleSets: ["current_law", "flat_4_40"], disputed: ["current_law"] },
};

/** States with their own marketplace age curve (CMS table; `aca.json` `statesWithOwnCurve`, asserted by an engine test). */
export const STATES_WITH_OWN_AGE_CURVE: readonly string[] = ["AL", "DC", "MA", "MN", "MS", "OR", "UT"];
