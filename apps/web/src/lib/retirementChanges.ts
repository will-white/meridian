import type { AssetClass, PersonId } from "@meridian/shared";
import { money } from "./format.js";
import { ASSET_CLASSES, assetClassLabel } from "./investments.js";
import { INCOME_KIND_LABELS, monthText, percentInputValue } from "./retirementFormat.js";

/**
 * A scenario's change to any field of the profile document in words (strategies-outputs-web §5.3,
 * review RP-3): "Sam's pension, monthly amount: $1,100.00 instead of $1,000.00". `changeLabel` words
 * the common changes itself and comes here for the rest. `FIELDS` names every field the document
 * has; a test walks the schema and fails when a field is missing.
 */

/** Names to put in a label; without them a change of p1 has no prefix and a change of p2 says "Person 2". */
export interface ChangeNames {
  /** The household's people by id; a one-person household needs none. */
  people?: Partial<Record<PersonId, string>>;
  /** An account's name by id. */
  account?: (id: string) => string | undefined;
  /** An income's or a goal's name by id. */
  income?: (id: string) => string | undefined;
  goal?: (id: string) => string | undefined;
  /** A category's name by id. */
  category?: (id: string) => string | undefined;
}

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every field below its subject (the person, account, income, goal or conversion), `*` for the id. */
const FIELDS: Readonly<Record<string, string>> = {
  "people.*": "in the plan",
  "people.*.name": "name",
  "people.*.birthYear": "birth year",
  "people.*.birthMonth": "birth month",
  "people.*.retirementAge": "retirement age",
  "people.*.retirementMonth": "retirement month",
  "people.*.longevity": "life expectancy",
  "people.*.longevity.mode": "life expectancy",
  "people.*.longevity.age": "plan to age",
  "people.*.longevity.sex": "mortality table for",
  "people.*.longevity.adjustYears": "years healthier than the mortality table",
  "people.*.longevity.maxAge": "highest age",
  state: "state",
  priorMagi: "past tax returns",
  "priorMagi.*": "tax return",
  "priorMagi.*.filingStatus": "tax return filed as",
  "priorMagi.*.magiCents": "income on the tax return",
  otherHouseholdMembers: "other household members",
  "accounts.*": "settings",
  "accounts.*.include": "in the plan",
  "accounts.*.owner": "owner",
  "accounts.*.allocation": "mix",
  "accounts.*.glidePath": "glide path",
  "accounts.*.glidePath.reference": "glide path follows the age of",
  "accounts.*.glidePath.points": "glide path",
  "accounts.*.basisCents": "cost basis",
  "accounts.*.rothContributionBasisCents": "Roth contributions so far",
  "accounts.*.expenseRatioPpm": "yearly fund cost",
  "allocation.unclassified": "mix for unclassified accounts",
  "allocation.glidePath": "glide path",
  "allocation.glidePath.reference": "glide path follows the age of",
  "allocation.glidePath.points": "glide path",
  "incomes.*": "income",
  "incomes.*.kind": "kind",
  "incomes.*.personId": "person",
  "incomes.*.name": "name",
  "incomes.*.annualGrossCents": "gross pay a year",
  "incomes.*.annualCents": "amount a year",
  "incomes.*.annualNetCents": "net amount a year",
  "incomes.*.monthlyCents": "amount a month",
  "incomes.*.realRaiseBp": "yearly raise above inflation",
  "incomes.*.realGrowthBp": "yearly growth above inflation",
  "incomes.*.dollars": "amount in",
  "incomes.*.start": "starts",
  "incomes.*.start.at": "start set by",
  "incomes.*.start.year": "start year",
  "incomes.*.start.age": "start age",
  "incomes.*.start.personId": "start follows",
  "incomes.*.end": "ends",
  "incomes.*.end.at": "end set by",
  "incomes.*.end.year": "end year",
  "incomes.*.end.age": "end age",
  "incomes.*.end.personId": "end follows",
  "incomes.*.cola": "yearly increase",
  "incomes.*.cola.mode": "yearly increase",
  "incomes.*.cola.bp": "yearly increase of",
  "incomes.*.survivorBp": "share paid to the survivor",
  "incomes.*.taxableBp": "taxable share",
  "socialSecurity.*": "Social Security",
  "socialSecurity.*.mode": "Social Security",
  "socialSecurity.*.monthlyAtFraCents": "Social Security a month at full retirement age",
  "socialSecurity.*.monthlyCents": "Social Security received a month",
  "socialSecurity.*.asOfYear": "year of the Social Security amount",
  "socialSecurity.*.startedMonth": "Social Security since",
  "socialSecurity.*.claimAge": "Social Security claimed at",
  "socialSecurity.*.claimAge.years": "Social Security claiming age, years",
  "socialSecurity.*.claimAge.months": "Social Security claiming age, months",
  "socialSecurity.spousal": "spousal benefits",
  "socialSecurity.survivor": "survivor benefits",
  "socialSecurity.adjustment": "Social Security benefit change",
  "socialSecurity.adjustment.fromYear": "Social Security benefits change from",
  "socialSecurity.adjustment.factorBp": "share of Social Security benefits paid from then",
  "spending.base": "spending",
  "spending.base.mode": "spending",
  "spending.base.annualCents": "spending a year",
  "spending.essential": "essential spending",
  "spending.essential.mode": "essential spending",
  "spending.essential.annualCents": "essential spending a year",
  "spending.excludedCategoryIds": "categories left out of spending",
  "spending.excludedCategoryIds.*": "left out of spending",
  "spending.includeUncategorized": "uncategorized spending counted",
  "spending.survivorBp": "spending after a death",
  "spending.phaseAnchor": "spending phases follow the age of",
  "spending.phases": "spending phases",
  "spending.goals.*": "goal",
  "spending.goals.*.name": "name",
  "spending.goals.*.year": "year",
  "spending.goals.*.amountCents": "amount",
  "spending.goals.*.dollars": "amount in",
  "spending.goals.*.repeat": "repeats",
  "spending.goals.*.repeat.everyYears": "years between repeats",
  "spending.goals.*.repeat.times": "number of times",
  "spending.healthcare": "healthcare costs",
  "spending.healthcare.includedInBase": "healthcare already in base spending",
  "spending.healthcare.preMedicareAnnualCents": "healthcare a year before Medicare, each person",
  "spending.healthcare.medicareAnnualCents": "healthcare a year on Medicare, each person",
  "spending.healthcare.realGrowthBp": "healthcare growth above inflation",
  "spending.healthcare.marketplace": "marketplace plans",
  "spending.healthcare.marketplace.*": "marketplace plan",
  "spending.healthcare.marketplace.*.benchmarkMonthlyCents": "marketplace benchmark premium a month",
  "spending.healthcare.marketplace.*.enrolledMonthlyCents": "marketplace premium a month",
  "spending.healthcare.marketplace.*.quotedAtAge": "marketplace price quoted at age",
  "spending.healthcare.medicare": "Medicare",
  "spending.healthcare.medicare.enrollment": "Medicare starts",
  "spending.healthcare.medicare.partD": "Medicare drug plan (Part D)",
  "spending.longTermCare": "long-term care",
  "spending.longTermCare.reserveCents": "long-term care reserve",
  "spending.longTermCare.lastYears": "long-term care, last years of life",
  "spending.longTermCare.people": "long-term care for",
  "contributions.*": "contributions",
  "contributions.*.employee": "your contribution",
  "contributions.*.employee.mode": "your contribution",
  "contributions.*.employee.annualCents": "your contribution a year",
  "contributions.*.employee.bp": "your contribution, share of pay",
  "contributions.*.employer": "employer contribution",
  "contributions.*.employer.mode": "employer contribution",
  "contributions.*.employer.annualCents": "employer contribution a year",
  "contributions.*.employer.matchBp": "employer match on each dollar",
  "contributions.*.employer.capBpOfSalary": "employer match up to this share of pay",
  "rothConversions.*": "Roth conversion",
  "rothConversions.*.personId": "person",
  "rothConversions.*.fromYear": "first year",
  "rothConversions.*.toYear": "last year",
  "rothConversions.*.annualCents": "amount a year",
  "rothConversions.*.dollars": "amount in",
};

