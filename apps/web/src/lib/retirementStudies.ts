import type {
  CandidateLabel,
  CombinedPart,
  EarliestRetirementAnswer,
  PairedDifference,
  PersonId,
  PlanIssue,
  RetirementAgeOption,
  SafeSpendingAnswer,
  SensitivityAnswer,
  SensitivityChange,
  StudyCandidate,
  StudyDetail,
  StudyKind,
  StudyObjective,
  StudyQuestion,
  StudyResult,
  StudyScore,
  StudyStage,
  StudyView,
} from "@meridian/shared";
import { canonicalJson, COMBINED_PARTS, roundDivHalfAway, SAFE_SPENDING_KEY } from "@meridian/shared";
import { shortDate } from "./format.js";
import type { ChangeNames } from "./retirement.js";
import { conversionText, orderName, type SettingNames } from "./retirementChoices.js";
import { countText, durationText, percentText, wholeDollars } from "./retirementFormat.js";
import { runFailureText, stepOfPath, type NavItem } from "./retirementStates.js";

/**
 * The Decisions pages in words (optimizers.md §12): the questions, what a choice is called, the
 * verdict of a finished study with its reasons, and which state a study's page is in. Headline
 * figures come from the fresh paths whenever a study ran them (P4).
 */

export interface StudyNames {
  /** Given when the household has two people. */
  people?: ChangeNames["people"] | undefined;
  setting?: SettingNames | undefined;
}

// ---- The questions ----

export const STUDY_KINDS: ReadonlyArray<{ kind: StudyKind; question: string; about: string }> = [
  { kind: "withdrawal_order", question: "Which accounts should pay first?", about: "Tries the withdrawal orders on the plan as it stands, its conversions included." },
  { kind: "roth_conversion", question: "Should I convert to Roth?", about: "Tries conversion rules and yearly amounts against converting nothing." },
  { kind: "claiming", question: "When should we claim?", about: "Tries every whole claiming age from 62 to 70 that is still ahead, for each person." },
  { kind: "combined", question: "What works best together?", about: "Tries claiming ages, withdrawal orders and Roth conversions together against your plan as it is. The longest study: it takes minutes." },
  { kind: "safe_spending", question: "How much can I spend?", about: "Finds the highest base spending that enough simulated futures can pay." },
  { kind: "earliest_retirement", question: "How early can I retire?", about: "Finds the earliest whole age at which enough simulated futures are funded." },
  { kind: "sensitivity", question: "What if I'm wrong?", about: "Changes returns, spending and the retirement date one at a time." },
];

export const studyTitle = (kind: StudyKind): string => STUDY_KINDS.find((k) => k.kind === kind)!.question;

export const OBJECTIVE_LABELS: Record<StudyObjective, string> = {
  after_tax_wealth: "Most left after tax",
  lifetime_income: "Most income over a lifetime",
  success: "Most futures funded",
};

/** The options a card starts with before any study ran: the contracts' own defaults. */
export const defaultQuestion = (kind: StudyKind): StudyQuestion => {
  switch (kind) {
    case "withdrawal_order":
    case "sensitivity":
      return { kind, params: {} };
    case "roth_conversion":
      return { kind, params: { objective: "after_tax_wealth" } };
    case "claiming":
      return { kind, params: { objective: "success" } };
    case "combined":
      return { kind, params: { objective: "after_tax_wealth" } };
    case "safe_spending":
      return { kind, params: { targetBp: 9000 } };
    case "earliest_retirement":
      return { kind, params: { who: "together", targetBp: 9000 } };
  }
};

/** The household's people in one plan: the profile's, or a scenario's own. */
export interface StudyPeople {
  p1: string;
  p2?: string | undefined;
}

/**
 * The options a card starts with: those just chosen, else the latest study's, else the defaults. A
 * question about someone who is not in this plan, or about one of two people in a plan for one,
 * starts from everybody.
 */
export function startQuestion(kind: StudyKind, asked: StudyQuestion | null, latest: StudyQuestion | undefined, people: StudyPeople | undefined): StudyQuestion {
  const q = asked ?? latest ?? defaultQuestion(kind);
  if (q.kind !== "earliest_retirement" || q.params.who === "together" || people === undefined || people.p2 !== undefined) return q;
  return { kind: q.kind, params: { ...q.params, who: "together" } };
}

const personName = (id: PersonId, names: StudyNames): string => names.people?.[id] ?? (id === "p1" ? "Person 1" : "Person 2");

/** The options a study ran with, in words; null for a question without options. */
export function questionText(q: StudyQuestion, names: StudyNames = {}): string | null {
  switch (q.kind) {
    case "withdrawal_order":
    case "sensitivity":
      return null;
    case "roth_conversion":
    case "claiming":
    case "combined":
      return OBJECTIVE_LABELS[q.params.objective];
    case "safe_spending":
      return `Funded in at least ${percentText(q.params.targetBp)} of futures`;
    case "earliest_retirement": {
      const who = names.people === undefined ? "" : q.params.who === "together" ? "Together, f" : `${personName(q.params.who, names)}, f`;
      return `${who === "" ? "F" : who}unded in at least ${percentText(q.params.targetBp)} of futures`;
    }
  }
}

// ---- What a choice is called ----

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "67", or "66 and 4 months". */
export const claimAgeText = (a: { years: number; months: number }): string => (a.months === 0 ? String(a.years) : `${a.years} and ${a.months} ${a.months === 1 ? "month" : "months"}`);

