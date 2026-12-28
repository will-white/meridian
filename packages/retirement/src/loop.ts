/**
 * The year loop (engine-and-returns §3.7 with seams §2.3, the order of one year and the owner of
 * each step). `simulatePath(ps, k, detail)` simulates path k of the run `ps` was created for: once
 * per path the market (`fillPath`), the deaths, the path's tax and program tables
 * (`fillPathTables(law, indexInflation, …)`, C22), the Social Security state, the Roth records,
 * balances, basis and the loss carry-in; then for t = 0 … the last death:
 *
 * | Step | What happens |
 * | --- | --- |
 * | 0 | ages, alive, retired, filing status, phase; `rothRollYear` from year 1; the early fractions |
 * | 1 | income streams by month window (`incomeYearInto`); `socialSecurityYear` gives the period's benefits, not scaled again (C21) |
 * | 2 | contributions (`contributionsYearInto`), capped by the tax area's limits (C26); payroll tax on gross wages (C27) |
 * | 2a | the year's charge inputs (`yearCharges`): months on Medicare and with marketplace cover, premiums, and IRMAA from the income of two years before |
 * | 3 | `decideSpending` fills the `SpendDecision`; `fillNeeds` |
 * | 3b | the RMD of each pre-tax account (C36); scheduled conversions, or those of a level rule, pro rata to `value − rmd` (C39); `available`; the penalty shares and `rothFree` for the view (C33, C34) |
 * | 3c | a rule that fills to a ceiling chooses the year's conversion (`fillConversions`), solving 4 and 5 for each amount it tries |
 * | 4, 5 | `planWithdrawals(view, decision, assess, w)`; the loop's own record call of `assess` |
 * | 5b | conversion years counted, for the scores |
 * | 6 | the trades applied (flow and rebalance in one list); the yields' basis; the Roth records; the surplus deposited (C24) |
 * | 7 | returns and fund costs; bill interest carried to next year; `cpi[t + 1]` |
 * | 8 | the year recorded; at a first death: the basis reset (C19), the rollover and `mergeRothAtDeath` |
 *
 * All flows of a year happen at its start, returns after; deaths, the rollover and the basis reset
 * take effect at the year's end (seams §2.2). A person is alive during the whole of the death year.
 *
 * Contract checks (engine-and-returns §3.9, T45): a withdrawal outside `[0, available]`
 * (`withdrawal_out_of_range`), a record `net < −CASH_TOL` while money remains (`withdrawal_short`)
 * and a 25th `assess` call (`assess_calls`) raise `EngineInvariantError`. A hook that stops with a
 * surplus beyond the tolerance (`grossup_not_converged`) sets the path's not-converged flag; the
 * surplus is saved.
 *
 * The fast path allocates nothing; a `PathDetail` (re-simulation of one path for its year table)
 * records every year.
 */

import { CASH_TOL as CASH_TOL_ } from "./constants.js";
import { periodMonths, periodStart } from "./clock.js";
import { EngineInvariantError } from "./errors.js";
import { CONTRIB as CONTRIB_, INCOME as INCOME_, IY as IY_, IY_REC as IY_REC_, LIMIT as LIMIT_, contributionsPreStartInto, contributionsYearInto, conversionsYearInto, incomePreStartInto, incomeYearInto } from "./flows.js";
import { BILLS as BILLS_, BONDS as BONDS_, STOCKS as STOCKS_ } from "./models/index.js";
import { type PreparedRun, TREATMENT as TREATMENT_ } from "./prepare.js";
import { CONVERSION_RULE as CONVERSION_RULE_ } from "./conversionRule.js";
import { fillConversions, handOutConversion, yearAvailable } from "./conversions.js";
import { CARRY as CARRY_, PP as PP_, PP_COLUMNS as PP_COLUMNS_, PP_HOUSEHOLD as PP_HOUSEHOLD_, PP_REC as PP_REC_, assessRecord, prepareAssessYear } from "./assess.js";
import { CM_REC as CM_REC_, chargeYearInto } from "./chargeYear.js";
import { PATH_FLAG as PATH_FLAG_, PATH_SCALAR as PATH_SCALAR_, type PathState } from "./state.js";
import { fillNeedsFor, settleSpendingFor } from "./strategies/index.js";
import { CH as CH_, CH_REC as CH_REC_, CI as CI_, CI_REC as CI_REC_, chargeOffset } from "./tax/charges/index.js";
import { FIRST_CATCH_UP_AGE as FIRST_CATCH_UP_AGE_, hsaMonthsBefore65 } from "./tax/contributionLimits.js";
import { CL as CL_, PT as PT_, PT_REC as PT_REC_, RB_REC as RB_REC_, RW as RW_, SO as SO_, SO_REC as SO_REC_, TAX_IN as TAX_IN_, TAX_OUT as TAX_OUT_, TI as TI_, TO as TO_, TR as TR_, TY as TY_, TY_REC as TY_REC_, WN as WN_, progOffset, taxOffset } from "./tax/layout.js";
import { addRothContributionFrom, addRothConversionFrom, mergeRothAtDeath, rothRollYear } from "./tax/rothBasis.js";
import { resetSsState } from "./tax/socialSecurity.js";
import { noteWarning, resetPathWarnings } from "./tax/warnings.js";
import { depositAtWeightsFrom, planTradesFrom, rebalanceSheltered } from "./trades.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const CASH_TOL = CASH_TOL_, CONTRIB = CONTRIB_, INCOME = INCOME_, IY = IY_, IY_REC = IY_REC_, LIMIT = LIMIT_,
  BILLS = BILLS_, BONDS = BONDS_, STOCKS = STOCKS_, TREATMENT = TREATMENT_, CONVERSION_RULE = CONVERSION_RULE_,
  CARRY = CARRY_, PP = PP_, PP_COLUMNS = PP_COLUMNS_, PP_HOUSEHOLD = PP_HOUSEHOLD_, PP_REC = PP_REC_,
  CM_REC = CM_REC_, PATH_FLAG = PATH_FLAG_, PATH_SCALAR = PATH_SCALAR_, CH = CH_, CH_REC = CH_REC_, CI = CI_,
  CI_REC = CI_REC_, FIRST_CATCH_UP_AGE = FIRST_CATCH_UP_AGE_, CL = CL_, PT = PT_, PT_REC = PT_REC_, RB_REC = RB_REC_,
  RW = RW_, SO = SO_, SO_REC = SO_REC_, TAX_IN = TAX_IN_, TAX_OUT = TAX_OUT_, TI = TI_, TO = TO_, TR = TR_, TY = TY_,
  TY_REC = TY_REC_, WN = WN_;

const TAXABLE = TREATMENT.taxable;
const PRE_TAX = TREATMENT.pre_tax;
const CASH = TREATMENT.cash;
const HSA = TREATMENT.hsa;
const GROUPS = 4;

// ---------------------------------------------------------------------------------------------
// The detail recorder: one record per plan year, for the year table (strategies-outputs-web
// §3.11) and the loop's tests.

/** Year scalars of a `PathDetail` (`YR_REC` slots per year). */
export const YR = {
  YEAR_FRACTION: 0,
  CPI_START: 1,
  CPI_END: 2,
  /** 0 accumulation, 1 drawdown. */
  PHASE: 3,
  /** 0 single, 1 married filing jointly. */
  FILING_STATUS: 4,
  /** `assess` calls of the withdrawal hook (the record call and the baseline not counted). */
  ASSESS_CALLS: 5,
  /** `YEAR_FLAG` bits. */
  FLAGS: 6,
  /** Streams plus Social Security, the period's cash income. */
  CASH_INCOME: 7,
  /** Employee contributions (the cash use: capped amounts plus the excess saved in the surplus account), employer contributions after the caps, the employee excess. */
  EMPLOYEE: 8,
  EMPLOYER: 9,
  CONTRIBUTION_EXCESS: 10,
  RMD_TOTAL: 11,
  WITHDRAWAL_TOTAL: 12,
  CONVERSIONS: 13,
  /** The record call: `TO.TOTAL`, the charges beside it (`CH.TOTAL`), `net`. */
  TAX: 14,
  OTHER_CHARGES: 15,
  NET: 16,
  PAYROLL: 17,
  /** Bill and cash interest taxed this year (earned last year) and carried to next year. */
  INTEREST_CARRIED_IN: 18,
  INTEREST_CARRIED_OUT: 19,
  PORTFOLIO_START: 20,
  AFTER_TRADES_TOTAL: 21,
  END_TOTAL: 22,
  END_TOTAL_REAL: 23,
  STOCK_SHARE: 24,
  /** The baseline's federal tax: an accumulation year's (no RMD, no withdrawal), or in the first drawdown year that of its months before `spending.startMonth`; 0 in other drawdown years. */
  TAX_BASELINE: 25,
  /**
   * The first drawdown year: the take-home of its months before `spending.startMonth` (their
   * stream income and benefits less their employee contributions and payroll tax), kept out of
   * the year's net; 0 otherwise. The drawdown cash identity is income + RMD + withdrawals = funded
   * + (tax − TAX_BASELINE) + (other charges − CHARGES_BASELINE) + employee + payroll + surplus
   * + PRE_START_CASH.
   */
  PRE_START_CASH: 26,
  /** The baseline's other charges, as `TAX_BASELINE` for the federal tax. */
  CHARGES_BASELINE: 27,
  /** The annual income two years back that set the year's IRMAA tier (`CARRY.MAGI_2`; 0 when unknown). */
  IRMAA_MAGI: 28,
} as const;
export const YR_REC = 29;

