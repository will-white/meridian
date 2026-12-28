// Colorado's income tax for the independent calculator: my own transcription of the figures of
// r5.md §2.7, not a copy of packages/retirement/data, and written without reading
// packages/retirement/src/tax/charges/.
//
// Sources, retrieved 2026-12-24:
// - Rates: DR 1098 (11/17/26), "2027 Colorado Withholding Worksheet for Employers", Withholding Table
//   (tax.colorado.gov/sites/default/files/2026-11/DR_1098_2027.pdf, SHA-256
//   afd0c3acf4003d51022c06e053ce0bd1e7fe239953b7f909c0d8b63baa380363). A withholding form, not the statute.
// - Subtractions: "Income Tax Topics: Social Security, Pensions and Annuities"
//   (tax.colorado.gov/income-tax-topics-social-security-pensions-and-annuities).
// - Base and the deduction addback: "Individual Income Tax Guide", Parts 2 and 3
//   (tax.colorado.gov/individual-income-tax-guide).

import type { Filing } from "./law.js";

/** Lower bound, tax at that bound (column D of the form) and rate above it, from 2027; one table for every filing status, not indexed. */
const BRACKETS_2027: ReadonlyArray<readonly [from: number, below: number, rate: number]> = [
  [0, 0, 0.037],
  [25_000, 925, 0.042],
  [100_000, 4_075, 0.044],
  [500_000, 21_675, 0.074],
  [750_000, 40_175, 0.079],
  [1_000_000, 59_925, 0.084],
];

export function coloradoSchedule(taxable: number): number {
  let tax = 0;
  for (const [from, below, rate] of BRACKETS_2027) if (taxable > from) tax = below + (taxable - from) * rate;
  return tax;
}

/** Federal AGI at which someone aged 55 to 64 loses the full Social Security subtraction (kept AT the limit). */
export const SS_FULL_AGI: Readonly<Record<Filing, number>> = { single: 75_000, joint: 95_000 };
/** Federal AGI above which most of the federal deduction is added back. */
export const ADDBACK_AGI = 300_000;
const DEDUCTION_KEPT: Readonly<Record<Filing, number>> = { single: 1_000, joint: 2_000 };

export interface CoPerson {
  /** Age at the end of the tax year. */
  readonly age: number;
  /** Gross Social Security of the year. */
  readonly benefits: number;
  /** Taxable IRA and pension income: RMDs, withdrawals and conversions of this person's own accounts. */
  readonly retirementIncome: number;
}

export interface CoTax {
  readonly base: number;
  readonly additions: number;
  readonly socialSecuritySubtraction: number;
  readonly retirementSubtraction: number;
  readonly taxable: number;
  readonly tax: number;
}

export function coloradoTax(x: {
  readonly filing: Filing;
  readonly agi: number;
  readonly federalTaxableIncome: number;
  /** The federal standard deduction claimed, the additions for age included; not the senior deduction. */
  readonly standardDeduction: number;
  readonly taxableBenefits: number;
  readonly people: readonly CoPerson[];
}): CoTax {
  const additions = x.agi > ADDBACK_AGI ? Math.max(0, x.standardDeduction - DEDUCTION_KEPT[x.filing]) : 0;
  const gross = x.people.reduce((sum, p) => sum + p.benefits, 0);
  let socialSecuritySubtraction = 0;
  let retirementSubtraction = 0;
  for (const p of x.people) {
    if (p.age < 55) continue;
    const cap = p.age >= 65 ? 24_000 : 20_000;
    const taxedBenefits = gross > 0 ? (x.taxableBenefits * p.benefits) / gross : 0;
    const uncapped = p.age >= 65 || x.agi <= SS_FULL_AGI[x.filing];
    const ss = uncapped ? taxedBenefits : Math.min(taxedBenefits, cap);
    socialSecuritySubtraction += ss;
    // What the Social Security subtraction used up is gone; each spouse has their own cap.
    retirementSubtraction += Math.min(p.retirementIncome, Math.max(0, cap - ss));
  }
  const taxable = Math.max(0, x.federalTaxableIncome + additions - socialSecuritySubtraction - retirementSubtraction);
  return { base: x.federalTaxableIncome, additions, socialSecuritySubtraction, retirementSubtraction, taxable, tax: coloradoSchedule(taxable) };
}