type Ages = Extract<CandidateLabel, { type: "claiming" }>["ages"];
const claimAges = (ages: Ages, names: StudyNames): string =>
  names.people === undefined && ages.length === 1 ? claimAgeText(ages[0]!) : ages.map((a) => `${personName(a.personId, names)} at ${claimAgeText(a)}`).join(", ");

/** "$63,000 a year": a yearly amount in whole dollars needs no cents. */
const wholeAmounts = (text: string) => text.replace(/\.00(?= a year)/, "");

/** A choice as a table names it. */
export function choiceText(label: CandidateLabel, names: StudyNames = {}): string {
  switch (label.type) {
    case "order":
      return capital(orderName(label.order, names.setting));
    case "no_conversions":
      return "No conversions";
    case "schedule":
      return "Conversions as listed in the plan";
    case "conversions":
      return wholeAmounts(conversionText(label.rule, names.setting));
    case "claiming":
      if (label.ages.length === 0) return "Ages as they are";
      return names.people === undefined && label.ages.length === 1 ? `At ${claimAges(label.ages, names)}` : claimAges(label.ages, names);
    case "combined":
      return partsOf(label).map((p) => (p.type === "claiming" ? claimText(p, names) : choiceText(p, names))).join("; ");
  }
}

type Combined = Extract<CandidateLabel, { type: "combined" }>;

/** The part of a combined choice, as that part's own study would name it. */
export function partOf(label: Combined, part: CombinedPart): CandidateLabel {
  switch (part) {
    case "claiming":
      return { type: "claiming", ages: label.ages };
    case "order":
      return { type: "order", order: label.order };
    case "conversions":
      return label.conversions;
  }
}

/** Its parts in the order they are shown; nobody left to choose an age is no part. */
const partsOf = (label: Combined): CandidateLabel[] => COMBINED_PARTS.filter((p) => p !== "claiming" || label.ages.length > 0).map((p) => partOf(label, p));
const claimText = (label: CandidateLabel, names: StudyNames): string => (names.people === undefined ? `Claim ${choiceText(label, names).replace(/^A/, "a")}` : `Claim: ${choiceText(label, names)}`);

const sameLabel = (a: CandidateLabel, b: CandidateLabel): boolean => canonicalJson(a) === canonicalJson(b);

/** The parts in which a combined choice differs from the plan. */
export function changedParts(r: Pick<StudyResult, "candidates" | "naiveKey">, label: Combined): CombinedPart[] {
  const plan = candidateOf(r, r.naiveKey)?.label;
  return plan?.type !== "combined" ? [...COMBINED_PARTS] : COMBINED_PARTS.filter((p) => !sameLabel(partOf(plan, p), partOf(label, p)));
}

/** A choice of a study: a combined one by what it changes, the rest by name. */
export function choiceIn(r: Pick<StudyResult, "candidates" | "naiveKey">, label: CandidateLabel, names: StudyNames = {}): string {
  if (label.type !== "combined") return choiceText(label, names);
  const parts = changedParts(r, label).map((p) => partOf(label, p));
  return parts.length === 0 ? "Your plan as it is" : parts.map((p) => (p.type === "claiming" ? claimText(p, names) : choiceText(p, names))).join("; ");
}

/** "a, b and c"; with semicolons when one of them has a comma of its own. */
function listed(words: readonly string[]): string {
  if (words.length < 2) return words.join("");
  const [between, last] = words.some((w) => w.includes(",")) ? ["; ", "; and "] : [", ", " and "];
  return `${words.slice(0, -1).join(between)}${last}${words[words.length - 1]!}`;
}

/** The same as the subject of a sentence. */
function doingIn(r: Pick<StudyResult, "candidates" | "naiveKey">, label: CandidateLabel, names: StudyNames): string {
  if (label.type !== "combined") return doingText(label, names);
  const parts = changedParts(r, label);
  return parts.length === 0 ? "keeping your plan as it is" : listed(parts.map((p) => doingText(partOf(label, p), names)));
}

const PART_SUBJECT: Record<CombinedPart, string> = { claiming: "the claiming ages", order: "the withdrawal order", conversions: "the conversions" };

/** A choice as the subject of a sentence: "filling the 12% bracket with conversions". */
export function doingText(label: CandidateLabel, names: StudyNames = {}): string {
  switch (label.type) {
    case "order":
      return label.order.kind === "proportional" ? "paying from all accounts in proportion" : `paying ${orderName(label.order, names.setting)}`;
    case "no_conversions":
      return "not converting";
    case "schedule":
      return "converting as listed in the plan";
    case "conversions": {
      const text = wholeAmounts(conversionText(label.rule, names.setting));
      return text.replace(/^Fill /, "filling ").replace(/^Convert /, "converting ");
    }
    case "claiming":
      return `claiming at ${label.ages.map((a) => (names.people === undefined && label.ages.length === 1 ? claimAgeText(a) : `${claimAgeText(a)} (${personName(a.personId, names)})`)).join(" and ")}`;
    case "combined":
      return listed(partsOf(label).map((p) => doingText(p, names)));
  }
}

/** The plan a study measures against, as the second half of a comparison. */
function naivePhrase(result: Pick<StudyResult, "kind">): string {
  if (result.kind === "roth_conversion") return "not converting";
  if (result.kind === "claiming") return "the ages in your plan";
  if (result.kind === "combined") return "your plan as it is";
  return "paying taxable first";
}

// ---- Numbers in sentences ----

const magnitude = (cents: string) => cents.replace(/^-/, "");
export const isNegative = (cents: string) => cents.startsWith("-");

