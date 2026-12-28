import {
  MAX_COMPARED_SCENARIOS,
  type ComparisonPair,
  type ComparisonResponse,
  type PairedMoney,
  type PairingReason,
  type PairingReasonCode,
  type ScenarioSummary,
} from "@meridian/shared";
import { shortDate } from "./format.js";
import { settingLabels, type SettingNames } from "./retirementChoices.js";
import { changeLabel, type ChangeNames } from "./retirement.js";
import { countText, monthText, percentInputValue, percentText, returnModelLabel, wholeDollars } from "./retirementFormat.js";

/**
 * The comparison page's words and cells (optimizers.md §11), from `ComparisonResponse`. Every
 * verdict comes from the paired statistics: a difference the simulation cannot tell from chance is
 * said to be that, and runs that do not pair get none.
 */

// ---- The page's address ----

/** `?scenarios=a,b`: the ids in order, each once, at most four; the first is the one the others are measured against. */
export function parseCompareIds(search: string | URLSearchParams): string[] {
  const raw = new URLSearchParams(search).get("scenarios") ?? "";
  return [...new Set(raw.split(",").filter((id) => /^[0-9a-f-]{36}$/i.test(id)))].slice(0, MAX_COMPARED_SCENARIOS);
}

export const compareHref = (ids: readonly string[]): string => `/retirement/compare${ids.length === 0 ? "" : `?scenarios=${ids.join(",")}`}`;

/** The scenarios that can be chosen: the active ones, and an archived one already in the address. */
export function compareChoices(items: readonly ScenarioSummary[], chosen: readonly string[]): ScenarioSummary[] {
  return items.filter((s) => !s.archived || chosen.includes(s.id));
}

/** One more or one fewer; the new one goes last. */
export const toggleCompared = (chosen: readonly string[], id: string): string[] => (chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id]);

/** Another scenario as the one the others are measured against. */
export const measureAgainst = (chosen: readonly string[], id: string): string[] => [id, ...chosen.filter((c) => c !== id)];

// ---- Pairing ----

/** Different run settings: a new run does not remove them. */
const SETTING_REASONS: readonly PairingReasonCode[] = ["seed_differs", "return_model_differs", "paths_differ"];

function reasonText(r: PairingReason): string {
  const { first = "", other = "" } = r;
  const both = `${first} and ${other}`;
  switch (r.code) {
    case "run_missing":
      return "no finished run yet";
    case "baseline_differs":
      return first === other ? `different starting balances, both of ${shortDate(first)}` : `different starting balances: ${shortDate(first)} and ${shortDate(other)}`;
    case "start_differs":
      return `different start months: ${monthText(first)} and ${monthText(other)}`;
    case "seed_differs":
      return `different seeds: ${both}`;
    case "return_model_differs":
      return first === other ? `different settings of the return model (${returnModelLabel(first)})` : `different return models: ${returnModelLabel(first)} and ${returnModelLabel(other)}`;
    case "paths_differ":
      return `different numbers of simulated futures: ${countText(Number(first))} and ${countText(Number(other))}`;
    case "engine_differs":
      return `different versions of the engine: ${both}`;
    case "data_differs":
      return `different versions of the data: ${both}`;
  }
}

export interface PairingNotice {
  text: string;
  /** One line for each scenario that does not pair, by name. */
  reasons: string[];
  /** A new run of all of them on the same balances removes at least one reason. */
  runHelps: boolean;
  /** What only the run settings can remove. */
  settingsText?: string;
}

/** Why there is no verdict on some difference; null when every run pairs with the first. */
export function pairingNotice(c: Pick<ComparisonResponse, "pairing" | "scenarios">): PairingNotice | null {
  const { reasons } = c.pairing;
  if (reasons.length === 0) return null;
  const nameOf = new Map(c.scenarios.map((s) => [s.scenario.id, s.scenario.name]));
  const ids = [...new Set(reasons.map((r) => r.scenarioId))];
  const notice: PairingNotice = {
    text: reasons.every((r) => r.code === "run_missing")
      ? "A scenario without a finished run has no figures to compare."
      : "These runs did not see the same simulated futures as the first scenario's, so a difference can be chance. Their figures stand beside the first without a verdict.",
    reasons: ids.map((id) => `${nameOf.get(id) ?? "A scenario"}: ${reasons.filter((r) => r.scenarioId === id).map(reasonText).join("; ")}`),
    runHelps: reasons.some((r) => !SETTING_REASONS.includes(r.code)),
  };
  if (reasons.some((r) => SETTING_REASONS.includes(r.code))) notice.settingsText = SETTINGS_ADVICE;
  return notice;
}

