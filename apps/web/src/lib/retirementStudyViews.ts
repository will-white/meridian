import type { CandidateLabel, CombinedCondition, CombinedPart, EarliestRetirementAnswer, PairedDifference, SafeSpendingAnswer, SensitivityAnswer, StudyCandidate, StudyResult, StudyScore } from "@meridian/shared";
import { roundDivHalfAway } from "@meridian/shared";
import type { SolverPoint } from "../components/charts/retirementOptions.js";
import { compactMoney, countText, percentText, wholeDollars } from "./retirementFormat.js";
import { agesText, candidateOf, changedParts, choiceIn, choiceText, claimAgeText, closestKey, decisiveFigures, isNegative, marginCents, notApplicableText, partOf, sensitivityLabel, successOf, type StudyNames } from "./retirementStudies.js";

/**
 * The tables, the claiming grid and the chart data of a study's page (optimizers.md §12), from
 * `StudyResult`. Choices are compared through their paired difference from the naive plan, because
 * two of them can have been scored on different numbers of paths.
 */

const signed = (cents: string): string => (isNegative(cents) || cents === "0" ? wholeDollars(cents).replace("-", "−") : `+${wholeDollars(cents)}`);
const signedCount = (n: number): string => (n === 0 ? "0" : `${n < 0 ? "−" : "+"}${countText(Math.abs(n))}`);
const exactOf = (r: Pick<StudyResult, "notes">) => r.notes.includes("no_sampling");

// ---- The table of choices ----

export interface ChoiceRow {
  key: string;
  choice: string;
  badges: Array<{ text: string; tone: "ok" | "bad" | "info" | "neutral" }>;
  success: string;
  gain: string;
  /** Said under the gain when the difference can be chance. */
  gainNote?: string;
  /** The columns a phone folds away, in the table's order. */
  rest: Array<{ label: string; value: string }>;
  /** Why it was not scored; the figures are then empty. */
  issue?: string;
}

export const gainHeading = (r: Pick<StudyResult, "objective" | "kind">): string => {
  const against = r.kind === "roth_conversion" ? "not converting" : r.kind === "claiming" || r.kind === "combined" ? "your plan" : "taxable first";
  return r.objective === "success" ? `Futures against ${against}` : `Average gain against ${against}`;
};

function rank(r: StudyResult, c: StudyCandidate): readonly [number, number] {
  if (c.vsNaive === undefined || c.score === undefined) return [0, 0];
  // Ordering only; the amounts shown stay integers.
  return [r.objective === "success" ? (c.vsNaive.won - c.vsNaive.lost) / c.score.paths : 0, Number(c.vsNaive.meanDiff)];
}

/** Best first by the study's objective, what was not scored last. */
export function byGain(r: StudyResult, list: readonly StudyCandidate[] = r.candidates): StudyCandidate[] {
  return [...list].sort((a, b) => {
    if ((a.score === undefined) !== (b.score === undefined)) return a.score === undefined ? 1 : -1;
    const [x, y] = [rank(r, a), rank(r, b)];
    return y[0] - x[0] || y[1] - x[1] || (a.key === r.winnerKey ? -1 : b.key === r.winnerKey ? 1 : 0);
  });
}

function badgesOf(r: StudyResult, c: StudyCandidate): ChoiceRow["badges"] {
  const out: ChoiceRow["badges"] = [];
  if (c.key === r.winnerKey) out.push({ text: r.verdict === "not_confirmed" || r.verdict === "mixed" ? "led the search" : "best", tone: r.verdict === "beats_naive" || r.verdict === "naive_best" ? "ok" : "neutral" });
  else if (c.tied) out.push({ text: "same as best", tone: "neutral" });
  if (r.confirm?.failed?.some((f) => f.key === c.key)) out.push({ text: "did not hold", tone: "neutral" });
  if (c.key === r.currentKey) out.push({ text: "your plan", tone: "info" });
  if (c.score !== undefined && !c.eligible) out.push({ text: "more futures fail", tone: "bad" });
  return out;
}

type Charge = keyof StudyResult["chargesModelled"];

/** A charge's average. The marketplace's part is what the total holds beside the other two, so the parts add up to it. */
const CHARGE_OF: Readonly<Record<Charge, (s: StudyScore) => string>> = {
  irmaa: (s) => s.irmaaMean,
  aca: (s) => (BigInt(s.chargesMean) - BigInt(s.irmaaMean) - BigInt(s.stateTaxMean)).toString(),
  stateTax: (s) => s.stateTaxMean,
};
const NOT_MODELLED = "not modelled";
const chargeText = (r: Pick<StudyResult, "chargesModelled">, charge: Charge, s: StudyScore): string => (r.chargesModelled[charge] ? wholeDollars(CHARGE_OF[charge](s)) : NOT_MODELLED);