/** The document's words for its stored choices, by the field's own name. */
const CHOICES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "people.*.longevity.mode": { fixed: "a fixed age", mortality: "the mortality table" },
  "incomes.*.start.at": { start: "the plan start", year: "a year", age: "an age", retirement: "retirement" },
  "incomes.*.end.at": { start: "the plan start", year: "a year", age: "an age", retirement: "retirement" },
  "incomes.*.cola.mode": { none: "none", cpi: "inflation", fixed: "a fixed rate" },
  "incomes.*.kind": INCOME_KIND_LABELS,
  "socialSecurity.*.mode": { none: "none", estimate: "from an estimate", receiving: "already received" },
  "spending.base.mode": { live: "from live data", manual: "typed" },
  "spending.essential.mode": { live: "from live data", manual: "typed" },
  "spending.healthcare.medicare.enrollment": { at_65: "at 65", at_retirement: "at retirement, if later than 65" },
  "priorMagi.*.filingStatus": { single: "single", married_joint: "married filing jointly" },
  "contributions.*.employee.mode": { live: "from live data", none: "none", annual: "a yearly amount", pct_salary: "a share of pay" },
  "contributions.*.employer.mode": { live: "from live data", none: "none", annual: "a yearly amount", formula: "a match" },
};
const DOLLARS: Readonly<Record<string, string>> = { today: "today's dollars", nominal: "nominal dollars" };

