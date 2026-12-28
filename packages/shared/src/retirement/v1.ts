import { z } from "zod";
import { AccountType, AllocationSource, BasisCoverage, DollarBasis, OwnerId, PersonId, PlanBucket, PlanIncomeKind } from "../enums.js";
import { CentsString, IsoDateString, MonthString } from "../wire.js";
import { bp, ClassWeights, DEFAULT_PATHS, ExpenseRatioPpm, MAX_PATHS, MIN_PATHS, PlanCents, PlanIssue, PlanItemId, PlanMonth, PlanYear, StoredCents } from "./primitives.js";
import { CohortMode, ParametricPreset, PortfolioSettings, ReturnModelConfig, ReturnModelKind } from "./returnModel.js";
import { StrategyConfig, StrategyKind } from "./strategy.js";
import { DEFAULT_RULE_SET_ID, RuleSetId, TaxFilingStatus, TaxSettings, TaxYearDetail } from "./tax.js";

/**
 * Version 1 of the planner's stored documents, frozen as Phase 4 wrote them (Phase 5 plan,
 * decisions 2 and 4; charges.md §10.4): the profile, the run settings, the frozen input, the run
 * summary and the year table. Only the `upgrade...` functions beside the current schemas read
 * them; the package index does not export this file, and nothing here changes with a new version.
 *
 * The blocks imported above (primitives, enums, the return model, the strategy and tax settings, the
 * year's tax detail) are the same in version 2. Whoever changes one of them copies its version 1
 * into this file first, or stored documents stop opening (`upgrade.test.ts` reads stored ones).
 */

// ---- The profile document ----

const Longevity = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("fixed"), age: z.number().int().min(50).max(119) }).strict(),
  z
    .object({
      mode: z.literal("mortality"),
      sex: z.enum(["female", "male"]),
      adjustYears: z.number().int().min(-10).max(10).default(0),
      maxAge: z.number().int().min(90).max(119).default(110),
    })
    .strict(),
]);

const Person = z
  .object({
    name: z.string().trim().min(1).max(40),
    birthYear: PlanYear,
    birthMonth: z.number().int().min(1).max(12),
    retirementAge: z.number().int().min(18).max(90),
    retirementMonth: PlanMonth.optional(),
    longevity: Longevity,
  })
  .strict();

const GlidePath = z
  .object({
    reference: PersonId,
    points: z.array(z.object({ age: z.number().int().min(18).max(119), weights: ClassWeights }).strict()).min(1).max(12),
  })
  .strict();

const When = z.discriminatedUnion("at", [
  z.object({ at: z.literal("start") }).strict(),
  z.object({ at: z.literal("year"), year: PlanYear }).strict(),
  z.object({ at: z.literal("age"), personId: PersonId, age: z.number().int().min(18).max(110) }).strict(),
  z.object({ at: z.literal("retirement"), personId: PersonId }).strict(),
]);

const Cola = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("cpi") }).strict(),
  z.object({ mode: z.literal("fixed"), bp: bp(0, 1000) }).strict(),
]);

const name60 = z.string().trim().min(1).max(60);

const IncomeStream = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("salary"), personId: PersonId, annualGrossCents: PlanCents, realRaiseBp: bp(-500, 1000).default(0) }).strict(),
  z
    .object({ kind: z.literal("part_time"), personId: PersonId, annualCents: PlanCents, start: When, end: When, realGrowthBp: bp(-500, 500).default(0) })
    .strict(),
  z
    .object({
      kind: z.literal("pension"),
      personId: PersonId,
      name: name60,
      monthlyCents: PlanCents,
      dollars: DollarBasis.default("nominal"),
      start: When,
      cola: Cola,
      survivorBp: bp().default(0),
    })
    .strict(),
  z
    .object({
      kind: z.literal("annuity"),
      personId: PersonId,
      name: name60,
      monthlyCents: PlanCents,
      dollars: DollarBasis.default("nominal"),
      start: When,
      end: When.optional(),
      cola: Cola,
      survivorBp: bp().default(0),
      taxableBp: bp().default(10000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rental"),
      name: name60,
      annualNetCents: PlanCents,
      start: When,
      end: When.optional(),
      realGrowthBp: bp(-500, 500).default(0),
    })
    .strict(),
  z
    .object({
      kind: z.literal("other"),
      name: name60,
      personId: PersonId.optional(),
      annualCents: PlanCents,
      dollars: DollarBasis.default("today"),
      start: When,
      end: When.optional(),
      realGrowthBp: bp(-500, 500).default(0),
      taxableBp: bp().default(10000),
    })
    .strict(),
]);

