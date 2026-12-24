import {
  defaultProfileDoc,
  jsonEqual,
  overrideChanges,
  diffPatch,
  planStart,
  RetirementProfileDoc,
  type AllocationSource,
  type BaselineAccount,
  type BaselineContribution,
  type BaselineChange,
  type ClassWeights,
  type EffectiveInputsView,
  type IncomeStream,
  type OwnerId,
  type Person,
  type PersonId,
  type PlanBucket,
  type PlanIssue,
  type PlanProvenance,
  type ProfileResponse,
  type RetirementBaseline,
  type RetirementMeta,
  type SocialSecurityInput,
  type SocialSecurityPreviewRequest,
} from "@meridian/shared";
import { ApiError } from "./api.js";
import { setAt, valueAt } from "./retirementForms.js";
import { INCOME_KIND_LABELS, parseDollarsInput, parseSignedPercent, parseWholeNumber, percentInputValue } from "./retirementFormat.js";
import { PROFILE_STEPS, type ProfileStepId } from "./retirementStates.js";

/**
 * The profile form's state (strategies-outputs-web §5.2, inputs-and-data §5), shared by the
 * profile wizard and the scenario editor. The document being edited is always complete and valid
 * against `RetirementProfileDoc`; what the person has typed but cannot be stored yet (a half-typed
 * amount, a mix that does not add up, a birth year not entered) is a draft beside it, at the
 * field's document path. A draft with an error blocks the save; the document keeps the field's
 * last valid value. Every function here is pure and returns a new state.
 */

export interface Draft {
  /** What the control shows: text, or the form of a mix or a glide path. */
  value: unknown;
  /** Why it cannot be stored; null when the document already holds it. */
  error: string | null;
}

export interface ProfileFormState {
  doc: RetirementProfileDoc;
  drafts: Readonly<Record<string, Draft>>;
  /** The document as loaded, for "unsaved changes" and Discard. */
  loaded: RetirementProfileDoc;
  /** No profile is stored yet. */
  creating: boolean;
}

export type Parsed = { ok: true; value: unknown } | { ok: false; message: string };

const under = (key: string, path: string) => key === path || key.startsWith(`${path}.`);

function withoutDrafts(drafts: ProfileFormState["drafts"], path: string): Record<string, Draft> {
  return Object.fromEntries(Object.entries(drafts).filter(([key]) => !under(key, path)));
}

const REQUIRED = (message: string): Draft => ({ value: "", error: message });

/** Stands in for a person's facts until they are typed; every one of them has a draft that blocks the save. */
function blankPerson(id: PersonId): Person {
  return { name: id === "p1" ? "Person 1" : "Person 2", birthYear: 1970, birthMonth: 1, retirementAge: 65, longevity: { mode: "fixed", age: 95 } };
}

function blankPersonDrafts(id: PersonId): Record<string, Draft> {
  return {
    [`people.${id}.name`]: REQUIRED("Enter a name"),
    [`people.${id}.birthMonth`]: REQUIRED("Choose the birth month"),
    [`people.${id}.birthYear`]: REQUIRED("Enter the birth year"),
    [`people.${id}.retirementAge`]: REQUIRED("Enter the age to retire at"),
  };
}

/** The form of a stored document (the profile, or a scenario's effective document). */
export function formOf(doc: RetirementProfileDoc): ProfileFormState {
  return { doc, drafts: {}, loaded: doc, creating: false };
}

/** The wizard's first state (inputs §5 "No profile"): the shared `defaultProfileDoc`, with the first person's facts still to be typed. */
export function newProfileForm(baseline: Pick<RetirementBaseline, "accounts">): ProfileFormState {
  const doc = defaultProfileDoc({ p1: blankPerson("p1") }, baseline);
  return { doc, drafts: blankPersonDrafts("p1"), loaded: doc, creating: true };
}

export function formOfProfile(p: Pick<ProfileResponse, "doc" | "baseline">): ProfileFormState {
  return p.doc === null ? newProfileForm(p.baseline) : formOf(p.doc);
}

const defaultPhases = (p1: Person) => defaultProfileDoc({ p1 }, { accounts: [] }).spending.phases;

