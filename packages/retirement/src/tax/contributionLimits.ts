/**
 * Contribution limits (tax-rmd-ss §3.10, decisions 41 and 42; seams C26; plan decision 5).
 *
 * `contributionLimitsInto` reads one program record (`p` at offset `o`, filled by `fillPathTables`
 * with the year's published or indexed limits) and writes one owner's limits for the plan year's
 * period into a `CL` record. Ages are whole years attained by 31 December (`year − birthYear`,
 * decision 27). The loop calls it through `TAX_FUNCTIONS`: an out record, never a returned number,
 * as the engine's hook rule asks (engine-and-returns §4; V8 boxes a double returned from a call it
 * does not inline). The scalar functions below give the same figures one at a time, for previews,
 * the resolver and tests.
 *
 * The period rule (C14, C26 "× f in year 0") is applied here, not by the caller: with
 * `f = periodMonths / 12` (the convention of `TI.YEAR_FRACTION`: a value outside (0, 1) means a full
 * year) the deferral, annual-additions and IRA limits are the full-year limit × `f`, and the HSA
 * limit counts the months of the period before the month the owner turns 65
 * (`hsaMonthsBefore65`), which in year 0 is the same as `f` × the share of the period before 65.
 * The area design's formula `clamp(birthIndex + 780 − 12 × year, 0, 12)` counts calendar months
 * and then × `f`; for an owner who turns 65 inside a partial first year that counts the months
 * from January twice, so the months are counted inside the period instead (equal for every full
 * year).
 *
 * `contributionLimit` is the allocating form for the resolver's `contribution_over_limit` warning
 * (and `PlannerEnv.contributionLimit`): the same formulas on a published year's record, in cents.
 */

import { dollarsToCentsBigInt } from "../units.js";
import { compileTaxLaw, fillYearAtFactors } from "./compile.js";
import { CL as CL_, CL_REC as CL_REC_, PR as PR_, PROG_REC as PROG_REC_, TAX_REC as TAX_REC_ } from "./layout.js";
import { MONTHS_65 as MONTHS_65_ } from "./penalties.js";
import { loadTaxData, type TaxData } from "./taxData.js";

// This module's own constants: V8 folds them into compiled code, which it does not do with an imported binding.
const CL = CL_, CL_REC = CL_REC_, PR = PR_, PROG_REC = PROG_REC_, TAX_REC = TAX_REC_, MONTHS_65 = MONTHS_65_;

/**
 * One owner's limits for the period into `out` (`CL`):
 * - `EMPLOYEE_DEFERRAL`: `DEFERRAL` plus the catch-up (`CATCHUP6063` at 60 to 63, else `CATCHUP50`
 *   from 50), × `f`; one limit for all of the owner's accounts of type `401k`, pre-tax and Roth;
 * - `ANNUAL_ADDITIONS`: `ANNUAL_ADD` (employee plus employer, catch-up excluded), × `f`;
 * - `IRA`: `IRA` plus `IRA_CATCHUP` from 50, × `f`, for the owner's `ira` and `roth` accounts (the
 *   caller also caps it at the household's wages of the period; no income test, §8.2
 *   `ira_deduction_limits`);
 * - `HSA`: (`HSA_FAMILY` or `HSA_SELF`, plus `HSA_CATCHUP` from 55) × `hsaMonths / 12`, where
 *   `hsaMonths` counts months of this period before 65 (`hsaMonthsBefore65`). The plan does not
 *   know the coverage tier, so the engine passes `family = true`. This is one owner's limit; for a
 *   married couple the family part is one limit for both spouses (Pub. 969, "Rules for married
 *   people": the family limit "is split equally between the spouses unless you agree on a
 *   different division"; each spouse's catch-up from 55 is their own, § 223(b)(3), (b)(5)), and
 *   the loop's `capContributions` shares it between the two HSAs (tax-02 of the Stage A review).
 * Allocates nothing.
 */
export function contributionLimitsInto(p: Float64Array, o: number, age: number, f: number, family: boolean, hsaMonths: number, out: Float64Array): void {
  FRACTION[0] = f > 0 && f < 1 ? f : 1;
  limitsInto(p, o, age, FRACTION, family, hsaMonths, out);
}

/**
 * `contributionLimitsInto` with the year fraction given as the period's months (1 to 12; 12 is a
 * full year): the form the year loop calls through `TAX_FUNCTIONS.contributionLimitsInto`, which
 * passes no double (V8 boxes one passed to a call it does not inline); `periodMonths / 12` is the
 * loop's f, so the operations and the values are the same.
 */
export function contributionLimitsFrom(p: Float64Array, o: number, age: number, periodMonths: number, family: boolean, hsaMonths: number, out: Float64Array): void {
  FRACTION[0] = periodMonths > 0 && periodMonths < 12 ? periodMonths / 12 : 1;
  limitsInto(p, o, age, FRACTION, family, hsaMonths, out);
}

/** Scratch: the year fraction `g` of the call in progress. */
const FRACTION = new Float64Array(1);

/** The first age with any catch-up contribution: below it the limits are those without one. */
export const FIRST_CATCH_UP_AGE = 50;

