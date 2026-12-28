import { z } from "zod";
import { PersonId, SimRunStatus } from "../enums.js";
import { CentsString, IsoDateString } from "../wire.js";
import { RetirementBaseline } from "./baseline.js";
import { SimInput } from "./input.js";
import { bp, PlanIssue, StoredCents } from "./primitives.js";
import { RetirementProfileDoc } from "./profile.js";
import { ConversionRule, RunSettings } from "./settings.js";
import { WithdrawalOrderConfig } from "./strategy.js";

/**
 * Studies (Phase 5 optimizers.md §4 to §7): one question about one scenario, answered with many
 * small runs on the same simulated futures. `StudyInput` is `plan_study.input`, `StudyResult` is
 * `plan_study.result`; both are stored documents, strict, with no floats and no nulls. `StudyView`
 * is what the study routes answer.
 */

export const StudyKind = z.enum(["withdrawal_order", "roth_conversion", "claiming", "safe_spending", "earliest_retirement", "sensitivity", "combined"]);
export type StudyKind = z.infer<typeof StudyKind>;

export const StudyObjective = z.enum(["after_tax_wealth", "lifetime_income", "success"]);
export type StudyObjective = z.infer<typeof StudyObjective>;

/** `fixed`: every candidate at the full count at once; the solvers search `coarse`, then `fine`. */
export const StudyStage = z.enum(["screen", "refine", "final", "fixed", "coarse", "fine", "confirm"]);
export type StudyStage = z.infer<typeof StudyStage>;

// ---- The question ----

const NoParams = z.object({}).strict();
/** The share of futures a solver's answer must fund. */
const TargetBp = bp(5000, 9900).default(9000);

export const RothStudyParams = z.object({ objective: StudyObjective.extract(["after_tax_wealth", "success"]).default("after_tax_wealth") }).strict();
export const ClaimingStudyParams = z.object({ objective: StudyObjective.extract(["success", "lifetime_income"]).default("success") }).strict();
export const SafeSpendingStudyParams = z.object({ targetBp: TargetBp }).strict();
export const EarliestRetirementStudyParams = z.object({ who: z.enum(["p1", "p2", "together"]).default("together"), targetBp: TargetBp }).strict();

/** The combined study may rank by any objective: each part's own study can be asked of it. */
export const CombinedStudyParams = z.object({ objective: StudyObjective.default("after_tax_wealth") }).strict();

/** A study's question: its kind and that kind's own options (bounded shapes: the body of route 25 embeds them). */
export const StudyQuestion = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("withdrawal_order"), params: NoParams }).strict(),
  z.object({ kind: z.literal("roth_conversion"), params: RothStudyParams }).strict(),
  z.object({ kind: z.literal("claiming"), params: ClaimingStudyParams }).strict(),
  z.object({ kind: z.literal("safe_spending"), params: SafeSpendingStudyParams }).strict(),
  z.object({ kind: z.literal("earliest_retirement"), params: EarliestRetirementStudyParams }).strict(),
  z.object({ kind: z.literal("sensitivity"), params: NoParams }).strict(),
  z.object({ kind: z.literal("combined"), params: CombinedStudyParams }).strict(),
]);
export type StudyQuestion = z.infer<typeof StudyQuestion>;

// ---- The frozen input ----

/** What the resolver was given besides the documents (`ResolveContext.meta`). */
const StudySourceMeta = z
  .object({
    createdAt: z.string(),
    profileRevision: z.number().int(),
    baselineHash: z.string(),
    scenarioId: z.string().uuid(),
    scenarioRevision: z.number().int(),
    scenarioName: z.string(),
  })
  .strict();

/** What a candidate is resolved again from (F7), so ages, contributions and accounts all follow a change. */
export const StudySource = z
  .object({
    doc: RetirementProfileDoc,
    overrides: z.record(z.unknown()),
    settings: RunSettings,
    baseline: RetirementBaseline,
    /** Read for the age of the balances only, and not part of the study's hash. */
    today: IsoDateString,
    meta: StudySourceMeta,
  })
  .strict();
export type StudySource = z.infer<typeof StudySource>;

const studyInputBase = {
  schemaVersion: z.literal(1),
  base: SimInput,
  source: StudySource,
};