/**
 * The document after an edit. While the profile is being created, the default spending phases
 * start at the first person's retirement age (inputs §4.2), so they follow it until they are edited.
 */
function edited(state: ProfileFormState, doc: RetirementProfileDoc): RetirementProfileDoc {
  if (!state.creating || doc.people.p1.retirementAge === state.doc.people.p1.retirementAge) return doc;
  if (!jsonEqual(doc.spending.phases, defaultPhases(state.doc.people.p1))) return doc;
  return setAt(doc, "spending.phases", defaultPhases(doc.people.p1));
}

/** Sets a value (undefined removes it) and forgets what was typed at or under the path. */
export function setValue(state: ProfileFormState, path: string, value: unknown): ProfileFormState {
  return { ...state, doc: edited(state, setAt(state.doc, path, value)), drafts: withoutDrafts(state.drafts, path) };
}

/** What a control holds: stored when it parses, kept as a draft with its error when it does not. */
export function typeValue(state: ProfileFormState, path: string, value: unknown, parsed: Parsed): ProfileFormState {
  const drafts = { ...withoutDrafts(state.drafts, path), [path]: { value, error: parsed.ok ? null : parsed.message } };
  return { ...state, doc: parsed.ok ? edited(state, setAt(state.doc, path, parsed.value)) : state.doc, drafts };
}

/** Leaving a control: a stored value is shown in its own format again; an unfinished one stays as typed. */
export function settle(state: ProfileFormState, path: string): ProfileFormState {
  return state.drafts[path]?.error === null ? { ...state, drafts: withoutDrafts(state.drafts, path) } : state;
}

/** Marks a field that must be typed before the document can be saved. */
export function requireValue(state: ProfileFormState, path: string, message: string): ProfileFormState {
  return { ...state, drafts: { ...state.drafts, [path]: REQUIRED(message) } };
}

/** The shared schema's messages that need the form's words. */
const SCHEMA_TEXT: Record<string, string> = { "toYear before fromYear": "The last year is before the first" };

/**
 * The fields that block the save, in the form's step order: what was typed but cannot be stored,
 * then what the shared schema refuses in the document as a whole (a conversion that ends before it
 * starts), each on its field.
 */
export function draftErrors(state: Pick<ProfileFormState, "doc" | "drafts">): Array<{ path: string; message: string }> {
  const rank = (path: string) => PROFILE_STEPS.findIndex((s) => s.prefixes.includes(path.split(".")[0] ?? ""));
  const out = Object.entries(state.drafts).flatMap(([path, d]) => (d.error === null ? [] : [{ path, message: d.error }]));
  const parsed = RetirementProfileDoc.safeParse(state.doc);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join(".");
      if (!out.some((e) => e.path === path)) out.push({ path, message: SCHEMA_TEXT[issue.message] ?? issue.message });
    }
  }
  return out.sort((a, b) => rank(a.path) - rank(b.path));
}

export function isDirty(state: ProfileFormState): boolean {
  return state.creating || draftErrors(state).length > 0 || !jsonEqual(state.doc, state.loaded);
}

/** Whether leaving the page would lose something typed. */
export function hasEdits(state: ProfileFormState): boolean {
  return !jsonEqual(state.doc, state.loaded) || Object.values(state.drafts).some((d) => d.value !== "" || !state.creating);
}

export interface LoadedForm {
  state: ProfileFormState;
  /** What a save sends as `expectedRevision`. */
  revision: number;
}

/**
 * The form after the profile was loaded again. The same document (a refresh of the balances) keeps
 * the edits; another document replaces an unedited form, and an edited one keeps its old revision,
 * so its save is refused as a conflict instead of overwriting the other window's change.
 */
export function adoptProfile(form: LoadedForm, profile: Pick<ProfileResponse, "doc" | "baseline" | "revision">): LoadedForm {
  if (profile.revision === form.revision) return form;
  if (profile.doc !== null && !form.state.creating && jsonEqual(profile.doc, form.state.loaded)) return { ...form, revision: profile.revision };
  return hasEdits(form.state) ? form : { state: formOfProfile(profile), revision: profile.revision };
}

