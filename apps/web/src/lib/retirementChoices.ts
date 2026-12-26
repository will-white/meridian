import type { AcaSetting, ChargesSettings, ConversionRule, ReturnShift, StrategyKind, WithdrawalOrderConfig } from "@meridian/shared";
import { diffPatch, isPlainObject, overrideChanges, type OverrideChange } from "@meridian/shared";
import { money } from "./format.js";
import { countText, percentInputValue, returnModelLabel, strategyLabel } from "./retirementFormat.js";

/**
 * The version 2 run settings in words (optimizers.md §2.1, §3 and §11, charges.md §9.2): which
 * account pays first, the conversion rule, the charges beside federal tax and the heirs' rate, for
 * the settings a viewer reads, the history, the assumptions and the comparison's list of changes.
 */

/** What a label can name beyond the document: the rates of the published brackets and the rule sets. */
export interface SettingNames {
  /** The ordinary rates in order, as fractions (`FederalYearRecord.ordinary.rates`). */
  rates?: readonly number[] | undefined;
  ruleSets?: ReadonlyArray<{ id: string; label: string }> | undefined;
}

const pct = (bp: number) => `${percentInputValue(bp)}%`;

/** "the 12% bracket"; without the published rates its place in the schedule, never a remembered rate. */
export function bracketName(bracket: number, names?: SettingNames): string {
  const rate = names?.rates?.[bracket];
  return rate === undefined ? `tax bracket ${bracket + 1}` : `the ${Number((rate * 100).toFixed(2))}% bracket`;
}

export function orderName(order: { kind: WithdrawalOrderConfig["kind"]; bracket?: number }, names?: SettingNames): string {
  switch (order.kind) {
    case "default":
      return "taxable first";
    case "proportional":
      return "proportional";
    case "bracket_fill":
      return order.bracket === undefined ? "pre-tax first, up to a bracket" : `pre-tax first, up to the top of ${bracketName(order.bracket, names)}`;
  }
}

/** The whole order in a sentence, for the settings and the assumptions. */
export function orderText(order: WithdrawalOrderConfig, names?: SettingNames): string {
  switch (order.kind) {
    case "default":
      return "Cash, then taxable, then pre-tax, then Roth; penalties last";
    case "proportional":
      return "Cash, then taxable, pre-tax and Roth money together, each in proportion to what it holds; penalties last";
    case "bracket_fill":
      return `Pre-tax money up to the top of ${bracketName(order.bracket, names)}, then cash and taxable, then Roth, then the rest of pre-tax; penalties last`;
  }
}

/** " from 2028 until 74". */
function windowText(window: { fromYear?: number | undefined; lastAge?: number | undefined } | undefined): string {
  return `${window?.fromYear === undefined ? "" : ` from ${window.fromYear}`}${window?.lastAge === undefined ? "" : ` until ${window.lastAge}`}`;
}

export const irmaaCeilingText = (tier: number) => (tier === 0 ? "no IRMAA surcharge" : `at most IRMAA tier ${tier}`);

/** "Fill the 12% bracket with conversions until 74", "Convert $40,000.00 a year (today's dollars) from 2028". */
export function conversionText(rule: ConversionRule, names?: SettingNames): string {
  switch (rule.kind) {
    case "schedule":
      return "Roth conversions as listed in the plan";
    case "level":
      return `Convert ${money(rule.annualCents)} a year (today's dollars)${windowText(rule.window)}`;
    case "fill": {
      const share = rule.shareBp === undefined || rule.shareBp === 10_000 ? "" : `${pct(rule.shareBp)} of `;
      const main = rule.bracket !== undefined ? `Fill ${share}${bracketName(rule.bracket, names)} with conversions` : `Convert ${share}the room ${rule.irmaaTier === undefined ? "under the ceiling" : rule.irmaaTier === 0 ? "before any IRMAA surcharge" : `within IRMAA tier ${rule.irmaaTier}`}`;
      const limits = [...(rule.bracket !== undefined && rule.irmaaTier !== undefined ? [rule.irmaaTier === 0 ? "with no IRMAA surcharge" : `within IRMAA tier ${rule.irmaaTier}`] : []), ...(rule.underAcaLimit ? ["under the marketplace income limit"] : [])];
      return `${main}${windowText(rule.window)}${limits.length === 0 ? "" : `, ${limits.join(" and ")}`}`;
    }
  }
}