export type StudyInput = StudyQuestion & {
  schemaVersion: 1;
  /** The scenario resolved when the study was asked for. */
  base: SimInput;
  source: StudySource;
};
export const StudyInput: z.ZodType<StudyInput, z.ZodTypeDef, unknown> = z.discriminatedUnion("kind", [
  z.object({ ...studyInputBase, kind: z.literal("withdrawal_order"), params: NoParams }).strict(),
  z.object({ ...studyInputBase, kind: z.literal("roth_conversion"), params: RothStudyParams }).strict(),
  z.object({ ...studyInputBase, kind: z.literal("claiming"), params: ClaimingStudyParams }).strict(),
  z.object({ ...studyInputBase, kind: z.literal("safe_spending"), params: SafeSpendingStudyParams }).strict(),
  z.object({ ...studyInputBase, kind: z.literal("earliest_retirement"), params: EarliestRetirementStudyParams }).strict(),
  z.object({ ...studyInputBase, kind: z.literal("sensitivity"), params: NoParams }).strict(),
  z.object({ ...studyInputBase, kind: z.literal("combined"), params: CombinedStudyParams }).strict(),
]);

// ---- The result ----

const Cents = CentsString;
const Count = z.number().int().min(0);
/** Wilson 95% bounds in basis points. */
const Ci95Bp = z.tuple([z.number().int(), z.number().int()]);

const conversionLabels = [
  z.object({ type: z.literal("no_conversions") }).strict(),
  /** The profile's own list of conversions. */
  z.object({ type: z.literal("schedule") }).strict(),
  z.object({ type: z.literal("conversions"), rule: ConversionRule }).strict(),
] as const;
export const ConversionLabel = z.discriminatedUnion("type", [...conversionLabels]);
export type ConversionLabel = z.infer<typeof ConversionLabel>;

/** The people with an estimate and the age each claims at. */
const ClaimAges = z.array(z.object({ personId: PersonId, years: z.number().int(), months: z.number().int() }).strict());

/** What a candidate is, in terms the page puts into words. */
export const CandidateLabel = z.discriminatedUnion("type", [
  z.object({ type: z.literal("order"), order: WithdrawalOrderConfig }).strict(),
  ...conversionLabels,
  z.object({ type: z.literal("claiming"), ages: ClaimAges }).strict(),
  /** All three choices at once. */
  z.object({ type: z.literal("combined"), ages: ClaimAges, order: WithdrawalOrderConfig, conversions: ConversionLabel }).strict(),
]);
export type CandidateLabel = z.infer<typeof CandidateLabel>;

/** One plan's figures over the paths it was scored on, today's dollars. */
export const StudyScore = z
  .object({
    paths: Count,
    successPaths: Count,
    /** Ending wealth less heirs' tax on pre-tax and HSA money (§2.1). */
    afterTaxReal: z.object({ p10: Cents, p50: Cents, mean: Cents }).strict(),
    /** The two parts of ending wealth, before heirs' tax: another heirs' rate needs no new run. */
    freeMean: Cents,
    deferredMean: Cents,
    /** Spent after tax plus left after tax. */
    lifetimeIncomeMean: Cents,
    federalTaxMean: Cents,
    /** IRMAA, the net marketplace premium and state tax. */
    chargesMean: Cents,
    irmaaMean: Cents,
    /** The rest of `chargesMean` is the marketplace premium less its credit. */
    stateTaxMean: Cents,
    socialSecurityMean: Cents,
    /** Converted over a lifetime; absent when nothing converts. */
    convertedMean: Cents.optional(),
    /** Years with a conversion, over all paths, and those of them whose tax came from pre-tax money. */
    convertingYears: Count.optional(),
    taxFromPreTaxYears: Count.optional(),
  })
  .strict();
export type StudyScore = z.infer<typeof StudyScore>;

/** B against A path by path (§2.2): futures won and lost, and the difference of the objective in dollars. */
export const PairedDifference = z
  .object({
    /** A fails and B succeeds; A succeeds and B fails. */
    won: Count,
    lost: Count,
    meanDiff: Cents,
    /** Absent without sampling (historical and fixed models with fixed lifetimes). */
    seCents: Cents.optional(),
    medianDiff: Cents,
    /** Share of futures in which B is ahead. */
    betterBp: z.number().int(),
    successDistinct: z.boolean(),
    moneyDistinct: z.boolean(),
  })
  .strict();
