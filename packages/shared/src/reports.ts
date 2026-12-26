import { addDays, dayDiff, type IsoDate } from "./dates.js";
import type { Bucket } from "./enums.js";
import { addMonths, addMonthsClamped, monthDiff, monthEnd, monthKey, monthStart, truncDiv } from "./months.js";

/**
 * Pure arithmetic of the reports (docs/design/phase-6/polish.md §1): the comparison windows, the
 * changes and shares, the savings rate and the cash-flow Sankey. Integer cents and basis points;
 * every ratio truncates toward zero.
 */

export interface DateRange {
  from: IsoDate;
  /** Inclusive. */
  to: IsoDate;
}

// ---- Range and comparison windows (§1.2) ----

/** Ten years plus one for the comparison year. */
export const MAX_REPORT_MONTHS = 132;

/** Whether [from, to] is longer than `MAX_REPORT_MONTHS` months. */
export function reportRangeTooLong(from: IsoDate, to: IsoDate): boolean {
  return to >= addMonthsClamped(from, MAX_REPORT_MONTHS);
}

export interface ComparisonWindows {
  /** The part of the range that is compared: up to today, or the whole range. */
  basis: DateRange;
  previous: DateRange;
  yearAgo: DateRange;
  /** The range goes past today, so `basis` is shorter than it. */
  partial: boolean;
}

/**
 * What a range is compared with. A range of whole months goes against the same number of months
 * before it and the same months a year ago; one in progress against the same days of those months,
 * clamped to their length. Any other range goes against the equally long stretch that ends the day
 * before it. A complete month ends on the target month's own end (February 29 → January 31), not
 * on a shifted day.
 */
export function comparisonWindows(from: IsoDate, to: IsoDate, today: IsoDate): ComparisonWindows {
  const end = from > today || to <= today ? to : today;
  const partial = end < to;
  const basis = { from, to: end };
  const wholeMonths = from === monthStart(monthKey(from)) && to === monthEnd(monthKey(to));
  const shiftEnd = (months: number): IsoDate => (wholeMonths && !partial ? monthEnd(addMonths(monthKey(to), months)) : addMonthsClamped(end, months));
  const yearAgo = { from: addMonthsClamped(from, -12), to: shiftEnd(-12) };
  if (wholeMonths) {
    const k = monthDiff(monthKey(from), monthKey(to)) + 1;
    return { basis, previous: { from: monthStart(addMonths(monthKey(from), -k)), to: shiftEnd(-k) }, yearAgo, partial };
  }
  const days = dayDiff(from, end) + 1;
  return { basis, previous: { from: addDays(from, -days), to: addDays(from, -1) }, yearAgo, partial };
}

/** The change against a window, in basis points of it; null when the window's amount is not positive ("new" or "n/a"). */
export function changeBp(basisCents: bigint, previousCents: bigint): number | null {
  return previousCents > 0n ? Number(truncDiv((basisCents - previousCents) * 10000n, previousCents)) : null;
}

/** Each amount's share of the positive amounts, so that a refund never pushes a share past 100 %; 0 for the rest, null when nothing is positive. */
export function sharesBp(amounts: readonly bigint[]): Array<number | null> {
  const total = amounts.reduce((sum, a) => (a > 0n ? sum + a : sum), 0n);
  return amounts.map((a) => (total === 0n ? null : a > 0n ? Number(truncDiv(a * 10000n, total)) : 0));
}

// ---- Income, spending and savings rate (§1.4) ----

export interface IncomeSpending {
  incomeCents: bigint;
  /** Bills and spending. */
  spentCents: bigint;
  /** Income − spent: saved to goals, or left in the account. */
  keptCents: bigint;
  /** Kept ÷ income; null without income. */
  rateBp: number | null;
}

/** The savings rate of a period, always from the period's sums: a mean of monthly rates is a different, wrong number. */
export function incomeSpending(incomeCents: bigint, spentCents: bigint): IncomeSpending {
  const keptCents = incomeCents - spentCents;
  return { incomeCents, spentCents, keptCents, rateBp: incomeCents > 0n ? Number(truncDiv(keptCents * 10000n, incomeCents)) : null };
}

// ---- Cash-flow Sankey (§1.5) ----

/** This many of a bucket's categories get a node of their own; the rest are one "Other (n)". */
export const SANKEY_TOP_CATEGORIES = 12;

