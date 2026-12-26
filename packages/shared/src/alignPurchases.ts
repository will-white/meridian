import { addDays, dayDiff, type IsoDate } from "./dates.js";
import { similarityCache } from "./pending.js";

/**
 * Which rows of another app's history are which rows of the bank (docs/improvements.md, "The end of
 * a history"). For an amount met once this is the nearest day. For one that repeats (a coffee every
 * morning) the nearest day is wrong as soon as the bank dates a purchase by the day it posts: the
 * bank's row of the 9th is the coffee of the 8th, but the history has one on the 9th, and so on to
 * the history's last coffee, which is then left over next to a bank row "after the end". So the
 * rows of one amount are matched as two sequences: the likeliest order-preserving pairing, given
 * how long this bank takes to post, which the amounts met only once show.
 */

export interface AlignRow {
  id: string;
  amountCents: bigint;
  date: IsoDate;
  description: string;
}
export interface AlignItem {
  externalId: string;
  amountCents: bigint;
  date: IsoDate;
  description: string;
  /** The day it posted, when the bank gives it beside the day of the purchase. */
  postedDate: IsoDate | null;
}
export interface AlignOptions {
  maxDays: number;
  /** The history's last day. */
  end: IsoDate;
  /** The days the bank's list covers: a history row within them should have its bank row. */
  listed: { from: IsoDate; to: IsoDate };
}

const MAX_POSTING_DAYS = 31;
/** What a delay costs before anything is known of the bank: nearer is likelier, and a bank is rarely earlier than the other app. */
const PRIOR: Readonly<Record<number, number>> = { 0: 0.45, 1: 0.22, 2: 0.13, 3: 0.1, 4: 0.04, 5: 0.02, [-1]: 0.02, [-2]: 0.008, [-3]: 0.004, [-4]: 0.002, [-5]: 0.001 };
/** How many observed delays the prior is worth. */
const PRIOR_WEIGHT = 3;
/** Costs are minus the logarithm of a probability. A history row the bank should list and does not: next to never, or a coffee of last month is left over instead of the last one. */
const MISSING_AT_BANK = 20;
/** A bank row the history should have and does not; less strange in its last two days; and after its end nothing strange. */
const MISSING_IN_HISTORY = 4;
const MISSING_AT_THE_END = 2;
const NEW_AFTER_END = 0.7;

/** Days from the history's day to the bank's, by whichever of the bank's two dates is nearer. */
function delay(row: AlignRow, item: AlignItem): number {
  const days = dayDiff(row.date, item.date);
  if (item.postedDate === null) return days;
  const posted = dayDiff(row.date, item.postedDate);
  return Math.abs(posted) < Math.abs(days) ? posted : days;
}

function byAmount<T extends { amountCents: bigint }>(list: readonly T[]): Map<bigint, T[]> {
  const out = new Map<bigint, T[]>();
  for (const x of list) {
    const group = out.get(x.amountCents);
    if (group) group.push(x);
    else out.set(x.amountCents, [x]);
  }
  return out;
}

/** The share of purchases per delay, from the amounts that each side has once. */
function delayModel(rows: ReadonlyMap<bigint, readonly AlignRow[]>, items: ReadonlyMap<bigint, readonly AlignItem[]>, maxDays: number): (days: number) => number {
  const seen = new Map<number, number>();
  let total = 0;
  for (const [amount, group] of rows) {
    const theirs = items.get(amount);
    if (group.length !== 1 || theirs?.length !== 1) continue;
    const days = delay(group[0]!, theirs[0]!);
    if (Math.abs(days) > maxDays) continue;
    seen.set(days, (seen.get(days) ?? 0) + 1);
    total++;
  }
  return (days) => ((seen.get(days) ?? 0) + PRIOR_WEIGHT * (PRIOR[days] ?? 0.001)) / (total + PRIOR_WEIGHT);
}