/** Bits of `YR.FLAGS`. */
export const YEAR_FLAG = {
  /** The floor was not funded (a drawdown year). */
  FAILED: 1,
  BELOW_PLAN: 2,
  NOT_CONVERGED: 4,
  /** The year's federal tax and the charges beside it exceeded all the cash there was: the unpaid part is dropped (engine-and-returns §3.11). */
  UNPAID_TAX: 8,
} as const;

/** The spending record of a year (`SP_REC` slots): the decision, then its settlement. */
export const SP = {
  SPEND: 0,
  FLOOR: 1,
  LUMP: 2,
  LUMP_FLOOR: 3,
  HEALTHCARE: 4,
  GROSS: 5,
  PLANNED: 6,
  RULE: 7,
  NEED: 8,
  FLOOR_NEED: 9,
  PLANNED_NEED: 10,
  FUNDED: 11,
  SHORTFALL: 12,
  SURPLUS: 13,
} as const;
export const SP_REC = 14;

/** Per account and year (`AC_REC` slots at `(t × A + a) × AC_REC`). */
export const AC = {
  /** The balance before any flow (the prior year-end balance). */
  START: 0,
  RMD: 1,
  WITHDRAWAL: 2,
  CONV_OUT: 3,
  CONV_IN: 4,
  /** Contributions after the caps, plus (surplus account) the employee excess. */
  DEPOSIT: 5,
  /** The surplus saved into the account after the trades. */
  SURPLUS: 6,
  /** The gain the year's trades realized (taxable accounts). */
  GAIN: 7,
  AVAILABLE: 8,
  OWNER: 9,
  /** Dollars sold and bought by the year's trades (before the surplus deposit). */
  SOLD: 10,
  BOUGHT: 11,
} as const;
export const AC_REC = 12;

export interface PathDetail {
  readonly years: number;
  readonly people: number;
  readonly accounts: number;
  pathIndex: number;
  /** Plan years simulated: the last death's index + 1. */
  rows: number;
  readonly deathIdx: Int16Array;
  /** Historical model: the cohort's start year; −1 otherwise. */
  cohortStartYear: number;
  /** The data year of each plan year (historical and bootstrap models), −1 otherwise. */
  readonly sampledYear: Int16Array;
  /** The period's growth factors (`t × 3 + j`) and price factor. */
  readonly growth: Float64Array;
  readonly priceFactor: Float64Array;
  readonly year: Float64Array;
  readonly alive: Uint8Array;
  readonly age: Int16Array;
  readonly income: Float64Array;
  readonly socialSecurity: Float64Array;
  readonly payroll: Float64Array;
  readonly spending: Float64Array;
  readonly taxIn: Float64Array;
  readonly taxOut: Float64Array;
  /** The year's charge inputs (`CI`) and the record call's charges (`CH`). */
  readonly chargeIn: Float64Array;
  readonly charges: Float64Array;
  /** The charges (`CH`) of the first drawdown year's months before `spending.startMonth`; zeros when there are none. */
  readonly preCharges: Float64Array;
  readonly account: Float64Array;
  /** The record call's taxable yields per account (`TY`). */
  readonly yields: Float64Array;
  /** By account and asset (`(t × A + a) × 3 + j`): after the trades and the surplus deposit, at the year's end, and the basis at the year's end (after a death's reset). */
  readonly afterTrades: Float64Array;
  readonly end: Float64Array;
  readonly endBasis: Float64Array;
}

export function createPathDetail(run: PreparedRun): PathDetail {
  const Y = run.years;
  const A = run.accountCount;
  const P = run.personCount;
  return {
    years: Y,
    people: P,
    accounts: A,
    pathIndex: 0,
    rows: 0,
    deathIdx: new Int16Array(P),
    cohortStartYear: -1,
    sampledYear: new Int16Array(Y),
    growth: new Float64Array(Y * 3),
    priceFactor: new Float64Array(Y),
    year: new Float64Array(Y * YR_REC),
    alive: new Uint8Array(Y * P),
    age: new Int16Array(Y * P),
    income: new Float64Array(Y * IY_REC),
    socialSecurity: new Float64Array(Y * SO_REC),
    payroll: new Float64Array(Y * PT_REC),
    spending: new Float64Array(Y * SP_REC),
    taxIn: new Float64Array(Y * TAX_IN),
    taxOut: new Float64Array(Y * TAX_OUT),
    chargeIn: new Float64Array(Y * CI_REC),
    charges: new Float64Array(Y * CH_REC),
    preCharges: new Float64Array(CH_REC),
    account: new Float64Array(Y * A * AC_REC),
    yields: new Float64Array(Y * A * TY_REC),
    afterTrades: new Float64Array(Y * A * 3),
    end: new Float64Array(Y * A * 3),
    endBasis: new Float64Array(Y * A * 3),
  };
}

// ---------------------------------------------------------------------------------------------
// The path.

/**
 * Simulates path `pathIndex` of `ps.run` (with `ps.hooks` and `ps.tax`). Results are in `ps`: the
 * flags, `failIdx`, `endIdx`, `endNominal`, `endReal`, the lifetime sums and the per-year
 * `totalNominal`, `totalReal`, `spendingReal`; `detail`, when given, receives every year.
 */
export function simulatePath(ps: PathState, pathIndex: number, detail: PathDetail | null = null): void {
  const run = ps.run;
  const tax = ps.tax;
  const P = run.personCount;
  const market = ps.market;
  ps.pathIndex = pathIndex;
  ps.view.pathIndex = pathIndex;
  run.model.fillPath(pathIndex, market);
  run.mortality.drawDeaths(run.key, pathIndex, ps.deathIdx);
  let endIdx = 0;
  for (let i = 0; i < P; i++) if (ps.deathIdx[i]! > endIdx) endIdx = ps.deathIdx[i]!;
  ps.endIdx = endIdx;
  // Both spouses are alive, and file jointly (beginYear), up to the year of the first death.
  const jointYears = P === 2 ? Math.min(ps.deathIdx[0]!, ps.deathIdx[1]!) + 1 : 0;
  ps.deathYear[0] = run.startYear + ps.deathIdx[0]!;
  ps.deathYear[1] = P === 2 ? run.startYear + ps.deathIdx[1]! : Number.POSITIVE_INFINITY;

  const cpi = ps.cpi;
  cpi.fill(Number.NaN);
  cpi[0] = 1;
  tax.fillPathTables(run.law, market.inflationFull, run.fillOptions, ps.taxTable, ps.progTable, jointYears);
  tax.fillChargeTables(run.charges.law, market.priceFactor, ps.progTable, ps.chargeTable);
  // Whole-array copies of states made once per thread (state.ts): this runs once per path, mostly
  // unoptimized, where every double moved one at a time is boxed.
  resetSsState(run.ssPlan, ps.ss);
  ps.roth.set(ps.rothStart);
  ps.rothBasisUnknown.set(run.rothBasisUnknown);
  ps.bal.set(run.bal0);
  ps.basis.set(run.basis0);
  ps.owner.set(run.owner0);
  ps.carry.set(ps.carryStart);
  ps.strategy.fill(0);
  resetPathWarnings(ps.wn);
  ps.flags = 0;
  ps.failIdx = -1;
  ps.shortfallReal = 0;
  ps.taxesReal = 0;
  ps.payrollReal = 0;
  ps.spendReal = 0;
  ps.socialSecurityReal = 0;
  ps.convertedReal = 0;
  ps.irmaaReal = 0;
  ps.acaNetReal = 0;
  ps.stateTaxReal = 0;
  ps.convertingYears = 0;
  ps.taxFromPreTaxYears = 0;
  ps.conversionsSkipped = 0;
  ps.notConvergedYears = 0;
  ps.belowPovertyYears = 0;
  ps.totalNominal.fill(Number.NaN);
  ps.totalReal.fill(Number.NaN);
  ps.spendingReal.fill(Number.NaN);
  const view = ps.view;
  view.prevPortfolioReturn = Number.NaN;
  view.prevInflation = Number.NaN;
  view.prevFundedSpend = Number.NaN;

  // The path's ending is the last year's own end total (endYear writes it every year), so a
  // re-simulated table ends at the stored series value bit for bit (T43).
  for (let t = 0; t <= endIdx; t++) runYear(ps, t, detail);

  if (ps.failIdx < 0) ps.flags |= PATH_FLAG.SUCCESS;
  if (market.wrapped) ps.flags |= PATH_FLAG.WRAPPED;
  if (detail !== null) {
    detail.pathIndex = pathIndex;
    detail.rows = endIdx + 1;
    detail.deathIdx.set(ps.deathIdx);
    detail.cohortStartYear = market.cohortStartYear;
    detail.sampledYear.set(market.sampledYear);
    detail.growth.set(market.growth);
    detail.priceFactor.set(market.priceFactor);
  }
}