const ClaimAge = z
  .object({ years: z.number().int().min(62).max(70), months: z.number().int().min(0).max(11) })
  .strict()
  .refine((c) => c.years < 70 || c.months === 0, "claim by 70");

const SocialSecurityInput = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("estimate"), monthlyAtFraCents: PlanCents, asOfYear: PlanYear, claimAge: ClaimAge }).strict(),
  z
    .object({
      mode: z.literal("receiving"),
      monthlyCents: PlanCents,
      asOfYear: PlanYear,
      startedMonth: PlanMonth,
      monthlyAtFraCents: PlanCents.optional(),
    })
    .strict(),
]);

const AccountSetting = z
  .object({
    include: z.boolean().optional(),
    owner: OwnerId.optional(),
    allocation: ClassWeights.optional(),
    glidePath: GlidePath.optional(),
    basisCents: PlanCents.optional(),
    rothContributionBasisCents: PlanCents.optional(),
    expenseRatioPpm: ExpenseRatioPpm.optional(),
  })
  .strict();

const EmployeeContribution = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("live") }).strict(),
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("annual"), annualCents: PlanCents }).strict(),
  z.object({ mode: z.literal("pct_salary"), bp: bp() }).strict(),
]);

const EmployerContribution = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("live") }).strict(),
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("annual"), annualCents: PlanCents }).strict(),
  z.object({ mode: z.literal("formula"), matchBp: bp(0, 20000), capBpOfSalary: bp() }).strict(),
]);

const ContributionSetting = z.object({ employee: EmployeeContribution, employer: EmployerContribution }).strict();

const LiveOrManual = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("live") }).strict(),
  z.object({ mode: z.literal("manual"), annualCents: PlanCents }).strict(),
]);

const SpendingPhase = z
  .object({ label: z.string().trim().max(40), fromAge: z.number().int().min(40).max(110), multiplierBp: bp(0, 20000) })
  .strict();

const SpendingGoal = z
  .object({
    name: name60,
    year: PlanYear,
    amountCents: PlanCents,
    dollars: DollarBasis.default("today"),
    repeat: z.object({ everyYears: z.number().int().min(1).max(50), times: z.number().int().min(1).max(20) }).strict().optional(),
  })
  .strict();

const Spending = z
  .object({
    base: LiveOrManual,
    essential: LiveOrManual,
    excludedCategoryIds: z.record(z.string().uuid(), z.literal(true)).default({}),
    includeUncategorized: z.boolean().default(true),
    survivorBp: bp().default(10000),
    phaseAnchor: PersonId.default("p1"),
    phases: z.array(SpendingPhase).max(4).default([]),
    goals: z.record(PlanItemId, SpendingGoal).default({}),
    healthcare: z
      .object({
        includedInBase: z.boolean().default(false),
        preMedicareAnnualCents: PlanCents.default("0"),
        medicareAnnualCents: PlanCents.default("0"),
        realGrowthBp: bp(0, 1000).default(0),
      })
      .strict(),
    longTermCare: z
      .object({
        reserveCents: PlanCents.default("0"),
        lastYears: z.number().int().min(1).max(10).default(2),
        people: z.enum(["each", "p1", "p2"]).default("each"),
      })
      .strict(),
  })
  .strict();

const RothConversion = z
  .object({ personId: PersonId, fromYear: PlanYear, toYear: PlanYear, annualCents: PlanCents, dollars: DollarBasis.default("today") })
  .strict()
  .refine((c) => c.toYear >= c.fromYear, "toYear before fromYear");