const restOf = (r: StudyResult, s: StudyScore): ChoiceRow["rest"] => [
  { label: "Left after tax, 10th percentile", value: wholeDollars(s.afterTaxReal.p10) },
  { label: "Left after tax, median", value: wholeDollars(s.afterTaxReal.p50) },
  { label: "Federal tax", value: wholeDollars(s.federalTaxMean) },
  { label: "IRMAA", value: chargeText(r, "irmaa", s) },
  { label: "Marketplace, after credit", value: chargeText(r, "aca", s) },
  { label: "State tax", value: chargeText(r, "stateTax", s) },
  { label: "Futures scored", value: countText(s.paths) },
];
export const REST_COLUMNS = ["Left after tax, 10th percentile", "Left after tax, median", "Federal tax", "IRMAA", "Marketplace, after credit", "State tax", "Futures scored"] as const;

const gainOf = (r: Pick<StudyResult, "objective">, p: PairedDifference): { gain: string; distinct: boolean } =>
  r.objective === "success" ? { gain: signedCount(p.won - p.lost), distinct: p.successDistinct } : { gain: signed(p.meanDiff), distinct: p.moneyDistinct };

export function choiceRows(r: StudyResult, names: StudyNames = {}): ChoiceRow[] {
  return byGain(r).map((c) => {
    const base = { key: c.key, choice: choiceIn(r, c.label, names), badges: badgesOf(r, c) };
    if (c.score === undefined) return { ...base, success: "—", gain: "—", rest: [], issue: c.issue?.message ?? notApplicableText(undefined) };
    const row: ChoiceRow = { ...base, success: successOf(c.score, exactOf(r)), gain: "—", rest: restOf(r, c.score) };
    if (c.vsNaive !== undefined) {
      const { gain, distinct } = gainOf(r, c.vsNaive);
      row.gain = gain;
      if (!distinct) row.gainNote = "within chance";
    }
    return row;
  });
}

// ---- The winner, on the search's paths and on fresh ones ----

export interface CheckRow {
  label: string;
  paths: string;
  gain: string;
  better: string;
  success: string;
  strong?: boolean;
}

/**
 * The winner on the paths that chose it and on fresh ones, then the plan and the runner-up on the fresh
 * ones, and the choices whose own check failed. Empty when nothing was checked again.
 */
export function checkRows(r: StudyResult, names: StudyNames = {}): CheckRow[] {
  const winner = candidateOf(r, r.winnerKey);
  if (r.confirm === undefined || winner?.vsNaive === undefined || winner.score === undefined) return [];
  const row = (label: string, paths: number, p: PairedDifference): CheckRow => {
    const { gain } = gainOf(r, p);
    return {
      label,
      paths: countText(paths),
      gain: r.objective === "success" || p.seCents === undefined ? gain : `${gain} ± ${wholeDollars(marginCents(p.seCents))}`,
      better: percentText(p.betterBp, 0),
      success: `${countText(p.won)} better, ${countText(p.lost)} worse`,
    };
  };
  const { confirm } = r;
  return [
    row(confirm.failed === undefined ? "On the futures it was chosen on" : "On the futures of the search", winner.score.paths, winner.vsNaive),
    { ...row("On fresh futures", confirm.paths, confirm.pair), strong: true },
    ...confirm.others.map((o) => row(`${o.key === r.currentKey ? "Your plan" : (candidateOf(r, o.key) && choiceIn(r, candidateOf(r, o.key)!.label, names)) || "The next best"}, fresh futures`, confirm.paths, o.pair)),
    ...(confirm.failed ?? []).map((f) => row(`Did not hold: ${choiceIn(r, candidateOf(r, f.key)!.label, names)}`, confirm.paths, f.pair)),
  ];
}

// ---- Taxes and conversions ----

export interface SideRow {
  label: string;
  winner: string;
  naive: string;
  difference: string;
}

export interface SideBySide {
  winner: string;
  naive: string;
  rows: SideRow[];
}