export const ACA_SETTING_LABELS: Record<AcaSetting, string> = {
  off: "Not counted",
  current_law: "Current law: no credit above 400% of the poverty line",
  enhanced_restored: "The 2021 to 2025 credit brought back (not the law)",
};

const STATE_RULE_SET_LABELS: Record<string, string> = { current_law: "the law as it stands", flat_4_40: "a flat 4.4%" };
export const stateRuleSetLabel = (id: string) => STATE_RULE_SET_LABELS[id] ?? "another rule set";

export function stateTaxText(c: Pick<ChargesSettings, "stateTax" | "stateRuleSet" | "taborRateCutBp">): string {
  if (!c.stateTax) return "Not counted";
  return `Counted, with ${stateRuleSetLabel(c.stateRuleSet)}${c.taborRateCutBp === 0 ? "" : `, every rate lowered by ${pct(c.taborRateCutBp)}`}`;
}

const signedPct = (bp: number) => `${bp < 0 ? "−" : "+"}${pct(Math.abs(bp))}`;

export function returnShiftText(s: Partial<ReturnShift> | undefined): string {
  const parts = ([["stocks", s?.stocksBp], ["bonds", s?.bondsBp], ["bills", s?.billsBp]] as const).flatMap(([name, bp]) => (bp === undefined || bp === 0 ? [] : [`${name} ${signedPct(bp)}`]));
  return parts.length === 0 ? "as the model gives them" : `${parts.join(", ")} a year`;
}

// ---- One change of the run settings (optimizers.md §11) ----

type Say = (v: unknown, names?: SettingNames) => string;
const str: Say = (v) => String(v);
const bpSay: Say = (v) => pct(Number(v));
const cents: Say = (v) => money(String(v));
const yesNo: Say = (v) => (v === true ? "yes" : "no");
const counted: Say = (v) => (v === true ? "counted" : "not counted");
const years: Say = (v) => `${String(v)} ${v === 1 ? "year" : "years"}`;
const lookup =
  (words: Record<string, string>): Say =>
  (v) =>
    words[String(v)] ?? "another choice";

