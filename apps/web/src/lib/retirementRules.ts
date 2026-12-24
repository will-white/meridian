import type { FederalYearRecord, RetirementRulesView } from "@meridian/shared";
import { countText } from "./retirementFormat.js";

/**
 * The Rules page's rows (seams C42). The year files hold rates and whole-dollar amounts as the
 * published tables print them, so these are formatted as data, not computed with.
 */

/** A rate of a published table: 0.062 → "6.2%", 0.0145 → "1.45%". */
export function rateText(rate: number): string {
  return `${Number((rate * 100).toFixed(4))}%`;
}

export function dollarsText(dollars: number): string {
  return `$${countText(dollars)}`;
}

/** The ordinary brackets: each rate with the taxable income it starts at. */
export function bracketRows(y: FederalYearRecord): Array<{ rate: string; single: string; joint: string }> {
  return y.ordinary.rates.map((rate, i) => ({ rate: rateText(rate), single: dollarsText(y.ordinary.thresholds.single[i]!), joint: dollarsText(y.ordinary.thresholds.mfj[i]!) }));
}

/** The ordinary rates of the newest published table, in order: what names a bracket in the settings. */
export function bracketRates(rules: Pick<RetirementRulesView, "years"> | undefined): readonly number[] | undefined {
  return rules?.years[rules.years.length - 1]?.ordinary.rates;
}

/** The amounts that depend on the filing status. */
export function statusRows(y: FederalYearRecord): Array<{ label: string; single: string; joint: string }> {
  const row = (label: string, v: { single: number; mfj: number }) => ({ label, single: dollarsText(v.single), joint: dollarsText(v.mfj) });
  const [zero, fifteen, twenty] = y.capitalGains.rates.map(rateText);
  return [
    row("Standard deduction", y.standardDeduction),
    row("Added at 65, per person", y.additionalAged),
    row(`Senior deduction (${dollarsText(y.seniorDeduction.amountPerPerson)} at ${y.seniorDeduction.minAge}) shrinks by ${rateText(y.seniorDeduction.phaseoutRate)} of income above`, y.seniorDeduction.phaseoutStart),
    row(`Long-term gains taxed at ${zero} up to`, y.capitalGains.zeroRateMax),
    row(`Long-term gains taxed at ${fifteen} up to, ${twenty} above`, y.capitalGains.fifteenRateMax),
    row(`Net investment income tax (${rateText(y.niit.rate)}) above`, y.niit.threshold),
    row(`Social Security: up to ${rateText(y.socialSecurityTaxation.rate1)} taxable above`, y.socialSecurityTaxation.base1),
    row(`Social Security: up to ${rateText(y.socialSecurityTaxation.maxShare)} taxable above`, y.socialSecurityTaxation.base2),
    row(`Additional Medicare tax (${rateText(y.payroll.additionalMedicareRate)}) above`, y.payroll.additionalMedicareThreshold),
  ];
}

/** The amounts that are the same for every filer. */
export function flatRows(y: FederalYearRecord): Array<{ label: string; value: string; pending: boolean }> {
  const c = y.contributionLimits;
  const limit = (label: string, field: Exclude<keyof typeof c, "pending">) => ({ label, value: dollarsText(c[field]), pending: (c.pending as readonly string[]).includes(field) });
  const fact = (label: string, value: string) => ({ label, value, pending: false });
  return [
    limit("401(k) deferral", "employeeDeferral"),
    limit("401(k) catch-up from 50", "catchUp50"),
    limit("401(k) catch-up, ages 60 to 63", "catchUp60to63"),
    limit("401(k), employee and employer together", "annualAdditions"),
    limit("IRA", "ira"),
    limit("IRA catch-up from 50", "iraCatchUp50"),
    limit("HSA, self-only", "hsaSelf"),
    limit("HSA, family", "hsaFamily"),
    limit("HSA catch-up from 55", "hsaCatchUp55"),
    fact("Social Security payroll tax", `${rateText(y.payroll.oasdiRate)} up to ${dollarsText(y.payroll.oasdiWageBase)}`),
    fact("Medicare payroll tax", rateText(y.payroll.medicareRate)),
    fact("Early withdrawal penalty", rateText(y.additionalTaxes.earlyDistributionRate)),
    fact("HSA withdrawal not for healthcare", rateText(y.additionalTaxes.hsaNonQualifiedRate)),
    fact("Capital loss used against other income, a year", dollarsText(y.capitalGains.netLossLimit)),
    fact("Social Security cost-of-living adjustment", rateText(y.socialSecurity.cola)),
  ];
}

