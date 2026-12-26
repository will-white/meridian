import {
  ageMonth,
  candidateChange,
  type CandidateLabel,
  type ConversionLabel,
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
    case "combined":
      return [{ type: "claiming" as const, ages: label.ages }, { type: "order" as const, order: label.order }, label.conversions].map(candidateKey).join("|");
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

/** Choices whose conversion rules differ only in their years or in the amount of a level one: they gain, and fail, for the same reason. */
export function ruleFamily(label: CandidateLabel): string {
  if (label.type === "combined") return ruleFamily(label.conversions);
  if (label.type !== "conversions" || label.rule.kind === "schedule") return candidateKey(label);
  return label.rule.kind === "level" ? "level" : candidateKey({ ...label, rule: { ...label.rule, window: {} } });
}

export function listOf(labels: readonly CandidateLabel[]): CandidateSpec[] {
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

/** The ceilings beside a bracket that can bind in the window: the plan has the charge, and someone it concerns. */
export interface ChargeCeilings {
  readonly surcharges: boolean;
  readonly marketplace: boolean;
}

/** The age from which income decides a Medicare surcharge, two years later. */
const IRMAA_INCOME_AGE = 63;

export function chargeCeilings({ base, source }: StudyInput, window: HouseholdWindow): ChargeCeilings {
  const { charges } = source.settings;
  const lastYear = window.fromYear + window.years - 1;
  return {
    surcharges: charges.irmaa && base.household.people.some((p) => p.birthYear + IRMAA_INCOME_AGE <= lastYear),
    // A month before Medicare that ends inside the window: the marketplace credit is then at stake in it.
    marketplace:
      charges.aca !== "off" &&
      base.spending.healthcare.some((h) => h.marketplace !== undefined && h.preMedicareFrom < h.medicareFrom && h.medicareFrom > `${window.fromYear}-01`),
  };
}

const THOUSAND_DOLLARS = 100_000n;
/** To the nearest 1,000 dollars. */
const roundAmount = (cents: bigint): bigint => ((cents + THOUSAND_DOLLARS / 2n) / THOUSAND_DOLLARS) * THOUSAND_DOLLARS;

const fill = (o: Partial<FillRule>): ConversionLabel => ({ type: "conversions", rule: { kind: "fill", underAcaLimit: false, shareBp: 10_000, window: {}, ...o } });
const level = (cents: bigint, window: LevelRule["window"] = {}): ConversionLabel[] =>
  cents > 0n ? [{ type: "conversions", rule: { kind: "level", annualCents: cents.toString(), window } }] : [];

/** The first rules of a conversion search: the naive choice, the plan's own, then simpler before more complex. */
export function conversionLabels(frozen: StudyInput, window: HouseholdWindow): { none: ConversionLabel; current: ConversionLabel; rest: ConversionLabel[] } {
  const { base, source } = frozen;
  const { conversions } = source.settings;
  const none: ConversionLabel = { type: "no_conversions" };
  const current: ConversionLabel =
    conversions.kind !== "schedule" ? { type: "conversions", rule: conversions } : base.rothConversions.length > 0 ? { type: "schedule" } : none;
  if (window.years === 0) return { none, current, rest: [] };
  const { surcharges, marketplace } = chargeCeilings(frozen, window);
  const yearly = window.preTaxCents / BigInt(window.years);
  const ceilings: Partial<FillRule>[] = [
    ...[0, 1, 2, 3].map((bracket) => ({ bracket })),
    ...(surcharges ? [0, 1, 2].map((irmaaTier) => ({ irmaaTier })) : []),
  ];
  const lower: Partial<FillRule>[] = [
    ...(surcharges ? [{ bracket: 2, irmaaTier: 0 }, { bracket: 3, irmaaTier: 0 }, { bracket: 3, irmaaTier: 1 }] : []),
    ...(marketplace ? [{ bracket: 1, underAcaLimit: true }, { bracket: 2, underAcaLimit: true }] : []),
    // The two lines that cost the most to cross, together: before Medicare the one binds, after it the other.
    ...(surcharges && marketplace ? [{ irmaaTier: 0, underAcaLimit: true }] : []),
  ];
  return {
    none,
    current,
    rest: [
      ...ceilings.map(fill),
      ...[4n, 2n, 1n].flatMap((part) => level(roundAmount(yearly / part))),
      ...lower.map(fill),
      // Half of each: a rule whose whole amount fails too many futures may be right in part.
      ...[...ceilings, ...lower].map((c) => fill({ ...c, shareBp: 5000 })),
    ],
  };
}

/** §5.2, the screen. */
export function rothCandidates(frozen: StudyInput, window: HouseholdWindow): CandidateList {
  const { none, current, rest } = conversionLabels(frozen, window);
  return withPlans(none, current, rest);
}

export function isConversion(label: CandidateLabel): label is ConversionLabel {
  return label.type === "conversions" || label.type === "schedule" || label.type === "no_conversions";
}

/** The conversion rules one step from a good one. */
export interface ConversionSteps {
  /** Another share or amount, another last year, one ceiling moved, added or left out. */
  readonly near: (label: ConversionLabel) => ConversionLabel[];
  /** The last, small steps: a tenth of the ceiling's room or of the amount, one year. */
  readonly fine: (label: ConversionLabel) => ConversionLabel[];
}

/** The steps reach one bracket above the first lists: the top of the 32% bracket under current law. */
const HIGHEST_BRACKET = 4;
const HIGHEST_TIER = 2;

export function conversionSteps(frozen: StudyInput, window: HouseholdWindow): ConversionSteps {
  const { surcharges, marketplace } = chargeCeilings(frozen, window);
  const steps = (label: ConversionLabel, years: number, share: number, amounts: readonly [bigint, bigint, bigint]): { rule: FillRule | LevelRule; out: ConversionLabel[] } | undefined => {
    if (window.years === 0 || label.type !== "conversions" || label.rule.kind === "schedule") return undefined;
    const { rule } = label;
    const { lastAge = window.lastAge, ...rest } = rule.window;
    const fromYear = rule.window.fromYear ?? window.fromYear;
    const reaches = (age: number) => age >= 50 && age <= 90 && window.birthYears.some((year) => year + age >= fromYear);
    // The default window is said by leaving the age out, so that it has one key.
    const windows = [lastAge - years, lastAge + years]
      .filter(reaches)
      .map((age): ConversionLabel => ({ type: "conversions", rule: { ...rule, window: age === window.lastAge ? rest : { ...rest, lastAge: age } } }));
    const [less, more, of] = amounts;
    const sizes =
      rule.kind === "fill"
        ? [rule.shareBp - share, rule.shareBp + share].filter((shareBp) => shareBp >= 1000 && shareBp <= 10_000).map((shareBp) => fill({ ...rule, shareBp }))
        : [less, more].flatMap((part) => level(roundAmount((BigInt(rule.annualCents) * part) / of), rule.window));
    return { rule, out: [...sizes, ...windows] };
  };
  return {
    near: (label) => {
      const step = steps(label, 3, 2500, [3n, 5n, 4n]);
      if (step === undefined) return [];
      const { rule, out } = step;
      if (rule.kind === "level") return out;
      const { bracket, irmaaTier, ...others } = rule;
      const to = (value: number | undefined, highest: number) =>
        Array.from({ length: highest + 1 }, (_, i) => i).filter((i) => value === undefined || Math.abs(i - value) === 1);
      return [
        ...out,
        ...to(bracket, HIGHEST_BRACKET).map((b) => fill({ ...rule, bracket: b })),
        ...(surcharges ? to(irmaaTier, HIGHEST_TIER).map((t) => fill({ ...rule, irmaaTier: t })) : []),
        ...(bracket !== undefined && irmaaTier !== undefined ? [fill({ ...others, irmaaTier }), fill({ ...others, bracket })] : []),
        ...(marketplace ? [fill({ ...rule, underAcaLimit: !rule.underAcaLimit })] : []),
      ];
    },
    fine: (label) => steps(label, 1, 1000, [9n, 11n, 10n])?.out ?? [],
  };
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