export type PairedDifference = z.infer<typeof PairedDifference>;

export const StudyCandidate = z
  .object({
    key: z.string(),
    label: CandidateLabel,
    status: z.enum(["scored", "invalid", "not_applicable"]),
    /** Why it was not scored. */
    issue: PlanIssue.optional(),
    /** The last stage it was scored in. */
    stage: StudyStage.optional(),
    /** Present when scored. */
    score: StudyScore.optional(),
    vsNaive: PairedDifference.optional(),
    /** False: distinguishably more futures fail than under the naive plan (P6). */
    eligible: z.boolean(),
    /** The same as the best, as far as this simulation can tell. */
    tied: z.boolean(),
  })
  .strict();
export type StudyCandidate = z.infer<typeof StudyCandidate>;

/** The fresh paths, which decide the verdict (P4). */
export const StudyConfirm = z
  .object({
    seed: Count,
    paths: Count,
    winner: StudyScore,
    naive: StudyScore,
    /** The winner against the naive plan. */
    pair: PairedDifference,
    /** The current plan and the runner-up, each against the naive plan. */
    others: z.array(z.object({ key: z.string(), score: StudyScore, pair: PairedDifference }).strict()),
    /**
     * The other choices that were checked and did not hold, in the order they were tried, each against
     * the naive plan on fresh paths of its own. Absent when the first check decided.
     */
    failed: z.array(z.object({ key: z.string(), seed: Count, pair: PairedDifference }).strict()).optional(),
  })
  .strict();
export type StudyConfirm = z.infer<typeof StudyConfirm>;

const FreshSuccess = z.object({ paths: Count, successPaths: Count, ci95Bp: Ci95Bp.optional() }).strict();

/** `reason` of an answer or a row that does not apply. */
export const NOT_APPLICABLE_REASONS = [
  /** The spending rule sets the amount (fixed percentage, VPW), so success is about the floor. */
  "rule_sets_spending",
  "no_base_spending",
  "already_retired",
  /** That person is not in the household. */
  "no_person",
  /** The settings already carry the largest return shift. */
  "return_shift_limit",
  /** No charge beside federal tax is on. */
  "no_charges",
] as const;
export type NotApplicableReason = (typeof NOT_APPLICABLE_REASONS)[number];

export const SafeSpendingAnswer = z
  .object({
    kind: z.literal("safe_spending"),
    outcome: z.enum(["found", "even_zero_fails", "beyond_search", "not_applicable"]),
    /** Why a study does not apply. */
    reason: z.string().optional(),
    targetBp: z.number().int(),
    /** Paths that must succeed. */
    needPaths: Count.optional(),
    planAnnualCents: StoredCents,
    annualCents: StoredCents.optional(),
    essentialAnnualCents: StoredCents.optional(),
    /** The answers at the target's own 95% bounds: what this many paths cannot tell apart. */
    band: z.object({ lowCents: StoredCents, highCents: StoredCents }).strict().optional(),
    /** Every amount tried, ascending. */
    probes: z.array(z.object({ annualCents: StoredCents, paths: Count, successPaths: Count }).strict()),
    /** Some higher amount succeeded more often than a lower one. */
    nonMonotone: z.boolean(),
    confirm: z.object({ seed: Count, answer: FreshSuccess, plan: FreshSuccess }).strict().optional(),
  })
  .strict();
export type SafeSpendingAnswer = z.infer<typeof SafeSpendingAnswer>;

export const RetirementAgeOption = z
  .object({
    key: z.string(),
    /** Retiring in the plan's first month. */
    now: z.boolean(),
    ages: z.array(z.object({ personId: PersonId, age: z.number().int() }).strict()),
    status: z.enum(["scored", "invalid"]),
    issue: PlanIssue.optional(),
    paths: Count.optional(),
    successPaths: Count.optional(),
    ci95Bp: Ci95Bp.optional(),
    /** It misses the target by less than its interval. */
    tooClose: z.boolean(),
  })
  .strict();