const SETTINGS_ADVICE = "Give the scenarios the same seed, return model and number of futures in their run settings, then run them again.";

/**
 * What "Run all" answered beside its runs: settings that will keep the new runs apart. Empty while
 * the notice above already gives that advice from the finished runs.
 */
export function runAllWarnings(c: Pick<ComparisonResponse, "pairing" | "scenarios">, warnings: readonly PairingReason[] | undefined): string[] {
  if (warnings === undefined || warnings.length === 0 || pairingNotice(c)?.settingsText !== undefined) return [];
  const nameOf = new Map(c.scenarios.map((s) => [s.scenario.id, s.scenario.name]));
  return [...warnings.map((w) => `${nameOf.get(w.scenarioId) ?? "A scenario"} will not pair with the first: ${reasonText(w)}.`), SETTINGS_ADVICE];
}

// ---- What changed ----

const magnitude = (cents: string) => wholeDollars(cents.replace(/^-/, ""));
const direction = (cents: string) => (cents.startsWith("-") ? "lower" : "higher");

/** "Ending wealth $310,000 higher on average; higher in 71% of futures." */
function moneySentence(what: string, m: PairedMoney): string {
  if (!m.distinct) return `${what}: no difference this simulation can show.`;
  return `${what} ${magnitude(m.meanDiff)} ${direction(m.meanDiff)} on average; higher in ${percentText(m.higherBp, 0)} of futures.`;
}

type Column = ComparisonResponse["scenarios"][number];

/**
 * The parts of a distinct difference in taxes and charges, as differences of the two medians; a
 * part one of the runs did not compute is left out, and so is one that is the same.
 */
function taxParts(first: Column, other: Column): string | null {
  const [a, b] = [first.summary, other.summary];
  if (a === null || b === null) return null;
  const part = (what: string, x: string, y: string) => {
    const d = (BigInt(y) - BigInt(x)).toString();
    return d === "0" ? [] : [`${what} ${magnitude(d)} ${direction(d)}`];
  };
  const parts = part("federal tax", a.lifetimeTaxesRealP50, b.lifetimeTaxesRealP50);
  if (a.charges?.irmaa && b.charges?.irmaa) parts.push(...part("IRMAA", a.charges.lifetimeIrmaaRealP50, b.charges.lifetimeIrmaaRealP50));
  if (a.charges !== undefined && b.charges !== undefined && a.charges.aca !== "off" && b.charges.aca !== "off") parts.push(...part("net marketplace premium", a.charges.lifetimeMarketplaceNetRealP50, b.charges.lifetimeMarketplaceNetRealP50));
  if (a.charges?.stateTax.modelled && b.charges?.stateTax.modelled) parts.push(...part("state tax", a.charges.lifetimeStateTaxRealP50, b.charges.lifetimeStateTaxRealP50));
  return parts.length === 0 ? null : `Between the medians: ${parts.join(", ")}.`;
}

/** One sentence per measure of a paired comparison, a verdict only where the difference is distinct. */
export function outcomeSentences(pair: ComparisonPair, first: Column, other: Column): string[] {
  const { won, lost, distinct } = pair.success;
  const net = won - lost;
  const paths = other.summary?.paths ?? 0;
  const out = [
    distinct
      ? `Funded in ${countText(Math.abs(net))} ${net > 0 ? "more" : "fewer"} futures of ${countText(paths)}.`
      : won === 0 && lost === 0
        ? "Success: the same futures are funded."
        : `Success: no difference this simulation can show (${countText(won)} futures better, ${countText(lost)} worse).`,
    moneySentence("Ending wealth", pair.ending),
  ];
  if (pair.afterTax !== null) out.push(moneySentence("Ending wealth after heirs' tax", pair.afterTax));
  if (pair.taxesAndCharges !== null) {
    out.push(moneySentence("Taxes and charges over a lifetime", pair.taxesAndCharges));
    const parts = pair.taxesAndCharges.distinct ? taxParts(first, other) : null;
    if (parts !== null) out.push(parts);
  }
  return out;
}

export interface ChangesView {
  id: string;
  name: string;
  /** The inputs that differ from the first scenario, in words. */
  inputs: string[];
  /** Said instead of, or beside, the inputs. */
  note?: string;
  /** Empty when the run does not pair with the first one's. */
  outcomes: string[];
}

