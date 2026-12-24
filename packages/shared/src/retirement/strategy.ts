import { z } from "zod";
import { bp, PlanCents } from "./primitives.js";

/**
 * Withdrawal strategy and order settings (strategies-outputs-web §4.1), embedded in
 * `RunSettings.strategy` and `RunSettings.withdrawalOrder`: no float, no null, strict objects.
 * `prepareStrategies` (engine) divides basis points by 10,000 and cents by 100.
 */

export const StrategyKind = z.enum(["constant_dollar", "fixed_percentage", "guardrails", "vpw", "floor_ceiling"]);
export type StrategyKind = z.infer<typeof StrategyKind>;

export const StrategyConfig = z.discriminatedUnion("kind", [
  /** Spend the plan every year, raised only for inflation (Bengen 1994). */
  z.object({ kind: z.literal("constant_dollar") }).strict(),
  z
    .object({
      kind: z.literal("fixed_percentage"),
      /** Of the spendable portfolio, a year. */
      rateBp: bp(50, 2000).default(400),
    })
    .strict(),
  z
    .object({
      kind: z.literal("guardrails"),
      /** Of the initial rate. */
      upperBandBp: bp(100, 10000).default(2000),
      lowerBandBp: bp(100, 9000).default(2000),
      /** Of the portfolio-funded part of the plan. */
      cutBp: bp(0, 5000).default(1000),
      raiseBp: bp(0, 5000).default(1000),
      skipInflationAfterLoss: z.boolean().default(true),
      /** Years before the end in which no cut is made. */
      preservationCutoffYears: z.number().int().min(0).max(60).default(15),
      /** The horizon age under table mortality. */
      planningAge: z.number().int().min(80).max(119).default(95),
    })
    .strict(),
  z
    .object({
      kind: z.literal("vpw"),
      /** Real growth a year. */
      stockRealBp: bp(0, 1500).default(500),
      bondRealBp: bp(0, 1000).default(190),
      lastWithdrawalAge: z.number().int().min(85).max(119).default(99),
      maxRateBp: bp(100, 10000).default(1000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("floor_ceiling"),
      /** Absent = the plan's own percentage. */
      rateBp: bp(50, 2000).optional(),
      /** Below and above planned discretionary spending. */
      floorBp: bp(0, 9000).default(1500),
      ceilingBp: bp(0, 20000).default(2000),
    })
    .strict(),
]);
export type StrategyConfig = z.infer<typeof StrategyConfig>;
export type StrategyConfigInput = z.input<typeof StrategyConfig>;

/**
 * A position in the ordinary schedule of the plan's rule set: 0 = the first rate, 1 to 3 = the
 * brackets that are 12%, 22% and 24% under current law. The top bracket has no end and is not offered.
 */
export const BracketIndex = z.number().int().min(0).max(5);
export type BracketIndex = z.infer<typeof BracketIndex>;

/**
 * Which accounts pay first (Phase 5 optimizers.md §3.2), with a cash reserve in today's dollars.
 * `default`: cash, taxable, pre-tax, Roth; `proportional`: taxable, pre-tax and free Roth money in
 * proportion to what each holds; `bracket_fill`: pre-tax money up to the top of a bracket first.
 * Penalties come last in all three.
 */
export const WithdrawalOrderConfig = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default"), cashReserveCents: PlanCents.default("0") }).strict(),
  z.object({ kind: z.literal("proportional"), cashReserveCents: PlanCents.default("0") }).strict(),
  z.object({ kind: z.literal("bracket_fill"), bracket: BracketIndex, cashReserveCents: PlanCents.default("0") }).strict(),
]);
export type WithdrawalOrderConfig = z.infer<typeof WithdrawalOrderConfig>;

export const DEFAULT_STRATEGY = { kind: "constant_dollar" } as const satisfies StrategyConfig;
export const DEFAULT_WITHDRAWAL_ORDER = { kind: "default", cashReserveCents: "0" } as const satisfies WithdrawalOrderConfig;