/** To three significant digits, for a sentence that says "about": 1012345.67 dollars reads "$1,010,000". */
export function aboutDollars(cents: string | bigint): string {
  const c = BigInt(cents);
  const dollars = (c < 0n ? -c : c) / 100n;
  const unit = 10n ** BigInt(Math.max(0, dollars.toString().length - 3));
  return wholeDollars(roundDivHalfAway(c, unit * 100n) * unit * 100n);
}

const WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve"];
const countWord = (n: number) => WORDS[n] ?? countText(n);

/** Without sampling every historical start year was run, and nothing is left to chance. */
const everyCaseRan = (r: Pick<StudyResult, "notes">) => r.notes.includes("no_sampling");
const futures = (r: Pick<StudyResult, "notes">) => (everyCaseRan(r) ? "start years" : "futures");

/** "89.8%", or "41 of 69 start years" when every case was run. */
export function successOf(s: { paths: number; successPaths: number }, exact = false): string {
  if (exact) return `${countText(s.successPaths)} of ${countText(s.paths)} start years`;
  return s.paths === 0 ? "—" : percentText(Math.trunc((s.successPaths * 10_000) / s.paths));
}

export const candidateOf = (r: Pick<StudyResult, "candidates">, key: string | undefined): StudyCandidate | undefined => r.candidates.find((c) => c.key === key);

export interface Decisive {
  winner: StudyScore;
  naive: StudyScore;
  pair: PairedDifference;
  /** From paths the search never saw. */
  fresh: boolean;
}

/** The figures that decide: the fresh paths, or the search's own when there is nothing fresh to draw. Undefined when the naive plan won. */
export function decisiveFigures(r: StudyResult): Decisive | undefined {
  if (r.winnerKey === r.naiveKey) return undefined;
  if (r.confirm !== undefined) return { winner: r.confirm.winner, naive: r.confirm.naive, pair: r.confirm.pair, fresh: true };
  const winner = candidateOf(r, r.winnerKey);
  const naive = candidateOf(r, r.naiveKey);
  if (winner?.score === undefined || winner.vsNaive === undefined || naive?.score === undefined) return undefined;
  return { winner: winner.score, naive: naive.score, pair: winner.vsNaive, fresh: false };
}

// ---- The verdict ----

export interface VerdictText {
  headline: string;
  /** What it rests on, a sentence each. */
  details: string[];
  tone: "ok" | "warn" | "neutral";
}

const wonLost = (d: { won?: unknown; lost?: unknown }, unit: string) => `${countText(Number(d.won))} ${unit} better, ${countText(Number(d.lost))} worse`;

function gainSentence(r: StudyResult, d: Decisive, doing: string): string {
  const naive = naivePhrase(r);
  if (r.objective === "success") {
    const net = d.pair.won - d.pair.lost;
    return `${capital(doing)} funds ${countText(net)} more ${futures(r)} of ${countText(d.winner.paths)} than ${naive} (${wonLost(d.pair, futures(r))}).`;
  }
  const what = r.objective === "lifetime_income" ? `gives about ${aboutDollars(d.pair.meanDiff)} more income after tax over a lifetime, what is left included,` : `leaves about ${aboutDollars(d.pair.meanDiff)} more after tax`;
  return `${capital(doing)} ${what} than ${naive}, and it was better in ${percentText(d.pair.betterBp, 0)} of ${futures(r)}.`;
}

/**
 * No future is funded and none leaves anything: every choice leaves the same nothing, so the goal cannot tell
 * them apart. Null when the plan is not such a one.
 */
function nothingLeftVerdict(r: StudyResult): VerdictText | null {
  const plan = candidateOf(r, r.naiveKey)?.score;
  if (r.verdict !== "naive_best" || r.objective !== "after_tax_wealth" || plan === undefined || plan.successPaths > 0 || plan.afterTaxReal.mean !== "0") return null;
  // The combined study alone can rank conversions and orders by it.
  const ask = r.kind === "combined" ? "ask again" : `ask "${studyTitle("combined")}"`;
  return {
    headline: `This plan runs out of money in every one of ${countText(plan.paths)} ${futures(r)}, so there is nothing left to compare.`,
    details: [`Look first at spending, the retirement date and income: "How much can I spend?" and "How early can I retire?" search for what holds. To see which choice pays more on the way there, ${ask} with the goal "${OBJECTIVE_LABELS.lifetime_income}".`],
    tone: "warn",
  };
}

function naiveBestHeadline(r: StudyResult): string {
  const tied = r.candidates.filter((c) => c.tied).length;
  switch (r.kind) {
    case "claiming":
      if (r.notes.includes("no_claiming_choice")) return "Nobody has a claiming age left to choose.";
      return tied > 1 ? `${countWord(tied)} claiming choices are equal here. Yours is one of them.` : "No other claiming ages did better than yours.";
    case "roth_conversion":
      if (r.reasons.some((x) => x.code === "no_pre_tax")) return "There is no pre-tax money to convert.";
      if (r.reasons.some((x) => x.code === "no_window")) return "There is no year to convert in: the plan has none between the start of retirement and the first required withdrawal.";
      return "No conversion beat leaving the money alone.";
    case "combined":
      return tied > 1 ? "No other combination was clearly better than your plan as it is." : "No other combination beat your plan as it is.";
    default:
      return tied > 1 ? `${countWord(tied)} orders are equal here. Taxable first is one of them.` : "No other order beat paying taxable first.";
  }
}