export type SankeyNodeKind =
  | "hub"
  | "category"
  | "bucket"
  /** The categories past the largest twelve of one group. */
  | "other"
  /** Money that came back in bills or spending categories. */
  | "refunds"
  /** Goals the household took more out of than it put in. */
  | "from_savings"
  /** Income categories whose net was money out. */
  | "income_reversals"
  | "uncategorized"
  /** In exceeded out; the rest stayed in the accounts. */
  | "left_over"
  /** Out exceeded in; the difference came from balances. */
  | "from_balances";

export interface SankeyNode {
  id: string;
  kind: SankeyNodeKind;
  label: string;
  /** The bucket of a bucket, category or "Other" node; null elsewhere. */
  bucket: Bucket | null;
  categoryId: string | null;
  side: "in" | "hub" | "out";
  /** What flows through the node. */
  cents: bigint;
  /** A bucket with refunds in it: its net, the figure of the plan page. Null when it is `cents`. */
  netCents: bigint | null;
}

export interface SankeyLink {
  source: string;
  target: string;
  cents: bigint;
}

export interface Sankey {
  nodes: SankeyNode[];
  links: SankeyLink[];
  /** Σ into the hub = Σ out of it. */
  throughCents: bigint;
}

export interface SankeyCategory {
  id: string;
  name: string;
  bucket: Bucket;
}

export const HUB_ID = "hub";
const BUCKET_LABEL: Record<Bucket, string> = { income: "Income", bills: "Bills", savings: "Savings", spending: "Spending" };
const OUT_BUCKETS = ["bills", "savings", "spending"] as const;

interface Leaf {
  category: SankeyCategory;
  /** Magnitude, > 0. */
  cents: bigint;
}

function byCentsThenName(a: Leaf, b: Leaf): number {
  if (a.cents !== b.cents) return a.cents > b.cents ? -1 : 1;
  if (a.category.name !== b.category.name) return a.category.name < b.category.name ? -1 : 1;
  return a.category.id < b.category.id ? -1 : a.category.id > b.category.id ? 1 : 0;
}

const total = (leaves: readonly Leaf[]): bigint => leaves.reduce((sum, l) => sum + l.cents, 0n);

/**
 * The household's money over a period as a balanced flow: income categories → "Money in" (the
 * hub) → buckets → categories. Money is fungible, so nothing says which paycheck paid which bill;
 * the hub keeps the chart from inventing it (decision P2).
 *
 * `amounts` are the categories' actuals over the whole range in their bucket's direction (a refund
 * reduces its category; a goal's transfers are in it), at most one entry per category;
 * `uncategorizedSignedCents` is signed as in the ledger. A negative amount moves to the other side
 * of the hub. What is missing on one side is "Left over" or "From balances", so the chart always
 * balances; `assertBalanced` proves it before the result leaves.
 */
