import { and, asc, eq, inArray, isNull, lt, notInArray, sql, type SQL } from "drizzle-orm";
import {
  addDays,
  addMonths,
  addMonthsClamped,
  bucketSign,
  buildSankey,
  changeBp,
  comparisonWindows,
  incomeSpending,
  isDebtAccountType,
  isInvestmentAccountType,
  isIsoDate,
  monthEnd,
  monthKey,
  monthRange,
  monthStart,
  NET_WORTH_BANDS,
  reportRangeTooLong,
  sharesBp,
  truncDiv,
  type AccountType,
  type Bucket,
  type CashFlowReport,
  type ComparisonWindows,
  type DateRange,
  type IncomeSpendingReport,
  type IsoDate,
  type MonthKey,
  type NetWorthBand,
  type NetWorthPoint,
  type NetWorthReport,
  type ReportMeta,
  type SpendingGroupBy,
  type SpendingReport,
  type SpendingRow,
  type SubscriptionReportRow,
  type SubscriptionsReport,
  type TaxTreatment,
} from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { account, balanceSnapshot, category, categoryGroup, payee, recurring, savingsGoal, tag, transaction } from "../schema/index.js";
import { PlanError } from "./audit.js";
import { countActualTransactions, loadCategoryActuals, loadGoalLinks, loadGoalNets, loadPayeeActuals, loadUncategorized, loadWindowActuals, type UncategorizedActual } from "./plan.js";
import { countsInPastNetWorth, ledgerFilterSql, type LedgerFilter } from "./planScope.js";
import { listSubscriptions } from "./recurring.js";

/**
 * The five reports (docs/design/phase-6/polish.md §1). Each returns its wire shape
 * (`reportsApi.ts`), which the page shows and the CSV is written from, so the two are one result.
 * Read-only.
 *
 * Spending, income and cash flow read the ledger only through the plan's own loaders (phase 6,
 * decision 2): with no filter and whole months, every figure is the plan page's.
 */

export interface ReportInput {
  from: IsoDate;
  /** Inclusive. */
  to: IsoDate;
  today: IsoDate;
  accountIds?: readonly string[] | undefined;
  tagIds?: readonly string[] | undefined;
}

interface ReportBase {
  meta: ReportMeta;
  filter: LedgerFilter;
  windows: ComparisonWindows;
  months: MonthKey[];
}

type NamedRef = { id: string; name: string };

/** The named rows of `ids` in name order; 404 when one does not exist. */
function resolveRefs<T extends NamedRef>(ids: readonly string[] | undefined, found: readonly T[], what: string): T[] {
  if (new Set(ids ?? []).size !== found.length) throw new PlanError(404, "not_found", `${what} of the filter was not found; it may have been deleted`);
  return [...found];
}
const ref = (r: NamedRef): NamedRef => ({ id: r.id, name: r.name });

async function categoryRefs(db: DbOrTx, ids: readonly string[] | undefined): Promise<NamedRef[]> {
  if (!ids || ids.length === 0) return [];
  return resolveRefs(ids, await db.select({ id: category.id, name: category.name }).from(category).where(inArray(category.id, [...ids])).orderBy(asc(category.name)), "A category");
}

/** Checks the range and the filter's ids, and resolves what every report repeats. */
async function reportBase(db: DbOrTx, q: ReportInput): Promise<ReportBase> {
  for (const d of [q.from, q.to, q.today]) if (!isIsoDate(d)) throw new PlanError(400, "validation", "Dates must be YYYY-MM-DD");
  if (q.to < q.from) throw new PlanError(400, "validation", "The last day must not be before the first");
  if (reportRangeTooLong(q.from, q.to)) throw new PlanError(400, "range_too_long", "A report covers at most 11 years (132 months); choose a shorter range");
  const accountIds = [...new Set(q.accountIds ?? [])];
  const tagIds = [...new Set(q.tagIds ?? [])];
  const accounts =
    accountIds.length === 0
      ? []
      : resolveRefs(accountIds, await db.select({ id: account.id, name: account.name, onBudget: account.onBudget }).from(account).where(inArray(account.id, accountIds)).orderBy(asc(account.name), asc(account.id)), "An account");
  const tags = tagIds.length === 0 ? [] : resolveRefs(tagIds, await db.select({ id: tag.id, name: tag.name }).from(tag).where(inArray(tag.id, tagIds)).orderBy(asc(tag.name)), "A tag");
  const windows = comparisonWindows(q.from, q.to, q.today);
  return {
    filter: { accountIds, tagIds },
    windows,
    months: monthRange(monthKey(q.from), monthKey(q.to)),
    meta: {
      today: q.today,
      from: q.from,
      to: q.to,
      accounts: accounts.map(ref),
      tags: tags.map(ref),
      filtered: accounts.length + tags.length > 0,
      offBudgetSelected: accounts.some((a) => !a.onBudget),
      windows,
    },
  };
}