/**
 * One plan year. The steps are separate functions that take only the state and the plan year: a
 * double passed to, or returned from, a call TurboFan does not inline is boxed, and one function
 * holding the whole year exhausts the inlining budget; each step is optimized on its own and inlines
 * its callees. The year's scalars travel in `ps`.
 */
function runYear(ps: PathState, t: number, detail: PathDetail | null): void {
  beginYear(ps, t);
  yearIncome(ps, t);
  yearContributions(ps, t);
  yearCharges(ps, t);
  preStartYear(ps, t);
  yearSpending(ps, t);
  forcedFlows(ps, t);
  yearAvailable(ps, t);
  prepareAssessYear(ps);
  fillConversions(ps, t);
  yearWithdrawals(ps, t);
  noteConversion(ps, t);
  applyTrades(ps, t, detail !== null);
  applyTaxState(ps);
  saveSurplus(ps, t);
  if (detail !== null) recordFlows(ps, detail, t);
  yearReturns(ps, t);
  endYear(ps, t);
  if (detail !== null) recordEnd(ps, detail, t);
}

/** Step 0: the year, ages, alive, retired, filing status, phase; the Roth roll; the start balances. */
function beginYear(ps: PathState, t: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const P = run.personCount;
  const year = run.startYear + t;
  ps.t = t;
  ps.year = year;
  ps.f = t === 0 ? run.firstYearFraction : 1;
  ps.settle.yearFraction = ps.f;
  ps.periodStart = periodStart(run.clock, t);
  ps.periodMonths = periodMonths(run.clock, t);
  let living = 0;
  let aged = 0;
  for (let i = 0; i < P; i++) {
    const alive = ps.deathIdx[i]! >= t ? 1 : 0;
    ps.alive[i] = alive;
    ps.retired[i] = t >= run.retiredFrom[i]! ? 1 : 0;
    const age = year - run.birthYear[i]!;
    ps.age[i] = age;
    ps.yearsToDeath[i] = ps.deathIdx[i]! - t;
    living += alive;
    if (alive === 1 && age >= 65) aged++;
    const k = i * run.years + t;
    ps.early[i] = ps.earlyTable[k]!;
    ps.early65[i] = ps.early65Table[k]!;
    ps.separated55[i] = ps.separated55Table[k]!;
    ps.hsaShare[i] = ps.hsaShareTable[k]!;
    if (t > 0) rothRollYear(ps.roth, i * RB_REC);
  }
  ps.status = living === 2 ? 1 : 0;
  ps.nAged = aged;
  ps.drawdown = t >= run.drawdownStart;
  ps.billRef = t === 0 ? run.model.billRef0 : ps.market.billsFull[t - 1]!;
  const bal = ps.bal;
  const weights = run.weights;
  let portfolio = 0;
  let stockWeighted = 0;
  for (let a = 0; a < A; a++) {
    const o = a * 3;
    const v = bal[o]! + bal[o + 1]! + bal[o + 2]!;
    ps.value[a] = v;
    portfolio += v;
    stockWeighted += v * weights[(t * A + a) * 3 + STOCKS]!;
    ps.rmd[a] = 0;
    ps.deposit[a] = 0;
    ps.convOut[a] = 0;
    ps.convIn[a] = 0;
    ps.w[a] = 0;
  }
  ps.portfolio = portfolio;
  ps.stockShare = portfolio > 0 ? stockWeighted / portfolio : 0;
}

/** Step 1: income streams by month window; Social Security for the period (not scaled again, C21). Wages are gross. */
function yearIncome(ps: PathState, t: number): void {
  const run = ps.run;
  const iy = ps.iy;
  incomeYearInto(run.incomes, t, ps.cpi, ps.alive, ps.streamAmounts, iy);
  ps.grossWages[0] = iy[IY.WAGES0]!;
  ps.grossWages[1] = iy[IY.WAGES1]!;
  // The first drawdown year's months before startMonth are priced on the state as the year starts (preStartYear).
  if (t === run.incomes.preStart.t) ps.preSs.set(ps.ss);
  const so = ps.so;
  ps.tax.socialSecurityYear(run.ssPlan, ps.ss, ps.year, ps.periodStart, ps.periodMonths, ps.progTable, progOffset(t), ps.deathYear, ps.grossWages, 0, so);
  const ssTotal = so[SO.BENEFIT]! + so[SO.BENEFIT + 1]!;
  for (let i = 0; i < run.personCount; i++) ps.ssRate[i] = so[SO.BENEFIT + i]! / ps.f;
  noteWarning(ps.wn, WN.SS_EARNINGS_TEST, so[SO.WITHHELD]! + so[SO.WITHHELD + 1]!);
  ps.ssTotal = ssTotal;
  ps.cashIncome = iy[IY.CASH]! + ssTotal;
}

/** Step 2: contributions, capped (C26); payroll tax on gross wages (C27). */
function yearContributions(ps: PathState, t: number): void {
  const run = ps.run;
  const po = progOffset(t);
  if (run.contributions.anyInYear[t] === 1) {
    contributionsYearInto(run.contributions, run.incomes, t, ps.cpi, ps.alive, ps.employee, ps.employer);
    capContributions(ps, po);
  } else {
    // Nothing to work out or to cap: the deposits are 0 from beginYear, and no scale is read for an amount of 0.
    ps.preTaxDeferral[0] = 0;
    ps.preTaxDeferral[1] = 0;
    ps.employeeTotal = 0;
    ps.employerTotal = 0;
    ps.contributionExcess = 0;
  }
  const payroll = ps.payroll;
  if (run.includePayrollTax) ps.tax.employeePayrollTaxInto(ps.progTable, po, ps.grossWages, 0, ps.status, ps.periodMonths, payroll);
  else for (let k = 0; k < PT_REC; k++) payroll[k] = 0;
  ps.payrollTotal = payroll[PT.TOTAL]!;
}

/**
 * Step 2a: the year's charge inputs (charges.md §2.1), none of which depends on the withdrawal:
 * months on Medicare and with marketplace cover, the family and the premiums, and the IRMAA
 * surcharges from the income and filing status of two years before.
 */
function yearCharges(ps: PathState, t: number): void {
  const run = ps.run;
  const plan = run.charges;
  const ci = ps.chargeIn;
  const off = chargeOffset(t);
  chargeYearInto(plan.months, t * CM_REC, plan.otherMembers, run.personCount, ps.alive, ps.age, ps.status, ci);
  ci[CI.FRACTION] = ps.f;
  ps.tax.irmaaYearInto(ps.chargeTable, off, ps.carry, ci);
  ps.tax.marketplaceYearInto(plan.law, ps.chargeTable, off, ci);
  ps.irmaaTotal = ci[CI.IRMAA_B_0]! + ci[CI.IRMAA_B_1]! + ci[CI.IRMAA_D_0]! + ci[CI.IRMAA_D_1]!;
  ps.irmaaMagi = ps.carry[CARRY.MAGI_2]!;
}