/** The likeliest pairing of two sequences, both in date order; only pairs within the days. */
function alignSequences(rows: readonly AlignRow[], items: readonly AlignItem[], costs: { free: (r: AlignRow) => number; fresh: (i: AlignItem) => number; pair: (r: AlignRow, i: AlignItem) => number }): Array<[AlignItem, AlignRow]> {
  // best[j]: the least cost of the rows so far with the first j items. Only items that can still be near a row are kept.
  const steps: Array<{ lo: number; how: Uint8Array }> = [];
  const reach = (row: AlignRow): [number, number] => {
    // An item's date is at most a posting time before the day that is compared.
    while (first < items.length && dayDiff(items[first]!.date, row.date) > MAX_POSTING_DAYS) first++;
    while (last < items.length && dayDiff(row.date, items[last]!.date) <= MAX_POSTING_DAYS) last++;
    return [first, last];
  };
  let first = 0;
  let last = 0;
  let lo = 0;
  let best: number[] = [0];
  for (const row of rows) {
    const [from, to] = reach(row);
    // Fill up to `to` with items that are new purchases.
    for (let j = lo + best.length; j <= to; j++) best.push(best[best.length - 1]! + costs.fresh(items[j - 1]!));
    const free = costs.free(row);
    const next: number[] = [];
    const how = new Uint8Array(to - from + 1);
    for (let j = from; j <= to; j++) {
      let least = best[j - lo]! + free;
      let step = 0;
      if (j > from) {
        const alone = next[j - from - 1]! + costs.fresh(items[j - 1]!);
        if (alone < least) [least, step] = [alone, 1];
        const paired = best[j - 1 - lo]! + costs.pair(row, items[j - 1]!);
        if (paired <= least) [least, step] = [paired, 2];
      }
      next.push(least);
      how[j - from] = step;
    }
    steps.push({ lo: from, how });
    best = next;
    lo = from;
  }
  const out: Array<[AlignItem, AlignRow]> = [];
  // Items after the last kept one are new; so are those the window has left behind.
  let j = lo + best.length - 1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { lo: from, how } = steps[i]!;
    // Items beyond this row's reach were new.
    j = Math.min(j, from + how.length - 1);
    while (j > from && how[j - from] === 1) j--;
    if (j > from && how[j - from] === 2) out.push([items[--j]!, rows[i]!]);
  }
  return out;
}

/**
 * Item external id -> row id, each used once: first rows and items whose texts share something, then
 * what is left by the amount alone. The caller decides what a pair without a common text is worth
 * after the history's end.
 */
export function alignPurchases(rows: readonly AlignRow[], items: readonly AlignItem[], options: AlignOptions): Map<string, string> {
  const out = new Map<string, string>();
  const { maxDays, end, listed } = options;
  const rowsOf = byAmount(rows);
  const itemsOf = byAmount(items);
  const share = delayModel(rowsOf, itemsOf, maxDays);
  const pair = (row: AlignRow, item: AlignItem): number => {
    const days = delay(row, item);
    return Math.abs(days) > maxDays ? Number.POSITIVE_INFINITY : -Math.log(share(days));
  };
  const free = (row: AlignRow): number => {
    // Its bank row may be dated before the bank's list begins, or still be coming.
    const [before, after] = [dayDiff(row.date, listed.from), dayDiff(row.date, listed.to)];
    let outside = 0;
    for (let days = -maxDays; days <= maxDays; days++) if ((before > 0 && days < before) || days > after) outside += share(days);
    return before > maxDays ? 0 : Math.min(MISSING_AT_BANK, -Math.log(Math.min(1, outside) + 1e-12));
  };
  const lateFrom = addDays(end, -1);
  const fresh = (item: AlignItem): number => (item.date > end ? NEW_AFTER_END : item.date >= lateFrom ? MISSING_AT_THE_END : MISSING_IN_HISTORY);
  const usedRows = new Set<string>();
  const run = (mine: readonly AlignRow[], theirs: readonly AlignItem[]) => {
    const r = mine.filter((x) => !usedRows.has(x.id)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const i = theirs.filter((x) => !out.has(x.externalId)).sort((a, b) => (a.date === b.date ? (a.externalId < b.externalId ? -1 : 1) : a.date < b.date ? -1 : 1));
    if (r.length === 0 || i.length === 0) return;
    for (const [item, row] of alignSequences(r, i, { free, fresh, pair })) {
      out.set(item.externalId, row.id);
      usedRows.add(row.id);
    }
  };
  const similarity = similarityCache();
  for (const [amount, mine] of rowsOf) {
    const theirs = itemsOf.get(amount);
    if (!theirs) continue;
    // One sequence per shop: texts that share something, directly or through another text.
    const itemTexts = [...new Set(theirs.map((i) => i.description))];
    const shops: Array<{ rows: Set<string>; items: Set<string> }> = [];
    for (const text of new Set(mine.map((r) => r.description))) {
      const alike = itemTexts.filter((t) => similarity(text, t) > 0);
      if (alike.length === 0) continue;
      const joined = { rows: new Set([text]), items: new Set(alike) };
      for (let k = shops.length - 1; k >= 0; k--) {
        if (!alike.some((t) => shops[k]!.items.has(t))) continue;
        for (const t of shops[k]!.rows) joined.rows.add(t);
        for (const t of shops[k]!.items) joined.items.add(t);
        shops.splice(k, 1);
      }
      shops.push(joined);
    }
    for (const shop of shops) run(mine.filter((r) => shop.rows.has(r.description)), theirs.filter((i) => shop.items.has(i.description)));
    run(mine, theirs);
  }
  return out;
}