/** True while a new plan's people are still blank: the plan's issues would be about made-up ages. */
export function peopleIncomplete(state: ProfileFormState): boolean {
  return state.creating && Object.entries(state.drafts).some(([path, d]) => path.startsWith("people.") && d.error !== null && d.value === "");
}

/** The document field a `400 validation` names ("doc/people/p1/name: …", or the service's "not valid at people.p1.name: …"), so its message shows beside it (§5.2). */
export function serverFieldError(error: unknown): { path: string; message: string } | null {
  if (!(error instanceof ApiError) || error.code !== "validation") return null;
  const m = /^doc\/([A-Za-z0-9_/-]+): (.+)$/.exec(error.message) ?? /not valid at ([A-Za-z0-9_.-]+): (.+)$/.exec(error.message);
  return m ? { path: m[1]!.replaceAll("/", "."), message: m[2]! } : null;
}

// ---- People ----

export function addSecondPerson(state: ProfileFormState): ProfileFormState {
  const next = setValue(setValue(state, "people.p2", blankPerson("p2")), "socialSecurity.p2", { mode: "none" } satisfies SocialSecurityInput);
  return { ...next, drafts: { ...next.drafts, ...blankPersonDrafts("p2") } };
}

/**
 * A one-person household again: the second person's facts, benefit, income and conversions go, and
 * whatever named them or the couple falls back to its default or to the first person.
 */
export function removeSecondPerson(state: ProfileFormState): ProfileFormState {
  const doc = state.doc;
  const keep = <T extends object>(items: Record<string, T>) => Object.fromEntries(Object.entries(items).filter(([, v]) => !("personId" in v) || v.personId !== "p2"));
  const toP1 = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(toP1);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, (k === "personId" || k === "reference" || k === "phaseAnchor") && v === "p2" ? "p1" : toP1(v)]));
  };
  const accounts = Object.fromEntries(
    Object.entries(doc.accounts).map(([id, setting]) => {
      const { owner, ...rest } = setting;
      return [id, owner === "p1" ? setting : rest];
    }),
  );
  const { p2: _p2, ...socialSecurity } = doc.socialSecurity;
  const next = toP1({
    ...doc,
    people: { p1: doc.people.p1 },
    accounts,
    incomes: keep(doc.incomes),
    socialSecurity,
    rothConversions: keep(doc.rothConversions),
    spending: {
      ...doc.spending,
      healthcare: { ...doc.spending.healthcare, marketplace: doc.spending.healthcare.marketplace.p1 === undefined ? {} : { p1: doc.spending.healthcare.marketplace.p1 } },
      longTermCare: { ...doc.spending.longTermCare, people: doc.spending.longTermCare.people === "p2" ? "each" : doc.spending.longTermCare.people },
    },
  }) as RetirementProfileDoc;
  const gone = Object.keys(state.drafts).filter((path) => {
    const owner = path.split(".").slice(0, 2).join(".");
    return owner === "people.p2" || owner === "socialSecurity.p2" || under(path, marketplacePath("p2")) || (/^(incomes|rothConversions)\./.test(owner) && valueAt(next, owner) === undefined);
  });
  return { ...state, doc: next, drafts: Object.fromEntries(Object.entries(state.drafts).filter(([path]) => !gone.includes(path))) };
}

// ---- Healthcare before and on Medicare (charges.md §9.1) ----

export const marketplacePath = (id: PersonId) => `spending.healthcare.marketplace.${id}`;

/** The month a person reaches an age, as "YYYY-MM". */
const monthAtAge = (p: Person, age: number) => `${p.birthYear + age}-${String(p.birthMonth).padStart(2, "0")}`;

/** Retired with months left before Medicare, in the plan's years: when a marketplace plan can be needed. */
export function needsMarketplace(p: Person, startYear: number, medicareAge: number): boolean {
  const medicare = monthAtAge(p, medicareAge);
  const retired = p.retirementMonth ?? monthAtAge(p, p.retirementAge);
  return retired < medicare && medicare > `${startYear}-01`;
}