/**
 * Step 2b (the Stage A review's engine-01): in the first drawdown year with months before
 * `spending.startMonth`, those months are accumulation months (plan decision 7, seams C52): their
 * stream income and Social Security (a period of their own on the state as the year started),
 * their contributions (at the year's cap scales) and payroll tax on their wages give the take-home
 * `preStartCash`, and the federal tax on their income alone (`preStartTax`, the year's baseline)
 * is theirs, and so are the charges of those months (`preStartCharges`: their own months on
 * Medicare and with marketplace cover, state tax on that income). All stay out of the year's net
 * (assess.ts). 0 in every other year.
 */
function preStartYear(ps: PathState, t: number): void {
  const run = ps.run;
  const inc = run.incomes;
  // The usual year (no months before startMonth) falls through to the function's end: V8 counts
  // each call toward optimizing a function by the bytecode up to its return, so a function that
  // returned at its start in all but one year of a path would run unoptimized (boxing every double
  // of that year's work) for most of a run.
  if (t === inc.preStart.t) {
    const tax = ps.tax;
    const iy = ps.preIncome;
    incomePreStartInto(inc, ps.cpi, ps.alive, ps.preAmounts, iy);
    const w0 = iy[IY.WAGES0]!;
    const w1 = iy[IY.WAGES1]!;
    const po = progOffset(t);
    const so = ps.preSo;
    tax.socialSecurityYear(run.ssPlan, ps.preSs, ps.year, ps.periodStart, inc.preStart.months, ps.progTable, po, ps.deathYear, iy, IY.WAGES0, so);
    let ss = so[SO.BENEFIT]! + so[SO.BENEFIT + 1]!;
    if (ss > ps.ssTotal) ss = ps.ssTotal;
    // Contributions of those months, cut by the year's scales (capContributions): the employee cash use and the pre-tax deferrals by person.
    const ct = run.contributions;
    contributionsPreStartInto(ct, inc, ps.cpi, ps.alive, ps.preEmployee, ps.preEmployer);
    let employee = 0;
    let deferral0 = 0;
    let deferral1 = 0;
    for (let c = 0; c < ct.count; c++) {
      const e = ps.preEmployee[c]!;
      employee += e;
      const o = ct.owner[c]!;
      if (ct.kind[c] !== CONTRIB.PRE_TAX || o < 0) continue;
      const g = ct.limit[c]!;
      const kept = g === LIMIT.NONE ? e : e * ps.scaleEmployee[o * GROUPS + g]!;
      if (o === 0) deferral0 += kept;
      else deferral1 += kept;
    }
    let payroll = 0;
    if (run.includePayrollTax) {
      tax.employeePayrollTaxInto(ps.progTable, po, iy, IY.WAGES0, ps.status, ps.periodMonths, ps.prePayroll);
      payroll = ps.prePayroll[PT.TOTAL]!;
    }
    ps.preStartCash = iy[IY.CASH]! + ss - employee - payroll;
    // The tax on those months' income alone.
    const x = ps.preTaxIn;
    for (let k = 0; k < TAX_IN; k++) x[k] = 0;
    const wages0 = w0 - deferral0;
    const wages1 = w1 - deferral1;
    x[TI.WAGES] = (wages0 > 0 ? wages0 : 0) + (wages1 > 0 ? wages1 : 0);
    x[TI.PENSION] = iy[IY.PENSION]!;
    x[TI.RENTAL] = iy[IY.RENTAL]!;
    x[TI.OTHER_ORD] = iy[IY.OTHER_ORD]!;
    x[TI.SS_GROSS] = ss;
    x[TI.N_AGED] = ps.nAged;
    x[TI.YEAR_FRACTION] = ps.f;
    tax.federalTaxInto(ps.taxTable, taxOffset(t, ps.status), x, ps.preTaxOut);
    ps.preStartTax = ps.preTaxOut[TO.TOTAL]!;
    // Their charges: the per-person amounts the state tax reads, then the months' own inputs.
    const pp = ps.prePp;
    for (let k = 0; k < PP_COLUMNS * PP_REC; k++) pp[k] = 0;
    pp[PP.WAGES] = wages0 > 0 ? wages0 : 0;
    pp[PP_REC + PP.WAGES] = wages1 > 0 ? wages1 : 0;
    pp[PP.SS_GROSS] = so[SO.BENEFIT]!;
    pp[PP_REC + PP.SS_GROSS] = so[SO.BENEFIT + 1]!;
    for (let s = 0; s < inc.count; s++) {
      const amount = ps.preAmounts[s]!;
      if (amount === 0 || inc.kind[s] !== INCOME.PENSION) continue;
      const owner = inc.person[s]!;
      const column = owner < 0 ? PP_HOUSEHOLD : ps.alive[owner] === 1 ? owner : 1 - owner;
      pp[column * PP_REC + PP.PENSION] = pp[column * PP_REC + PP.PENSION]! + amount * inc.taxableShare[s]!;
    }
    const plan = run.charges;
    const ci = ps.preChargeIn;
    const off = chargeOffset(t);
    chargeYearInto(plan.preMonths, 0, plan.otherMembers, run.personCount, ps.alive, ps.age, ps.status, ci);
    ci[CI.FRACTION] = ps.f;
    tax.irmaaYearInto(ps.chargeTable, off, ps.carry, ci);
    tax.marketplaceYearInto(plan.law, ps.chargeTable, off, ci);
    tax.chargesInto(plan.law, ps.chargeTable, off, ci, pp, ps.preTaxOut, x, ps.preCharges);
    ps.preStartCharges = ps.preCharges[CH.TOTAL]!;
    return;
  }
  ps.preStartCash = 0;
  ps.preStartTax = 0;
  ps.preStartCharges = 0;
}

/**
 * What an HSA pays untaxed this year: the entered healthcare and the Medicare surcharge, which
 * counts as part of the premiums; marketplace premiums are not qualified. Medicare costs count only
 * for an owner of 65 (Publication 969, "Insurance premiums": "if you, the account beneficiary,
 * aren't 65 or older, Medicare premiums for coverage of your spouse … aren't generally qualified").
 * The entered cost on Medicare is not split into premiums and care, so all of it follows that rule.
 * An owner who turns 65 within the period counts as 65.
 */
function qualifiedMedicalYear(ps: PathState, t: number): void {
  const run = ps.run;
  const tb = run.strategies;
  const P = run.personCount;
  let entered = 0;
  let from65 = 0;
  let under65 = 0;
  let owner = -1;
  for (let i = 0; i < P; i++) {
    if (ps.alive[i] !== 1) continue;
    entered += tb.healthcareMedicare[i * run.years + t]!;
    if (ps.early65[i]! < 1) {
      from65 += 1;
      owner = i;
    } else under65 += 1;
  }
  const medicare = (ps.drawdown ? 1 : 0) * entered * ps.cpi[t]! * ps.f + ps.irmaaTotal;
  const all = ps.decision.healthcare * ps.f + ps.irmaaTotal;
  const others = all - medicare;
  const floor = others > 0 ? others : 0;
  const mixed = from65 > 0 && under65 > 0;
  ps.qualifiedMedical = under65 > 0 ? floor : all;
  ps.medicareMedical = mixed ? medicare : 0;
  ps.medicareOwner = mixed ? owner : -1;
  const view = ps.view;
  view.qualifiedMedical = ps.qualifiedMedical;
  view.medicareMedical = ps.medicareMedical;
  view.medicareOwner = ps.medicareOwner;
}

/** Step 3: the view, then the spending decision and the period's need. */
function yearSpending(ps: PathState, t: number): void {
  const view = ps.view;
  const f = ps.f;
  const iy = ps.iy;
  view.t = t;
  view.year = ps.year;
  view.yearFraction = f;
  view.cpi = ps.cpi[t]!;
  view.phase = ps.drawdown ? 1 : 0;
  view.filingStatus = ps.status;
  view.portfolioStart = ps.portfolio;
  view.wages = (ps.grossWages[0]! + ps.grossWages[1]!) / f;
  view.guaranteedIncome = (iy[IY.GUARANTEED]! + ps.ssTotal) / f;
  view.otherIncome = iy[IY.OTHER]! / f;
  view.stockShare = ps.stockShare;
  const decision = ps.decision;
  ps.hooks.decideSpending(view, ps.strategy, decision);
  fillNeedsFor(decision, ps.settle, ps.outcome);
  ps.need = ps.outcome.need;
  qualifiedMedicalYear(ps, t);
  view.bracketTop = ps.taxTable[taxOffset(t, ps.status) + TR.THR0 + ps.run.strategies.orderBracket + 1]! * f;
}