/** One reason with its numbers; null when the headline already says it. */
function reasonText(r: StudyResult, { code, data }: StudyResult["reasons"][number], names: StudyNames): string | null {
  const other = candidateOf(r, typeof data["key"] === "string" ? data["key"] : undefined);
  const doing = other === undefined ? "the closest choice" : doingIn(r, other.label, names);
  const unit = futures(r);
  const cents = (key: string) => String(data[key] ?? "0");
  switch (code) {
    case "no_pre_tax":
    case "no_window":
      return r.kind === "roth_conversion" && r.winnerKey === r.naiveKey ? null : code === "no_pre_tax" ? "There is no pre-tax money to convert." : "There is no year between the start of retirement and the first required withdrawal.";
    case "heir_rate_below_break_even": {
      const heirs = `If your heirs pay ${percentText(Number(data["heirTaxBp"]))}, `;
      const at = Number(data["breakEvenBp"]);
      return at >= 10_000 ? `${heirs}${doing} does not pay off, and it would not at any other rate.` : `${heirs}${doing} does not pay off; it would above ${percentText(at)}.`;
    }
    case "success_falls":
      return data["fresh"] === true ? `More ${unit} fail with it (${wonLost(data, unit)}).` : `${capital(doing)} has the highest average, but more ${unit} fail with it (${wonLost(data, unit)}), so it is not recommended.`;
    case "tax_from_pre_tax":
      return `Taxable money and cash cannot pay the tax on ${other?.label.type === "conversions" ? "these conversions" : "the conversions"}: in ${percentText(Math.trunc((Number(data["years"]) * 10_000) / Math.max(1, Number(data["convertingYears"]))), 0)} of the converting years it came out of pre-tax money.`;
    case "charges_eat_it": {
      const net = BigInt(cents("federalTaxDiffCents")) + BigInt(cents("chargesDiffCents"));
      return `${capital(doing)} lowers federal tax by about ${aboutDollars(magnitude(cents("federalTaxDiffCents")))}, but Medicare surcharges, the marketplace premium and state tax rise by ${aboutDollars(cents("chargesDiffCents"))}: ${aboutDollars(net)} more in all.`;
    }
    case "within_noise":
      if (data["fresh"] === true) return r.objective === "success" ? `${capital(wonLost(data, unit))}.` : `The average difference on fresh ${unit} was ${aboutDollars(cents("meanDiffCents"))}${data["seCents"] === undefined ? "" : `, with a margin of ${aboutDollars(marginCents(cents("seCents")))} either way`}.`;
      return r.objective === "success" ? `${capital(doing)} came out ahead, but not by more than chance (${wonLost(data, unit)}).` : `${capital(doing)} came out ahead by ${aboutDollars(cents("meanDiffCents"))} on average: too little to matter, or to tell from chance.`;
    case "already_best":
      if ((r.kind === "claiming" || r.kind === "combined") && r.winnerKey === r.naiveKey) return null;
      return r.kind === "roth_conversion" && r.winnerKey === r.naiveKey ? "Your plan does not convert, so there is nothing to change." : "Your plan already does this.";
    case "naive_leads": {
      if (r.objective === "success") return `The closest other choice, ${doing}, was no better (${wonLost(data, unit)}).`;
      if (cents("meanDiffCents") === "0") return `The closest other choice, ${doing}, came out the same on average.`;
      // Studies stored before the search went on past refused choices can name one that leads.
      return `The closest other choice, ${doing}, came out ${aboutDollars(magnitude(cents("meanDiffCents")))} ${isNegative(cents("meanDiffCents")) ? "behind on average" : "ahead on average, but was not checked on every future"}.`;
    }
    case "median_not_ahead":
      return isNegative(cents("medianDiffCents"))
        ? `In the middle future it is ${aboutDollars(magnitude(cents("medianDiffCents")))} behind: a few very good futures carry the average.`
        : "In the middle future it gains nothing: a few very good futures carry the average.";
    case "check_failed": {
      const failed = r.confirm?.failed ?? [];
      const at = failed.findIndex((f) => f.key === data["key"]);
      // The search's own first choice heads the list when a later one is named; else the headline is about it.
      const who = r.verdict !== "beats_naive" ? `${capital(doing)} was checked next, on fresh ${unit} of its own, and did not hold either` : at === 0 ? `${capital(doing)} led the search, but did not hold on fresh ${unit}` : `${capital(doing)} was checked next and did not hold either`;
      const why = data["moreFail"] === true ? `more of them fail with it (${wonLost(data, unit)})` : r.objective === "success" ? `it was not clearly better there (${wonLost(data, unit)})` : data["medianDiffCents"] !== undefined ? `it is ${aboutDollars(cents("meanDiffCents"))} ahead there on average, but the middle future ${isNegative(cents("medianDiffCents")) ? "is behind" : "gains nothing"}: a few very good ones carry it` : `its gain there was not clear enough (${aboutDollars(magnitude(cents("meanDiffCents")))} ${isNegative(cents("meanDiffCents")) ? "behind" : "ahead"} on average)`;
      return `${who}: ${why}.`;
    }
  }
}

/** The heirs' rate at which the winner and the naive plan tie, in words; null for another objective or when nothing depends on it. */
export function breakEvenText(r: StudyResult): string | null {
  const d = decisiveFigures(r);
  const at = r.breakEvenHeirBp;
  if (d === undefined || at === undefined || r.objective !== "after_tax_wealth" || r.verdict !== "beats_naive") return null;
  const naive = naivePhrase(r);
  const leavesLess = BigInt(d.winner.deferredMean) < BigInt(d.naive.deferredMean);
  if (leavesLess ? at <= 0 : at >= 10_000) return `It is ahead of ${naive} whatever tax your heirs pay.`;
  return `It is ahead as long as your heirs would pay ${leavesLess ? "more" : "less"} than ${percentText(at)} on pre-tax money.`;
}