/** Taxes and charges over a lifetime, the winner against the naive plan; when the naive plan won, the closest other choice against it. */
export function taxesView(r: StudyResult, names: StudyNames = {}): SideBySide | null {
  const naive = candidateOf(r, r.naiveKey);
  const d = decisiveFigures(r);
  let label: CandidateLabel | undefined = candidateOf(r, r.winnerKey)?.label;
  let [a, b] = [d?.winner, d?.naive];
  if (d === undefined) {
    const closest = candidateOf(r, closestKey(r)) ?? byGain(r).find((c) => c.score !== undefined && c.key !== r.naiveKey);
    [label, a, b] = [closest?.label, closest?.score, naive?.score];
  }
  if (label === undefined || a === undefined || b === undefined || naive === undefined) return null;
  const row = (name: string, of: (s: StudyScore) => string): SideRow => {
    const [x, y] = [of(a), of(b)];
    return { label: name, winner: wholeDollars(x), naive: wholeDollars(y), difference: signed((BigInt(x) - BigInt(y)).toString()) };
  };
  const charge = (name: string, key: Charge): SideRow => (r.chargesModelled[key] ? row(name, CHARGE_OF[key]) : { label: name, winner: NOT_MODELLED, naive: NOT_MODELLED, difference: "—" });
  return {
    winner: label.type === "combined" && r.winnerKey !== r.naiveKey ? "The new choice" : choiceIn(r, label, names),
    naive: r.kind === "claiming" || r.kind === "combined" ? "Your plan" : choiceText(naive.label, names),
    rows: [
      row("Federal tax", (s) => s.federalTaxMean),
      charge("Medicare surcharges (IRMAA)", "irmaa"),
      charge("Marketplace premium after credit", "aca"),
      charge("State tax", "stateTax"),
      row("All of them", (s) => (BigInt(s.federalTaxMean) + BigInt(s.chargesMean)).toString()),
      ...(r.kind === "claiming" || r.kind === "combined" ? [row("Social Security received", (s) => s.socialSecurityMean)] : []),
    ],
  };
}

const searchesConversions = (r: Pick<StudyResult, "kind">) => r.kind === "roth_conversion" || r.kind === "combined";

/** How much the winning conversions move; null when nothing converts. */
export function conversionFacts(r: StudyResult): string[] {
  const s = decisiveFigures(r)?.winner;
  if (!searchesConversions(r) || s?.convertedMean === undefined || !s.convertingYears) return [];
  const total = BigInt(s.convertedMean);
  const yearly = roundDivHalfAway(total * BigInt(s.paths), BigInt(s.convertingYears));
  const out = [`It converts ${wholeDollars(yearly)} in an average converting year and ${wholeDollars(total)} over a lifetime, in today's dollars.`];
  if (s.taxFromPreTaxYears !== undefined) out.push(`In ${percentText(Math.trunc((s.taxFromPreTaxYears * 10_000) / s.convertingYears), 0)} of those years the tax had to come from pre-tax money.`);
  return out;
}

const HEIR_RATES = [0, 1200, 2200, 3200];

/** The winner's average gain at other heirs' rates: ending money splits into a free and a deferred part, so no new run is needed (§2.1). */
export function heirRateRows(r: StudyResult): Array<{ rate: string; gain: string; own: boolean }> {
  const d = decisiveFigures(r);
  if (!searchesConversions(r) || d === undefined) return [];
  const free = BigInt(d.winner.freeMean) - BigInt(d.naive.freeMean);
  const deferred = BigInt(d.winner.deferredMean) - BigInt(d.naive.deferredMean);
  return [...new Set([...HEIR_RATES, r.heirTaxBp])]
    .sort((a, b) => a - b)
    .map((bp) => ({ rate: percentText(bp), gain: signed((free + roundDivHalfAway(deferred * BigInt(10_000 - bp), 10_000n)).toString()), own: bp === r.heirTaxBp }));
}

// ---- The combined study ----

export interface PartRow {
  part: CombinedPart;
  label: string;
  /** As the plan has it, and what the choice does; the same text when it keeps the plan's. */
  plan: string;
  choice: string;
  changed: boolean;
  alone: string;
  added: string;
  share: string;
}

const PART_LABELS: Record<CombinedPart, string> = { claiming: "Claiming ages", order: "Withdrawal order", conversions: "Roth conversions" };