/** Step 3b: RMDs on the prior year-end balance (× f in year 0 inside the function, C36), then the scheduled conversions (C39) or a level rule's. */
function forcedFlows(ps: PathState, t: number): void {
  const run = ps.run;
  const tax = ps.tax;
  const A = run.accountCount;
  const P = run.personCount;
  const treatment = run.treatment;
  const owner = ps.owner;
  const value = ps.value;
  const rmd = ps.rmd;
  let rmdTotal = 0;
  for (let a = 0; a < A; a++) {
    if (treatment[a] !== PRE_TAX) continue;
    const o = owner[a]!;
    if (ps.alive[o] !== 1) continue;
    const spouseAge = P === 2 && ps.alive[1 - o] === 1 ? ps.age[1 - o]! : -1;
    tax.requiredMinimumDistribution(value, a, ps.age[o]!, run.rmdStartAge[o]!, spouseAge, ps.periodMonths, run.rmdTables, rmd);
    rmdTotal += rmd[a]!;
  }
  ps.rmdTotal = rmdTotal;
  ps.convTotal = 0;
  if (!ps.converts) return;
  conversionsYearInto(run.conversions, t, ps.cpi, ps.conv);
  let convTotal = 0;
  const convTake = ps.convTake;
  for (let i = 0; i < P; i++) {
    convTake[i] = 0;
    const amount = ps.conv[i]!;
    if (!(amount > 0)) continue;
    if (ps.alive[i] !== 1) {
      ps.conversionsSkipped += 1;
      continue;
    }
    let room = 0;
    for (let a = 0; a < A; a++) if (treatment[a] === PRE_TAX && owner[a] === i) room += value[a]! - rmd[a]!;
    const take = amount < room ? amount : room;
    if (!(take > 0)) continue;
    for (let a = 0; a < A; a++) {
      if (treatment[a] === PRE_TAX && owner[a] === i) ps.convOut[a] = (take * (value[a]! - rmd[a]!)) / room;
    }
    const target = run.conversions.target[i]!;
    ps.convIn[target] = ps.convIn[target]! + take;
    convTake[i] = take;
    convTotal += take;
  }
  ps.convTotal = convTotal;
  // A level rule: the year's amount of today's dollars, over the household (conversions.ts); never beside a schedule.
  const rule = run.conversionRule;
  if (rule.kind === CONVERSION_RULE.level) {
    ps.fill.c = rule.annual * ps.cpi[t]!;
    handOutConversion(ps, t);
  }
  // Each person's conversion enters the Roth record every year of a plan that converts (0 adds
  // nothing and starts no clock): called every year the function is compiled with the loop, called only in the years of
  // a conversion it would run unoptimized (boxing its doubles) for most of a run.
  for (let i = 0; i < P; i++) addRothConversionFrom(ps.roth, i * RB_REC, convTake, i, ps.year);
}

/** Steps 4 and 5: the withdrawal hook, its contract checks, the record call and the settlement of the year's spending. */
function yearWithdrawals(ps: PathState, t: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const available = ps.available;
  const w = ps.w;
  const decision = ps.decision;
  const outcome = ps.outcome;
  ps.calls = 0;
  const converged = ps.hooks.planWithdrawals(ps.view, decision, ps.assess, w);
  let withdrawn = 0;
  for (let a = 0; a < A; a++) {
    const x = w[a]!;
    if (!(x >= 0) || x > available[a]! + CASH_TOL) {
      throw new EngineInvariantError(
        "withdrawal_out_of_range",
        `the withdrawal hook took ${x} from account ${run.accountIds[a]}, which has ${available[a]} available (plan year ${t}, path ${ps.pathIndex})`,
      );
    }
    // At most what is available (a hook's last ulps above it), stored every time.
    const avail = available[a]!;
    const taken = x > avail ? avail : x;
    w[a] = taken;
    withdrawn += taken;
  }
  ps.withdrawn = withdrawn;
  assessRecord(ps, w);
  const net = ps.record.net;
  const left = ps.availableTotal - withdrawn;
  // Comparisons are made before the choices that use them, and the year's flags are set without a
  // branch: an operation first reached in a year the warm-up never saw (a first shortfall, a first
  // failure) deoptimizes the function, which then runs unoptimized and allocates until it is
  // compiled again.
  const short = net < -CASH_TOL;
  const moneyLeft = left > CASH_TOL;
  if (short && moneyLeft) {
    throw new EngineInvariantError("withdrawal_short", `the withdrawal hook left ${-net} dollars unfunded while ${left} remain available (plan year ${t}, path ${ps.pathIndex})`);
  }
  let yearFlags = 0;
  const withdrew = withdrawn > CASH_TOL;
  const surplusLeft = net > CASH_TOL;
  // A hook that converged can leave a surplus: the rule's own withdrawal of a gross year
  // (strategies-outputs-web §3.6), or an amount above a jump of the net (charges.md §7.3).
  if (withdrew && surplusLeft && !converged) {
    ps.flags |= PATH_FLAG.NOT_CONVERGED;
    ps.notConvergedYears += 1;
    yearFlags |= YEAR_FLAG.NOT_CONVERGED;
  }
  // A record net within the tolerance below 0 is the solver's convergence band (|net| ≤ CASH_TOL,
  // engine-and-returns §3.9): settled as 0, so a funded year carries no shortfall of a few ulps.
  const settle = ps.settle;
  settle.drawdown = ps.drawdown;
  settle.net = net < 0 && net >= -CASH_TOL ? 0 : net;
  settle.rmdTotal = ps.rmdTotal;
  settleSpendingFor(decision, settle, outcome);
  const failed = outcome.failed;
  const belowPlan = outcome.belowPlan;
  const unpaidTax = -net > outcome.need + CASH_TOL;
  const failedBit = YEAR_FLAG.FAILED;
  const belowPlanBit = YEAR_FLAG.BELOW_PLAN;
  const unpaidTaxBit = YEAR_FLAG.UNPAID_TAX;
  const pathBelowPlanBit = PATH_FLAG.BELOW_PLAN;
  yearFlags |= (failed ? failedBit : 0) | (belowPlan ? belowPlanBit : 0) | (unpaidTax ? unpaidTaxBit : 0);
  const firstFailure = ps.failIdx;
  const noFailureYet = firstFailure < 0;
  ps.failIdx = failed && noFailureYet ? t : firstFailure;
  ps.flags |= belowPlan ? pathBelowPlanBit : 0;
  ps.yearFlags = yearFlags;
}

/**
 * Step 5b: whether the year converted, and whether the conversion's tax came from pre-tax money
 * (score.ts `taxFromPreTaxYears`). Both are counted without a branch: a first conversion year would
 * otherwise run code the warm-up never saw.
 */
function noteConversion(ps: PathState, t: number): void {
  if (!ps.converts) return;
  const run = ps.run;
  let liquidLeft = 0;
  let preTax = 0;
  for (let a = 0; a < run.accountCount; a++) {
    const tr = run.treatment[a]!;
    const w = ps.w[a]!;
    const left = ps.available[a]! - w;
    liquidLeft += tr === CASH || tr === TAXABLE ? left : 0;
    preTax += tr === PRE_TAX ? w : 0;
  }
  const reserve = run.strategies.cashReserve * ps.cpi[t]!;
  const converted = ps.convTotal > 0;
  const taxed = ps.record.tax > CASH_TOL;
  const drewPreTax = preTax > CASH_TOL;
  const noneLeft = liquidLeft <= reserve + CASH_TOL;
  ps.convertingYears += converted ? 1 : 0;
  ps.taxFromPreTaxYears += converted && taxed && drewPreTax && noneLeft ? 1 : 0;
}