function comparisonVerdict(r: StudyResult, names: StudyNames): VerdictText {
  const winner = candidateOf(r, r.winnerKey);
  const d = decisiveFigures(r);
  const nothing = nothingLeftVerdict(r);
  if (nothing !== null) return nothing;
  const reasons = r.reasons.flatMap((x) => reasonText(r, x, names) ?? []);
  if (winner === undefined || d === undefined || r.verdict === "naive_best") return { headline: naiveBestHeadline(r), details: reasons, tone: "neutral" };
  // Three choices do not fit a headline: it says what changes, and the table under it says to what.
  const doing = winner.label.type === "combined" ? `changing ${listed(changedParts(r, winner.label).map((p) => PART_SUBJECT[p]))}` : doingText(winner.label, names);
  if (r.verdict === "beats_naive") {
    const same = r.candidates.filter((c) => c.tied && c.key !== r.winnerKey).length;
    const equal = same === 0 ? [] : [`${countWord(same)} other ${same === 1 ? "choice is" : "choices are"} the same as far as this simulation can tell; the simplest is named here.`];
    if (r.objective === "success" && equal.length > 0) equal[0] = `${countWord(same)} other ${same === 1 ? "choice is" : "choices are"} the same as far as this simulation can tell; the one that leaves most after tax is named here.`;
    const breakEven = breakEvenText(r);
    return { headline: gainSentence(r, d, doing), details: [...equal, ...(breakEven === null ? [] : [breakEven]), ...reasons], tone: "ok" };
  }
  if (r.verdict === "mixed") {
    const gain = r.objective === "lifetime_income" ? "gives" : "leaves";
    return { headline: `${capital(doing)} ${gain} about ${aboutDollars(d.pair.meanDiff)} more on average than ${naivePhrase(r)}, but not in a typical future.`, details: reasons, tone: "warn" };
  }
  const where = d.fresh ? "led in the search, but on fresh simulated futures it was" : "led, but it was";
  const how = d.pair.successDistinct && d.pair.lost > d.pair.won ? "funded less often than" : "not clearly better than";
  return { headline: `${capital(doing)} ${where} ${how} ${naivePhrase(r)}.`, details: reasons, tone: "neutral" };
}

// ---- The solvers ----

/** 1.96 standard errors, in cents. */
export const marginCents = (seCents: string): string => roundDivHalfAway(BigInt(seCents) * 196n, 100n).toString();

const NOT_APPLICABLE: Record<string, string> = {
  rule_sets_spending: "This scenario's spending rule sets the amount from the portfolio each year, so there is no spending level to search for.",
  no_base_spending: "The plan has no base spending to change.",
  already_retired: "Everyone asked about has already retired.",
  no_person: "That person is not in the household any more.",
  return_shift_limit: "The run settings already shift the returns as far as the planner allows.",
  no_charges: "This scenario counts no charge beside federal tax.",
};
export const notApplicableText = (reason: string | undefined): string => (reason === undefined ? "It does not apply to this plan." : (NOT_APPLICABLE[reason] ?? reason));

function safeSpendingVerdict(a: SafeSpendingAnswer, r: Pick<StudyResult, "notes">): VerdictText {
  const exact = everyCaseRan(r);
  const target = percentText(a.targetBp);
  if (a.outcome === "not_applicable") return { headline: notApplicableText(a.reason), details: [], tone: "neutral" };
  if (a.outcome === "even_zero_fails") return { headline: `Even with no base spending, fewer than ${target} of ${futures(r)} are funded.`, details: ["Healthcare, goals and long-term care are still paid; look at those, at the retirement date and at income."], tone: "warn" };
  if (a.outcome === "beyond_search" || a.annualCents === undefined) return { headline: `More than ${target} of ${futures(r)} are funded at every amount tried, up to ${wholeDollars(a.probes[a.probes.length - 1]?.annualCents ?? a.planAnnualCents)} a year.`, details: ["The search stops there."], tone: "ok" };
  const details: string[] = [];
  const plan = BigInt(a.planAnnualCents);
  const gap = BigInt(a.annualCents) - plan;
  const own = a.confirm === undefined ? "" : `, which succeeded in ${successOf(a.confirm.plan)}`;
  details.push(gap === 0n ? "That is what your plan spends." : `Your plan spends ${wholeDollars(plan)}${own}: the answer is ${wholeDollars(gap < 0n ? -gap : gap)} a year ${gap < 0n ? "less" : "more"}.`);
  if (a.essentialAnnualCents !== undefined && a.essentialAnnualCents !== "0") details.push(`${wholeDollars(a.essentialAnnualCents)} of it is essential, the same share as in your plan. Healthcare, goals and long-term care come on top.`);
  if (a.confirm !== undefined) {
    const { answer } = a.confirm;
    const upper = answer.ci95Bp?.[1];
    details.push(
      `On fresh paths it succeeded in ${successOf(answer)}.${upper !== undefined && upper < a.targetBp ? ` That is below ${target} by more than chance explains, so take the answer as optimistic by about ${percentText(a.targetBp - Math.trunc((answer.successPaths * 10_000) / answer.paths))} of futures.` : ""}`,
    );
  }
  if (a.nonMonotone) details.push("Some higher amount succeeded slightly more often than a lower one, so the edge is not sharp.");
  const band = a.band === undefined ? "" : ` (between ${wholeDollars(a.band.lowCents)} and ${wholeDollars(a.band.highCents)} with this many paths)`;
  return { headline: `${wholeDollars(a.annualCents)} a year${band} is the most that ${exact ? `is funded in at least ${target} of start years` : `at least ${target} of futures can pay`}, in today's dollars.`, details, tone: "ok" };
}