/** A quote for a person's own age today; the benchmark premium must be typed. */
export function addMarketplaceQuote(state: ProfileFormState, id: PersonId, startYear: number): ProfileFormState {
  const person = state.doc.people[id];
  const age = Math.min(64, Math.max(21, startYear - (person?.birthYear ?? startYear)));
  const at = marketplacePath(id);
  return requireValue(setValue(state, at, { benchmarkMonthlyCents: "0", quotedAtAge: age }), `${at}.benchmarkMonthlyCents`, "Enter the monthly premium");
}

/**
 * The tax years whose income the form asks for: the two before the plan's first two years when
 * somebody is on Medicare by then (IRMAA reads the return of two years before), and any year stored.
 */
export function priorMagiYears(doc: Pick<RetirementProfileDoc, "people" | "priorMagi">, startYear: number, medicareAge: number): number[] {
  const people = [doc.people.p1, ...(doc.people.p2 === undefined ? [] : [doc.people.p2])];
  const needed = [startYear, startYear + 1].filter((year) => people.some((p) => p.birthYear + medicareAge <= year)).map((year) => year - 2);
  return [...new Set([...Object.keys(doc.priorMagi).map(Number), ...needed])].sort((a, b) => a - b);
}

/** A return's income as typed: with its filing status (the household's, until chosen); blank removes the year. */
export function parsePriorMagi(doc: Pick<RetirementProfileDoc, "people" | "priorMagi">, year: number): (raw: string) => Parsed {
  return (raw) => {
    if (raw.trim() === "") return { ok: true, value: undefined };
    const cents = parseDollarsInput(raw);
    if (cents === null) return { ok: false, message: "Enter an amount in dollars, at most two decimals" };
    const filingStatus = doc.priorMagi[String(year)]?.filingStatus ?? (doc.people.p2 === undefined ? "single" : "married_joint");
    return { ok: true, value: { filingStatus, magiCents: cents.toString() } };
  };
}

/** The people as options, by name. */
export function peopleOptions(doc: Pick<RetirementProfileDoc, "people">): Array<{ value: PersonId; label: string }> {
  const out: Array<{ value: PersonId; label: string }> = [{ value: "p1", label: doc.people.p1.name }];
  if (doc.people.p2 !== undefined) out.push({ value: "p2", label: doc.people.p2.name });
  return out;
}

export function ownerLabel(doc: Pick<RetirementProfileDoc, "people">, owner: OwnerId | undefined): string {
  if (owner === undefined) return "Not chosen";
  return owner === "joint" ? "Joint" : (doc.people[owner]?.name ?? (owner === "p1" ? "Person 1" : "Person 2"));
}

// ---- Items of a map (incomes, goals, conversions) ----

/** The first free id with a prefix: "pension1", "pension2". */
export function nextItemId(prefix: string, items: Readonly<Record<string, unknown>>): string {
  for (let i = 1; ; i++) if (!Object.hasOwn(items, `${prefix}${i}`)) return `${prefix}${i}`;
}

export { INCOME_KIND_LABELS };

/** Adds an income stream of a kind; its amount (and its name, when it has one) must be typed. */
export function addIncome(state: ProfileFormState, kind: IncomeStream["kind"], personId: PersonId = "p1"): { state: ProfileFormState; id: string } {
  const id = kind === "salary" && !Object.hasOwn(state.doc.incomes, `salary_${personId}`) ? `salary_${personId}` : nextItemId(kind, state.doc.incomes);
  const at = `incomes.${id}`;
  const retirement = { at: "retirement", personId } as const;
  const name = INCOME_KIND_LABELS[kind];
  let stream: IncomeStream;
  let amount: string;
  switch (kind) {
    case "salary":
      stream = { kind, personId, annualGrossCents: "0", realRaiseBp: 0 };
      amount = "annualGrossCents";
      break;
    case "part_time":
      stream = { kind, personId, annualCents: "0", start: retirement, end: { at: "age", personId, age: 70 }, realGrowthBp: 0 };
      amount = "annualCents";
      break;
    case "pension":
      stream = { kind, personId, name, monthlyCents: "0", dollars: "nominal", start: retirement, cola: { mode: "none" }, survivorBp: 0 };
      amount = "monthlyCents";
      break;
    case "annuity":
      stream = { kind, personId, name, monthlyCents: "0", dollars: "nominal", start: retirement, cola: { mode: "none" }, survivorBp: 0, taxableBp: 10000 };
      amount = "monthlyCents";
      break;
    case "rental":
      stream = { kind, name, annualNetCents: "0", start: { at: "start" }, realGrowthBp: 0 };
      amount = "annualNetCents";
      break;
    case "other":
      stream = { kind, name, annualCents: "0", dollars: "today", start: { at: "start" }, realGrowthBp: 0, taxableBp: 10000 };
      amount = "annualCents";
      break;
  }
  return { state: requireValue(setValue(state, at, stream), `${at}.${amount}`, "Enter the amount"), id };
}