// ---- The plan's actuals, by category ----

interface CategoryInfo {
  id: string;
  name: string;
  bucket: Bucket;
  hidden: boolean;
  groupName: string | null;
  goalId: string | null;
}

async function loadCategoryInfo(db: DbOrTx): Promise<Map<string, CategoryInfo>> {
  const rows = await db
    .select({ id: category.id, name: category.name, bucket: category.bucket, hidden: category.hidden, groupName: categoryGroup.name, goalId: savingsGoal.id })
    .from(category)
    .leftJoin(categoryGroup, eq(categoryGroup.id, category.groupId))
    .leftJoin(savingsGoal, eq(savingsGoal.categoryId, category.id));
  return new Map(rows.map((r) => [r.id, r]));
}

/** One summand of a report: an amount in its bucket's direction, as `computePlan` counts it. */
interface Entry {
  /** Null for a payee's sum, which is of a bucket's categories together. */
  categoryId: string | null;
  bucket: Bucket;
  month: MonthKey;
  cents: bigint;
  count: number;
  /** With `byPayee`. */
  payeeId: string | null;
  /** The transfer legs of a goal's linked account. */
  goalTransfer: boolean;
}

const exclusiveEnd = (r: DateRange): IsoDate => addDays(r.to, 1);

/** The categorized money of a range: lines in the bucket's direction, and the goals' net transfers under their categories. */
async function loadEntries(db: DbOrTx, range: DateRange, filter: LedgerFilter, categories: ReadonlyMap<string, CategoryInfo>, byPayee = false): Promise<Entry[]> {
  const hi = exclusiveEnd(range);
  const out: Entry[] = [];
  if (byPayee) {
    for (const a of await loadPayeeActuals(db, range.from, hi, filter)) out.push({ categoryId: null, bucket: a.bucket, month: a.month, cents: bucketSign(a.bucket) * a.signedCents, count: a.count, payeeId: a.payeeId, goalTransfer: false });
  } else {
    for (const a of await loadCategoryActuals(db, range.from, hi, filter)) {
      const c = categories.get(a.categoryId);
      if (c) out.push({ categoryId: c.id, bucket: c.bucket, month: a.month, cents: bucketSign(c.bucket) * a.signedCents, count: a.count, payeeId: null, goalTransfer: false });
    }
  }
  return [...out, ...(await loadGoalEntries(db, range, filter, categories))];
}

/** The goals' net transfers of a range, under their categories. */
async function loadGoalEntries(db: DbOrTx, range: DateRange, filter: LedgerFilter, categories: ReadonlyMap<string, CategoryInfo>): Promise<Entry[]> {
  const hi = exclusiveEnd(range);
  const out: Entry[] = [];
  const byGoal = new Map([...categories.values()].flatMap((c) => (c.goalId === null ? [] : [[c.goalId, c] as const])));
  for (const n of await loadGoalNets(db, range.from, hi, await loadGoalLinks(db), filter)) {
    const c = byGoal.get(n.goalId);
    if (c) out.push({ categoryId: c.id, bucket: c.bucket, month: n.month, cents: n.signedCents, count: n.count, payeeId: null, goalTransfer: true });
  }
  return out;
}