/** Step 6: the trades (flow and rebalance in one list) and the record call's yields added to basis. */
function applyTrades(ps: PathState, t: number, recorded: boolean): void {
  const run = ps.run;
  const A = run.accountCount;
  const bal = ps.bal;
  const basis = ps.basis;
  const trade = ps.trade;
  const flows = ps.netOut;
  for (let a = 0; a < A; a++) {
    flows[a] = ps.w[a]! + ps.rmd[a]! + ps.convOut[a]! - ps.deposit[a]! - ps.convIn[a]!;
    const taxable = run.treatment[a] === TAXABLE;
    if (!taxable && !recorded) {
      rebalanceSheltered(bal, a * 3, run.weights, (t * A + a) * 3, flows, a);
      continue;
    }
    planTradesFrom(bal, basis, a * 3, run.weights, (t * A + a) * 3, flows, a, run.tradeMode, taxable, true, trade);
    if (recorded) {
      ps.sold[a] = trade.sell[0]! + trade.sell[1]! + trade.sell[2]!;
      ps.bought[a] = trade.buy[0]! + trade.buy[1]! + trade.buy[2]!;
    }
    if (taxable) {
      const yo = a * TY_REC;
      basis[a * 3 + STOCKS] = basis[a * 3 + STOCKS]! + ps.yields[yo + TY.STOCK_BASIS_ADD]!;
      basis[a * 3 + BONDS] = basis[a * 3 + BONDS]! + ps.yields[yo + TY.BOND_BASIS_ADD]!;
    }
  }
}

/**
 * Step 6 continued: the Roth records, the loss carry, the MAGI history and the path warnings. A
 * Roth withdrawal that is not wholly tax- and penalty-free, by a person whose contribution basis
 * was not entered, is noted whole under `WN.ROTH_BASIS_UNKNOWN` (tax-rmd-ss §3.7.3: "the caller
 * notes the withdrawal").
 */
function applyTaxState(ps: PathState): void {
  const run = ps.run;
  const rw = ps.rwScratch;
  for (let i = 0; i < run.personCount; i++) {
    const amount = ps.rothW[i]!;
    if (!(amount > 0)) continue;
    ps.tax.rothWithdraw(ps.roth, i * RB_REC, ps.rothW, ps.early, i, ps.year, rw);
    if (ps.rothBasisUnknown[i] === 1 && rw[RW.TAXABLE]! + rw[RW.PENALTY_BASE]! > 0) noteWarning(ps.wn, WN.ROTH_BASIS_UNKNOWN, amount);
  }
  const taxOut = ps.record.taxResult;
  ps.carry[CARRY.LOSS] = taxOut[TO.LOSS_CARRY_OUT]!;
  ps.carry[CARRY.MAGI_2] = ps.carry[CARRY.MAGI_1]!;
  ps.carry[CARRY.STATUS_2] = ps.carry[CARRY.STATUS_1]!;
  ps.carry[CARRY.STATUS_1] = ps.status;
  ps.carry[CARRY.MAGI_1] = taxOut[TO.MAGI_IRMAA]! / ps.f;
  noteWarning(ps.wn, WN.EARLY_PENALTY, taxOut[TO.PEN10]! + taxOut[TO.PEN20]!);
}

/** Step 6 continued: the surplus deposited in the surplus account at its target weights (C24). */
function saveSurplus(ps: PathState, t: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const bal = ps.bal;
  const surplus = ps.outcome.surplus;
  const sa = run.surplusAccount;
  if (surplus > 0) {
    ps.surplusDeposit[0] = surplus;
    depositAtWeightsFrom(bal, ps.basis, sa * 3, run.weights, (t * A + sa) * 3, ps.surplusDeposit, 0, run.treatment[sa] === TAXABLE);
  }
  let afterTotal = 0;
  for (let k = 0; k < A * 3; k++) afterTotal += bal[k]!;
  ps.afterTotal = afterTotal;
}

/** Step 7: returns and fund costs; bill interest of taxable and cash accounts carried to next year (C17 item 5); `cpi[t + 1]`. */
function yearReturns(ps: PathState, t: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const bal = ps.bal;
  const basis = ps.basis;
  const g = ps.market.growth;
  const gS = g[t * 3 + STOCKS]!;
  const gB = g[t * 3 + BONDS]!;
  const gC = g[t * 3 + BILLS]!;
  const fees = t === 0 ? run.feeFirst : run.fee;
  ps.interestIn = ps.carry[CARRY.BILL_INTEREST]!;
  let interestOut = 0;
  let endTotal = 0;
  let endDeferred = 0;
  for (let a = 0; a < A; a++) {
    const o = a * 3;
    const tr = run.treatment[a]!;
    if ((tr === TAXABLE || tr === CASH) && gC > 1) {
      const interest = (gC - 1) * bal[o + BILLS]!;
      interestOut += interest;
      if (tr === TAXABLE) basis[o + BILLS] = basis[o + BILLS]! + interest;
    }
    const fee = fees[a]!;
    bal[o + STOCKS] = bal[o + STOCKS]! * gS * fee;
    bal[o + BONDS] = bal[o + BONDS]! * gB * fee;
    bal[o + BILLS] = bal[o + BILLS]! * gC * fee;
    const value = bal[o]! + bal[o + 1]! + bal[o + 2]!;
    endTotal += value;
    // Added for every account, 0 for the others: no branch first taken in a rare year.
    endDeferred += tr === PRE_TAX || tr === HSA ? value : 0;
  }
  ps.carry[CARRY.BILL_INTEREST] = interestOut;
  ps.interestOut = interestOut;
  ps.endTotal = endTotal;
  ps.endDeferred = endDeferred;
  ps.cpi[t + 1] = ps.cpi[t]! * ps.market.priceFactor[t]!;
}

/** Step 8: the year recorded; at a first death the basis reset, the rollover and the Roth merge. */
function endYear(ps: PathState, t: number): void {
  const run = ps.run;
  const outcome = ps.outcome;
  const view = ps.view;
  const c0 = ps.cpi[t]!;
  const c1 = ps.cpi[t + 1]!;
  const endTotal = ps.endTotal;
  const endReal = endTotal / c1;
  ps.totalNominal[t] = endTotal;
  ps.totalReal[t] = endReal;
  // The path's ending so far: after the last year, the path's (the same sum and division as the record).
  ps.endNominal = endTotal;
  ps.endReal = endReal;
  if (ps.drawdown) {
    ps.spendingReal[t] = outcome.funded / c0;
    ps.spendReal += outcome.funded / c0;
    ps.shortfallReal += outcome.shortfall / c0;
  }
  ps.taxesReal += ps.record.tax / c0;
  ps.payrollReal += ps.payrollTotal / c0;
  ps.socialSecurityReal += ps.ssTotal / c0;
  ps.convertedReal += ps.convTotal / c0;
  const ch = ps.record.charges;
  ps.irmaaReal += ps.irmaaTotal / c0;
  ps.acaNetReal += (ch[CH.PREMIUM]! - ch[CH.CREDIT]!) / c0;
  ps.stateTaxReal += ch[CH.STATE_TAX]! / c0;
  // A year with a marketplace premium and an income below the poverty line: no credit (charges.md §5.3).
  const below = ch[CH.PREMIUM]! > 0 && ch[CH.FPL_RATIO]! < 1;
  ps.belowPovertyYears += below ? 1 : 0;
  const sc = ps.pathScalars;
  sc[PATH_SCALAR.END_REAL] = endReal;
  sc[PATH_SCALAR.END_NOMINAL] = endTotal;
  sc[PATH_SCALAR.SHORTFALL_REAL] = ps.shortfallReal;
  sc[PATH_SCALAR.TAXES_REAL] = ps.taxesReal;
  sc[PATH_SCALAR.SPEND_REAL] = ps.spendReal;
  sc[PATH_SCALAR.END_DEFERRED_REAL] = ps.endDeferred / c1;
  sc[PATH_SCALAR.SOCIAL_SECURITY_REAL] = ps.socialSecurityReal;
  sc[PATH_SCALAR.CONVERTED_REAL] = ps.convertedReal;
  sc[PATH_SCALAR.IRMAA_REAL] = ps.irmaaReal;
  sc[PATH_SCALAR.ACA_NET_REAL] = ps.acaNetReal;
  sc[PATH_SCALAR.STATE_TAX_REAL] = ps.stateTaxReal;
  // Both candidates are computed before the choice (see yearWithdrawals), and the NaN of an emptied
  // portfolio is `Number.NaN`, read every year: with a constant NaN among its inputs V8 boxed the
  // chosen value (one heap number a year).
  const afterTotal = ps.afterTotal;
  const portfolioReturn = endTotal / afterTotal - 1;
  const noReturn = Number.NaN;
  view.prevPortfolioReturn = afterTotal > 0 ? portfolioReturn : noReturn;
  view.prevInflation = ps.market.priceFactor[t]! - 1;
  view.prevFundedSpend = outcome.funded;
  if (run.personCount === 2) {
    for (let d = 0; d < 2; d++) {
      const s = 1 - d;
      if (ps.deathIdx[d] === t && ps.deathIdx[s]! > t) firstDeath(ps, d, s);
    }
  }
}