/** Each leaf of `RunSettings`: its name, how a value reads, and what an absent value means. */
const LEAVES: Record<string, readonly [label: string, say: Say, absent?: string]> = {
  paths: ["Paths", (v) => countText(Number(v))],
  seed: ["Seed", str],
  stepsPerYear: ["Steps a year", str],
  "returnModel.cohorts": ["Historical stretches", lookup({ auto: "chosen by the plan", complete: "complete ones only", wrap: "every start year" })],
  "returnModel.meanBlockYears": ["Mean block of history", years],
  "returnModel.preset": ["Assumed returns", lookup({ historical: "long-run history", conservative: "a conservative future", custom: "your own figures" })],
  "portfolio.taxableRebalance": ["Taxable accounts", lookup({ full: "rebalanced every year", flows_only: "traded only for the year's flows" })],
  "strategy.rateBp": ["Withdrawal percentage", bpSay, "the plan's own"],
  "strategy.upperBandBp": ["Guardrail above the first rate", bpSay],
  "strategy.lowerBandBp": ["Guardrail below the first rate", bpSay],
  "strategy.cutBp": ["Guardrail cut", bpSay],
  "strategy.raiseBp": ["Guardrail raise", bpSay],
  "strategy.skipInflationAfterLoss": ["No inflation raise after a losing year", yesNo],
  "strategy.preservationCutoffYears": ["No cuts in the last", years],
  "strategy.planningAge": ["Planning age", str],
  "strategy.stockRealBp": ["Assumed real growth of stocks", bpSay],
  "strategy.bondRealBp": ["Assumed real growth of bonds", bpSay],
  "strategy.lastWithdrawalAge": ["Last withdrawal at", str],
  "strategy.maxRateBp": ["Highest percentage", bpSay],
  "strategy.floorBp": ["Discretionary floor below the plan", bpSay],
  "strategy.ceilingBp": ["Discretionary ceiling above the plan", bpSay],
  "withdrawalOrder.cashReserveCents": ["Cash to keep on hand", cents],
  "withdrawalOrder.bracket": ["Bracket filled with pre-tax money first", (v, n) => bracketName(Number(v), n), "no bracket"],
  taxRuleSet: ["Tax rule set", (v, n) => n?.ruleSets?.find((r) => r.id === v)?.label ?? String(v).replace(/_/g, " ")],
  "tax.chainedCpiWedgeBp": ["Brackets grow slower than prices by", bpSay],
  "tax.realWageGrowthBp": ["Wages grow faster than prices by", bpSay],
  "tax.includePayrollTax": ["Payroll tax subtracted from wages", yesNo],
  "tax.capLossCarryInCents": ["Capital loss carried in", cents],
  "charges.irmaa": ["IRMAA", counted],
  "charges.aca": ["Marketplace premiums and credit", lookup({ off: "not counted", current_law: "current law", enhanced_restored: "the 2021 to 2025 credit" })],
  "charges.stateTax": ["State tax", counted],
  "charges.stateRuleSet": ["State tax rules", (v) => stateRuleSetLabel(String(v))],
  "charges.taborRateCutBp": ["State rates lowered by", bpSay],
  "conversions.bracket": ["Bracket filled with conversions", (v, n) => bracketName(Number(v), n), "no bracket"],
  "conversions.irmaaTier": ["Conversions limited to", (v) => irmaaCeilingText(Number(v)), "any IRMAA tier"],
  "conversions.underAcaLimit": ["Conversions stay under the marketplace limit", yesNo],
  "conversions.shareBp": ["Share of the room converted", bpSay],
  "conversions.annualCents": ["Converted a year (today's dollars)", cents],
  "conversions.window.fromYear": ["Conversions start", str, "when retirement starts"],
  "conversions.window.lastAge": ["Conversions until", str, "the year before required withdrawals"],
  "returnShift.stocksBp": ["Stock returns", (v) => signedPct(Number(v)), "as the model gives them"],
  "returnShift.bondsBp": ["Bond returns", (v) => signedPct(Number(v)), "as the model gives them"],
  "returnShift.billsBp": ["Bill returns", (v) => signedPct(Number(v)), "as the model gives them"],
};

const instead = (label: string, after: string, before: string | undefined) => `${label}: ${after}${before === undefined || before === after ? "" : ` instead of ${before}`}`;

const kindOf = (v: unknown): string | undefined => (isPlainObject(v) && typeof v["kind"] === "string" ? v["kind"] : undefined);

/**
 * One difference between two scenarios' run settings in words (optimizers.md §11): "Fill the 12%
 * bracket with conversions until 74", "Order: proportional instead of taxable first", "Tax on heirs
 * 12% instead of 22%". `path` is a leaf, or a whole choice (`conversions`, `withdrawalOrder`,
 * `strategy`, `returnModel`, `returnShift`) with its values. A path is never shown.
 */
