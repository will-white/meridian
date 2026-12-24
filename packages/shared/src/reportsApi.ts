import { z } from "zod";
import { BucketList, TodayQuery } from "./api.js";
import { Bucket, Cadence, RecurringStatus } from "./enums.js";
import { CentsString, IsoDateInput, IsoDateString, MonthString, UuidList } from "./wire.js";

/**
 * Request and response contracts of `/api/reports` (docs/design/phase-6/polish.md §1.8). Every
 * report takes the same query and has a CSV twin at `/api/reports/<name>.csv`, written from the
 * same service call. Cents are decimal strings; changes, shares and rates are basis points.
 */

export const REPORT_NAMES = ["spending", "income-spending", "cash-flow", "net-worth", "subscriptions"] as const;
export type ReportName = (typeof REPORT_NAMES)[number];

export const ReportQuery = TodayQuery.extend({
  from: IsoDateInput,
  /** Inclusive; at most 132 months after `from` (400 `range_too_long`). */
  to: IsoDateInput,
  accountIds: UuidList.optional(),
  /** Rows with any of these tags. The net worth report ignores it: balances have no tags. */
  tagIds: UuidList.optional(),
});
export type ReportQuery = z.infer<typeof ReportQuery>;

const DateRangeView = z.object({ from: IsoDateString, to: IsoDateString });
const NamedRef = z.object({ id: z.string().uuid(), name: z.string() });

/** What every report repeats: the resolved filter, today and the comparison windows. */
export const ReportMeta = z.object({
  today: IsoDateString,
  from: IsoDateString,
  to: IsoDateString,
  /** Empty: every account. */
  accounts: z.array(NamedRef),
  /** Empty: tagged or not. */
  tags: z.array(NamedRef),
  /** An account or a tag narrows the figures, so they differ from the plan page. */
  filtered: z.boolean(),
  /** An off-budget account is among the selected: the plan's scope leaves its rows out. */
  offBudgetSelected: z.boolean(),
  windows: z.object({ basis: DateRangeView, previous: DateRangeView, yearAgo: DateRangeView, partial: z.boolean() }),
});
export type ReportMeta = z.infer<typeof ReportMeta>;

/** What no category holds: signed net, and both directions as magnitudes. */
const UncategorizedView = z.object({ count: z.number().int(), cents: CentsString, outflowCents: CentsString, inflowCents: CentsString });

/**
 * An amount over the full range, and over the windows. The changes compare `basisCents`, the part
 * of the range up to today, with the window; null where the window's amount is not positive.
 */
const ComparedAmount = z.object({
  amountCents: CentsString,
  basisCents: CentsString,
  previousCents: CentsString,
  changeCents: CentsString,
  changeBp: z.number().int().nullable(),
  yearAgoCents: CentsString,
  yearAgoChangeCents: CentsString,
  yearAgoChangeBp: z.number().int().nullable(),
});

// ---- Spending by category and payee ----

export const SpendingGroupBy = z.enum(["category", "payee"]);
export type SpendingGroupBy = z.infer<typeof SpendingGroupBy>;
export const SpendingReportQuery = ReportQuery.extend({
  groupBy: SpendingGroupBy.default("category"),
  /** Default bills and spending: savings is not consumption. Income is refused. */
  buckets: BucketList.refine((b) => !b.includes("income"), "income is not spending").default("bills,spending"),
});
export const SpendingRow = ComparedAmount.extend({
  kind: z.enum(["category", "payee", "no_payee", "goal_transfers"]),
  /** The category's or payee's id; null for "No payee" and "Transfers to goals". */
  id: z.string().uuid().nullable(),
  name: z.string(),
  /** Category rows. */
  bucket: Bucket.nullable(),
  groupName: z.string().nullable(),
  /** The goal behind a savings category: its rows are listed by goal, transfers included. */
  goalId: z.string().uuid().nullable(),
  hidden: z.boolean(),
  /** Transactions in the range, a split one once (a goal's transfer legs included): the length of the list behind the row. */
  count: z.number().int(),
  /** Of the positive amounts; null when there is none. */
  shareBp: z.number().int().nullable(),
  /** One amount per entry of the report's `months`. */
  monthCents: z.array(CentsString),
});
export type SpendingRow = z.infer<typeof SpendingRow>;
export const SpendingReport = z.object({
  meta: ReportMeta,
  groupBy: SpendingGroupBy,
  buckets: z.array(Bucket),
  months: z.array(MonthString),
  /** Largest first. */
  rows: z.array(SpendingRow),
  total: ComparedAmount.extend({ count: z.number().int(), monthCents: z.array(CentsString) }),
  uncategorized: UncategorizedView,
});
export type SpendingReport = z.infer<typeof SpendingReport>;

// ---- Income, spending and savings rate ----

const IncomeSpendingFigures = z.object({
  incomeCents: CentsString,
  billsCents: CentsString,
  spendingCents: CentsString,
  /** Bills and spending. */
  spentCents: CentsString,
  /** Income − spent. */
  keptCents: CentsString,
  /** Kept ÷ income; null without income. */
  rateBp: z.number().int().nullable(),
  /** Saved to goals; already inside `keptCents`. */
  goalsCents: CentsString,
  uncategorized: UncategorizedView,
});
export const IncomeSpendingMonth = IncomeSpendingFigures.extend({
  month: MonthString,
  /** The range cuts the month, or it is not over yet. */
  partial: z.boolean(),
});
export type IncomeSpendingMonth = z.infer<typeof IncomeSpendingMonth>;
export const IncomeSpendingReport = z.object({ meta: ReportMeta, months: z.array(IncomeSpendingMonth), total: IncomeSpendingFigures });
export type IncomeSpendingReport = z.infer<typeof IncomeSpendingReport>;