export type RetirementAgeOption = z.infer<typeof RetirementAgeOption>;

export const EarliestRetirementAnswer = z
  .object({
    kind: z.literal("earliest_retirement"),
    outcome: z.enum(["now", "age", "none", "not_applicable"]),
    reason: z.string().optional(),
    who: z.enum(["p1", "p2", "together"]),
    targetBp: z.number().int(),
    needPaths: Count.optional(),
    /** The option that answers the question. */
    answerKey: z.string().optional(),
    /** The options tried, youngest first. */
    options: z.array(RetirementAgeOption),
    nonMonotone: z.boolean(),
    confirm: z.object({ seed: Count, options: z.array(FreshSuccess.extend({ key: z.string() }).strict()) }).strict().optional(),
  })
  .strict();
export type EarliestRetirementAnswer = z.infer<typeof EarliestRetirementAnswer>;

export const SensitivityChange = z.enum(["plan", "returns_up", "returns_down", "spending_up", "spending_down", "retire_earlier", "retire_later"]);
export type SensitivityChange = z.infer<typeof SensitivityChange>;

export const SensitivityAnswer = z
  .object({
    kind: z.literal("sensitivity"),
    rows: z.array(
      z
        .object({
          change: SensitivityChange,
          status: z.enum(["scored", "invalid", "not_applicable"]),
          reason: z.string().optional(),
          paths: Count.optional(),
          successPaths: Count.optional(),
          endingReal: z.object({ p10: Cents, p50: Cents }).strict().optional(),
          /** Against the plan; absent on the plan's own row. */
          vsPlan: z.object({ won: Count, lost: Count, successDistinct: z.boolean() }).strict().optional(),
        })
        .strict(),
    ),
  })
  .strict();
export type SensitivityAnswer = z.infer<typeof SensitivityAnswer>;

export const StudyAnswer = z.discriminatedUnion("kind", [SafeSpendingAnswer, EarliestRetirementAnswer, SensitivityAnswer]);
export type StudyAnswer = z.infer<typeof StudyAnswer>;

export const COMBINED_PARTS = ["claiming", "order", "conversions"] as const;
export const CombinedPart = z.enum(COMBINED_PARTS);
export type CombinedPart = z.infer<typeof CombinedPart>;

/** What the combined choice is measured under once more, beside the plan as it is. */
export const CombinedCondition = z.enum(["returns_up", "returns_down", "charges_off"]);
export type CombinedCondition = z.infer<typeof CombinedCondition>;

/**
 * What only a combined study says (docs/improvements.md, "Combined retirement study"). Everything
 * but the counts of the search is measured on the paths that decide the verdict, and is absent when
 * the plan as it is came out best.
 */
export const CombinedFindings = z
  .object({
    /** Whole combinations of the three first lists, and how many combinations were scored, variants of a rule included. */
    combinations: Count,
    tried: Count,
    /** One entry per part the choice changes. */
    parts: z.array(
      z
        .object({
          part: CombinedPart,
          /** The plan with this part alone changed, against the plan. */
          alone: PairedDifference,
          /** The whole choice, against the same choice with this part left as the plan has it: what the part adds to the others. */
          added: PairedDifference,
          /**
           * This part's share of the whole difference: its average effect over every order in which
           * the changed parts could be added one by one (the Shapley value). The shares add up to the
           * whole: `futures` to the futures won less those lost, `amount` to the mean difference.
           */
          futures: z.number().int(),
          amount: Cents,
        })
        .strict(),
    ),
    /** The same choice against the plan when something else is assumed. */
    conditions: z.array(z.object({ condition: CombinedCondition, status: z.enum(["scored", "invalid", "not_applicable"]), reason: z.string().optional(), pair: PairedDifference.optional() }).strict()),
  })
  .strict();
export type CombinedFindings = z.infer<typeof CombinedFindings>;

export const StudyVerdict = z.enum(["beats_naive", "mixed", "not_confirmed", "naive_best"]);
export type StudyVerdict = z.infer<typeof StudyVerdict>;