/**
 * Caps the year's contributions (seams C26, tax-rmd-ss §3.10) per owner and limit group, with the
 * owner's limits from `contributionLimitsInto` (× f inside, the HSA's months before 65 counted in
 * the period; `family = true`, the plan does not know the coverage tier):
 *
 * - employer plan: the owner's employee amounts to accounts of type `401k` (pre-tax and Roth) to
 *   the deferral limit (with catch-up); the employer amounts to the annual-additions limit less the
 *   employee amount without catch-up (catch-up contributions do not count toward it);
 * - IRA: the owner's employee amounts to `ira` and `roth` accounts to the IRA limit, and the
 *   household's to its gross wages of the period (person 0's first);
 * - HSA: employer first, then employee, to the HSA limit. A married couple whose spouses both
 *   contribute shares one family limit (Pub. 969, "Rules for married people"; § 223(b)(5)): the
 *   parts above each spouse's own age-55 catch-up are cut together, in proportion, to the family
 *   limit for the months either spouse is under 65; each spouse keeps their own catch-up.
 *
 * Within a group every entry is cut in proportion. An employee excess is saved after tax in the
 * surplus account (it is still a cash use and does not reduce wages); an employer excess is
 * dropped. Writes `deposit`, the pre-tax deferrals by person, the Roth contribution basis, the
 * year's totals and `WN.CONTRIBUTION_CAPPED`.
 */
function capContributions(ps: PathState, po: number): void {
  const run = ps.run;
  const tax = ps.tax;
  const ct = run.contributions;
  const C = ct.count;
  const P = run.personCount;
  const gE = ps.groupEmployee;
  const gR = ps.groupEmployer;
  const sE = ps.scaleEmployee;
  const sR = ps.scaleEmployer;
  for (let k = 0; k < 2 * GROUPS; k++) {
    gE[k] = 0;
    gR[k] = 0;
    sE[k] = 1;
    sR[k] = 1;
  }
  ps.preTaxDeferral[0] = 0;
  ps.preTaxDeferral[1] = 0;
  ps.employeeTotal = 0;
  ps.employerTotal = 0;
  ps.contributionExcess = 0;
  if (C === 0) return;
  const employee = ps.employee;
  const employer = ps.employer;
  // Most years of a plan have no contributions any more: nothing to cap, and every amount kept is 0.
  let any = false;
  for (let c = 0; c < C; c++) {
    if (employee[c]! !== 0 || employer[c]! !== 0) any = true;
    ps.employeeKept[c] = 0;
  }
  if (!any) return;
  for (let c = 0; c < C; c++) {
    const o = ct.owner[c]!;
    const g = ct.limit[c]!;
    if (g === LIMIT.NONE || o < 0) continue;
    gE[o * GROUPS + g] = gE[o * GROUPS + g]! + employee[c]!;
    gR[o * GROUPS + g] = gR[o * GROUPS + g]! + employer[c]!;
  }
  const lim = ps.limits;
  const hsaLimit = ps.hsaLimit;
  const hsaCatchUp = ps.hsaCatchUp;
  const hsaFamily = ps.hsaFamily;
  const hsaWanted = ps.hsaWanted;
  let wagesLeft = ps.grossWages[0]! + ps.grossWages[1]!;
  for (let i = 0; i < 2; i++) {
    hsaLimit[i] = 0;
    hsaCatchUp[i] = 0;
    hsaFamily[i] = 0;
    hsaWanted[i] = 0;
  }
  for (let i = 0; i < P; i++) {
    let any = false;
    for (let g = 1; g < GROUPS; g++) if (gE[i * GROUPS + g]! > 0 || gR[i * GROUPS + g]! > 0) any = true;
    if (!any) continue;
    const months = hsaMonthsBefore65(run.birthIndex[i]!, ps.periodStart, ps.periodMonths);
    tax.contributionLimitsInto(ps.progTable, po, ps.age[i]!, ps.periodMonths, true, months, lim);
    // The deferral limit without catch-up: the same limits at an age that has none.
    const base = ps.age[i]! < FIRST_CATCH_UP_AGE ? lim : ps.limitsBase;
    if (base !== lim) tax.contributionLimitsInto(ps.progTable, po, 0, ps.periodMonths, true, months, base);
    // Employer plan.
    // Every limit is read, and every comparison made, before a value-dependent choice, so that the
    // choices hold only values already computed: an operation first reached in a choice the warm-up
    // never took (a contribution first capped) deoptimizes the function, which then runs unoptimized
    // and allocates until it is compiled again. The same values are chosen.
    let k = i * GROUPS + LIMIT.EMPLOYER_PLAN;
    let e = gE[k]!;
    const r = gR[k]!;
    const deferral = lim[CL.EMPLOYEE_DEFERRAL]!;
    const deferralBase = base[CL.EMPLOYEE_DEFERRAL]!;
    const ecap = e < deferral ? e : deferral;
    const counted = ecap < deferralBase ? ecap : deferralBase;
    const room = lim[CL.ANNUAL_ADDITIONS]! - counted;
    const roomLeft = room > 0 ? room : 0;
    const rcap = r < room ? r : roomLeft;
    if (e > 0) sE[k] = ecap / e;
    if (r > 0) sR[k] = rcap / r;
    // IRA.
    k = i * GROUPS + LIMIT.IRA;
    e = gE[k]!;
    if (e > 0) {
      const iraLimit = lim[CL.IRA]!;
      const wagesLeftPos = wagesLeft > 0 ? wagesLeft : 0;
      const ira = iraLimit < wagesLeft ? iraLimit : wagesLeftPos;
      const cap = e < ira ? e : ira;
      sE[k] = cap / e;
      wagesLeft -= cap;
    }
    // HSA: the owner's limit (with the catch-up from 55), and its family part without the catch-up.
    k = i * GROUPS + LIMIT.HSA;
    const hsaOwn = lim[CL.HSA]!;
    const hsaBase = base[CL.HSA]!;
    const hsa = hsaOwn > 0 ? hsaOwn : 0;
    const family = hsaBase > 0 ? hsaBase : 0;
    hsaLimit[i] = hsa;
    hsaCatchUp[i] = hsa - family;
    hsaFamily[i] = family;
    hsaWanted[i] = gE[k]! + gR[k]!;
  }
  // A married couple shares one family limit (Pub. 969, "Rules for married people"; § 223(b)(5)):
  // while both spouses contribute (both are eligible individuals) and file jointly, the parts of
  // their HSA amounts above their own catch-ups are cut together to the family limit for the
  // months either is under 65, in proportion to the amounts entered (the household's division).
  if (P === 2 && ps.status === 1 && hsaWanted[0]! > 0 && hsaWanted[1]! > 0) {
    let shared = 0;
    const f0 = hsaFamily[0]!;
    const f1 = hsaFamily[1]!;
    const family = f0 > f1 ? f0 : f1;
    for (let i = 0; i < 2; i++) {
      const wanted = hsaWanted[i]!;
      const limit = hsaLimit[i]!;
      const catchUp = hsaCatchUp[i]!;
      const x = wanted < limit ? wanted : limit;
      const c = x < catchUp ? x : catchUp;
      hsaCatchUp[i] = c;
      hsaWanted[i] = x - c;
      shared += x - c;
    }
    if (shared > family) {
      const scale = family / shared;
      for (let i = 0; i < 2; i++) hsaLimit[i] = hsaCatchUp[i]! + hsaWanted[i]! * scale;
    }
  }
  for (let i = 0; i < P; i++) {
    const k = i * GROUPS + LIMIT.HSA;
    const e = gE[k]!;
    const r = gR[k]!;
    const hsa = hsaLimit[i]!;
    const hr = r < hsa ? r : hsa;
    const hsaLeft = hsa - hr;
    const he = e < hsaLeft ? e : hsaLeft;
    if (e > 0) sE[k] = he / e;
    if (r > 0) sR[k] = hr / r;
  }
  let excess = 0;
  let dropped = 0;
  for (let c = 0; c < C; c++) {
    const o = ct.owner[c]!;
    const g = ct.limit[c]!;
    const owned = o >= 0;
    const limited = g !== LIMIT.NONE && owned;
    const k = owned ? o * GROUPS + g : 0;
    const groupE = sE[k]!;
    const groupR = sR[k]!;
    const scaleE = limited ? groupE : 1;
    const scaleR = limited ? groupR : 1;
    const e0 = employee[c]!;
    const r0 = employer[c]!;
    const e = e0 * scaleE;
    const r = r0 * scaleR;
    excess += e0 - e;
    dropped += r0 - r;
    const a = ct.account[c]!;
    ps.deposit[a] = ps.deposit[a]! + e + r;
    ps.employeeTotal += e0;
    ps.employerTotal += r;
    ps.employeeKept[c] = e;
    const kind = ct.kind[c]!;
    if (kind === CONTRIB.PRE_TAX && owned) ps.preTaxDeferral[o] = ps.preTaxDeferral[o]! + e;
    else if (kind === CONTRIB.ROTH && owned) addRothContributionFrom(ps.roth, o * RB_REC, ps.employeeKept, c, ps.year);
  }
  // The employee excess goes to the surplus account; added every year (0 when nothing was capped,
  // which leaves the deposit as it was: it is never −0), so the year a cap first binds runs the
  // compiled code.
  const sa = run.surplusAccount;
  ps.deposit[sa] = ps.deposit[sa]! + excess;
  ps.contributionExcess = excess;
  noteWarning(ps.wn, WN.CONTRIBUTION_CAPPED, excess + dropped);
}