/** "Alex at 62, Sam at 60", or "62" for one person. */
export function agesText(o: Pick<RetirementAgeOption, "ages" | "now">, names: StudyNames): string {
  if (o.now) return "Now";
  return names.people === undefined && o.ages.length === 1 ? `At ${o.ages[0]!.age}` : o.ages.map((a) => `${personName(a.personId, names)} at ${a.age}`).join(", ");
}

function earliestRetirementVerdict(a: EarliestRetirementAnswer, names: StudyNames, r: Pick<StudyResult, "notes">): VerdictText {
  if (a.outcome === "not_applicable") return { headline: notApplicableText(a.reason), details: [], tone: "neutral" };
  const target = percentText(a.targetBp);
  const exact = everyCaseRan(r);
  const scored = a.options.filter((o) => o.status === "scored");
  const last = scored[scored.length - 1];
  const at = scored.findIndex((o) => o.key === a.answerKey);
  const hit = scored[at];
  if (hit === undefined) {
    const success = last?.paths === undefined || last.successPaths === undefined ? "" : `: ${successOf({ paths: last.paths, successPaths: last.successPaths }, exact)}`;
    return { headline: `No retirement age up to ${last === undefined ? "the last one tried" : last.ages.map((x) => x.age).join(" and ")} is funded in ${target} of ${futures(r)}.`, details: last === undefined ? [] : [`The latest age tried comes closest${success}. Spending less, or a lower target, may bring one in reach.`], tone: "warn" };
  }
  const details: string[] = [];
  const fresh = a.confirm?.options.find((o) => o.key === hit.key);
  if (hit.paths !== undefined && hit.successPaths !== undefined) details.push(`Funded in ${successOf({ paths: hit.paths, successPaths: hit.successPaths }, exact)}${fresh === undefined ? "" : `, and in ${successOf(fresh)} on fresh paths`}.`);
  const upper = fresh?.ci95Bp?.[1];
  if (upper !== undefined && upper < a.targetBp) details.push(`The fresh paths are below ${target} by more than chance explains, so take the answer as slightly optimistic.`);
  const before = scored[at - 1];
  if (before?.paths !== undefined && before.successPaths !== undefined) {
    const s = successOf({ paths: before.paths, successPaths: before.successPaths }, exact);
    details.push(before.tooClose ? `${agesText(before, names)}: ${s}, too close to ${target} to call.` : `${agesText(before, names)}: ${s}, short of ${target}.`);
  }
  if (a.nonMonotone) details.push("Some later age succeeded slightly less often than an earlier one, so the edge is not sharp.");
  const names2 = hit.ages.map((x) => (names.people === undefined ? `at ${x.age}` : `${personName(x.personId, names)} at ${x.age}`)).join(" and ");
  return { headline: hit.now ? "You could stop working now." : names.people === undefined ? `You could retire ${names2}.` : `The earliest is ${names2}.`, details, tone: "ok" };
}

const CHANGE_LABELS: Record<SensitivityChange, string> = {
  plan: "Your plan",
  returns_up: "Returns 1 point higher a year",
  returns_down: "Returns 1 point lower a year",
  spending_up: "Spending 10% higher",
  spending_down: "Spending 10% lower",
  retire_earlier: "Retiring one year earlier",
  retire_later: "Retiring one year later",
};
export const sensitivityLabel = (c: SensitivityChange): string => CHANGE_LABELS[c];

function sensitivityVerdict(a: SensitivityAnswer, r: Pick<StudyResult, "notes">): VerdictText {
  const plan = a.rows.find((x) => x.change === "plan");
  if (plan?.paths === undefined || plan.successPaths === undefined) return { headline: "The plan could not be simulated.", details: [], tone: "warn" };
  const own = { paths: plan.paths, successPaths: plan.successPaths };
  const exact = everyCaseRan(r);
  const down = a.rows.filter((x) => x.vsPlan?.successDistinct === true && x.vsPlan.lost > x.vsPlan.won).sort((x, y) => y.vsPlan!.lost - y.vsPlan!.won - (x.vsPlan!.lost - x.vsPlan!.won))[0];
  const start = `Your plan is funded in ${successOf(own, exact)}${exact ? "" : ` of futures`}`;
  if (down === undefined) return { headline: `${start}, and none of these changes lowers that by more than chance.`, details: [], tone: "ok" };
  return { headline: `${start}. What would hurt most is ${CHANGE_LABELS[down.change].replace(/^./, (c) => c.toLowerCase())}: ${successOf({ paths: down.paths!, successPaths: down.successPaths! }, exact)}.`, details: [], tone: "neutral" };
}

/** The answer of a finished study in one sentence, with what it rests on (§12). */
export function verdictText(r: StudyResult, names: StudyNames = {}): VerdictText {
  switch (r.answer?.kind) {
    case "safe_spending":
      return safeSpendingVerdict(r.answer, r);
    case "earliest_retirement":
      return earliestRetirementVerdict(r.answer, names, r);
    case "sensitivity":
      return sensitivityVerdict(r.answer, r);
    case undefined:
      return comparisonVerdict(r, names);
  }
}