/** What to do, part by part, with what each does alone, what it adds to the others and its share of the whole; the last row is the whole. Null when the plan stands. */
export function partRows(r: StudyResult, names: StudyNames = {}): { rows: PartRow[]; whole: string; shares: boolean } | null {
  const plan = candidateOf(r, r.naiveKey)?.label;
  const choice = candidateOf(r, r.winnerKey)?.label;
  const d = decisiveFigures(r);
  if (plan?.type !== "combined" || choice?.type !== "combined" || d === undefined) return null;
  const changed = new Set(changedParts(r, choice));
  const rows = (["claiming", "order", "conversions"] as const)
    .filter((part) => part !== "claiming" || plan.ages.length > 0)
    .map((part): PartRow => {
      const measured = r.combined?.parts.find((p) => p.part === part);
      const share = measured === undefined ? "—" : r.objective === "success" ? signedCount(measured.futures) : signed(measured.amount);
      return {
        part,
        label: PART_LABELS[part],
        plan: choiceText(partOf(plan, part), names),
        choice: choiceText(partOf(choice, part), names),
        changed: changed.has(part),
        alone: measured === undefined ? "—" : gainOf(r, measured.alone).gain,
        added: measured === undefined ? "—" : gainOf(r, measured.added).gain,
        share,
      };
    });
  return { rows, whole: gainOf(r, d.pair).gain, shares: (r.combined?.parts.length ?? 0) > 0 };
}

export interface ConditionRow {
  key: string;
  label: string;
  gain: string;
  success: string;
  strong?: boolean;
  note?: string;
}

const CONDITION_LABELS: Record<CombinedCondition, string> = {
  returns_up: "Returns 1 point higher a year",
  returns_down: "Returns 1 point lower a year",
  charges_off: "Without IRMAA, the marketplace and state tax",
};

/** The same choice against the plan when something else holds, after the figures it was judged on. */
export function conditionRows(r: StudyResult): ConditionRow[] {
  const d = decisiveFigures(r);
  if (d === undefined || r.combined === undefined || r.combined.conditions.length === 0) return [];
  const row = (key: string, label: string, p: PairedDifference): ConditionRow => {
    const { gain, distinct } = gainOf(r, p);
    return { key, label, gain, success: `${countText(p.won)} better, ${countText(p.lost)} worse`, ...(distinct ? {} : { note: "within chance" }) };
  };
  return [
    { ...row("assumed", "As your plan assumes", d.pair), strong: true },
    ...r.combined.conditions.map((c): ConditionRow => (c.pair === undefined ? { key: c.condition, label: CONDITION_LABELS[c.condition], gain: "—", success: "—", note: notApplicableText(c.reason) } : row(c.condition, CONDITION_LABELS[c.condition], c.pair))),
  ];
}

// ---- The claiming grid ----

export type GridMeasure = "success" | "lifetime_income";

export interface GridCell {
  key: string;
  /** What is printed. */
  text: string;
  /** 0 to 100 along the shown range, for the fill. */
  level: number;
  best: boolean;
  current: boolean;
  tied: boolean;
  /** The whole choice, for a phone's list and a screen reader. */
  choice: string;
}

export interface ClaimingGrid {
  rowPerson: string;
  /** Absent when one person chooses: the grid is then a single column. */
  columnPerson?: string;
  columns: string[];
  rows: Array<{ age: string; cells: Array<GridCell | null> }>;
  best?: GridCell;
}

type Ages = Extract<CandidateLabel, { type: "claiming" }>["ages"];
const agesOf = (c: StudyCandidate): Ages => (c.label.type === "claiming" ? c.label.ages : []);
const months = (a: Ages[number]) => a.years * 12 + a.months;

/**
 * A cell is the plan's own figure plus the difference measured on common futures, so that cells
 * scored on different numbers of paths can be read beside each other. The income of a study that
 * ranked success has no paired difference stored: then it is the choice's own average.
 */
function cellAmount(r: StudyResult, naive: StudyScore, c: StudyCandidate, measure: GridMeasure): number {
  const s = c.score!;
  if (measure === "success") return (naive.successPaths / naive.paths + (c.vsNaive === undefined ? 0 : (c.vsNaive.won - c.vsNaive.lost) / s.paths)) * 10_000;
  if (r.objective === "lifetime_income") return Number(BigInt(naive.lifetimeIncomeMean) + BigInt(c.vsNaive?.meanDiff ?? "0"));
  return Number(BigInt(s.lifetimeIncomeMean));
}