/** Gives a stream to the other person; a start or an end that followed the first owner's age or retirement follows the new one. */
export function setIncomePerson(state: ProfileFormState, at: string, id: PersonId): ProfileFormState {
  const before = valueAt(state.doc, `${at}.personId`);
  return (["start", "end"] as const).reduce(
    (s, key) => (valueAt(s.doc, `${at}.${key}.personId`) === before ? setValue(s, `${at}.${key}.personId`, id) : s),
    setValue(state, `${at}.personId`, id),
  );
}

export function addGoal(state: ProfileFormState, year: number): { state: ProfileFormState; id: string } {
  const id = nextItemId("goal", state.doc.spending.goals);
  const at = `spending.goals.${id}`;
  let next = setValue(state, at, { name: "Goal", year, amountCents: "0", dollars: "today" });
  next = requireValue(next, `${at}.name`, "Enter a name");
  return { state: requireValue(next, `${at}.amountCents`, "Enter the amount"), id };
}

export function addConversion(state: ProfileFormState, startYear: number): { state: ProfileFormState; id: string } {
  const id = nextItemId("conversion", state.doc.rothConversions);
  const at = `rothConversions.${id}`;
  const next = setValue(state, at, { personId: "p1", fromYear: startYear, toYear: startYear, annualCents: "0", dollars: "today" });
  return { state: requireValue(next, `${at}.annualCents`, "Enter the amount"), id };
}

export const MAX_PHASES = 4;

/** One more spending phase, five years after the last at its share. */
export function addPhase(state: ProfileFormState): ProfileFormState {
  const phases = state.doc.spending.phases;
  if (phases.length >= MAX_PHASES) return state;
  const last = phases[phases.length - 1];
  const next = last === undefined ? { label: "", fromAge: 75, multiplierBp: 10000 } : { label: "", fromAge: Math.min(110, last.fromAge + 5), multiplierBp: last.multiplierBp };
  return setValue(state, "spending.phases", [...phases, next]);
}

/** Without phase `i`; what was typed into the others is kept under their new positions. */
export function removePhase(state: ProfileFormState, i: number): ProfileFormState {
  const at = "spending.phases";
  const moved: Record<string, Draft> = {};
  for (const [path, draft] of Object.entries(state.drafts)) {
    if (!path.startsWith(`${at}.`)) continue;
    const [index, ...rest] = path.slice(at.length + 1).split(".");
    const k = Number(index);
    if (k !== i) moved[[at, k > i ? k - 1 : k, ...rest].join(".")] = draft;
  }
  const next = setValue(state, at, state.doc.spending.phases.filter((_, k) => k !== i));
  return { ...next, drafts: { ...next.drafts, ...moved } };
}

// ---- Contributions ----

type Contribution = NonNullable<RetirementProfileDoc["contributions"][string]>;

/** An account's contribution setting; none stored means both parts from live data. */
export function contributionOf(doc: Pick<RetirementProfileDoc, "contributions">, accountId: string): Contribution {
  return doc.contributions[accountId] ?? { employee: { mode: "live" }, employer: { mode: "live" } };
}

