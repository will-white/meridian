import { z } from "zod";
import { ChargesSettings } from "./charges.js";
import { bp, DEFAULT_PATHS, MAX_PATHS, MIN_PATHS, PlanCents, PlanYear, schemaVersionOf, UnsupportedSchemaVersionError } from "./primitives.js";
import { DEFAULT_PORTFOLIO_SETTINGS, DEFAULT_RETURN_MODEL, PortfolioSettings, ReturnModelConfig } from "./returnModel.js";
import { BracketIndex, DEFAULT_STRATEGY, DEFAULT_WITHDRAWAL_ORDER, StrategyConfig, WithdrawalOrderConfig } from "./strategy.js";
import { DEFAULT_RULE_SET_ID, RuleSetId, TaxSettings } from "./tax.js";
import { RunSettingsV1 } from "./v1.js";

/**
 * The years a conversion rule works in. Defaults, applied by the engine: from the first drawdown
 * year (the year after a partial first year), and for each person through the year before their
 * first required distribution.
 */
export const ConversionWindow = z.object({ fromYear: PlanYear.optional(), lastAge: z.number().int().min(50).max(90).optional() }).strict();
export type ConversionWindow = z.infer<typeof ConversionWindow>;

/**
 * Roth conversions as a rule of the plan (Phase 5 optimizers.md §3.1, P5). `schedule`: the
 * profile's own list, as in version 1. `fill`: convert each year up to the lowest of the named
 * ceilings (the top of a bracket, an IRMAA tier, the marketplace credit's 400% limit). `level`: the
 * same amount every year, in today's dollars.
 */
export const ConversionRule = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("schedule") }).strict(),
    z
      .object({
        kind: z.literal("fill"),
        /** The top of this bracket. */
        bracket: BracketIndex.optional(),
        /** Stay in this tier; 0 = no surcharge. */
        irmaaTier: z.number().int().min(0).max(3).optional(),
        underAcaLimit: z.boolean().default(false),
        /** Of the room under the ceiling. */
        shareBp: bp(1000, 10000).default(10000),
        window: ConversionWindow.default({}),
      })
      .strict(),
    z.object({ kind: z.literal("level"), annualCents: PlanCents, window: ConversionWindow.default({}) }).strict(),
  ])
  .refine((c) => c.kind !== "fill" || c.bracket !== undefined || c.irmaaTier !== undefined, "a fill needs a ceiling");
export type ConversionRule = z.infer<typeof ConversionRule>;
export type ConversionRuleInput = z.input<typeof ConversionRule>;

/** Added to every year's return of each asset, inflation unchanged (Phase 5 optimizers.md §3.4): a change of real returns. */
export const ReturnShift = z.object({ stocksBp: bp(-1000, 1000), bondsBp: bp(-1000, 1000), billsBp: bp(-1000, 1000) }).strict();
export type ReturnShift = z.infer<typeof ReturnShift>;

/** What heirs are assumed to pay on inherited pre-tax and HSA money, federal and state together: an assumption, not a sourced figure. */
export const DEFAULT_HEIR_TAX_BP = 2200;
export const WealthSettings = z.object({ heirTaxBp: bp(0, 6000).default(DEFAULT_HEIR_TAX_BP) }).strict();
export type WealthSettings = z.infer<typeof WealthSettings>;

/**
 * A scenario's run settings (`scenario.settings`, frozen into `SimInput.settings`): the envelope
 * of inputs-and-data §4.4 as seams §2.1 reconciles it. The inner shapes belong to the other areas
 * (return model and portfolio: engine; strategy and order: strategies; rule set and tax: tax) and
 * all live in this directory. It is a request body and a stored document: bounded shapes,
 * integers, no nulls.
 */
export const RunSettings = z
  .object({
    schemaVersion: z.literal(2),
    /** A request: the historical model reports its own count (inputs decision 25). */
    paths: z.number().int().min(MIN_PATHS).max(MAX_PATHS).default(DEFAULT_PATHS),
    /** One shared default across scenarios, so two scenarios see the same markets (inputs decision 27). */
    seed: z.number().int().min(0).max(4294967295).default(1),
    /** 12 is reserved (L3). */
    stepsPerYear: z.literal(1),
    returnModel: ReturnModelConfig,
    portfolio: PortfolioSettings,
    strategy: StrategyConfig,
    withdrawalOrder: WithdrawalOrderConfig,
    taxRuleSet: RuleSetId.default(DEFAULT_RULE_SET_ID),
    tax: TaxSettings,
    /** Charges beside federal tax; on by default (charges.md C13). */
    charges: ChargesSettings.default({}),
    conversions: ConversionRule.default({ kind: "schedule" }),
    /** Absent: the model's returns as they are. */
    returnShift: ReturnShift.optional(),
    wealth: WealthSettings.default({}),
  })
  .strict();
export type RunSettings = z.infer<typeof RunSettings>;
export type RunSettingsInput = z.input<typeof RunSettings>;

/**
 * The settings of a new scenario: 10,000 paths, seed 1, the stationary bootstrap with a mean
 * block of 10 years (plan decision 6), taxable accounts fully rebalanced (plan decision 8),
 * constant inflation-adjusted spending, the default order, current law, the default tax
 * assumptions, every charge on, conversions by the profile's schedule and heirs taxed at 22%. A fresh object on every call.
 */
export function defaultRunSettings(): RunSettings {
  return RunSettings.parse({
    schemaVersion: 2,
    stepsPerYear: 1,
    returnModel: DEFAULT_RETURN_MODEL,
    portfolio: DEFAULT_PORTFOLIO_SETTINGS,
    strategy: DEFAULT_STRATEGY,
    withdrawalOrder: DEFAULT_WITHDRAWAL_ORDER,
    tax: {},
  } satisfies RunSettingsInput);
}

/**
 * Reads stored run settings of any known version as the current one (seams F10): a dispatch on
 * `schemaVersion`, the identity for version 2. Version 1 gains the defaults, every charge on
 * (charges.md C13); the settings inside a frozen input go through `upgradeSimInput` instead, which
 * turns them off. Nothing is written back.
 */
export function upgradeRunSettings(raw: unknown): RunSettings {
  const version = schemaVersionOf(raw);
  switch (version) {
    case 1:
      return RunSettings.parse({ ...RunSettingsV1.parse(raw), schemaVersion: 2 });
    case 2:
      return RunSettings.parse(raw);
    default:
      throw new UnsupportedSchemaVersionError("RunSettings", version);
  }
}