export const RetirementProfileDocV1 = z
  .object({
    schemaVersion: z.literal(1),
    people: z.object({ p1: Person, p2: Person.optional() }).strict(),
    state: z.string().regex(/^[A-Z]{2}$/, "a two-letter state code"),
    accounts: z.record(z.string().uuid(), AccountSetting).default({}),
    allocation: z.object({ unclassified: ClassWeights.optional(), glidePath: GlidePath.optional() }).strict(),
    incomes: z.record(PlanItemId, IncomeStream).default({}),
    socialSecurity: z
      .object({
        p1: SocialSecurityInput,
        p2: SocialSecurityInput.optional(),
        spousal: z.boolean().default(true),
        survivor: z.boolean().default(true),
        adjustment: z.object({ fromYear: PlanYear, factorBp: bp() }).strict().optional(),
      })
      .strict(),
    spending: Spending,
    contributions: z.record(z.string().uuid(), ContributionSetting).default({}),
    rothConversions: z.record(PlanItemId, RothConversion).default({}),
  })
  .strict();

// ---- Run settings ----

const WithdrawalOrderConfig = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default"), cashReserveCents: PlanCents.default("0") }).strict(),
]);

export const RunSettingsV1 = z
  .object({
    schemaVersion: z.literal(1),
    paths: z.number().int().min(MIN_PATHS).max(MAX_PATHS).default(DEFAULT_PATHS),
    seed: z.number().int().min(0).max(4294967295).default(1),
    stepsPerYear: z.literal(1),
    returnModel: ReturnModelConfig,
    portfolio: PortfolioSettings,
    strategy: StrategyConfig,
    withdrawalOrder: WithdrawalOrderConfig,
    taxRuleSet: RuleSetId.default(DEFAULT_RULE_SET_ID),
    tax: TaxSettings,
  })
  .strict();

// ---- The frozen input ----

const Revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const StreamGrowthBp = bp(-500, 1000);

const HealthcareGrowthBp = bp(0, 1000);

const PlanProvenance = z.enum(["live", "profile", "scenario", "default"]);

const SimInputMeta = z
  .object({
    createdAt: z.string(),
    today: IsoDateString,
    asOf: IsoDateString,
    profileRevision: Revision,
    baselineHash: z.string(),
    scenarioId: z.string().uuid(),
    scenarioRevision: Revision,
    scenarioName: z.string(),
    provenance: z.record(PlanProvenance),
    warnings: z.array(PlanIssue),
  })
  .strict();

const SimInputPlan = z
  .object({
    startYear: PlanYear,
    startMonth: MonthString,
    firstYearMonths: z.number().int().min(1).max(12),
    endYear: PlanYear,
    stepsPerYear: z.literal(1),
    currency: z.literal("USD"),
  })
  .strict();

const SimInputPerson = z
  .object({
    id: PersonId,
    name: z.string(),
    birthYear: PlanYear,
    birthMonth: z.number().int().min(1).max(12),
    retirementMonth: MonthString,
    longevity: Longevity,
  })
  .strict();

const SimInputAccount = z
  .object({
    id: z.string(),
    name: z.string(),
    type: AccountType.optional(),
    bucket: PlanBucket,
    owner: OwnerId,
    balanceCents: StoredCents,
    basisCents: StoredCents.optional(),
    basisCoverage: BasisCoverage.optional(),
    rothContributionBasisCents: StoredCents.optional(),
    allocation: ClassWeights,
    allocationSource: AllocationSource,
    glidePath: z.array(z.object({ year: PlanYear, weights: ClassWeights }).strict()).optional(),
    expenseRatioPpm: ExpenseRatioPpm,
    synthetic: z.boolean(),
  })
  .strict();

const SimInputIncome = z
  .object({
    id: z.string(),
    kind: PlanIncomeKind,
    personId: PersonId.optional(),
    name: z.string(),
    annualCents: StoredCents,
    dollars: DollarBasis,
    startMonth: MonthString,
    endMonth: MonthString.optional(),
    realGrowthBp: StreamGrowthBp,
    cola: Cola,
    survivorBp: bp(),
    taxableBp: bp(),
    earned: z.boolean(),
  })
  .strict();

const SimInputSocialSecurityPerson = z.discriminatedUnion("mode", [
  z.object({ personId: PersonId, mode: z.literal("none") }).strict(),
  z
    .object({
      personId: PersonId,
      mode: z.literal("estimate"),
      monthlyAtFraCents: StoredCents,
      asOfYear: PlanYear,
      claimMonth: MonthString,
      claimAgeMonths: z.number().int().min(744).max(840),
    })
    .strict(),
  z
    .object({
      personId: PersonId,
      mode: z.literal("receiving"),
      monthlyCents: StoredCents,
      asOfYear: PlanYear,
      startedMonth: MonthString,
      monthlyAtFraCents: StoredCents.optional(),
    })
    .strict(),
]);

