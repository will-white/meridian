import { writeCsv, type CsvCell } from "./csvWrite.js";
import type { IsoDate } from "./dates.js";
import type { CashFlowReport, IncomeSpendingReport, NetWorthBand, NetWorthReport, ReportName, SpendingReport, SubscriptionsReport } from "./reportsApi.js";

/**
 * The reports as CSV (docs/design/phase-6/polish.md §1.9), written from the very object the page
 * shows. Amounts are dollars with two decimals; percentages are in percent with two decimals.
 */

const text = (t: string | null): CsvCell => (t === null ? null : { text: t });
const cents = (c: string | null): CsvCell => (c === null ? null : { cents: BigInt(c) });
/** 4729 basis points print as 47.29, which is how cents print. */
const percent = (bp: number | null): CsvCell => (bp === null ? null : { cents: BigInt(bp) });
const yesNo = (b: boolean): CsvCell => ({ text: b ? "yes" : "no" });

export const BUCKET_NAMES = { income: "Income", bills: "Bills", savings: "Savings", spending: "Spending" } as const;
export const NET_WORTH_BAND_NAMES: Record<NetWorthBand, string> = {
  cash: "Cash",
  taxable: "Taxable",
  pretax: "Pre-tax",
  roth: "Roth",
  hsa: "HSA",
  other_investments: "Other investments",
  property: "Property",
  debts: "Debts",
};

export function spendingCsv(r: SpendingReport): string {
  const byCategory = r.groupBy === "category";
  const amounts = (x: Omit<SpendingReport["total"], "count" | "monthCents">): CsvCell[] => [cents(x.previousCents), cents(x.changeCents), percent(x.changeBp), cents(x.yearAgoCents), cents(x.yearAgoChangeCents), percent(x.yearAgoChangeBp)];
  const header = [
    byCategory ? "Category" : "Payee",
    ...(byCategory ? ["Bucket", "Group", "Hidden"] : []),
    "Amount",
    "Share %",
    "Transactions",
    `Before (${r.meta.windows.previous.from} to ${r.meta.windows.previous.to})`,
    "Change",
    "Change %",
    `Year ago (${r.meta.windows.yearAgo.from} to ${r.meta.windows.yearAgo.to})`,
    "Change on year",
    "Change on year %",
    ...r.months,
  ];
  const blank: CsvCell[] = byCategory ? [null, null, null] : [];
  const rows: CsvCell[][] = r.rows.map((x) => [
    text(x.name),
    ...(byCategory ? [text(x.bucket === null ? null : BUCKET_NAMES[x.bucket]), text(x.groupName), yesNo(x.hidden)] : []),
    cents(x.amountCents),
    percent(x.shareBp),
    { int: x.count },
    ...amounts(x),
    ...x.monthCents.map(cents),
  ]);
  rows.push([text("Total"), ...blank, cents(r.total.amountCents), null, { int: r.total.count }, ...amounts(r.total), ...r.total.monthCents.map(cents)]);
  // Money out is positive here, as in the rows above; it is in no row and not in the total.
  rows.push([text("Uncategorized (not in the total)"), ...blank, { cents: -BigInt(r.uncategorized.cents) }, null, { int: r.uncategorized.count }, null, null, null, null, null, null, ...r.months.map(() => null)]);
  return writeCsv(header, rows);
}

export function incomeSpendingCsv(r: IncomeSpendingReport): string {
  const row = (label: string, partial: CsvCell, x: IncomeSpendingReport["total"]): CsvCell[] => [
    text(label),
    partial,
    cents(x.incomeCents),
    cents(x.billsCents),
    cents(x.spendingCents),
    cents(x.spentCents),
    cents(x.keptCents),
    percent(x.rateBp),
    cents(x.goalsCents),
    { int: x.uncategorized.count },
    cents(x.uncategorized.cents),
  ];
  return writeCsv(
    ["Month", "Partial month", "Income", "Bills", "Spending", "Spent", "Kept", "Savings rate %", "Of it to goals", "Uncategorized transactions", "Uncategorized (money in is positive)"],
    [...r.months.map((m) => row(m.month, yesNo(m.partial), m)), row("Total", null, r.total)],
  );
}

/** Every category, none folded into "Other", then what balances the flow. */
export function cashFlowCsv(r: CashFlowReport): string {
  const signed = (label: string, kind: string, c: string): CsvCell[] => [text(kind), text(label), null, cents(c)];
  const rows: CsvCell[][] = r.categories.map((c) => [text(BUCKET_NAMES[c.bucket]), text(c.name), yesNo(c.hidden), cents(c.cents)]);
  if (r.uncategorized.count > 0) rows.push(signed("Uncategorized, money out", "Uncategorized", r.uncategorized.outflowCents), signed("Uncategorized, money in", "Uncategorized", r.uncategorized.inflowCents));
  rows.push(r.leftOverCents.startsWith("-") ? signed("From balances", "Balance", r.leftOverCents.slice(1)) : signed("Left over", "Balance", r.leftOverCents));
  return writeCsv(["Bucket", "Category", "Hidden", "Amount"], rows);
}

export function netWorthCsv(r: NetWorthReport): string {
  const bands = r.points[0]?.bands.map((b) => b.band) ?? [];
  const names = (list: ReadonlyArray<{ name: string }>): CsvCell => (list.length === 0 ? null : { text: list.map((a) => a.name).join("; ") });
  return writeCsv(
    ["Date", ...bands.map((b) => NET_WORTH_BAND_NAMES[b]), "Net worth", "Accounts that start", "Accounts that end"],
    r.points.map((p) => [{ date: p.date }, ...p.bands.map((b) => cents(b.cents)), cents(p.netWorthCents), names(p.startedAccounts), names(p.endedAccounts)]),
  );
}

export function subscriptionsCsv(r: SubscriptionsReport): string {
  const years = r.years.map((y) => `Paid in ${y.year}${y.partial ? " (part)" : ""}`);
  const rows: CsvCell[][] = r.rows.map((x) => [
    text(x.name),
    text(x.payeeName),
    text(x.categoryName),
    text(x.accountName),
    text(x.status),
    text(x.cadence.replace("_", " ")),
    cents(x.yearlyCents),
    cents(x.paidCents),
    { int: x.count },
    ...x.yearCents.map(cents),
    x.firstCharge && { date: x.firstCharge.date },
    cents(x.firstCharge?.cents ?? null),
    x.lastCharge && { date: x.lastCharge.date },
    cents(x.lastCharge?.cents ?? null),
    cents(x.priceChangeCents),
  ]);
  const count = r.rows.reduce((n, x) => n + x.count, 0);
  rows.push([text("Total"), null, null, null, null, null, cents(r.runRate.yearlyCents), cents(r.paidCents), { int: count }, ...r.years.map((y) => cents(y.cents)), null, null, null, null, null]);
  return writeCsv(["Subscription", "Payee", "Category", "Account", "Status", "Cadence", "Cost a year now", "Paid", "Charges", ...years, "First charge", "First amount", "Last charge", "Last amount", "Price change"], rows);
}

/** "meridian-spending-2026-10-01-2026-10-31.csv": made of a report's name and dates only. */
export function reportFileName(name: ReportName, from: IsoDate, to: IsoDate): string {
  return `meridian-${name}-${from}-${to}.csv`;
}