/** The latest answer in one line for a card, from the list's view of a study (no `result`, so no amounts of a comparison). */
export function answerLine(s: Pick<StudyView, "question" | "verdict" | "winner" | "answer">, names: StudyNames = {}): string {
  if (s.answer !== null) return verdictText({ schemaVersion: 1, kind: s.question.kind, heirTaxBp: 0, chargesModelled: { irmaa: false, aca: false, stateTax: false }, digest: "", candidates: [], reasons: [], notes: [], answer: s.answer }, names).headline;
  const kind = { kind: s.question.kind };
  if (s.verdict === null || s.winner === null) return "Finished.";
  const doing = capital(doingText(s.winner, names));
  switch (s.verdict) {
    case "beats_naive":
      return `${doing} beats ${naivePhrase(kind)}.`;
    case "mixed":
      return `${doing} is better on average than ${naivePhrase(kind)}, but not in a typical future.`;
    case "not_confirmed":
      return `${doing} led, but not clearly: nothing here beats ${naivePhrase(kind)} for certain.`;
    case "naive_best":
      if (kind.kind === "combined") return "No other combination beat your plan as it is.";
      return kind.kind === "claiming" ? "No other claiming ages did better than yours." : kind.kind === "roth_conversion" ? "No conversion beat leaving the money alone." : "No other order beat paying taxable first.";
  }
}

const NOTE_TEXT: Record<string, string> = {
  no_sampling: "Every case the return model has was run, so there are no fresh futures to check against and no margin of error. Start years overlap, so they are not independent.",
  fresh_lifetimes_only: "The fresh paths repeat the same markets; only the lifetimes are new.",
  fixed_life_expectancy: "A life expectancy typed into the plan decides much of this answer. Choose the mortality table in the profile to let lifetimes vary.",
  no_claiming_choice: "Nobody has a claiming age left to choose.",
  claiming_ages_unchanged: "Social Security ages stay as the plan has them when retirement moves.",
};
export const noteTexts = (notes: readonly string[]): string[] => notes.flatMap((n) => NOTE_TEXT[n] ?? []);

// ---- States ----

const STAGE_TEXT: Record<StudyStage, string> = {
  screen: "Looking at every choice",
  refine: "Trying variants of the best ones",
  final: "Comparing the best ones on more futures",
  fixed: "Comparing the choices",
  coarse: "Finding the range",
  fine: "Narrowing it down",
  confirm: "Checking on fresh futures",
};

export const isActiveStudy = (s: Pick<StudyView, "status"> | null | undefined): boolean => s?.status === "queued" || s?.status === "running";

export interface StudyProgressView {
  statusText: string;
  progressBp: number;
  /** "31% · 42,000 of 140,000 paths · 12 s · about 25 s left" */
  detail: string;
  canCancel: boolean;
}

export function studyProgressView(s: Pick<StudyView, "question" | "status" | "stage" | "stalled" | "cancelRequested" | "progressBp" | "pathsDone" | "pathsTotal" | "startedAt" | "createdAt">, nowMs: number, isViewer: boolean): StudyProgressView {
  const progressBp = Math.max(0, Math.min(10_000, s.progressBp));
  const statusText = s.stalled ? "The worker stopped answering" : s.cancelRequested ? "Cancelling…" : s.status === "queued" ? "Waiting for the worker" : s.stage === null ? "Starting" : s.question.kind === "combined" && s.stage === "screen" ? "Searching the combinations" : STAGE_TEXT[s.stage];
  const elapsed = Math.max(0, nowMs - Date.parse(s.startedAt ?? s.createdAt));
  const parts = [percentText(progressBp, 0), `${countText(s.pathsDone)} of ${countText(s.pathsTotal)} paths`, durationText(elapsed)];
  // The rate so far means something once a tenth is done; the total can still grow, hence "about".
  if (s.status === "running" && !s.stalled && !s.cancelRequested && progressBp >= 1000 && progressBp < 10_000) {
    const left = Math.max(1000, Math.trunc((elapsed * (10_000 - progressBp)) / progressBp / 1000) * 1000);
    parts.push(`about ${left < 60_000 ? `${left / 1000} s` : durationText(left)} left`);
  }
  return { statusText, progressBp, detail: parts.join(" · "), canCancel: !isViewer && (!s.cancelRequested || s.stalled) };
}

const STUDY_FAILURES: Record<string, string> = {
  timeout: "The study took longer than its time limit and was stopped. Fewer paths in the run settings make it shorter.",
  worker_crashed: "The worker stopped during this study (it was restarted, or ran out of memory). Try again, with fewer paths if it keeps happening.",
  data_version_changed: "The planner's data was updated between the request and the study; run it again.",
  bad_input: "The study's stored input could not be read; run it again.",
  result_invalid: "The study finished, but its result failed a check and was not saved.",
  worker_error: "A simulation thread stopped unexpectedly. Running the study again usually works.",
  engine_error: "The engine hit an internal error. The study's input is kept so the problem can be reproduced.",
  data_version_mismatch: "The study was frozen for a different version of the planner's data; run it again.",
};
export const studyFailureText = (code: string | null, message: string | null): string => (code !== null && STUDY_FAILURES[code]) || (code === null && message === null ? "The study failed." : runFailureText(code, message));

export type StudyPageState =
  | { kind: "loading" }
  | { kind: "error"; error: unknown }
  | { kind: "active" }
  | { kind: "failed"; text: string }
  | { kind: "cancelled"; text: string }
  | { kind: "ready"; result: StudyResult; stale: string | null };

export const STALE_TEXT = "Your plan or the planner changed since this ran";

export function studyPageState(study: StudyDetail | undefined, error: unknown): StudyPageState {
  if (study === undefined) return error ? { kind: "error", error } : { kind: "loading" };
  switch (study.status) {
    case "queued":
    case "running":
      return { kind: "active" };
    case "failed":
      return { kind: "failed", text: studyFailureText(study.errorCode, study.errorMessage) };
    case "cancelled":
      return { kind: "cancelled", text: "This study was cancelled." };
    case "done":
      if (study.result === null) return { kind: "error", error: "This study has no stored result." };
      return { kind: "ready", result: study.result, stale: study.current ? null : STALE_TEXT };
  }
}