const SimInputGoal = z
  .object({ id: z.string(), name: z.string(), year: PlanYear, amountCents: StoredCents, dollars: DollarBasis })
  .strict();

const SimInputHealthcare = z
  .object({
    personId: PersonId,
    preMedicareAnnualCents: StoredCents,
    preMedicareFrom: MonthString,
    medicareFrom: MonthString,
    medicareAnnualCents: StoredCents,
    realGrowthBp: HealthcareGrowthBp,
    inBase: z.boolean(),
  })
  .strict();

const SimInputSpending = z
  .object({
    baseAnnualCents: StoredCents,
    essentialAnnualCents: StoredCents,
    startMonth: MonthString,
    survivorBp: bp(),
    phases: z
      .array(z.object({ fromYear: PlanYear, multiplierBp: bp(0, 20000) }).strict())
      .refine((list) => list.every((p, k) => k === 0 || p.fromYear > list[k - 1]!.fromYear), "spending phases must run in strictly ascending years"),
    goals: z.array(SimInputGoal),
    healthcare: z.array(SimInputHealthcare),
    longTermCare: z.array(z.object({ personId: PersonId, reserveCents: StoredCents, lastYears: z.number().int().min(1).max(10) }).strict()),
  })
  .strict();

const SimInputContribution = z
  .object({
    accountId: z.string(),
    employeeAnnualCents: StoredCents,
    employerAnnualCents: StoredCents,
    scaleWith: z.enum(["p1", "p2", "household", "inflation"]),
    salaryBasisCents: StoredCents.optional(),
    endMonth: MonthString,
  })
  .strict();

const SimInputConversion = z.object({ year: PlanYear, personId: PersonId, amountCents: StoredCents, dollars: DollarBasis }).strict();

export const SimInputV1 = z
  .object({
    schema: z.literal("meridian.retirement.input"),
    schemaVersion: z.literal(1),
    meta: SimInputMeta,
    data: z.object({ version: z.string() }).strict(),
    plan: SimInputPlan,
    household: z
      .object({
        filingStatus: TaxFilingStatus,
        state: z.string(),
        people: z.array(SimInputPerson).min(1).max(2),
      })
      .strict(),
    accounts: z.array(SimInputAccount).min(1),
    incomes: z.array(SimInputIncome),
    socialSecurity: z
      .object({
        people: z.array(SimInputSocialSecurityPerson),
        spousal: z.boolean(),
        survivor: z.boolean(),
        adjustment: z.object({ fromYear: PlanYear, factorBp: bp() }).strict().optional(),
      })
      .strict(),
    spending: SimInputSpending,
    contributions: z.array(SimInputContribution),
    rothConversions: z.array(SimInputConversion),
    settings: RunSettingsV1,
  })
  .strict();

// ---- Results ----

const Cents = CentsString;

const PriceLevel = z.string().regex(/^\d{1,309}\.\d{9}$/, "a price level with nine decimals");

const MortalityTableId = z.enum(["fixed", "ssa_period", "irs_2010cm_fallback"]);

const Wealth5 = z.object({ p10: Cents, p25: Cents, p50: Cents, p75: Cents, p90: Cents, mean: Cents }).strict();

