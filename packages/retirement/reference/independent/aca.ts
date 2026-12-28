// The marketplace premium and the premium tax credit for the independent calculator: my own
// transcription of the figures of r5.md §2.6, not a copy of packages/retirement/data, and written
// without reading packages/retirement/src/tax/charges/.
//
// Sources, retrieved 2026-12-24:
// - Applicable percentages 2027: Rev. Proc. 2026-26, section 3.01 (www.irs.gov/pub/irs-drop/rp-26-26.pdf,
//   SHA-256 b3ce6c8c10450371df5c07921de4c32c8e8ceff79fa57a42e6362c09e727ed60).
// - Poverty guidelines 2026, which judge coverage year 2027: aspe.hhs.gov/topics/poverty-economic-mobility/
//   poverty-guidelines (SHA-256 aa844e60b8bc3b0dd1af114acb7ba013a6c03d64709aa8a5fb3e018a6df08eb7).
// - Age curve: CMS "State Specific Age Curve Variations", default column (statespecagecrv053117.pdf as linked
//   by CMS, SHA-256 08b09f2824b04626b93cdcb5964a6ea068fcba5bce5e38a0f0ea9f92c7f28720). Colorado uses the default.
// - Who may have the credit, household income and the 400% limit: IRS "Questions and answers on the
//   Premium Tax Credit", Q7, Q8 and Q24.

export const ACA_LAST_YEAR = 2027;

const FIRST_PERSON_2027 = 15_960;
const EACH_FURTHER_2027 = 5_680;

/** The poverty line for coverage year `year`: both parts times F, each to the nearest 10. */
export function povertyLine(year: number, householdSize: number, factor: number): number {
  if (year < ACA_LAST_YEAR) throw new RangeError(`no poverty guideline transcribed for ${year}`);
  const f = year === ACA_LAST_YEAR ? 1 : factor;
  const ten = (v: number): number => Math.floor((v * f) / 10 + 0.5) * 10;
  return ten(FIRST_PERSON_2027) + (householdSize - 1) * ten(EACH_FURTHER_2027);
}

/** The share of income a household pays for the benchmark plan, or undefined where there is no credit. */
export function applicableShare(ratio: number): number | undefined {
  if (ratio < 1 || ratio > 4) return undefined;
  if (ratio < 1.33) return 0.0215;
  const line = (from: number, to: number, a: number, b: number): number => a + ((b - a) * (ratio - from)) / (to - from);
  if (ratio < 1.5) return line(1.33, 1.5, 0.0323, 0.043);
  if (ratio < 2) return line(1.5, 2, 0.043, 0.0678);
  if (ratio < 2.5) return line(2, 2.5, 0.0678, 0.0866);
  if (ratio < 3) return line(2.5, 3, 0.0866, 0.1022);
  return 0.1022;
}

/** The incomes, as multiples of the poverty line, where the credit jumps instead of moving smoothly. */
export const CREDIT_JUMPS: readonly number[] = [1, 1.33, 4];

const AGE_CURVE: Readonly<Record<number, number>> = { 61: 2.81, 62: 2.873, 63: 2.952, 64: 3.0 };

export function ageFactor(age: number): number {
  const v = AGE_CURVE[Math.min(64, age)];
  if (v === undefined) throw new RangeError(`no age factor transcribed for age ${age}`);
  return v;
}

/**
 * The age an insurer rates a calendar-year policy on: the age on 1 January, when it is issued or
 * renewed. The birthday of the year is still to come, in January too (only a birth on 1 January
 * itself would differ, and the plan knows the month, not the day; r5.md §2.9, corrected in C2).
 */
export const ratingAge = (year: number, birthYear: number): number => year - birthYear - 1;

export interface CoveredPerson {
  /** Months of the year on a marketplace plan, counted from January. */
  readonly months: number;
  /** Dollars a month in this year's prices. */
  readonly benchmark: number;
  readonly enrolled: number;
}

export interface AcaYear {
  readonly months: number;
  readonly premium: number;
  readonly credit: number;
  readonly povertyLine: number;
  readonly ratio: number;
  readonly share: number | undefined;
}

/** The year month by month: each month's own family of covered people, and one twelfth of the contribution. */
export function acaYear(covered: readonly CoveredPerson[], householdIncome: number, line: number): AcaYear {
  const ratio = householdIncome / line;
  const share = applicableShare(ratio);
  let months = 0;
  let premium = 0;
  let credit = 0;
  for (let month = 1; month <= 12; month++) {
    const here = covered.filter((c) => month <= c.months);
    if (here.length === 0) continue;
    months++;
    const benchmark = here.reduce((sum, c) => sum + c.benchmark, 0);
    const enrolled = here.reduce((sum, c) => sum + c.enrolled, 0);
    premium += enrolled;
    if (share !== undefined) credit += Math.min(enrolled, Math.max(0, benchmark - (share * householdIncome) / 12));
  }
  return { months, premium, credit, povertyLine: line, ratio, share };
}