/** The first error of the plan with where to fix it: a study needs a plan that runs. */
export function planErrorLink(issues: readonly PlanIssue[], scenarioId: string): { text: string; link: NavItem } | null {
  const issue = issues.find((i) => i.severity === "error");
  if (issue === undefined) return null;
  const settings = stepOfPath(issue.path) === "run_settings";
  return { text: issue.message, link: { to: `/retirement/scenarios/${scenarioId}${settings ? "?tab=settings" : ""}`, label: settings ? "Open the run settings" : "Open the scenario" } };
}

export interface StudyCard {
  kind: StudyKind;
  question: string;
  about: string;
  /** The study being worked on. */
  active: StudyView | null;
  /** The newest answer that still holds, else the newest; and the others that are still kept. */
  latest: StudyView | null;
  earlier: StudyView[];
  /** The newest attempt, when it ended without an answer after the latest one. */
  ended: { study: StudyView; text: string } | null;
}

/** The seven cards of a scenario from its studies, newest first. */
export function studyCards(studies: readonly StudyView[]): StudyCard[] {
  return STUDY_KINDS.map((k) => {
    const own = studies.filter((s) => s.question.kind === k.kind);
    const done = own.filter((s) => s.status === "done");
    const last = own.find((s) => !isActiveStudy(s));
    const ended = last?.status === "failed" ? studyFailureText(last.errorCode, last.errorMessage) : last?.status === "cancelled" ? "The last study was cancelled." : null;
    // An edit that was undone makes an older answer the one that holds.
    const latest = done.find((s) => s.current) ?? done[0] ?? null;
    return { ...k, active: own.find(isActiveStudy) ?? null, latest, earlier: done.filter((s) => s !== latest), ended: ended === null || last === undefined ? null : { study: last, text: ended } };
  });
}

/** Why a study cannot start now; null when it can. The household runs one at a time. */
export function studyBlocked(s: { active: StudyView | null; issues: readonly PlanIssue[] | undefined; pending: boolean }): string | null {
  if (s.active !== null) return "One study at a time";
  if (s.issues === undefined) return "Loading the plan…";
  if (s.issues.some((i) => i.severity === "error")) return "The plan has an error to fix first";
  return s.pending ? "Starting…" : null;
}

// ---- Saving a choice ----

export interface SaveOption {
  key: string;
  label: string;
}

/** The other choice the reasons speak of when the naive plan stands: the taxes and the save form name the same one. */
export function closestKey(r: StudyResult): string | undefined {
  if (r.winnerKey !== r.naiveKey) return undefined;
  return r.reasons.map((x) => x.data?.["key"]).find((k): k is string => typeof k === "string" && k !== r.naiveKey && candidateOf(r, k)?.status === "scored");
}

/** What route 30 can save: each scored choice that is not the plan as it stands, the recommended one first. */
export function saveOptions(r: StudyResult, names: StudyNames = {}): SaveOption[] {
  if (r.answer?.kind === "earliest_retirement") {
    const { answerKey, options } = r.answer;
    const scored = options.filter((o) => o.status === "scored");
    return [...scored.filter((o) => o.key === answerKey), ...scored.filter((o) => o.key !== answerKey)].map((o) => ({ key: o.key, label: o.now ? "Retire now" : `Retire${names.people === undefined ? "" : " with"} ${agesText(o, names).replace(/^At /, "at ").replace(/, /g, " and ")}` }));
  }
  if (r.answer?.kind === "safe_spending") {
    const { annualCents, essentialAnnualCents, planAnnualCents } = r.answer;
    return annualCents === undefined || essentialAnnualCents === undefined || annualCents === planAnnualCents ? [] : [{ key: SAFE_SPENDING_KEY, label: `Spend ${wholeDollars(annualCents)} a year` }];
  }
  if (r.answer?.kind === "sensitivity") return [];
  const scored = r.candidates.filter((c) => c.status === "scored" && c.key !== r.currentKey);
  const first = scored.some((c) => c.key === r.winnerKey) ? r.winnerKey : closestKey(r);
  return [...scored.filter((c) => c.key === first), ...scored.filter((c) => c.key !== first)].map((c) => ({ key: c.key, label: choiceIn(r, c.label, names) }));
}

const NAME_MAX = 80;

/** "Base plan: fill the 12% bracket with conversions", within the limit and not taken. */
export function scenarioNameFor(scenario: string, choice: string, taken: readonly string[]): string {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  // A choice that starts with a person's name keeps its capital.
  const tail = /^(Claim|Fill|Convert|Conversions|No|Spend|Retire|Taxable|Pre-tax|Proportional|At)\b/.test(choice) ? choice.charAt(0).toLowerCase() + choice.slice(1) : choice;
  const whole = `${scenario}: ${tail}`;
  const stem = whole.length <= NAME_MAX ? whole : `${whole.slice(0, NAME_MAX - 1).trimEnd()}…`;
  if (!used.has(stem.toLowerCase())) return stem;
  for (let n = 2; ; n++) {
    const end = ` (${n})`;
    const name = `${stem.slice(0, NAME_MAX - end.length).trimEnd()}${end}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}

export const studyDate = (s: Pick<StudyView, "finishedAt" | "createdAt">): string => shortDate(s.finishedAt ?? s.createdAt);