/**
 * The end of a year in which person `d` died and `s` lives on (seams C19, tax-rmd-ss §3.7.3): the
 * basis of every taxable holding moves toward its value, `basis += share × (value − basis)` (1 for
 * the decedent's own account, the joint share of `prepare` for a joint account, 0 for the
 * survivor's own), up or down; every account the decedent owned passes to the survivor; the
 * survivor's Roth record absorbs the decedent's, and with it an unknown contribution basis.
 */
function firstDeath(ps: PathState, d: number, s: number): void {
  const run = ps.run;
  const A = run.accountCount;
  const bal = ps.bal;
  const basis = ps.basis;
  const owner = ps.owner;
  for (let a = 0; a < A; a++) {
    if (run.treatment[a] === TAXABLE) {
      const share = owner[a] === d ? run.ownStepUp : owner[a] === -1 ? run.jointStepUp : 0;
      if (share > 0) {
        for (let j = 0; j < 3; j++) {
          const k = a * 3 + j;
          basis[k] = basis[k]! + share * (bal[k]! - basis[k]!);
        }
      }
    }
    if (owner[a] === d) owner[a] = s;
  }
  mergeRothAtDeath(ps.roth, s * RB_REC, d * RB_REC);
  if (ps.rothBasisUnknown[d] === 1) ps.rothBasisUnknown[s] = 1;
}

function recordFlows(ps: PathState, detail: PathDetail, t: number): void {
  const yearFlags = ps.yearFlags;
  const withdrawn = ps.withdrawn;
  const run = ps.run;
  const A = run.accountCount;
  const P = run.personCount;
  const yo = t * YR_REC;
  const yr = detail.year;
  yr[yo + YR.YEAR_FRACTION] = ps.f;
  yr[yo + YR.CPI_START] = ps.cpi[t]!;
  yr[yo + YR.PHASE] = ps.drawdown ? 1 : 0;
  yr[yo + YR.FILING_STATUS] = ps.status;
  yr[yo + YR.ASSESS_CALLS] = ps.calls;
  yr[yo + YR.FLAGS] = yearFlags;
  yr[yo + YR.CASH_INCOME] = ps.cashIncome;
  yr[yo + YR.EMPLOYEE] = ps.employeeTotal;
  yr[yo + YR.EMPLOYER] = ps.employerTotal;
  yr[yo + YR.CONTRIBUTION_EXCESS] = ps.contributionExcess;
  yr[yo + YR.RMD_TOTAL] = ps.rmdTotal;
  yr[yo + YR.WITHDRAWAL_TOTAL] = withdrawn;
  yr[yo + YR.CONVERSIONS] = ps.convTotal;
  yr[yo + YR.TAX] = ps.record.tax;
  yr[yo + YR.OTHER_CHARGES] = ps.record.otherCharges;
  yr[yo + YR.NET] = ps.record.net;
  yr[yo + YR.PAYROLL] = ps.payrollTotal;
  yr[yo + YR.PORTFOLIO_START] = ps.portfolio;
  yr[yo + YR.STOCK_SHARE] = ps.stockShare;
  yr[yo + YR.TAX_BASELINE] = ps.taxBaseline;
  yr[yo + YR.PRE_START_CASH] = ps.preStartCash;
  yr[yo + YR.CHARGES_BASELINE] = ps.otherBaseline;
  yr[yo + YR.IRMAA_MAGI] = ps.irmaaMagi;
  for (let i = 0; i < P; i++) {
    detail.alive[t * P + i] = ps.alive[i]!;
    detail.age[t * P + i] = ps.age[i]!;
  }
  detail.income.set(ps.iy, t * IY_REC);
  detail.socialSecurity.set(ps.so, t * SO_REC);
  detail.payroll.set(ps.payroll, t * PT_REC);
  detail.taxIn.set(ps.taxIn, t * TAX_IN);
  detail.taxOut.set(ps.record.taxResult, t * TAX_OUT);
  detail.chargeIn.set(ps.chargeIn, t * CI_REC);
  detail.charges.set(ps.record.charges, t * CH_REC);
  if (t === run.incomes.preStart.t) detail.preCharges.set(ps.preCharges);
  detail.yields.set(ps.yields, t * A * TY_REC);
  const d = ps.decision;
  const o = ps.outcome;
  const so = t * SP_REC;
  const sp = detail.spending;
  sp[so + SP.SPEND] = d.spend;
  sp[so + SP.FLOOR] = d.floor;
  sp[so + SP.LUMP] = d.lump;
  sp[so + SP.LUMP_FLOOR] = d.lumpFloor;
  sp[so + SP.HEALTHCARE] = d.healthcare;
  sp[so + SP.GROSS] = d.gross;
  sp[so + SP.PLANNED] = d.planned;
  sp[so + SP.RULE] = d.rule;
  sp[so + SP.NEED] = o.need;
  sp[so + SP.FLOOR_NEED] = o.floorNeed;
  sp[so + SP.PLANNED_NEED] = o.plannedNeed;
  sp[so + SP.FUNDED] = o.funded;
  sp[so + SP.SHORTFALL] = o.shortfall;
  sp[so + SP.SURPLUS] = o.surplus;
  const sa = run.surplusAccount;
  for (let a = 0; a < A; a++) {
    const ao = (t * A + a) * AC_REC;
    const ac = detail.account;
    ac[ao + AC.START] = ps.value[a]!;
    ac[ao + AC.RMD] = ps.rmd[a]!;
    ac[ao + AC.WITHDRAWAL] = ps.w[a]!;
    ac[ao + AC.CONV_OUT] = ps.convOut[a]!;
    ac[ao + AC.CONV_IN] = ps.convIn[a]!;
    ac[ao + AC.DEPOSIT] = ps.deposit[a]!;
    ac[ao + AC.SURPLUS] = a === sa ? o.surplus : 0;
    ac[ao + AC.GAIN] = ps.gain[a]!;
    ac[ao + AC.AVAILABLE] = ps.available[a]!;
    ac[ao + AC.OWNER] = ps.owner[a]!;
    ac[ao + AC.SOLD] = ps.sold[a]!;
    ac[ao + AC.BOUGHT] = ps.bought[a]!;
  }
  // The balances after the year's trades and the surplus deposit, before returns.
  detail.afterTrades.set(ps.bal, t * A * 3);
}

function recordEnd(ps: PathState, detail: PathDetail, t: number): void {
  const interestIn = ps.interestIn;
  const interestOut = ps.interestOut;
  const endTotal = ps.endTotal;
  const A = ps.run.accountCount;
  const yo = t * YR_REC;
  detail.year[yo + YR.CPI_END] = ps.cpi[t + 1]!;
  detail.year[yo + YR.INTEREST_CARRIED_IN] = interestIn;
  detail.year[yo + YR.INTEREST_CARRIED_OUT] = interestOut;
  detail.year[yo + YR.AFTER_TRADES_TOTAL] = ps.afterTotal;
  detail.year[yo + YR.END_TOTAL] = endTotal;
  detail.year[yo + YR.END_TOTAL_REAL] = ps.totalReal[t]!;
  detail.end.set(ps.bal, t * A * 3);
  detail.endBasis.set(ps.basis, t * A * 3);
}