/** Maps whose keys are ids, and how many parts of the path they take. */
function patternOf(parts: readonly string[]): string {
  const spendingAt = parts[1] === "goals" || parts[1] === "excludedCategoryIds" ? 2 : parts[1] === "healthcare" && parts[2] === "marketplace" ? 3 : 1;
  const at = parts[0] === "spending" ? spendingAt : 1;
  const byId = ["people", "accounts", "incomes", "contributions", "rothConversions", "priorMagi"].includes(parts[0]!) || at > 1 || (parts[0] === "socialSecurity" && (parts[1] === "p1" || parts[1] === "p2"));
  return parts.map((p, i) => (byId && i === at ? "*" : p)).join(".");
}

const personName = (id: string, names: ChangeNames | undefined) => names?.people?.[id as PersonId] ?? (id === "p2" ? "Person 2" : "Person 1");
const possessive = (name: string) => `${name}'s`;

/** Parts per million as a percentage, exactly: 270 → "0.027%". */
function ppmText(ppm: number): string {
  const frac = String(ppm % 10_000).padStart(4, "0").replace(/0+$/, "");
  return `${Math.trunc(ppm / 10_000)}${frac === "" ? "" : `.${frac}`}%`;
}

const isWeights = (v: Rec): v is Record<AssetClass, number> => ASSET_CLASSES.every((c) => typeof v[c] === "number");

/** "Sam at 62", "2031", "Alex's retirement", "the plan start" for a `When`. */
function whenText(v: Rec, names: ChangeNames | undefined): string {
  const who = personName(String(v["personId"]), names);
  if (v["at"] === "year") return `in ${String(v["year"])}`;
  if (v["at"] === "age") return `when ${who} is ${String(v["age"])}`;
  if (v["at"] === "retirement") return `at ${possessive(who)} retirement`;
  return "at the plan start";
}

/** A choice with its amounts, set or removed as one: "10% of pay", "$2,800.00 a month at full retirement age, claimed at 67". */
function choiceText(pattern: string, v: Rec): string | undefined {
  const mode = String(v["mode"]);
  const amount = (key: string) => money(String(v[key]));
  const share = (key: string) => `${percentInputValue(Number(v[key]))}%`;
  switch (mode) {
    case "annual":
    case "manual":
      return `${amount("annualCents")} a year`;
    case "pct_salary":
      return `${share("bp")} of pay`;
    case "formula":
      return `${share("matchBp")} of what you put in, up to ${share("capBpOfSalary")} of pay`;
    case "estimate":
      return `${amount("monthlyAtFraCents")} a month at full retirement age, claimed at ${claimAgeText(v["claimAge"])}`;
    case "receiving":
      return `${amount("monthlyCents")} a month since ${monthText(String(v["startedMonth"]))}`;
    case "mortality":
      return CHOICES["people.*.longevity.mode"]!["mortality"];
    default:
      if (pattern === "people.*.longevity") return `to age ${String(v["age"])}`;
      if (pattern === "incomes.*.cola") return mode === "fixed" ? `${share("bp")} a year` : CHOICES["incomes.*.cola.mode"]![mode];
      return CHOICES[`${pattern}.mode`]?.[mode];
  }
}

function claimAgeText(v: unknown): string {
  if (!isRecord(v)) return "an age not set";
  const months = v["months"];
  return `${String(v["years"])}${months === 0 || months === undefined ? "" : ` and ${String(months)} ${months === 1 ? "month" : "months"}`}`;
}