/** One part changed; the setting is dropped again when both parts are live (a bank account's when both are none). */
export function setContribution(state: ProfileFormState, accountId: string, part: "employee" | "employer", value: Contribution["employee"] | Contribution["employer"], bucket: PlanBucket): ProfileFormState {
  const at = `contributions.${accountId}`;
  const none = { employee: { mode: "none" }, employer: { mode: "none" } } as const;
  const current = bucket === "cash" ? (state.doc.contributions[accountId] ?? none) : contributionOf(state.doc, accountId);
  const next = { ...current, [part]: value } as Contribution;
  const absent = bucket === "cash" ? "none" : "live";
  if (next.employee.mode === absent && next.employer.mode === absent) return setValue(state, at, undefined);
  const drafts = withoutDrafts(state.drafts, `${at}.${part}`);
  return { ...setValue({ ...state, drafts: {} }, at, next), drafts };
}

/** What live data gives for an account's two parts (inputs §3.4 R9), before any typed setting. */
export function liveContribution(c: BaselineContribution | undefined): { employeeCents: string; employerCents: string } | null {
  if (c === undefined || c.source === "none") return null;
  if (c.source === "recurring") return { employeeCents: c.plannedCents, employerCents: "0" };
  return { employeeCents: c.annualEmployeeCents ?? "0", employerCents: c.employerDetected ? (c.annualEmployerCents ?? "0") : "0" };
}

/** Where a contribution's live figure comes from: "measured over 12 months of deposits", "from a planned recurring transfer". */
export function contributionEvidence(c: BaselineContribution | undefined): string {
  if (c === undefined || c.source === "none") return "No contributions were found in the live data";
  if (c.source === "recurring") return "From a planned recurring transfer, not measured deposits";
  return `Measured over ${c.monthsWithData} ${c.monthsWithData === 1 ? "month" : "months"} of deposits${c.employerDetected ? "; the employer's part is labelled in the deposits" : ""}`;
}

// ---- Provenance (inputs §3.4 R13), for the form's hints ----

const ALLOCATION_PROVENANCE: Record<AllocationSource, PlanProvenance> = {
  override: "profile",
  profile_default: "profile",
  holdings: "live",
  cash: "live",
  household_target: "default",
  household_actual: "default",
  assumed: "default",
  pretax_mix: "default",
};

/** A typed value is "typed", or "this scenario" when the scenario changed it. */
export function typedProvenance(changedInScenario: boolean): PlanProvenance {
  return changedInScenario ? "scenario" : "profile";
}

export function allocationProvenance(source: AllocationSource, changedInScenario: boolean): PlanProvenance {
  const p = ALLOCATION_PROVENANCE[source];
  return p === "profile" ? typedProvenance(changedInScenario) : p;
}

export function basisProvenance(account: Pick<BaselineAccount, "basis">, typed: boolean, changedInScenario: boolean): PlanProvenance {
  if (typed) return typedProvenance(changedInScenario);
  return account.basis === undefined ? "default" : "live";
}

// ---- Issues ----

/**
 * The issues the form shows. Unedited: the server's list, which is complete. Edited: the browser's
 * resolution of the draft, plus the server's issues about the run settings, which this form does
 * not edit (the contribution limits and the engine's own checks come back with the next save).
 */
export function formIssues(args: { state: ProfileFormState; server: readonly PlanIssue[]; inline: readonly PlanIssue[] }): PlanIssue[] {
  if (peopleIncomplete(args.state)) return [];
  if (!isDirty(args.state)) return [...args.server];
  const isSettings = (i: PlanIssue) => i.path.split(".")[0] === "settings";
  // `override_invalid` is the resolver's word for a document the schema refuses; `draftErrors` says it on the field.
  return [...args.inline.filter((i) => !isSettings(i) && i.code !== "override_invalid"), ...args.server.filter(isSettings)];
}

