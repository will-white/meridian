import {
  isPlainObject,
  jsonEqual,
  overrideChanges,
  RetirementProfileDoc,
  upgradeRunSettings,
  type RunSettings,
  type AuditEntryView,
  type ProfileResponse,
  type ScenarioSummary,
} from "@meridian/shared";
import { money } from "./format.js";
import { changeLabel, incomeName, type ChangeNames } from "./retirement.js";
import { returnModelSettingText, strategyParameters } from "./retirementAssumptions.js";
import { ACA_SETTING_LABELS, conversionText, orderText, returnShiftText, stateTaxText, type SettingNames } from "./retirementChoices.js";
import { valueAt } from "./retirementForms.js";
import { countText, percentInputValue, strategyLabel } from "./retirementFormat.js";
import { setValue, type ProfileFormState } from "./retirementProfileForm.js";

/**
 * The scenario pages' pure helpers (strategies-outputs-web §5.3 and §5.4): the names the change
 * chips use, undoing one change, the run settings in words, and the scenario's history entries.
 */

/** People are named when there are two of them; accounts and categories by the live list; incomes and goals by the document. */
export function changeNames(doc: Pick<RetirementProfileDoc, "people" | "incomes" | "spending">, baseline: ProfileResponse["baseline"]): ChangeNames {
  const { p1, p2 } = doc.people;
  const accounts = new Map(baseline.accounts.map((a) => [a.accountId, a.name]));
  const categories = new Map(baseline.spending.byCategory.map((c) => [c.categoryId, c.name]));
  const people: ChangeNames = p2 === undefined ? {} : { people: { p1: p1.name, p2: p2.name } };
  return {
    ...people,
    account: (id) => accounts.get(id),
    category: (id) => categories.get(id),
    income: (id) => (Object.hasOwn(doc.incomes, id) ? incomeName(doc.incomes[id], people, "An income") : undefined),
    goal: (id) => (Object.hasOwn(doc.spending.goals, id) ? doc.spending.goals[id]!.name : undefined),
  };
}

/**
 * One change put back to the profile's value (a chip's "Reset"). A change can be one part of a
 * value that only holds together as a whole (spending "typed" and its amount): then the smallest
 * part of the document around it that is valid again goes back too.
 */
export function resetChange(state: ProfileFormState, profileDoc: RetirementProfileDoc, path: string): ProfileFormState {
  const keys = path.split(".");
  for (let n = keys.length; n > 0; n--) {
    const at = keys.slice(0, n).join(".");
    const next = setValue(state, at, valueAt(profileDoc, at));
    if (n === 1 || RetirementProfileDoc.safeParse(next.doc).success) return next;
  }
  return state;
}

/** The scenario the Results page shows: the one asked for, else the default. */
export function pickScenario(items: readonly ScenarioSummary[], id: string | undefined): ScenarioSummary | undefined {
  return items.find((s) => s.id === id) ?? items.find((s) => s.isDefault) ?? items[0];
}

/** Run settings in words, one row per choice: what a viewer reads, and what the history compares. */
export function settingsRows(s: RunSettings, ruleSets: ReadonlyArray<{ id: string; label: string }> = [], names: SettingNames = {}): Array<{ label: string; value: string }> {
  const perStartYear = s.returnModel.kind === "historical";
  return [
    { label: "Return model", value: returnModelSettingText(s.returnModel) },
    { label: "Strategy", value: `${strategyLabel(s.strategy.kind)}: ${strategyParameters(s.strategy)}` },
    { label: "Withdrawal order", value: orderText(s.withdrawalOrder, names) },
    { label: "Cash to keep on hand", value: `${money(s.withdrawalOrder.cashReserveCents)} in today's dollars` },
    { label: "Roth conversions", value: conversionText(s.conversions, names) },
    { label: "Taxable accounts", value: s.portfolio.taxableRebalance === "full" ? "Rebalanced every year" : "Traded only for the year's flows" },
    { label: "Tax rule set", value: ruleSets.find((r) => r.id === s.taxRuleSet)?.label ?? s.taxRuleSet },
    { label: "Payroll tax", value: s.tax.includePayrollTax ? "Subtracted from wages" : "Not subtracted" },
    { label: "State tax", value: stateTaxText(s.charges) },
    { label: "Medicare surcharges (IRMAA)", value: s.charges.irmaa ? "Counted" : "Not counted" },
    { label: "Marketplace premiums and credit", value: ACA_SETTING_LABELS[s.charges.aca] },
    { label: "Tax heirs would owe", value: `${percentInputValue(s.wealth.heirTaxBp)}% of pre-tax and HSA money` },
    { label: "Returns", value: s.returnShift === undefined ? "As the model gives them" : `Shifted: ${returnShiftText(s.returnShift)}` },
    { label: "Paths", value: perStartYear ? "One per historical start year" : countText(s.paths) },
    { label: "Seed", value: String(s.seed) },
  ];
}