/** A value of the field at `pattern` in words. */
function valueWords(pattern: string, v: unknown, names: ChangeNames | undefined): string {
  const key = pattern.slice(pattern.lastIndexOf(".") + 1);
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "number") {
    if (key === "bp" || key === "capBpOfSalary" || key.endsWith("Bp")) return `${percentInputValue(v)}%`;
    if (key.endsWith("Ppm")) return ppmText(v);
    if (key === "birthMonth") return monthText(`2000-${String(v).padStart(2, "0")}`).slice(0, -5);
    return String(v);
  }
  if (typeof v === "string") {
    if (key.endsWith("Cents") && /^-?\d+$/.test(v)) return money(v);
    if (key.endsWith("Month")) return monthText(v);
    if (key === "dollars") return DOLLARS[v] ?? v;
    if (key === "people" && v === "each") return "each person";
    if (key === "owner" && v === "joint") return "joint";
    if (["personId", "reference", "phaseAnchor", "owner", "people"].includes(key)) return personName(v, names);
    return CHOICES[pattern]?.[v] ?? v;
  }
  if (Array.isArray(v)) return v.length === 1 ? "1 step" : `${v.length} steps`;
  if (!isRecord(v)) return "not set";
  if (isWeights(v)) {
    return ASSET_CLASSES.filter((c) => v[c] !== 0)
      .map((c) => `${assetClassLabel(c)} ${percentInputValue(v[c])}%`)
      .join(", ");
  }
  if (typeof v["at"] === "string") return whenText(v, names);
  if (typeof v["mode"] === "string") {
    const text = choiceText(pattern, v);
    if (text !== undefined) return text;
  }
  if (key === "claimAge") return claimAgeText(v);
  if (pattern === "socialSecurity.adjustment") return `${percentInputValue(Number(v["factorBp"]))}% paid from ${String(v["fromYear"])}`;
  if (pattern === "contributions.*") return `yours ${valueWords(`${pattern}.employee`, v["employee"], names)}, employer's ${valueWords(`${pattern}.employer`, v["employer"], names)}`;
  if (key === "repeat") return `every ${String(v["everyYears"])} years, ${String(v["times"])} times`;
  const words = Object.keys(v).flatMap((k) => {
    const label = FIELDS[`${pattern}.${k}`];
    return label === undefined || v[k] === undefined ? [] : [`${label} ${valueWords(`${pattern}.${k}`, v[k], names)}`];
  });
  return words.length === 0 ? "the defaults" : words.join(", ");
}

/** What the change belongs to: "Sam", "Acme 401(k)", "Teacher pension"; undefined for the household's own fields. */
function subjectOf(parts: readonly string[], names: ChangeNames | undefined): string | undefined {
  const id = parts[1] ?? "";
  switch (parts[0]) {
    case "people":
      return names?.people?.[id as PersonId] ?? (id === "p2" ? "Person 2" : undefined);
    case "socialSecurity":
      return id === "p1" || id === "p2" ? (names?.people?.[id] ?? (id === "p2" ? "Person 2" : undefined)) : undefined;
    case "accounts":
    case "contributions":
      return names?.account?.(id) ?? "An account no longer listed";
    case "incomes":
      return names?.income?.(id) ?? "An income";
    case "rothConversions":
      return "Roth conversion";
    case "priorMagi":
      return parts[1];
    case "spending":
      if (parts[2] === "marketplace") return parts[3] === undefined ? undefined : (names?.people?.[parts[3] as PersonId] ?? (parts[3] === "p2" ? "Person 2" : undefined));
      if (parts[1] === "goals") return names?.goal?.(parts[2] ?? "") ?? "A goal";
      if (parts[1] === "excludedCategoryIds") return parts[2] === undefined ? undefined : (names?.category?.(parts[2]) ?? "A category");
      return undefined;
    default:
      return undefined;
  }
}

const capital = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** The change in words, or undefined for a path the document does not have. */
export function fieldChangeText(path: string, before: unknown, after: unknown, names?: ChangeNames): string | undefined {
  const parts = path.split(".");
  const last = parts[parts.length - 1]!;
  // One class of a mix: "Mix for unclassified accounts, Bonds: 40% instead of 20%".
  const assetClass = ASSET_CLASSES.find((c) => c === last);
  const pattern = patternOf(assetClass === undefined ? parts : parts.slice(0, -1));
  const field = FIELDS[pattern];
  if (field === undefined) return undefined;
  const subject = subjectOf(parts, names);
  const say = (v: unknown) => (assetClass !== undefined && typeof v === "number" ? `${percentInputValue(v)}%` : valueWords(pattern, v, names));

  if (pattern === "spending.excludedCategoryIds.*") return after === undefined ? `${subject}: counted in spending again` : `${subject}: left out of spending`;
  if (pattern === "people.*") {
    const person = after ?? before;
    const name = isRecord(person) && typeof person["name"] === "string" ? person["name"] : personName(parts[1]!, names);
    if (after === undefined) return `Leaves ${name} out of the plan`;
    if (before === undefined) return `Adds ${name} to the plan`;
  }
  const label = capital([subject, field, ...(assetClass === undefined ? [] : [assetClassLabel(assetClass)])].filter((s) => s !== undefined).join(", "));
  // A list has no short form; its count alone would hide a change of the same length.
  if (Array.isArray(before) || Array.isArray(after)) return after === undefined ? `${label}: removed` : `${label}: ${before === undefined ? "added" : "changed"}`;
  if (after === undefined) return before === undefined ? `${label}: not set` : `${label}: not set, instead of ${say(before)}`;
  return `${label}: ${say(after)}${before === undefined ? "" : ` instead of ${say(before)}`}`;
}