export function claimingGrid(r: StudyResult, measure: GridMeasure, names: StudyNames = {}): ClaimingGrid | null {
  const naive = candidateOf(r, r.naiveKey)?.score;
  const scored = r.candidates.filter((c) => c.score !== undefined && agesOf(c).length > 0);
  if (r.kind !== "claiming" || naive === undefined || scored.length < 2) return null;
  const amounts = new Map(scored.map((c) => [c.key, cellAmount(r, naive, c, measure)]));
  const [low, high] = [Math.min(...amounts.values()), Math.max(...amounts.values())];
  const axis = (i: number) => {
    const all = new Map(scored.flatMap((c) => (agesOf(c)[i] === undefined ? [] : [[months(agesOf(c)[i]!), claimAgeText(agesOf(c)[i]!)] as const])));
    return [...all].sort(([a], [b]) => a - b);
  };
  const [rowAxis, columnAxis] = [axis(0), axis(1)];
  const people = agesOf(scored[0]!).map((a) => names.people?.[a.personId] ?? (a.personId === "p1" ? "Person 1" : "Person 2"));
  const bestKey = measure === r.objective && amounts.get(r.winnerKey ?? "") === high ? r.winnerKey : scored.find((c) => amounts.get(c.key) === high)!.key;
  const cell = (c: StudyCandidate): GridCell => {
    const v = amounts.get(c.key)!;
    return {
      key: c.key,
      text: measure === "success" ? percentText(Math.trunc(v)) : compactMoney(BigInt(Math.round(v))),
      level: high === low ? 0 : Math.round(((v - low) / (high - low)) * 100),
      best: c.key === bestKey,
      current: c.key === r.currentKey,
      // The tie set belongs to what the study ranked.
      tied: measure === r.objective && c.tied,
      choice: choiceText(c.label, names),
    };
  };
  const find = (row: number, column: number | undefined) => scored.find((c) => months(agesOf(c)[0]!) === row && (column === undefined || months(agesOf(c)[1]!) === column));
  const rows = rowAxis.map(([m, age]) => ({
    age,
    cells: (columnAxis.length === 0 ? [undefined] : columnAxis.map(([x]) => x)).map((x) => {
      const c = find(m, x);
      return c === undefined ? null : cell(c);
    }),
  }));
  const grid: ClaimingGrid = { rowPerson: people[0]!, columns: columnAxis.map(([, age]) => age), rows };
  if (people[1] !== undefined) grid.columnPerson = people[1];
  const best = rows.flatMap((x) => x.cells).find((x) => x?.best);
  if (best) grid.best = best;
  return grid;
}

/** On a phone: the choices worth a look, best first: the best of the shown measure, its equals and the plan's own. */
export function claimingShortList(grid: ClaimingGrid): GridCell[] {
  return grid.rows
    .flatMap((x) => x.cells)
    .filter((c): c is GridCell => c !== null && (c.best || c.tied || c.current))
    .sort((a, b) => Number(b.best) - Number(a.best) || b.level - a.level);
}

/** The two measures often disagree, and the page says why. */
export function claimingDisagreement(r: StudyResult, names: StudyNames = {}): string | null {
  const [a, b] = [claimingGrid(r, "success", names)?.best, claimingGrid(r, "lifetime_income", names)?.best];
  if (a === undefined || b === undefined) return null;
  if (r.objective === "success" && r.winnerKey === r.naiveKey && candidateOf(r, r.naiveKey)?.tied === true) return `Your ages fund as many futures as any others, as far as this simulation can tell; the most income over a lifetime comes with ${b.choice} (${b.text}).`;
  if (a.key === b.key) return `${a.choice} is highest for both measures.`;
  return `Most futures are funded with ${a.choice} (${a.text}); the most income over a lifetime comes with ${b.choice} (${b.text}). Later claiming insures long lives and bad markets; earlier claiming leaves more in average ones.`;
}

// ---- The solvers ----

export interface ProbeRow {
  amount: string;
  paths: string;
  success: string;
  note?: string;
}

/** Every amount tried, ascending. */
export function probeRows(a: SafeSpendingAnswer, exact = false): ProbeRow[] {
  return a.probes.map((p) => {
    const row: ProbeRow = { amount: wholeDollars(p.annualCents), paths: countText(p.paths), success: successOf(p, exact) };
    if (p.annualCents === a.annualCents) row.note = "the answer";
    else if (p.annualCents === a.planAnnualCents) row.note = "your plan";
    return row;
  });
}

const pct = (s: { paths: number; successPaths: number }) => (s.successPaths / s.paths) * 100;