// ---- Cash flow (Sankey) ----

export const SankeyNodeView = z.object({
  id: z.string(),
  kind: z.enum(["hub", "category", "bucket", "other", "refunds", "from_savings", "income_reversals", "uncategorized", "left_over", "from_balances"]),
  label: z.string(),
  bucket: Bucket.nullable(),
  categoryId: z.string().uuid().nullable(),
  side: z.enum(["in", "hub", "out"]),
  cents: CentsString,
  netCents: CentsString.nullable(),
});
export type SankeyNodeView = z.infer<typeof SankeyNodeView>;
export const CashFlowReport = z.object({
  meta: ReportMeta,
  nodes: z.array(SankeyNodeView),
  links: z.array(z.object({ source: z.string(), target: z.string(), cents: CentsString })),
  /** Σ into the hub = Σ out of it. */
  throughCents: CentsString,
  /** Every category with rows in the range, none folded into "Other": the bucket's direction, so a refund is negative. */
  categories: z.array(z.object({ categoryId: z.string().uuid(), name: z.string(), bucket: Bucket, goalId: z.string().uuid().nullable(), hidden: z.boolean(), cents: CentsString })),
  uncategorized: UncategorizedView,
  /** In − out: positive is left over, negative came from balances. */
  leftOverCents: CentsString,
});
export type CashFlowReport = z.infer<typeof CashFlowReport>;

// ---- Net worth ----

export const NET_WORTH_BANDS = ["cash", "taxable", "pretax", "roth", "hsa", "other_investments", "property", "debts"] as const;
export const NetWorthBand = z.enum(NET_WORTH_BANDS);
export type NetWorthBand = z.infer<typeof NetWorthBand>;
export const NetWorthPoint = z.object({
  date: IsoDateString,
  /** Today's point: open accounts only, the dashboard's own figure. */
  isToday: z.boolean(),
  /** Signed; one per band, in the order of `NET_WORTH_BANDS`. Their sum is `netWorthCents`. */
  bands: z.array(z.object({ band: NetWorthBand, cents: CentsString })),
  netWorthCents: CentsString,
  /** Accounts that count here and did not at the point before, and the other way round; empty at the first point. */
  startedAccounts: z.array(NamedRef),
  endedAccounts: z.array(NamedRef),
});
export type NetWorthPoint = z.infer<typeof NetWorthPoint>;
export const NetWorthReport = z.object({
  meta: ReportMeta,
  points: z.array(NetWorthPoint),
  /** Last point − first; null with fewer than two. */
  changeCents: CentsString.nullable(),
  /** A tag was asked for and does not apply. */
  tagsIgnored: z.boolean(),
});
export type NetWorthReport = z.infer<typeof NetWorthReport>;

// ---- Subscriptions ----

export const SubscriptionsReportQuery = ReportQuery.extend({
  /** Items in these categories only, e.g. streaming without the rent. */
  categoryIds: UuidList.optional(),
});
const ChargeRef = z.object({ date: IsoDateString, cents: CentsString });
export const SubscriptionReportRow = z.object({
  recurringId: z.string().uuid(),
  name: z.string(),
  payeeName: z.string(),
  categoryName: z.string().nullable(),
  accountName: z.string().nullable(),
  status: RecurringStatus,
  cadence: Cadence,
  /** What it costs a year at its present price; null unless active. */
  yearlyCents: CentsString.nullable(),
  /** Paid in the range. */
  paidCents: CentsString,
  count: z.number().int(),
  /** One amount per entry of the report's `years`. */
  yearCents: z.array(CentsString),
  /** The first and the last charge in the range, as magnitudes, and last − first. */
  firstCharge: ChargeRef.nullable(),
  lastCharge: ChargeRef.nullable(),
  priceChangeCents: CentsString.nullable(),
});
export type SubscriptionReportRow = z.infer<typeof SubscriptionReportRow>;
export const SubscriptionsReport = z.object({
  meta: ReportMeta,
  /** The categories of the filter; empty: all. */
  categories: z.array(NamedRef),
  /** The active items now, the Subscriptions page's figure. Accounts and categories narrow it; tags do not. */
  runRate: z.object({ yearlyCents: CentsString, monthlyCents: CentsString, tagsIgnored: z.boolean() }),
  /** Paid in the range: in all, per calendar month and per calendar year (`partial`: the range or today cuts the year). */
  paidCents: CentsString,
  months: z.array(z.object({ month: MonthString, cents: CentsString })),
  years: z.array(z.object({ year: z.number().int(), cents: CentsString, partial: z.boolean() })),
  /** Paid in the last 12 complete months against the 12 before, whatever the range; null with under 24 months since the first charge. */
  trend: z
    .object({ from: IsoDateString, to: IsoDateString, cents: CentsString, previousCents: CentsString, changeCents: CentsString, changeBp: z.number().int().nullable() })
    .nullable(),
  /** Dearest first. */
  rows: z.array(SubscriptionReportRow),
});
export type SubscriptionsReport = z.infer<typeof SubscriptionsReport>;