function uncategorizedView(rows: readonly UncategorizedActual[]) {
  const sum = (pick: (r: UncategorizedActual) => bigint) => rows.reduce((s, r) => s + pick(r), 0n).toString();
  return { count: rows.reduce((n, r) => n + r.count, 0), cents: sum((r) => r.signedCents), outflowCents: sum((r) => r.outflowCents), inflowCents: sum((r) => r.inflowCents) };
}

// ---- Spending by category and payee (§1.3) ----

export interface SpendingInput extends ReportInput {
  groupBy?: SpendingGroupBy | undefined;
  /** Default bills and spending. */
  buckets?: readonly Bucket[] | undefined;
}

interface SpendingSums {
  amount: bigint;
  basis: bigint;
  previous: bigint;
  yearAgo: bigint;
  count: number;
  byMonth: Map<MonthKey, bigint>;
}
const noSums = (): SpendingSums => ({ amount: 0n, basis: 0n, previous: 0n, yearAgo: 0n, count: 0, byMonth: new Map() });

function comparedView(s: SpendingSums, months: readonly MonthKey[]) {
  return {
    amountCents: s.amount.toString(),
    basisCents: s.basis.toString(),
    previousCents: s.previous.toString(),
    changeCents: (s.basis - s.previous).toString(),
    changeBp: changeBp(s.basis, s.previous),
    yearAgoCents: s.yearAgo.toString(),
    yearAgoChangeCents: (s.basis - s.yearAgo).toString(),
    yearAgoChangeBp: changeBp(s.basis, s.yearAgo),
    count: s.count,
    monthCents: months.map((m) => (s.byMonth.get(m) ?? 0n).toString()),
  };
}

const TRANSFERS_KEY = "goal_transfers";
const NO_PAYEE_KEY = "no_payee";

/**
 * Bills and spending (savings on request) by category or by payee, against the period before and
 * the same period a year ago. The rows are those with activity in the range or in a window. A
 * payee's row holds the same lines as the category rows, so both add up to the same total; a
 * goal's transfer legs have no payee and form a line of their own.
 */