export function settingLabel(path: string, before: unknown, after: unknown, names?: SettingNames): string {
  switch (path) {
    case "wealth.heirTaxBp":
      return after === undefined ? "Tax on heirs: not set" : `Tax on heirs ${bpSay(after)}${before === undefined ? "" : ` instead of ${bpSay(before)}`}`;
    case "conversions": {
      const kind = kindOf(after);
      if (kind === "schedule") return kindOf(before) === undefined || kindOf(before) === "schedule" ? "Roth conversions as listed in the plan" : "Roth conversions as listed in the plan instead of by a rule";
      return kind === undefined ? "Changes the Roth conversion rule" : conversionText(after as ConversionRule, names);
    }
    case "withdrawalOrder": {
      const [a, b] = [kindOf(after), kindOf(before)];
      return a === undefined ? "Changes the withdrawal order" : instead("Order", orderName(after as WithdrawalOrderConfig, names), b === undefined ? undefined : orderName(before as WithdrawalOrderConfig, names));
    }
    case "strategy":
    case "returnModel": {
      const say = (v: unknown) => {
        const kind = kindOf(v);
        return kind === undefined ? undefined : path === "strategy" ? strategyLabel(kind as StrategyKind) : returnModelLabel(kind);
      };
      return instead(path === "strategy" ? "Strategy" : "Return model", say(after) ?? "changed", say(before));
    }
    case "returnShift":
      return `Returns: ${returnShiftText(after as Partial<ReturnShift> | undefined)}${before === undefined ? "" : ` instead of ${returnShiftText(before as Partial<ReturnShift>)}`}`;
  }
  const leaf = LEAVES[path];
  if (leaf !== undefined) {
    const [label, say, absent = "not set"] = leaf;
    const text = (v: unknown) => (v === undefined ? absent : say(v, names));
    return instead(label, text(after), text(before));
  }
  if (path.startsWith("returnModel.")) return "Changes the assumed return figures";
  if (path.startsWith("portfolio.assetClassMap")) return "Changes how asset classes are simulated";
  if (path.startsWith("tax.taxDrag")) return "Changes the yield assumptions of taxable accounts";
  return "Changes another run setting";
}

const CHOICES = ["conversions", "withdrawalOrder", "strategy", "returnModel"] as const;

/**
 * The comparison lists a choice (order, rule, strategy, return model) whole, with both values. When
 * its kind stays, what differs is a field of it; a conversion rule reads as one sentence either way.
 */
function expandChoice(change: OverrideChange): OverrideChange[] {
  const { path, before, after } = change;
  if (path === "conversions" || !(CHOICES as readonly string[]).includes(path) || !isPlainObject(before) || !isPlainObject(after)) return [change];
  const under = (from: Record<string, unknown>, to: Record<string, unknown>) => overrideChanges(from, diffPatch(from, to)).map((c) => ({ ...c, path: `${path}.${c.path}` }));
  if (kindOf(before) === kindOf(after)) return under(before, after);
  // The cash reserve belongs to every order.
  return path === "withdrawalOrder" ? [change, ...under(before, after).filter((c) => c.path === "withdrawalOrder.cashReserveCents")] : [change];
}

/**
 * All differences in words. A choice whose kind changed is one label, not one per field of the old
 * and the new kind; the cash reserve belongs to every order and keeps its own.
 */
export function settingLabels(listed: readonly OverrideChange[], names?: SettingNames): string[] {
  const changes = listed.flatMap(expandChoice);
  const out: string[] = [];
  const grouped = new Set<string>(CHOICES.filter((head) => changes.some((c) => c.path === `${head}.kind`)));
  const inGroup = (path: string) => (path === "withdrawalOrder.cashReserveCents" ? undefined : [...grouped].find((head) => path.startsWith(`${head}.`)));
  const done = new Set<string>();
  for (const change of changes) {
    const head = inGroup(change.path);
    if (head === undefined) {
      out.push(settingLabel(change.path, change.before, change.after, names));
      continue;
    }
    if (done.has(head)) continue;
    done.add(head);
    const side = (key: "before" | "after") => {
      const whole: Record<string, unknown> = {};
      for (const c of changes) if (inGroup(c.path) === head && c[key] !== undefined) put(whole, c.path.slice(head.length + 1).split("."), c[key]);
      return whole;
    };
    out.push(settingLabel(head, side("before"), side("after"), names));
  }
  return [...new Set(out)];
}

function put(into: Record<string, unknown>, [key, ...rest]: string[], value: unknown): void {
  if (key === undefined) return;
  if (rest.length === 0) {
    into[key] = value;
    return;
  }
  const next = isPlainObject(into[key]) ? into[key] : {};
  into[key] = next;
  put(next, rest, value);
}