export const SimSummaryV1 = z
  .object({
    schemaVersion: z.literal(1),
    paths: z.number().int(),
    successPaths: z.number().int(),
    fullPlanPaths: z.number().int(),
    successCi95Bp: z.tuple([z.number().int(), z.number().int()]).optional(),
    endingWealthReal: Wealth5,
    endingWealthNominal: z.object({ p10: Cents, p50: Cents, p90: Cents }).strict(),
    failure: z
      .object({
        paths: z.number().int(),
        firstDepletionYear: z.number().int().optional(),
        medianDepletionYear: z.number().int().optional(),
        byYear: z.array(z.number().int()),
      })
      .strict(),
    lifetimeSpendingRealP50: Cents,
    lifetimeTaxesRealP50: Cents,
    shortfallRealP50OfFailures: Cents.optional(),
    model: z
      .object({
        kind: ReturnModelKind,
        requestedPaths: z.number().int(),
        cohortMode: CohortMode.optional(),
        cohortCount: z.number().int().optional(),
        firstStartYear: z.number().int().optional(),
        lastStartYear: z.number().int().optional(),
        meanBlockYears: z.number().int().optional(),
        preset: ParametricPreset.optional(),
      })
      .strict(),
    mortalityTable: MortalityTableId,
    strategy: StrategyKind,
    startYear: z.number().int(),
    firstYearFractionPpm: z.number().int(),
    dataChecksum: z.string().regex(/^[0-9a-f]{64}$/),
    digest: z.string().regex(/^[0-9a-f]{8}$/, "8 lower-case hex digits"),
  })
  .strict();

const ByBucket = z.object({ taxable: Cents, pre_tax: Cents, roth: Cents, hsa: Cents, cash: Cents }).strict();

const StrategyEvent = z.enum(["freeze", "cut", "raise", "band_floor", "band_ceiling", "cap", "essentials", "topped_up", "rmd_excess"]);

const YearPhase = z.enum(["accumulation", "transition", "retirement"]);

const SocialSecurityParts = z.object({ spousal: Cents, survivor: Cents, withheld: Cents }).strict();

const TaxedIncome = z
  .object({
    wages: Cents,
    pension: Cents,
    preTax: Cents,
    conversions: Cents,
    roth: Cents,
    hsa: Cents,
    interest: Cents,
    dividends: Cents,
    gains: Cents,
    rental: Cents,
    other: Cents,
    socialSecurity: Cents,
  })
  .strict();

const YearRow = z
  .object({
    year: z.number().int(),
    yearFractionPpm: z.number().int(),
    ages: z.array(z.number().int()),
    alive: z.array(z.boolean()),
    phase: YearPhase,
    filingStatus: TaxFilingStatus,
    cpiStart: PriceLevel,
    cpiEnd: PriceLevel,
    inflationBp: z.number().int(),
    portfolioReturnBp: z.number().int(),
    income: z
      .object({
        wages: Cents,
        socialSecurity: z.array(Cents),
        socialSecurityParts: z.array(SocialSecurityParts),
        pensionAnnuity: Cents,
        rental: Cents,
        other: Cents,
        total: Cents,
      })
      .strict(),
    contributions: z.object({ employee: Cents, employer: Cents }).strict(),
    spending: z
      .object({
        planned: Cents,
        funded: Cents,
        core: Cents,
        healthcare: Cents,
        longTermCare: Cents,
        goals: Cents,
        floor: Cents,
        shortfall: Cents,
        ruleGross: Cents.optional(),
      })
      .strict(),
    strategy: z
      .object({ events: z.array(StrategyEvent), withdrawalRateBp: z.number().int(), essentialCoverageBp: z.number().int().optional() })
      .strict(),
    withdrawals: z
      .object({ byAccount: z.array(Cents), byBucket: ByBucket, total: Cents, rmdByAccount: z.array(Cents), rmdTotal: Cents })
      .strict(),
    conversions: Cents,
    investment: z.object({ realizedGains: Cents, dividends: Cents, coupons: Cents }).strict(),
    tax: TaxYearDetail,
    taxedIncome: TaxedIncome.optional(),
    surplusSaved: Cents,
    growth: Cents,
    ending: z
      .object({ byAccount: z.array(Cents), basisByAccount: z.array(Cents), byBucket: ByBucket, total: Cents, totalReal: Cents })
      .strict(),
    failed: z.boolean(),
    preStart: z.object({ takeHome: Cents, tax: Cents }).strict().optional(),
  })
  .strict();

const YearTableAccount = z.object({ id: z.string(), name: z.string(), bucket: PlanBucket, owner: OwnerId }).strict();

export const YearTableV1 = z
  .object({
    schemaVersion: z.literal(1),
    pathIndex: z.number().int(),
    historicalStartYear: z.number().int().optional(),
    deathYears: z.array(z.number().int()),
    accounts: z.array(YearTableAccount),
    startingTotal: Cents,
    rows: z.array(YearRow),
  })
  .strict();