export async function spendingReport(db: DbOrTx, q: SpendingInput): Promise<SpendingReport> {
  const { meta, filter, windows, months } = await reportBase(db, q);
  const groupBy = q.groupBy ?? "category";
  const buckets = [...new Set(q.buckets ?? (["bills", "spending"] as const))];
  if (buckets.includes("income")) throw new PlanError(400, "validation", "Income is not spending");
  const categories = await loadCategoryInfo(db);
  const byPayee = groupBy === "payee";
  const keyOf = (e: Entry): string => (!byPayee ? e.categoryId! : e.goalTransfer ? TRANSFERS_KEY : (e.payeeId ?? NO_PAYEE_KEY));

  const sums = new Map<string, SpendingSums>();
  const total = noSums();
  const addTo = (key: string, add: (s: SpendingSums) => void): void => {
    const s = sums.get(key) ?? noSums();
    sums.set(key, s);
    add(s);
    add(total);
  };
  const collect = (entries: readonly Entry[], add: (s: SpendingSums, e: Entry) => void): void => {
    for (const e of entries) if (buckets.includes(e.bucket)) addTo(keyOf(e), (s) => add(s, e));
  };
  collect(await loadEntries(db, q, filter, categories, byPayee), (s, e) => {
    s.amount += e.cents;
    // Of the ledger's lines; the transactions are counted below.
    if (e.goalTransfer) s.count += e.count;
    s.byMonth.set(e.month, (s.byMonth.get(e.month) ?? 0n) + e.cents);
    if (!windows.partial) s.basis += e.cents;
  });
  // What the range is compared with needs no months: one pass over the ledger for all of it.
  const compared: Array<readonly [DateRange, "basis" | "previous" | "yearAgo"]> = [
    [windows.previous, "previous"],
    [windows.yearAgo, "yearAgo"],
  ];
  if (windows.partial) compared.push([windows.basis, "basis"]);
  for (const a of await loadWindowActuals(db, compared.map(([range]) => range), filter, groupBy)) {
    if (!buckets.includes(a.bucket)) continue;
    compared.forEach(([, field], i) => {
      const cents = a.signedCents[i]!;
      if (cents !== null) addTo(a.key ?? NO_PAYEE_KEY, (s) => void (s[field] += bucketSign(a.bucket) * cents));
    });
  }
  for (const [range, field] of compared) collect(await loadGoalEntries(db, range, filter, categories), (s, e) => void (s[field] += e.cents));

  const counted = await countActualTransactions(db, q.from, exclusiveEnd(q), filter, groupBy, buckets);
  for (const [key, n] of counted.byKey) sums.get(key ?? NO_PAYEE_KEY)!.count += n;
  total.count += counted.total;

  const payeeIds = byPayee ? [...sums.keys()].filter((k) => k !== TRANSFERS_KEY && k !== NO_PAYEE_KEY) : [];
  const payeeNames = new Map<string, string>();
  for (let i = 0; i < payeeIds.length; i += 1000) {
    for (const p of await db.select({ id: payee.id, name: payee.name }).from(payee).where(inArray(payee.id, payeeIds.slice(i, i + 1000)))) payeeNames.set(p.id, p.name);
  }

  type RowHead = Pick<SpendingRow, "kind" | "id" | "name" | "bucket" | "groupName" | "goalId" | "hidden">;
  const plain = { bucket: null, groupName: null, goalId: null, hidden: false };
  const head = (key: string): RowHead => {
    if (!byPayee) {
      const c = categories.get(key)!;
      return { kind: "category", id: c.id, name: c.name, bucket: c.bucket, groupName: c.groupName, goalId: c.goalId, hidden: c.hidden };
    }
    if (key === TRANSFERS_KEY) return { kind: "goal_transfers", id: null, name: "Transfers to goals", ...plain };
    if (key === NO_PAYEE_KEY) return { kind: "no_payee", id: null, name: "No payee", ...plain };
    return { kind: "payee", id: key, name: payeeNames.get(key) ?? "(deleted payee)", ...plain };
  };
  const list = [...sums].map(([key, s]) => ({ head: head(key), s }));
  list.sort((a, b) => (a.s.amount !== b.s.amount ? (a.s.amount > b.s.amount ? -1 : 1) : a.head.name !== b.head.name ? (a.head.name < b.head.name ? -1 : 1) : (a.head.id ?? "") < (b.head.id ?? "") ? -1 : 1));
  const shares = sharesBp(list.map((r) => r.s.amount));

  return {
    meta,
    groupBy,
    buckets,
    months,
    rows: list.map((r, i) => ({ ...r.head, ...comparedView(r.s, months), shareBp: shares[i]! })),
    total: comparedView(total, months),
    uncategorized: uncategorizedView(await loadUncategorized(db, q.from, exclusiveEnd(q), filter)),
  };
}

// ---- Income, spending and savings rate (§1.4) ----

export async function incomeSpendingReport(db: DbOrTx, q: ReportInput): Promise<IncomeSpendingReport> {
  const { meta, filter, months } = await reportBase(db, q);
  const entries = await loadEntries(db, q, filter, await loadCategoryInfo(db));
  const uncategorized = await loadUncategorized(db, q.from, exclusiveEnd(q), filter);

  const figures = (inPeriod: (m: MonthKey) => boolean) => {
    const by: Record<Bucket, bigint> = { income: 0n, bills: 0n, savings: 0n, spending: 0n };
    for (const e of entries) if (inPeriod(e.month)) by[e.bucket] += e.cents;
    const f = incomeSpending(by.income, by.bills + by.spending);
    return {
      incomeCents: by.income.toString(),
      billsCents: by.bills.toString(),
      spendingCents: by.spending.toString(),
      spentCents: f.spentCents.toString(),
      keptCents: f.keptCents.toString(),
      rateBp: f.rateBp,
      goalsCents: by.savings.toString(),
      uncategorized: uncategorizedView(uncategorized.filter((u) => inPeriod(u.month))),
    };
  };
  return {
    meta,
    months: months.map((month) => ({ month, partial: monthStart(month) < q.from || monthEnd(month) > q.to || month >= monthKey(q.today), ...figures((m) => m === month) })),
    total: figures(() => true),
  };
}