/** The computation of both forms, with the year fraction in `fraction[0]` (in (0, 1], already normalized). */
function limitsInto(p: Float64Array, o: number, age: number, fraction: Float64Array, family: boolean, hsaMonths: number, out: Float64Array): void {
  const g = fraction[0]!;
  const catchUp = age >= 60 && age <= 63 ? p[o + PR.CATCHUP6063]! : age >= FIRST_CATCH_UP_AGE ? p[o + PR.CATCHUP50]! : 0;
  out[CL.EMPLOYEE_DEFERRAL] = (p[o + PR.DEFERRAL]! + catchUp) * g;
  out[CL.ANNUAL_ADDITIONS] = p[o + PR.ANNUAL_ADD]! * g;
  out[CL.IRA] = (p[o + PR.IRA]! + (age >= FIRST_CATCH_UP_AGE ? p[o + PR.IRA_CATCHUP]! : 0)) * g;
  const hsaBase = family ? p[o + PR.HSA_FAMILY]! : p[o + PR.HSA_SELF]!;
  out[CL.HSA] = ((hsaBase + (age >= 55 ? p[o + PR.HSA_CATCHUP]! : 0)) * hsaMonths) / 12;
}

/**
 * The months of a period before the month the owner turns 65 (Medicare; no HSA contributions from
 * then on): `clamp(birthIndex + 780 − periodStart, 0, periodMonths)`, with the month numbers of
 * clock.ts (`birthIndex` from `birthMonthIndex`).
 */
export function hsaMonthsBefore65(birthIndex: number, periodStart: number, periodMonths: number): number {
  const m = birthIndex + MONTHS_65 - periodStart;
  return m <= 0 ? 0 : m >= periodMonths ? periodMonths : m;
}

// ---------------------------------------------------------------------------------------------
// The scalar forms (tax-rmd-ss §4.1), on one scratch record: previews, the resolver and tests.

const SCRATCH = new Float64Array(CL_REC);

/** `CL.EMPLOYEE_DEFERRAL` of `contributionLimitsInto`. */
export function employeeDeferralLimit(p: Float64Array, o: number, age: number, f: number): number {
  contributionLimitsInto(p, o, age, f, true, 0, SCRATCH);
  return SCRATCH[CL.EMPLOYEE_DEFERRAL]!;
}

/** `CL.ANNUAL_ADDITIONS` of `contributionLimitsInto`. */
export function annualAdditionsLimit(p: Float64Array, o: number, f: number): number {
  contributionLimitsInto(p, o, 0, f, true, 0, SCRATCH);
  return SCRATCH[CL.ANNUAL_ADDITIONS]!;
}

/** `CL.IRA` of `contributionLimitsInto`. */
export function iraLimit(p: Float64Array, o: number, age: number, f: number): number {
  contributionLimitsInto(p, o, age, f, true, 0, SCRATCH);
  return SCRATCH[CL.IRA]!;
}

/** `CL.HSA` of `contributionLimitsInto` (`monthsBefore65` from `hsaMonthsBefore65`). */
export function hsaLimit(p: Float64Array, o: number, age: number, family: boolean, monthsBefore65: number): number {
  contributionLimitsInto(p, o, age, 1, family, monthsBefore65, SCRATCH);
  return SCRATCH[CL.HSA]!;
}

// ---------------------------------------------------------------------------------------------
// contributionLimit: the allocating form, in cents

export type ContributionLimitKind = "employer_plan" | "ira" | "hsa_family";

const PROGRAM_RECORDS = new WeakMap<TaxData, Map<number, Float64Array>>();

/** The program record of a published year (current law, nothing indexed), cached per data bundle. */
function publishedProgram(data: TaxData, year: number): Float64Array {
  let byYear = PROGRAM_RECORDS.get(data);
  if (!byYear) {
    byYear = new Map();
    PROGRAM_RECORDS.set(data, byYear);
  }
  let prog = byYear.get(year);
  if (!prog) {
    const law = compileTaxLaw(data, { startYear: year, years: 1, ruleSetId: "current_law" });
    prog = new Float64Array(PROG_REC);
    fillYearAtFactors(law, 0, 1, 1, 0, new Float64Array(2 * TAX_REC), prog);
    byYear.set(year, prog);
  }
  return prog;
}

/**
 * The full-year limit in cents for an owner of `age` (attained by year end) in a published tax
 * year: `employer_plan` is the deferral limit, `ira` the IRA limit, `hsa_family` the family HSA
 * limit with the age-55 catch-up and no proration; `null` for a year before the first or after the
 * last published year. A pending limit (decision 42) is the carried amount the year file holds.
 */
export function contributionLimit(year: number, age: number, kind: ContributionLimitKind, data: TaxData = loadTaxData()): bigint | null {
  if (!Number.isInteger(year)) throw new RangeError(`year must be an integer, got ${year}`);
  if (!Number.isInteger(age) || age < 0) throw new RangeError(`age must be a whole number of years, got ${age}`);
  if (year < data.firstTaxYear || year > data.lastPublishedYear) return null;
  const out = new Float64Array(CL_REC);
  contributionLimitsInto(publishedProgram(data, year), 0, age, 1, true, 12, out);
  return dollarsToCentsBigInt(out[kind === "employer_plan" ? CL.EMPLOYEE_DEFERRAL : kind === "ira" ? CL.IRA : CL.HSA]!);
}