/** The amounts tried on the full count, and beyond them those of the rough first look; in between, its noise would only make the line jagged. */
export function spendingCurve(a: SafeSpendingAnswer): SolverPoint[] {
  const full = Math.max(0, ...a.probes.map((p) => p.paths));
  const x = (p: { annualCents: string }) => Number(p.annualCents) / 100;
  const inner = a.probes.filter((p) => p.paths === full).map(x);
  const [low, high] = [Math.min(...inner), Math.max(...inner)];
  return a.probes
    .filter((p) => p.paths > 0 && (p.paths === full || x(p) < low || x(p) > high))
    .map((p) => ({ x: x(p), label: wholeDollars(p.annualCents), successPct: pct(p), success: successOf(p), paths: countText(p.paths) }));
}

export interface AgeRow {
  key: string;
  age: string;
  success: string;
  range: string;
  fresh: string;
  note: string;
  answer: boolean;
}

export function ageRows(a: EarliestRetirementAnswer, names: StudyNames = {}, exact = false): AgeRow[] {
  return a.options.map((o) => {
    const fresh = a.confirm?.options.find((x) => x.key === o.key);
    const answer = o.key === a.answerKey;
    const scored = o.paths !== undefined && o.successPaths !== undefined;
    return {
      key: o.key,
      age: o.now ? `Now (${agesText({ ...o, now: false }, names).replace(/^At /, "")})` : agesText(o, names),
      success: scored ? successOf({ paths: o.paths!, successPaths: o.successPaths! }, exact) : "—",
      range: o.ci95Bp === undefined ? "—" : `${percentText(o.ci95Bp[0])} to ${percentText(o.ci95Bp[1])}`,
      fresh: fresh === undefined ? "—" : successOf(fresh),
      note: o.issue?.message ?? (answer ? "the earliest" : o.tooClose ? "too close to call" : ""),
      answer,
    };
  });
}

export function ageCurve(a: EarliestRetirementAnswer, names: StudyNames = {}): SolverPoint[] {
  return a.options.flatMap((o, i) => {
    if (o.paths === undefined || o.successPaths === undefined || o.paths === 0) return [];
    const s = { paths: o.paths, successPaths: o.successPaths };
    const point: SolverPoint = { x: i, label: o.now ? "Now" : o.ages.map((x) => x.age).join(" / "), successPct: pct(s), success: `${agesText(o, names)}: ${successOf(s)}` };
    if (o.ci95Bp !== undefined) point.ci = [o.ci95Bp[0] / 100, o.ci95Bp[1] / 100];
    return [point];
  });
}

// ---- Sensitivity ----

export interface SensitivityRow {
  key: string;
  label: string;
  success: string;
  /** Points of success against the plan, for the bar; absent on the plan's row and where nothing ran. */
  changePct?: number;
  change: string;
  futures: string;
  median: string;
  low: string;
  /** Why there is no figure. */
  note?: string;
}

/** The plan first, then the changes, the largest effect on success first and those that do not apply last. */
export function sensitivityRows(a: SensitivityAnswer, exact = false): SensitivityRow[] {
  const plan = a.rows.find((x) => x.change === "plan");
  const base = plan?.paths ? plan.successPaths! / plan.paths : 0;
  const rows = a.rows.map((x): SensitivityRow => {
    const label = sensitivityLabel(x.change);
    if (x.paths === undefined || x.successPaths === undefined) return { key: x.change, label, success: "—", change: "—", futures: "—", median: "—", low: "—", note: notApplicableText(x.reason) };
    const row: SensitivityRow = {
      key: x.change,
      label,
      success: successOf({ paths: x.paths, successPaths: x.successPaths }, exact),
      change: "—",
      futures: "—",
      median: x.endingReal === undefined ? "—" : wholeDollars(x.endingReal.p50),
      low: x.endingReal === undefined ? "—" : wholeDollars(x.endingReal.p10),
    };
    if (x.vsPlan !== undefined) {
      row.changePct = (x.successPaths / x.paths - base) * 100;
      row.change = pointsText(row.changePct);
      row.futures = `${countText(x.vsPlan.won)} better, ${countText(x.vsPlan.lost)} worse${x.vsPlan.successDistinct ? "" : " (within chance)"}`;
    }
    return row;
  });
  const size = (x: SensitivityRow) => (x.key === "plan" ? Infinity : x.changePct === undefined ? -1 : Math.abs(x.changePct));
  return rows.sort((x, y) => (size(x) === size(y) ? 0 : size(y) - size(x)));
}

/** "+3.4 points", "−12 points". */
export function pointsText(points: number): string {
  const tenths = Math.round(Math.abs(points) * 10);
  if (tenths === 0) return "0 points";
  const text = tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
  return `${points < 0 ? "−" : "+"}${text} ${text === "1" ? "point" : "points"}`;
}