// ---- Cash flow (§1.5) ----

export async function cashFlowReport(db: DbOrTx, q: ReportInput): Promise<CashFlowReport> {
  const { meta, filter } = await reportBase(db, q);
  const categories = await loadCategoryInfo(db);
  const sums = new Map<string, bigint>();
  for (const e of await loadEntries(db, q, filter, categories)) sums.set(e.categoryId!, (sums.get(e.categoryId!) ?? 0n) + e.cents);
  const uncategorized = uncategorizedView(await loadUncategorized(db, q.from, exclusiveEnd(q), filter));
  // Throws when the chart does not balance: a 500 in the log, never a slightly wrong chart.
  const sankey = buildSankey(
    [...sums].map(([categoryId, cents]) => ({ categoryId, cents })),
    BigInt(uncategorized.cents),
    [...categories.values()],
  );
  const through = (kind: "left_over" | "from_balances"): bigint => sankey.nodes.find((n) => n.kind === kind)?.cents ?? 0n;
  const order: Record<Bucket, number> = { income: 0, bills: 1, savings: 2, spending: 3 };
  return {
    meta,
    nodes: sankey.nodes.map((n) => ({ ...n, cents: n.cents.toString(), netCents: n.netCents === null ? null : n.netCents.toString() })),
    links: sankey.links.map((l) => ({ ...l, cents: l.cents.toString() })),
    throughCents: sankey.throughCents.toString(),
    categories: [...sums]
      .map(([id, cents]) => ({ c: categories.get(id)!, cents }))
      .sort((a, b) => order[a.c.bucket] - order[b.c.bucket] || (a.cents !== b.cents ? (a.cents > b.cents ? -1 : 1) : a.c.name < b.c.name ? -1 : 1))
      .map(({ c, cents }) => ({ categoryId: c.id, name: c.name, bucket: c.bucket, goalId: c.goalId, hidden: c.hidden, cents: cents.toString() })),
    uncategorized,
    leftOverCents: (through("left_over") - through("from_balances")).toString(),
  };
}

// ---- Net worth over time (§1.6) ----

/** The band of an account: by its type, then its tax treatment; never by the sign of its balance. */
export function netWorthBand(type: AccountType, taxTreatment: TaxTreatment): NetWorthBand {
  if (type === "checking" || type === "savings") return "cash";
  if (isDebtAccountType(type)) return "debts";
  if (!isInvestmentAccountType(type)) return "property";
  if (taxTreatment === "pre_tax") return "pretax";
  return taxTreatment === "none" ? "other_investments" : taxTreatment;
}

/**
 * Net worth at each month end of the range, and today when the range reaches it. An account's
 * balance is its newest snapshot on or before the day. Today's point is the dashboard's figure
 * (`netWorth`): open accounts. A past point also counts an account closed since, up to its last
 * activity (`countsInPastNetWorth`).
 */