export function buildSankey(amounts: ReadonlyArray<{ categoryId: string; cents: bigint }>, uncategorizedSignedCents: bigint, categories: readonly SankeyCategory[]): Sankey {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const nodes: SankeyNode[] = [];
  const links: SankeyLink[] = [];
  let into = 0n;
  let outOf = 0n;

  const positive: Record<Bucket, Leaf[]> = { income: [], bills: [], savings: [], spending: [] };
  const negative: Record<Bucket, Leaf[]> = { income: [], bills: [], savings: [], spending: [] };
  for (const a of amounts) {
    const category = byId.get(a.categoryId);
    if (category === undefined) throw new Error(`Sankey: no category ${a.categoryId}`);
    if (a.cents > 0n) positive[category.bucket].push({ category, cents: a.cents });
    else if (a.cents < 0n) negative[category.bucket].push({ category, cents: -a.cents });
  }

  /** The leaves' nodes and their links to (or from) `parent`: the largest twelve, then "Other (n)". */
  const addLeaves = (group: string, bucket: Bucket | null, leaves: Leaf[], parent: string, side: "in" | "out", suffix = ""): void => {
    const sorted = [...leaves].sort(byCentsThenName);
    const link = (id: string, cents: bigint) => links.push(side === "in" ? { source: id, target: parent, cents } : { source: parent, target: id, cents });
    for (const l of sorted.slice(0, SANKEY_TOP_CATEGORIES)) {
      const id = `category:${l.category.id}`;
      nodes.push({ id, kind: "category", label: `${l.category.name}${suffix}`, bucket: l.category.bucket, categoryId: l.category.id, side, cents: l.cents, netCents: null });
      link(id, l.cents);
    }
    const rest = sorted.slice(SANKEY_TOP_CATEGORIES);
    if (rest.length > 0) {
      const id = `other:${group}`;
      nodes.push({ id, kind: "other", label: `Other (${rest.length})${suffix}`, bucket, categoryId: null, side, cents: total(rest), netCents: null });
      link(id, total(rest));
    }
  };
  /** A node beside the hub, with its link. */
  const addBeside = (node: Pick<SankeyNode, "id" | "kind" | "label" | "cents"> & Partial<SankeyNode>, side: "in" | "out"): void => {
    nodes.push({ bucket: null, categoryId: null, netCents: null, side, ...node });
    if (side === "in") {
      links.push({ source: node.id, target: HUB_ID, cents: node.cents });
      into += node.cents;
    } else {
      links.push({ source: HUB_ID, target: node.id, cents: node.cents });
      outOf += node.cents;
    }
  };

  // In: income straight to the hub, then money that came back.
  addLeaves("income", "income", positive.income, HUB_ID, "in");
  into += total(positive.income);
  const refunds = [...negative.bills, ...negative.spending];
  if (refunds.length > 0) {
    addBeside({ id: "refunds", kind: "refunds", label: "Refunds", cents: total(refunds) }, "in");
    addLeaves("refunds", null, refunds, "refunds", "in", " (refund)");
  }
  if (negative.savings.length > 0) {
    addBeside({ id: "from_savings", kind: "from_savings", label: "From savings", cents: total(negative.savings) }, "in");
    addLeaves("from_savings", "savings", negative.savings, "from_savings", "in", " (withdrawn)");
  }
  if (uncategorizedSignedCents > 0n) addBeside({ id: "uncategorized", kind: "uncategorized", label: "Uncategorized income", cents: uncategorizedSignedCents }, "in");

  // Out: the buckets, income that went back, what has no category.
  for (const bucket of OUT_BUCKETS) {
    const leaves = positive[bucket];
    if (leaves.length === 0) continue;
    const back = total(negative[bucket]);
    addBeside({ id: `bucket:${bucket}`, kind: "bucket", label: BUCKET_LABEL[bucket], bucket, cents: total(leaves), netCents: back === 0n ? null : total(leaves) - back }, "out");
    addLeaves(bucket, bucket, leaves, `bucket:${bucket}`, "out");
  }
  if (negative.income.length > 0) {
    addBeside({ id: "income_reversals", kind: "income_reversals", label: "Income reversals", cents: total(negative.income) }, "out");
    addLeaves("income_reversals", "income", negative.income, "income_reversals", "out", " (reversed)");
  }
  if (uncategorizedSignedCents < 0n) addBeside({ id: "uncategorized", kind: "uncategorized", label: "Uncategorized", cents: -uncategorizedSignedCents }, "out");

  if (into > outOf) addBeside({ id: "left_over", kind: "left_over", label: "Left over", cents: into - outOf }, "out");
  else if (outOf > into) addBeside({ id: "from_balances", kind: "from_balances", label: "From balances", cents: outOf - into }, "in");
  if (into > 0n) nodes.push({ id: HUB_ID, kind: "hub", label: "Money in", bucket: null, categoryId: null, side: "hub", cents: into, netCents: null });

  const sankey = { nodes, links, throughCents: into };
  assertBalanced(sankey);
  return sankey;
}

/**
 * The chart's invariants, to the cent: every link is positive and joins two nodes, and what enters
 * a node leaves it (the hub and the groups) or is the node's own amount (the ends). A failure is a
 * bug, and an error is better than a slightly wrong chart.
 */
export function assertBalanced(s: Sankey): void {
  const inflow = new Map<string, bigint>();
  const outflow = new Map<string, bigint>();
  const ids = new Set(s.nodes.map((n) => n.id));
  if (ids.size !== s.nodes.length) throw new Error("Sankey: a node is there twice");
  for (const l of s.links) {
    if (l.cents <= 0n || !ids.has(l.source) || !ids.has(l.target)) throw new Error(`Sankey: bad link ${l.source} → ${l.target}`);
    outflow.set(l.source, (outflow.get(l.source) ?? 0n) + l.cents);
    inflow.set(l.target, (inflow.get(l.target) ?? 0n) + l.cents);
  }
  for (const n of s.nodes) {
    const a = inflow.get(n.id) ?? n.cents;
    const b = outflow.get(n.id) ?? n.cents;
    if (a !== n.cents || b !== n.cents) throw new Error(`Sankey: ${n.id} does not balance`);
  }
  if ((inflow.get(HUB_ID) ?? 0n) !== s.throughCents || (outflow.get(HUB_ID) ?? 0n) !== s.throughCents) throw new Error("Sankey: the hub does not balance");
}
