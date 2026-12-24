import {
  ageMonth,
  candidateChange,
  type CandidateLabel,
  type ConversionRule,
  type PersonId,
  type RunSettings,
  type StudyInput,
  type WithdrawalOrderConfig,
} from "@meridian/shared";
import { firstDrawdownYear } from "./household.js";
import { rmdStartAge } from "../tax/rmd.js";

/**
 * The candidate lists (optimizers.md §5.1 to §5.3): a function of the frozen input alone. List
 * order decides ties: the naive plan, the current plan, then simpler before more complex.
 */

export interface CandidateSpec {
  readonly key: string;
  readonly label: CandidateLabel;
}

type FillRule = Extract<ConversionRule, { kind: "fill" }>;
type LevelRule = Extract<ConversionRule, { kind: "level" }>;

function windowKey({ fromYear, lastAge }: FillRule["window"]): string {
  return (fromYear === undefined ? "" : `:from${fromYear}`) + (lastAge === undefined ? "" : `:to${lastAge}`);
}

/** A key says what a candidate is, so equal choices have equal keys. */
export function candidateKey(label: CandidateLabel): string {
  switch (label.type) {
    case "order":
      return label.order.kind === "bracket_fill" ? `order:bracket_fill:${label.order.bracket}` : `order:${label.order.kind}`;
    case "no_conversions":
      return "none";
    case "schedule":
      return "schedule";
    case "claiming":
      return `claim${label.ages.map((a) => `:${a.personId}-${a.years}-${a.months}`).join("")}`;
    case "conversions": {
      const { rule } = label;
      if (rule.kind === "schedule") return "schedule";
      if (rule.kind === "level") return `level:${rule.annualCents}${windowKey(rule.window)}`;
      const ceilings = [
        ...(rule.bracket === undefined ? [] : [`b${rule.bracket}`]),
        ...(rule.irmaaTier === undefined ? [] : [`t${rule.irmaaTier}`]),
        ...(rule.underAcaLimit ? ["aca"] : []),
        ...(rule.shareBp === 10_000 ? [] : [`s${rule.shareBp}`]),
      ];
      return `fill:${ceilings.join(":")}${windowKey(rule.window)}`;
    }
  }
}

function listOf(labels: readonly CandidateLabel[]): CandidateSpec[] {
  const byKey = new Map<string, CandidateSpec>();
  for (const label of labels) {
    const key = candidateKey(label);
    if (!byKey.has(key)) byKey.set(key, { key, label });
  }
  return [...byKey.values()];
}

/** A study's candidates; the first is the naive plan. */
export interface CandidateList {
  readonly specs: readonly CandidateSpec[];
  readonly naiveKey: string;
  readonly currentKey: string;
}

function withPlans(naive: CandidateLabel, current: CandidateLabel, rest: readonly CandidateLabel[]): CandidateList {
  return { specs: listOf([naive, current, ...rest]), naiveKey: candidateKey(naive), currentKey: candidateKey(current) };
}

/** §5.1. */
export function orderCandidates(settings: RunSettings): CandidateList {
  const { cashReserveCents } = settings.withdrawalOrder;
  const label = (order: WithdrawalOrderConfig): CandidateLabel => ({ type: "order", order });
  return withPlans(label({ kind: "default", cashReserveCents }), label(settings.withdrawalOrder), [
    label({ kind: "proportional", cashReserveCents }),
    ...[0, 1, 2, 3].map((bracket) => label({ kind: "bracket_fill", bracket, cashReserveCents })),
  ]);
}

/** The years a rule with the default window converts in, over the household. */
export interface HouseholdWindow {
  readonly fromYear: number;
  readonly years: number;
  /** The last age of the default window: the year before the first RMD, the later one of two people. */
  readonly lastAge: number;
  /** The people with pre-tax money. */
  readonly birthYears: readonly number[];
  /** Pre-tax money today, in cents. */
  readonly preTaxCents: bigint;
}

export function conversionWindow({ base }: StudyInput): HouseholdWindow {
  const preTax = base.accounts.filter((a) => a.bucket === "pre_tax");
  const saving = new Set(base.contributions.filter((c) => c.employeeAnnualCents !== "0" || c.employerAnnualCents !== "0").map((c) => c.accountId));
  const owners = base.household.people.filter((p) => preTax.some((a) => a.owner === p.id && (a.balanceCents !== "0" || saving.has(a.id))));
  const fromYear = firstDrawdownYear(base);
  const lastAges = owners.map((p) => rmdStartAge(p.birthYear) - 1);
  const lastYear = Math.min(base.plan.endYear, Math.max(...owners.map((p, i) => p.birthYear + lastAges[i]!), 0));
  return {
    fromYear,
    years: Math.max(0, lastYear - fromYear + 1),
    lastAge: Math.max(...lastAges, 0),
    birthYears: owners.map((p) => p.birthYear),
    preTaxCents: preTax.reduce((s, a) => s + BigInt(a.balanceCents), 0n),
  };
}

const THOUSAND_DOLLARS = 100_000n;
/** To the nearest 1,000 dollars. */
const roundAmount = (cents: bigint): bigint => ((cents + THOUSAND_DOLLARS / 2n) / THOUSAND_DOLLARS) * THOUSAND_DOLLARS;