const INDEX_LABELS: Record<string, string> = {
  "ordinary.thresholds": "Income tax brackets",
  standardDeduction: "Standard deduction",
  additionalAged: "Added deduction at 65",
  "capitalGains.zeroRateMax": "Upper edge of the 0% gains rate",
  "capitalGains.fifteenRateMax": "Upper edge of the 15% gains rate",
  "contributionLimits.employeeDeferral": "401(k) deferral limit",
  "contributionLimits.catchUp50": "401(k) catch-up from 50",
  "contributionLimits.catchUp60to63": "401(k) catch-up, ages 60 to 63",
  "contributionLimits.annualAdditions": "401(k) combined limit",
  "contributionLimits.ira": "IRA limit",
  "contributionLimits.iraCatchUp50": "IRA catch-up from 50",
  "contributionLimits.hsaSelf": "HSA limit, self-only",
  "contributionLimits.hsaFamily": "HSA limit, family",
  "payroll.oasdiWageBase": "Social Security wage base",
  "socialSecurity.earningsTestUnderFra": "Earnings test before full retirement age",
  "socialSecurity.earningsTestFraYear": "Earnings test in the year of full retirement age",
};

/** A figure that grows after the last published year; an unknown one keeps its path. */
export function indexingRows(rules: Pick<RetirementRulesView, "indexing">): Array<{ label: string; follows: string; rounding: string }> {
  return rules.indexing.map((r) => ({
    label: INDEX_LABELS[r.path] ?? r.path,
    follows: r.index === "cpi" ? "Prices" : "Wages",
    rounding: r.round === "floor_increase" ? "The increase is rounded down" : "Rounded to the nearest step",
  }));
}

export const VERIFICATION_TEXT: Record<RetirementRulesView["socialSecurityRules"][number]["status"], { label: string; tone: "ok" | "neutral" | "warn" }> = {
  primary: { label: "Checked at the source", tone: "ok" },
  secondary: { label: "Checked in a second source", tone: "neutral" },
  unverified: { label: "Not verified", tone: "warn" },
};

// ---- State tax, IRMAA and the marketplace credit (charges.md §10.5) ----

type RulesCharges = NonNullable<RetirementRulesView["charges"]>;

/** A premium, which has cents: 209.4 → "$209.40". The data file prints two decimals. */
export function premiumText(dollars: number): string {
  const cents = Math.round(dollars * 100);
  return `$${countText(Math.trunc(cents / 100))}.${String(cents % 100).padStart(2, "0")}`;
}

const ratePercent = (bp: number) => rateText(bp / 10_000);

/** The surcharge tiers: tiers 1 to 4 start above their income, the top one at it (CMS's wording). */
export function irmaaRows(c: RulesCharges["irmaa"]): Array<{ tier: string; single: string; joint: string; partB: string; partD: string }> {
  const last = c.partB.length - 1;
  const from = (amount: number | undefined, i: number) => (amount === undefined ? "—" : `${i === last ? "from" : "above"} ${dollarsText(amount)}`);
  return c.partB.map((b, i) => ({ tier: String(i + 1), single: from(c.thresholds.single[i], i), joint: from(c.thresholds.mfj[i], i), partB: premiumText(b), partD: premiumText(c.partD[i] ?? 0) }));
}

/** The share of income paid before the credit, by income over the poverty line. */
export function acaRows(set: RulesCharges["aca"]["ruleSets"][number]): Array<{ income: string; share: string }> {
  return set.bands.map((b) => ({
    income: b.toBp === null ? `${ratePercent(b.fromBp)} and above` : `${ratePercent(b.fromBp)} to ${ratePercent(b.toBp)}`,
    share: b.startBp === b.endBp ? ratePercent(b.startBp) : `${ratePercent(b.startBp)} to ${ratePercent(b.endBp)}`,
  }));
}

export function acaLimitText(set: RulesCharges["aca"]["ruleSets"][number]): string {
  return set.cliffRatioBp === null ? "No income limit." : `No credit above ${ratePercent(set.cliffRatioBp)} of the poverty line.`;
}

export function stateBracketRows(set: RulesCharges["states"][number]["ruleSets"][number]): Array<{ rate: string; from: string }> {
  return set.brackets.map((b) => ({ rate: ratePercent(b.rateBp), from: dollarsText(b.from) }));
}