export async function netWorthReport(db: DbOrTx, q: ReportInput): Promise<NetWorthReport> {
  const { meta, filter, months } = await reportBase(db, q);
  const days = months.map(monthEnd).filter((d) => d >= q.from && d <= q.to && d < q.today);
  if (q.from <= q.today && q.today <= q.to) days.push(q.today);

  const byDay = new Map<IsoDate, Array<{ id: string; name: string; band: NetWorthBand; cents: bigint }>>(days.map((d) => [d, []]));
  if (days.length > 0) {
    const day = sql.raw("d.day");
    const dates = sql.join(
      days.map((d) => sql`${d}`),
      sql`, `,
    );
    const accounts: SQL = filter.accountIds && filter.accountIds.length > 0 ? sql`and ${inArray(account.id, [...filter.accountIds])}` : sql``;
    const rows = await db.execute<{ day: string; id: string; name: string; type: AccountType; tax: TaxTreatment; cents: string }>(sql`
      select d.day::text as day, ${account.id} as id, ${account.name} as name, ${account.type} as type, ${account.taxTreatment} as tax, b.balance_cents::text as cents
      from unnest(array[${dates}]::date[]) as d(day)
      cross join ${account}
      cross join lateral (
        select s.balance_cents from ${balanceSnapshot} s where s.account_id = ${account.id} and s.date <= d.day order by s.date desc limit 1
      ) b
      where case when d.day = ${q.today}::date then ${account.closed} = false else ${countsInPastNetWorth(day)} end ${accounts}
      order by d.day, ${account.name}, ${account.id}`);
    for (const r of rows) byDay.get(r.day)!.push({ id: r.id, name: r.name, band: netWorthBand(r.type, r.tax), cents: BigInt(r.cents) });
  }

  const points: NetWorthPoint[] = days.map((date, i) => {
    const here = byDay.get(date)!;
    const before = i === 0 ? here : byDay.get(days[i - 1]!)!;
    const missingFrom = (a: typeof here, b: typeof here) => a.filter((x) => !b.some((y) => y.id === x.id)).map(ref);
    return {
      date,
      isToday: date === q.today,
      bands: NET_WORTH_BANDS.map((band) => ({ band, cents: here.reduce((s, a) => (a.band === band ? s + a.cents : s), 0n).toString() })),
      netWorthCents: here.reduce((s, a) => s + a.cents, 0n).toString(),
      startedAccounts: missingFrom(here, before),
      endedAccounts: missingFrom(before, here),
    };
  });
  const [first, last] = [points[0], points[points.length - 1]];
  return {
    // Balances have no tags: the filter is not applied, and the response says so.
    meta: { ...meta, tags: [], filtered: meta.accounts.length > 0 },
    points,
    changeCents: points.length < 2 ? null : (BigInt(last!.netWorthCents) - BigInt(first!.netWorthCents)).toString(),
    tagsIgnored: meta.tags.length > 0,
  };
}

// ---- Subscription cost (§1.7) ----

export interface SubscriptionsInput extends ReportInput {
  categoryIds?: readonly string[] | undefined;
}

/**
 * What subscriptions cost, as two figures that are never mixed: the run rate now (the
 * Subscriptions page's own list) and what was paid in the range, from the charges linked to each
 * item. An item counts with whatever status it has but suggested and dismissed, so a cancelled
 * one stays in the months it was paid.
 */