/** The strategy cards of the run-settings page (strategies-outputs-web §5.4). */
export const STRATEGY_INFO: Record<StrategyKind, { label: string; summary: string; source: string }> = {
  constant_dollar: {
    label: "Constant inflation-adjusted",
    summary:
      "Spend your plan every year, raised only for inflation, whatever markets do. This is the rule behind William Bengen's 4% (1994). Spending is steady; the risk is running out after a bad early stretch.",
    source: "Bengen (1994)",
  },
  fixed_percentage: {
    label: "Fixed percentage",
    summary:
      "Take the same percentage of whatever the portfolio is worth each year. The rule cannot empty the portfolio, but your income rises and falls with the market. Essentials are topped up if the percentage falls short.",
    source: "Percentage-of-portfolio rule",
  },
  guardrails: {
    label: "Guardrails",
    summary:
      "Follow your plan, but skip the inflation raise after a losing year, cut the portfolio-funded part 10% when the withdrawal rate climbs more than 20% above where it started (not in the last 15 years), and raise it 10% when it falls more than 20% below (Guyton and Klinger, 2006).",
    source: "Guyton and Klinger (2006)",
  },
  vpw: {
    label: "Variable percentage",
    summary:
      "Each year withdraw a percentage of the portfolio that rises with age, sized so the money would last to age 100 at long-run growth rates for your stock and bond mix (the Bogleheads VPW method). Income varies with the market.",
    source: "Bogleheads variable percentage withdrawal",
  },
  floor_ceiling: {
    label: "Floor and ceiling",
    summary:
      "Essential spending is paid every year, by Social Security, pensions and annuities first. Discretionary spending is a percentage of the portfolio, kept between 15% below and 20% above your plan (after Bengen, 2001).",
    source: "Bengen (2001)",
  },
};

// ---- VPW (strategies-outputs-web §3.4 (d), decision 16, seams C47) ----
// Shared so the run-settings hints in the browser and the engine's `decideSpending` compute the same
// percentage. Rates are float64 here (a rate, never money); the power is taken by repeated
// multiplication in a fixed order (the engine's `powInt`), with no `Math.pow` or `**`, so the result
// is the same on every platform. `vpwRawPercentageInto` allocates nothing, so the engine's hook
// calls it every year; `vpwRawPercentage` and `vpwPercentage` wrap it for the browser.

/** VPW's parameters as fractions (0.05 = 5%) and whole ages. */
export interface VpwParams {
  /** Real growth a year of stocks and of bonds. */
  stockReal: number;
  bondReal: number;
  /** The last age with a withdrawal: n = lastAge + 1 − age. */
  lastAge: number;
  /** The cap on the percentage. */
  maxRate: number;
}

/** The parameters of a `vpw` strategy setting: basis points divided by 10,000. */
export function vpwParams(config: Extract<StrategyConfig, { kind: "vpw" }>): VpwParams {
  return {
    stockReal: config.stockRealBp / 10000,
    bondReal: config.bondRealBp / 10000,
    lastAge: config.lastWithdrawalAge,
    maxRate: config.maxRateBp / 10000,
  };
}

/** The question `vpwRawPercentageInto` answers: an age attained (whole years) and a stock share (0 to 1). */
export interface VpwQuery {
  age: number;
  stockShare: number;
}

/**
 * The uncapped VPW percentage at `q.age` (the younger living person's age attained, a whole number)
 * with `q.stockShare` (0 to 1) of the target mix in stocks, written to `out.raw`: the payment of an
 * annuity-due on 1, `g ÷ (1 − 1 ÷ (1 + g)^n) ÷ (1 + g)` with
 * `g = stockShare × stockReal + (1 − stockShare) × bondReal` and `n = max(1, lastAge + 1 − age)`;
 * `1 ÷ n` when g is 0.
 *
 * This is the one implementation (seams C47). It takes and fills records so that the engine's
 * spending hook, which must allocate nothing, never passes a double across a call (V8 boxes a
 * double argument or return value of a call it does not inline).
 */
export function vpwRawPercentageInto(q: Readonly<VpwQuery>, p: Readonly<VpwParams>, out: { raw: number }): void {
  const n = Math.max(1, p.lastAge + 1 - q.age);
  const g = q.stockShare * p.stockReal + (1 - q.stockShare) * p.bondReal;
  if (g === 0) {
    out.raw = 1 / n;
    return;
  }
  const x = 1 + g;
  let growth = 1;
  for (let i = 0; i < n; i++) growth *= x;
  out.raw = g / (1 - 1 / growth) / x;
}

/** The uncapped VPW percentage (`vpwRawPercentageInto` with a fresh query; for the run-settings hints). */
export function vpwRawPercentage(age: number, stockShare: number, p: Readonly<VpwParams>): number {
  const out = { raw: 0 };
  vpwRawPercentageInto({ age, stockShare }, p, out);
  return out.raw;
}

/** The VPW percentage, capped at `maxRate` (the strategy flags `cap` when `vpwRawPercentage` is above it). */
export function vpwPercentage(age: number, stockShare: number, p: Readonly<VpwParams>): number {
  const raw = vpwRawPercentage(age, stockShare, p);
  return raw < p.maxRate ? raw : p.maxRate;
}