/** Errors and warnings on each step, for the step tabs: the fields that block the save count as errors. */
export function stepCounts(issues: readonly PlanIssue[], blocked: ReadonlyArray<{ path: string }>): Record<ProfileStepId, { errors: number; warnings: number }> {
  const out = Object.fromEntries(PROFILE_STEPS.map((s) => [s.id, { errors: 0, warnings: 0 }])) as Record<ProfileStepId, { errors: number; warnings: number }>;
  const stepAt = (path: string) => PROFILE_STEPS.find((s) => s.prefixes.includes(path.split(".")[0] ?? ""))?.id;
  for (const { path } of blocked) {
    const step = stepAt(path);
    if (step !== undefined) out[step].errors++;
  }
  for (const issue of issues) {
    const step = stepAt(issue.path);
    if (step !== undefined) out[step][issue.severity === "error" ? "errors" : "warnings"]++;
  }
  return out;
}

/** A path and its parents, nearest first: where to go when the field itself is not on the page. */
export function pathAndParents(path: string): string[] {
  const parts = path === "" ? [] : path.split(".");
  return parts.map((_, i) => parts.slice(0, parts.length - i).join("."));
}

/** The paths a scenario's document changes from the profile's. */
export function changedPaths(profileDoc: RetirementProfileDoc, doc: RetirementProfileDoc): string[] {
  return overrideChanges(profileDoc, diffPatch(profileDoc, doc)).map((c) => c.path);
}

/** Whether a field, something inside it, or a whole value holding it was changed. */
export function isPathChanged(changed: readonly string[], path: string): boolean {
  return changed.some((c) => under(c, path) || under(path, c));
}

// ---- Dates and Social Security ----

/** The first year of the plan the form resolves. */
export function startYearOf(baseline: Pick<RetirementBaseline, "asOf">): number {
  return planStart(baseline.asOf).startYear;
}

/** The last calendar year anyone in the household can be alive in. */
export function lastPlanYear(doc: Pick<RetirementProfileDoc, "people">): number {
  const last = (p: Person) => p.birthYear + (p.longevity.mode === "fixed" ? p.longevity.age : p.longevity.maxAge);
  return Math.max(last(doc.people.p1), doc.people.p2 === undefined ? 0 : last(doc.people.p2));
}

/** The full retirement age for a birth year, from `GET /meta`; 67 when the table has no row. */
export function fullRetirementAge(meta: Pick<RetirementMeta, "fullRetirementAge">, birthYear: number): { years: number; months: number } {
  const row = meta.fullRetirementAge.find((r) => birthYear >= r.fromBirthYear && (r.toBirthYear === null || birthYear <= r.toBirthYear));
  return row === undefined ? { years: 67, months: 0 } : { years: row.years, months: row.months };
}

/** Another way of entering a person's benefit; a new estimate claims at the full retirement age (inputs §5 step 4). */
export function setSsMode(state: ProfileFormState, id: PersonId, mode: SocialSecurityInput["mode"], meta: Pick<RetirementMeta, "fullRetirementAge">, today: string): ProfileFormState {
  const at = `socialSecurity.${id}`;
  const person = state.doc.people[id];
  const asOfYear = Number(today.slice(0, 4));
  if (mode === "none" || person === undefined) return setValue(state, at, { mode: "none" });
  if (mode === "estimate") {
    const next = setValue(state, at, { mode, monthlyAtFraCents: "0", asOfYear, claimAge: fullRetirementAge(meta, person.birthYear) });
    return requireValue(next, `${at}.monthlyAtFraCents`, "Enter the monthly benefit at full retirement age (0 without an own record)");
  }
  const next = setValue(state, at, { mode, monthlyCents: "0", asOfYear, startedMonth: today.slice(0, 7) });
  return requireValue(next, `${at}.monthlyCents`, "Enter the monthly benefit");
}

/** The preview's request (route 24) for the people whose benefit is an estimate, or null when there is none. */
export function ssPreviewRequest(doc: Pick<RetirementProfileDoc, "people" | "socialSecurity">, startYear: number): { ids: PersonId[]; body: SocialSecurityPreviewRequest } | null {
  const ids: PersonId[] = [];
  const people: SocialSecurityPreviewRequest["people"] = [];
  for (const id of ["p1", "p2"] as const) {
    const person = doc.people[id];
    const ss = doc.socialSecurity[id];
    if (person === undefined || ss === undefined || ss.mode !== "estimate") continue;
    ids.push(id);
    people.push({ birthYear: person.birthYear, birthMonth: person.birthMonth, monthlyAtFraCents: ss.monthlyAtFraCents, asOfYear: ss.asOfYear, claimAgeMonths: ss.claimAge.years * 12 + ss.claimAge.months });
  }
  return people.length === 0 ? null : { ids, body: { people, startYear } };
}