export async function subscriptionsReport(db: DbOrTx, q: SubscriptionsInput): Promise<SubscriptionsReport> {
  const { meta, filter, months } = await reportBase(db, q);
  const categories = await categoryRefs(db, q.categoryIds);
  const categoryIds = categories.map((c) => c.id);

  const items = await db
    .select({ id: recurring.id, name: recurring.name, status: recurring.status, cadence: recurring.cadence, accountId: recurring.accountId, payeeName: payee.name, categoryName: category.name, accountName: account.name })
    .from(recurring)
    .innerJoin(payee, eq(payee.id, recurring.payeeId))
    .leftJoin(category, eq(category.id, recurring.categoryId))
    .leftJoin(account, eq(account.id, recurring.accountId))
    .where(and(lt(recurring.expectedCents, 0n), isNull(recurring.transferAccountId), notInArray(recurring.status, ["suggested", "dismissed"]), categoryIds.length > 0 ? inArray(recurring.categoryId, categoryIds) : undefined));
  const itemById = new Map(items.map((i) => [i.id, i]));

  // The run rate: the Subscriptions page's items, narrowed by the item's own account and category. Magnitudes; the page's are signed.
  const yearly = new Map<string, bigint>();
  for (const s of (await listSubscriptions(db)).items) {
    const item = itemById.get(s.id);
    if (item === undefined) continue;
    if (meta.accounts.length > 0 && !meta.accounts.some((a) => a.id === item.accountId)) continue;
    yearly.set(s.id, -s.yearlyCents);
  }
  const yearlyTotal = [...yearly.values()].reduce((s, c) => s + c, 0n);

  // Every linked charge under the filter, oldest first: the trend looks past the range.
  const charges =
    items.length === 0
      ? []
      : await db
          .select({ recurringId: transaction.recurringId, date: transaction.date, amountCents: transaction.amountCents })
          .from(transaction)
          .where(and(inArray(transaction.recurringId, [...itemById.keys()]), eq(transaction.isTransfer, false), ledgerFilterSql(filter)))
          .orderBy(asc(transaction.date), asc(transaction.id));
  const inRange = charges.filter((c) => c.date >= q.from && c.date <= q.to);
  const paid = (list: readonly { amountCents: bigint }[]): bigint => list.reduce((s, c) => s - c.amountCents, 0n);

  const years = [...new Set(months.map((m) => Number(m.slice(0, 4))))];
  const ofYear = (year: number, list: typeof charges) => list.filter((c) => Number(c.date.slice(0, 4)) === year);

  const thisMonth = monthKey(q.today);
  const lastYear: DateRange = { from: monthStart(addMonths(thisMonth, -12)), to: monthEnd(addMonths(thisMonth, -1)) };
  const yearBefore: DateRange = { from: monthStart(addMonths(thisMonth, -24)), to: monthEnd(addMonths(thisMonth, -13)) };
  const paidIn = (r: DateRange): bigint => paid(charges.filter((c) => c.date >= r.from && c.date <= r.to));
  const enoughHistory = charges.length > 0 && addMonthsClamped(charges[0]!.date, 24) <= q.today;
  const [now, before] = [paidIn(lastYear), paidIn(yearBefore)];

  const rows: Array<{ paid: bigint; view: SubscriptionReportRow }> = [];
  for (const item of items) {
    const mine = inRange.filter((c) => c.recurringId === item.id);
    const cost = yearly.get(item.id);
    if (cost === undefined && mine.length === 0) continue;
    // A refund linked to the item lowers what was paid; it is not a charge with a price.
    const out = mine.filter((c) => c.amountCents < 0n);
    const [first, last] = [out[0], out[out.length - 1]];
    const charge = (c: (typeof out)[number] | undefined) => (c === undefined ? null : { date: c.date, cents: (-c.amountCents).toString() });
    rows.push({
      paid: paid(mine),
      view: {
        recurringId: item.id,
        name: item.name,
        payeeName: item.payeeName,
        categoryName: item.categoryName,
        accountName: item.accountName,
        status: item.status,
        cadence: item.cadence,
        yearlyCents: cost === undefined ? null : cost.toString(),
        paidCents: paid(mine).toString(),
        count: mine.length,
        yearCents: years.map((y) => paid(ofYear(y, mine)).toString()),
        firstCharge: charge(first),
        lastCharge: charge(last),
        priceChangeCents: first === undefined || last === undefined ? null : (first.amountCents - last.amountCents).toString(),
      },
    });
  }
  rows.sort((a, b) => {
    const [x, y] = [yearly.get(a.view.recurringId) ?? -1n, yearly.get(b.view.recurringId) ?? -1n];
    if (x !== y) return x > y ? -1 : 1;
    if (a.paid !== b.paid) return a.paid > b.paid ? -1 : 1;
    return a.view.name !== b.view.name ? (a.view.name < b.view.name ? -1 : 1) : a.view.recurringId < b.view.recurringId ? -1 : 1;
  });

  return {
    meta,
    categories,
    runRate: { yearlyCents: yearlyTotal.toString(), monthlyCents: truncDiv(yearlyTotal, 12n).toString(), tagsIgnored: meta.tags.length > 0 },
    paidCents: paid(inRange).toString(),
    months: months.map((month) => ({ month, cents: paid(inRange.filter((c) => monthKey(c.date) === month)).toString() })),
    years: years.map((year) => ({ year, cents: paid(ofYear(year, inRange)).toString(), partial: q.from > `${year}-01-01` || q.to < `${year}-12-31` || q.today < `${year}-12-31` })),
    trend: enoughHistory ? { ...lastYear, cents: now.toString(), previousCents: before.toString(), changeCents: (now - before).toString(), changeBp: changeBp(now, before) } : null,
    rows: rows.map((r) => r.view),
  };
}