export interface ScenarioHistoryRow {
  id: string;
  at: string;
  username: string | null;
  lines: string[];
  /** The entry changed something a revert puts back: the name, the notes, the changes or the run settings. */
  revertible: boolean;
}

const LIST_STATE: ReadonlyArray<readonly [string, string, string]> = [
  ["isDefault", "Made the default scenario", "No longer the default scenario"],
  ["archived", "Archived", "Restored from the archive"],
];

/** A stored patch's changes against today's profile, by path. */
function leaves(doc: RetirementProfileDoc, overrides: unknown) {
  return new Map(isPlainObject(overrides) ? overrideChanges(doc, overrides).map((c) => [c.path, c]) : []);
}

function overrideLines(doc: RetirementProfileDoc, before: unknown, after: unknown, names: ChangeNames): string[] {
  const a = leaves(doc, before);
  const b = leaves(doc, after);
  const out: string[] = [];
  for (const [path, change] of b) {
    const was = a.get(path);
    if (was !== undefined && jsonEqual(was.after, change.after)) continue;
    const label = changeLabel(path, change.before, change.after, names);
    out.push(was === undefined ? label : `${label} (was: ${changeLabel(path, was.before, was.after, names)})`);
  }
  for (const [path, was] of a) if (!b.has(path)) out.push(`Back to the profile: ${changeLabel(path, was.before, was.after, names)}`);
  return out;
}

function settingsLines(before: unknown, after: unknown, ruleSets: ReadonlyArray<{ id: string; label: string }>, names: SettingNames): string[] {
  if (jsonEqual(before, after)) return [];
  let old: Array<{ label: string; value: string }>;
  let now: Array<{ label: string; value: string }>;
  try {
    // An entry holds the settings as they were stored then, so in any version.
    old = settingsRows(upgradeRunSettings(before), ruleSets, names);
    now = settingsRows(upgradeRunSettings(after), ruleSets, names);
  } catch {
    return ["Changed the run settings"];
  }
  const lines = now.flatMap((row, i) => (row.value === old[i]!.value ? [] : [`${row.label}: ${old[i]!.value} → ${row.value}`]));
  return lines.length > 0 ? lines : ["Changed other run settings"];
}

/** The scenario's audit entries (§5.3 "History") in words, against today's profile. */
export function scenarioHistoryRows(items: readonly AuditEntryView[], doc: RetirementProfileDoc, names: ChangeNames, ruleSets: ReadonlyArray<{ id: string; label: string }>, settingNames: SettingNames = {}): ScenarioHistoryRow[] {
  return items.map((e) => {
    const row = { id: e.id, at: e.at, username: e.username };
    const { before, after } = e;
    if (!isPlainObject(before) || !isPlainObject(after)) return { ...row, lines: [e.action === "create" ? "Created" : e.action === "delete" ? "Deleted" : "Changed"], revertible: false };
    const kept: string[] = [];
    if (before["name"] !== after["name"]) kept.push(`Renamed: ${String(before["name"])} → ${String(after["name"])}`);
    if (!jsonEqual(before["notes"], after["notes"])) kept.push("Changed the notes");
    kept.push(...overrideLines(doc, before["overrides"], after["overrides"], names), ...settingsLines(before["settings"], after["settings"], ruleSets, settingNames));
    if (!jsonEqual(before["overrides"], after["overrides"]) && kept.length === 0) kept.push("Changed values that match today's profile");
    const list = LIST_STATE.flatMap(([key, on, off]) => (before[key] === after[key] ? [] : [after[key] === true ? on : off]));
    if (before["position"] !== after["position"]) list.push("Moved in the list");
    return { ...row, lines: [...kept, ...list], revertible: kept.length > 0 };
  });
}

/** "meridian-base-plan-p50-todays-dollars.csv": letters and digits of the scenario's name only. */
export function yearTableFileName(scenario: string, percentile: number, dollars: "today" | "nominal"): string {
  const slug = scenario.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `${["meridian", slug, `p${percentile}`, dollars === "today" ? "todays-dollars" : "nominal"].filter(Boolean).join("-")}.csv`;
}