// ---- Parsers for the form's fields ----

const no = (message: string): Parsed => ({ ok: false, message });

export function parseText(max: number, message: string): (raw: string) => Parsed {
  return (raw) => {
    const s = raw.trim();
    if (s === "") return no(message);
    return s.length > max ? no(`At most ${max} characters`) : { ok: true, value: s };
  };
}

export function parseWhole(min: number, max: number, what = "a whole number"): (raw: string) => Parsed {
  return (raw) => {
    const n = parseWholeNumber(raw, min, max);
    return n === null ? no(`Enter ${what} from ${min} to ${max}`) : { ok: true, value: n };
  };
}

/** Dollars to cents text; blank is `blank` ("0", or undefined for an optional amount), refused when `blank` is not given. */
export function parseMoney(options: { blank?: "0" | "absent" } = {}): (raw: string) => Parsed {
  return (raw) => {
    if (raw.trim() === "" && options.blank !== undefined) return { ok: true, value: options.blank === "0" ? "0" : undefined };
    const cents = parseDollarsInput(raw);
    return cents === null ? no("Enter an amount in dollars, at most two decimals") : { ok: true, value: cents.toString() };
  };
}

export function parsePercent(minBp: number, maxBp: number): (raw: string) => Parsed {
  return (raw) => {
    const bp = parseSignedPercent(raw, minBp, maxBp);
    return bp === null ? no(`Enter a percentage from ${percentInputValue(minBp)}% to ${percentInputValue(maxBp)}%, at most two decimals`) : { ok: true, value: bp };
  };
}

export function parseOptionalMonth(raw: string): Parsed {
  if (raw.trim() === "") return { ok: true, value: undefined };
  return parseMonth(raw);
}

export function parseMonth(raw: string): Parsed {
  return /^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(raw.trim()) ? { ok: true, value: raw.trim() } : no("Enter a month, for example 2035-06");
}

/** A fund's yearly cost in percent ("0.03") to parts per million; blank is unknown (absent). */
export function parseExpenseRatio(raw: string): Parsed {
  const s = raw.replace(/[%\s]/g, "");
  if (s === "") return { ok: true, value: undefined };
  const m = /^(\d{0,2})(?:\.(\d{0,4}))?$/.exec(s);
  const ppm = m && (m[1] !== "" || (m[2] ?? "") !== "") ? Number(m[1] || "0") * 10_000 + Number((m[2] ?? "").padEnd(4, "0")) : NaN;
  return Number.isInteger(ppm) && ppm <= 100_000 ? { ok: true, value: ppm } : no("Enter a percentage from 0% to 10%, at most four decimals");
}

/** Parts per million as a percent, exactly: 300 → "0.03", 10000 → "1". */
export function expenseRatioInput(ppm: number): string {
  const frac = String(ppm % 10_000).padStart(4, "0").replace(/0+$/, "");
  return `${Math.trunc(ppm / 10_000)}${frac === "" ? "" : `.${frac}`}`;
}

/** The largest classes of a mix in words: "US stock 60%, Bonds 40%". */
export function mixText(weights: ClassWeights, label: (c: keyof ClassWeights) => string): string {
  return (Object.entries(weights) as Array<[keyof ClassWeights, number]>)
    .filter(([, bp]) => bp > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([c, bp]) => `${label(c)} ${percentInputValue(bp)}%`)
    .join(", ");
}

/** An account's own effective line. */
export function effectiveAccount(effective: EffectiveInputsView | null | undefined, accountId: string): EffectiveInputsView["accounts"][number] | undefined {
  return effective?.accounts.find((a) => a.accountId === accountId);
}

/** Whether a refresh would change anything the dialog can show. */
export function hasBaselineChanges(changes: readonly BaselineChange[]): boolean {
  return changes.some((c) => c.kind !== "as_of");
}