const fill = (o: Partial<FillRule>): CandidateLabel => ({ type: "conversions", rule: { kind: "fill", underAcaLimit: false, shareBp: 10_000, window: {}, ...o } });
const level = (cents: bigint, window: LevelRule["window"] = {}): CandidateLabel[] =>
  cents > 0n ? [{ type: "conversions", rule: { kind: "level", annualCents: cents.toString(), window } }] : [];

/** The age from which income decides a Medicare surcharge, two years later. */
const IRMAA_INCOME_AGE = 63;

/** §5.2, the screen. */
export function rothCandidates(frozen: StudyInput, window: HouseholdWindow): CandidateList {
  const { base, source } = frozen;
  const { charges, conversions } = source.settings;
  const none: CandidateLabel = { type: "no_conversions" };
  const current: CandidateLabel =
    conversions.kind !== "schedule" ? { type: "conversions", rule: conversions } : base.rothConversions.length > 0 ? { type: "schedule" } : none;
  if (window.years === 0) return withPlans(none, current, []);
  const lastYear = window.fromYear + window.years - 1;
  const surcharges = charges.irmaa && base.household.people.some((p) => p.birthYear + IRMAA_INCOME_AGE <= lastYear);
  // A month before Medicare that ends inside the window: the marketplace credit is then at stake in it.
  const marketplace =
    charges.aca !== "off" &&
    base.spending.healthcare.some((h) => h.marketplace !== undefined && h.preMedicareFrom < h.medicareFrom && h.medicareFrom > `${window.fromYear}-01`);
  const yearly = window.preTaxCents / BigInt(window.years);
  return withPlans(none, current, [
    ...[0, 1, 2, 3].map((bracket) => fill({ bracket })),
    ...(surcharges ? [0, 1, 2].map((irmaaTier) => fill({ irmaaTier })) : []),
    ...[4n, 2n, 1n].flatMap((part) => level(roundAmount(yearly / part))),
    ...(surcharges ? [fill({ bracket: 2, irmaaTier: 0 }), fill({ bracket: 3, irmaaTier: 0 }), fill({ bracket: 3, irmaaTier: 1 })] : []),
    ...(marketplace ? [fill({ bracket: 1, underAcaLimit: true }), fill({ bracket: 2, underAcaLimit: true })] : []),
  ]);
}

/** §5.2, the refinement of a good rule: half as much or three quarters, a quarter up or down, three years shorter or longer. */
export function rothVariants(label: CandidateLabel, window: HouseholdWindow): CandidateSpec[] {
  if (label.type !== "conversions" || label.rule.kind === "schedule") return [];
  const { rule } = label;
  const lastAge = rule.window.lastAge ?? window.lastAge;
  const fromYear = rule.window.fromYear ?? window.fromYear;
  const reaches = (age: number) => age >= 50 && age <= 90 && window.birthYears.some((year) => year + age >= fromYear);
  const windows = [lastAge - 3, lastAge + 3].filter(reaches).map((age): CandidateLabel => ({ type: "conversions", rule: { ...rule, window: { ...rule.window, lastAge: age } } }));
  const amounts =
    rule.kind === "fill"
      ? [7500, 5000].map((shareBp): CandidateLabel => ({ type: "conversions", rule: { ...rule, shareBp } }))
      : [3n, 5n].flatMap((quarters) => level(roundAmount((BigInt(rule.annualCents) * quarters) / 4n), rule.window));
  return listOf([...amounts, ...windows]);
}

/** §5.3: whole ages 62 to 70 that are not past, for each person with an estimate, and the plan's own ages. */
export function claimingCandidates({ base }: StudyInput): CandidateList {
  type Age = Extract<CandidateLabel, { type: "claiming" }>["ages"][number];
  const own: Age[] = [];
  let grid: Age[][] = [[]];
  for (const s of base.socialSecurity.people) {
    if (s.mode !== "estimate") continue;
    const person = base.household.people.find((p) => p.id === s.personId)!;
    const months = s.claimAgeMonths % 12;
    const mine: Age = { personId: s.personId, years: (s.claimAgeMonths - months) / 12, months };
    own.push(mine);
    const whole = [62, 63, 64, 65, 66, 67, 68, 69, 70]
      .filter((years) => ageMonth(person.birthYear, person.birthMonth, years) >= base.plan.startMonth)
      .map((years): Age => ({ personId: s.personId, years, months: 0 }));
    const ages = (months === 0 ? whole : [...whole, mine]).sort((a, b) => a.years * 12 + a.months - b.years * 12 - b.months);
    grid = grid.flatMap((row) => ages.map((age) => [...row, age]));
  }
  const label = (ages: Age[]): CandidateLabel => ({ type: "claiming", ages });
  return withPlans(label(own), label(own), grid.map(label));
}

export function changeOf(spec: CandidateSpec, settings: RunSettings) {
  return candidateChange(spec.label, settings);
}

/** Someone whose claiming age is being chosen dies at a typed age. */
export function claimsOnFixedLife({ base }: StudyInput): boolean {
  const choosing = new Set<PersonId>(base.socialSecurity.people.filter((s) => s.mode === "estimate").map((s) => s.personId));
  return base.household.people.some((p) => choosing.has(p.id) && p.longevity.mode === "fixed");
}