export const StudyReasonCode = z.enum([
  "no_pre_tax",
  "no_window",
  "heir_rate_below_break_even",
  "success_falls",
  "tax_from_pre_tax",
  "charges_eat_it",
  "within_noise",
  "already_best",
  /** Every other choice came out behind the naive plan; the data name the closest one. */
  "naive_leads",
  /** The average gain is real, but the middle future gains nothing: a few very good ones carry it. */
  "median_not_ahead",
  /** Another choice was checked on fresh paths of its own (`seed`) and did not hold; `StudyConfirm.failed` has it. */
  "check_failed",
]);
export type StudyReasonCode = z.infer<typeof StudyReasonCode>;

/** Codes of `StudyResult.notes`. */
export const STUDY_NOTES = [
  /** Every start year (or the one fixed path) was run: no fresh paths exist, and no standard error. */
  "no_sampling",
  /** The fresh paths repeat the same markets; only the lifetimes are new. */
  "fresh_lifetimes_only",
  /** The answer mostly restates a typed life expectancy. */
  "fixed_life_expectancy",
  /** Nobody in the household has a claiming age left to choose. */
  "no_claiming_choice",
  /** Social Security ages do not move with retirement. */
  "claiming_ages_unchanged",
] as const;
export type StudyNote = (typeof STUDY_NOTES)[number];

export const StudyResult = z
  .object({
    schemaVersion: z.literal(1),
    kind: StudyKind,
    objective: StudyObjective.optional(),
    heirTaxBp: z.number().int(),
    /** Which charges the futures were run with; one that is false is 0 in every score because nobody computed it. */
    chargesModelled: z.object({ irmaa: z.boolean(), aca: z.boolean(), stateTax: z.boolean() }).strict(),
    /** FNV-1a over every scored candidate's columns in scoring order: 8 hex digits. */
    digest: z.string().regex(/^[0-9a-f]{8}$/, "8 lower-case hex digits"),
    /** In list order: naive, the current plan, then simpler before more complex. Empty for the solvers and sensitivity. */
    candidates: z.array(StudyCandidate),
    winnerKey: z.string().optional(),
    naiveKey: z.string().optional(),
    currentKey: z.string().optional(),
    confirm: StudyConfirm.optional(),
    answer: StudyAnswer.optional(),
    /** Combined studies only; their `candidates` are those of the last round, all on the full count. */
    combined: CombinedFindings.optional(),
    verdict: StudyVerdict.optional(),
    /** Each reason with the numbers it rests on (cents as strings, counts and basis points as integers). */
    reasons: z.array(z.object({ code: StudyReasonCode, data: z.record(z.union([z.string(), z.number().int(), z.boolean()])) }).strict()),
    /**
     * The heirs' rate at which the winner and the naive plan tie. A winner that leaves less pre-tax
     * and HSA money (`deferredMean`) is ahead above this rate: 0 or less "at any rate", 10000 or more
     * "never"; one that leaves more is ahead below it.
     */
    breakEvenHeirBp: z.number().int().optional(),
    /** Remarks on the method (`STUDY_NOTES`). */
    notes: z.array(z.string()),
  })
  .strict();
export type StudyResult = z.infer<typeof StudyResult>;

// ---- The view ----

export const StudyView = z.object({
  id: z.string().uuid(),
  scenarioId: z.string().uuid(),
  scenarioName: z.string(),
  question: StudyQuestion,
  status: SimRunStatus,
  cancelRequested: z.boolean(),
  /** Running and no progress write for 120 s. */
  stalled: z.boolean(),
  stage: StudyStage.nullable(),
  pathsTotal: z.number().int(),
  pathsDone: z.number().int(),
  progressBp: z.number().int(),
  seed: z.number().int(),
  baselineAsOf: IsoDateString,
  dataVersion: z.string(),
  engineVersion: z.string().nullable(),
  studyHash: z.string(),
  verdict: StudyVerdict.nullable(),
  winner: CandidateLabel.nullable(),
  answer: StudyAnswer.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  /** Its hash is what the same question would freeze now, under the same engine version. */
  current: z.boolean(),
});
export type StudyView = z.infer<typeof StudyView>;

/** Route 27. */
export const StudyDetail = StudyView.extend({ result: StudyResult.nullable() });
export type StudyDetail = z.infer<typeof StudyDetail>;