export function changesView(c: ComparisonResponse, names: { change?: ChangeNames | undefined; setting?: SettingNames | undefined } = {}): ChangesView[] {
  const first = c.scenarios[0];
  if (first === undefined) return [];
  return c.scenarios.slice(1).map((other) => {
    const { id, name } = other.scenario;
    const changes = c.changes.find((x) => x.scenarioId === id);
    const pair = c.pairs.find((p) => p.scenarioId === id);
    const plan = changes?.plan ?? null;
    const inputs = [...new Set([...(plan ?? []).map((x) => changeLabel(x.path, x.before, x.after, names.change)), ...settingLabels(changes?.settings ?? [], names.setting)])];
    const view: ChangesView = { id, name, inputs, outcomes: pair === undefined ? [] : outcomeSentences(pair, first, other) };
    if (plan === null) view.note = "The plans cannot be compared: the changes of one of the scenarios no longer fit the profile. Open it to correct them.";
    else if (inputs.length === 0) view.note = "The plans are the same.";
    else if (inputs.length > 1) view.note = "These changes were made together; to see one alone, make a scenario with only that change.";
    return view;
  });
}

/** Said of a run whose plan or settings changed since: the list of changes then does not describe its figures. */
export function outdatedText(c: Pick<ComparisonResponse, "scenarios">): string | null {
  const names = c.scenarios.filter((s) => s.run?.current === false).map((s) => s.scenario.name);
  if (names.length === 0) return null;
  return `${names.join(", ")}: the plan, the settings or the planner changed since the last run. The figures are those of that run; what changed is listed as the plans are now.`;
}

// ---- Figures ----

export interface FigureRow {
  label: string;
  /** One cell per scenario, in order. */
  cells: string[];
}

export const NOT_IN_RUN = "not in this run";
const NOT_MODELLED = "not modelled";

/** The figures side by side, today's dollars. A figure an older run did not compute is said to be missing, never 0. */
export function comparisonFigures(scenarios: ComparisonResponse["scenarios"]): FigureRow[] {
  const row = (label: string, of: (s: NonNullable<Column["summary"]>, run: NonNullable<Column["run"]>) => string): FigureRow => ({
    label,
    cells: scenarios.map((s) => (s.run === null || s.summary === null ? "no run yet" : of(s.summary, s.run))),
  });
  const charge = (of: (c: NonNullable<NonNullable<Column["summary"]>["charges"]>) => string | null) => (s: NonNullable<Column["summary"]>) => (s.charges === undefined ? NOT_IN_RUN : (of(s.charges) ?? NOT_MODELLED));
  const heirs = [...new Set(scenarios.flatMap((s) => (s.summary?.heirTaxBp === undefined ? [] : [s.summary.heirTaxBp])))];
  const rate = heirs.length === 1 ? ` (${percentInputValue(heirs[0]!)}%)` : "";
  return [
    row("Futures funded", (s, run) => (run.successBp === null ? "—" : `${percentText(run.successBp)} of ${countText(s.paths)}`)),
    row("Ending wealth, median", (s) => wholeDollars(s.endingWealthReal.p50)),
    row("Ending wealth, 10th percentile", (s) => wholeDollars(s.endingWealthReal.p10)),
    row(`Median after heirs' tax${rate}`, (s) => (s.endingAfterTaxReal === undefined ? NOT_IN_RUN : `${wholeDollars(s.endingAfterTaxReal.p50)}${heirs.length > 1 && s.heirTaxBp !== undefined ? ` at ${percentInputValue(s.heirTaxBp)}%` : ""}`)),
    row("Lifetime spending, median", (s) => wholeDollars(s.lifetimeSpendingRealP50)),
    row("Lifetime federal tax, median", (s) => wholeDollars(s.lifetimeTaxesRealP50)),
    row("Lifetime IRMAA, median", charge((c) => (c.irmaa ? wholeDollars(c.lifetimeIrmaaRealP50) : null))),
    row("Lifetime marketplace premium after credit, median", charge((c) => (c.aca === "off" ? null : wholeDollars(c.lifetimeMarketplaceNetRealP50)))),
    row("Lifetime state tax, median", charge((c) => (c.stateTax.modelled ? wholeDollars(c.lifetimeStateTaxRealP50) : null))),
  ];
}
