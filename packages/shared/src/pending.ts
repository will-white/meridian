import { addDays, compareIsoDate, dayDiff, isoDateToUtcMs, type IsoDate } from "./dates.js";
import { normalizePayee } from "./payee.js";

/**
 * Pending transactions usually post later under a different id, often with a
 * slightly different description and date. When a posted item arrives whose id
 * we have not seen, we look for a local pending row to replace instead of
 * inserting a duplicate.
 */

export interface PendingRow {
  id: string;
  amountCents: bigint;
  date: IsoDate;
  description: string;
}

export interface PostedIncoming {
  externalId: string;
  amountCents: bigint;
  date: IsoDate;
  description: string;
}

export interface MatchPendingOptions<R extends PendingRow = PendingRow, P extends PostedIncoming = PostedIncoming> {
  /** Maximum days between the pending date and the posted date (as `dayDistance` counts them). Default 5. */
  maxDays?: number;
  /**
   * Days between a row and an item, for the window and the closest-date tie-break. Default: the
   * calendar days between their dates. A caller that knows more about the two dates passes its
   * own (audit a5-ingest-transfers-01, second round): a bank's file dates a purchase by the day
   * it posted, the feed by the day it was made, so across sources the posting day counts too; a
   * distance above `maxDays` (`Infinity` included) keeps the two apart.
   */
  dayDistance?: (row: R, item: P) => number;
  /**
   * With `dayDistance`: the dates it compares, on each side, so that only rows near an item are
   * looked at. Two rows with the same dates, amount and description must be equally far from
   * every item. Leave it out for a distance that knows more than these dates.
   */
  near?: { row: (row: R) => readonly IsoDate[]; item: (item: P) => readonly IsoDate[] };
  /**
   * Also match a posted amount that differs from the pending one (a tip added, a hold that
   * settled for another amount): same direction, at most half again either way, and a strong
   * description match (`STRONG_SIMILARITY`). Default true; duplicate detection across sources
   * turns it off, because two rows of one purchase always carry the same amount.
   */
  changedAmounts?: boolean;
  /** The least description similarity for an equal amount (always above 0). Default: anything above 0. */
  minSimilarity?: number;
  /**
   * An equal amount within the days is enough, whatever the texts: the closest text first, then
   * the closest date. For rows from another app's export, which may name a purchase in its own words.
   */
  anyText?: boolean;
}

/** A description match strong enough to accept a changed amount (audit a5-ingest-transfers-06). */
export const STRONG_SIMILARITY = 0.5;

/** Same direction, and the posted amount within half of the pending amount either way (50% to 150%). */
export function isChangedAmountMatch(pendingCents: bigint, postedCents: bigint): boolean {
  if (pendingCents === postedCents || pendingCents === 0n || postedCents === 0n) return false;
  if (pendingCents < 0n !== postedCents < 0n) return false;
  const p = pendingCents < 0n ? -pendingCents : pendingCents;
  const q = postedCents < 0n ? -postedCents : postedCents;
  return 2n * q >= p && 2n * q <= 3n * p;
}

interface Described {
  /** The normalized payee, in lower case. */
  name: string;
  tokens: ReadonlySet<string>;
}

function described(text: string): Described {
  const name = normalizePayee(text).toLowerCase();
  return { name, tokens: new Set(name.split(/[^a-z0-9]+/).filter((t) => t.length > 1)) };
}

function similarity(a: Described, b: Described): number {
  if (a.name && a.name === b.name) return 1;
  if (a.tokens.size === 0 || b.tokens.size === 0) return 0;
  let shared = 0;
  for (const t of a.tokens) if (b.tokens.has(t)) shared++;
  return shared / (a.tokens.size + b.tokens.size - shared);
}

/** 0..1 similarity: 1 for an identical normalized payee, else token overlap. */
export function descriptionSimilarity(a: string, b: string): number {
  return similarity(described(a), described(b));
}

/** `descriptionSimilarity` for many pairs of the same texts: each text is read once. */
export function similarityCache(): (a: string, b: string) => number {
  const texts = new Map<string, Described>();
  const of = (text: string) => {
    let t = texts.get(text);
    if (!t) texts.set(text, (t = described(text)));
    return t;
  };
  return (a, b) => similarity(of(a), of(b));
}

/** Rows nothing tells apart but their ids: taken in the order they were given. */
interface Alike<R> {
  rows: Array<{ row: R; order: number }>;
  taken: number;
  amountCents: bigint;
  text: Described;
}

/** Groups by the days they can be near to. Without days every group is a candidate for every item. */
class DayIndex<R> {
  private readonly byDay = new Map<number, Set<Alike<R>>>();
  private readonly all = new Set<Alike<R>>();
  add(group: Alike<R>, days: readonly number[] | null): void {
    this.all.add(group);
    for (const day of days ?? []) {
      const set = this.byDay.get(day);
      if (set) set.add(group);
      else this.byDay.set(day, new Set([group]));
    }
  }
  near(days: readonly number[] | null, maxDays: number): Iterable<Alike<R>> {
    if (days === null || days.length * (2 * maxDays + 1) > 4 * this.all.size) return this.all;
    const out = new Set<Alike<R>>();
    for (const day of days) for (let d = day - maxDays; d <= day + maxDays; d++) for (const g of this.byDay.get(d) ?? []) out.add(g);
    return out;
  }
}

/**
 * Returns a map of posted external id -> local pending row id. Greedy: posted items are visited
 * in date order; each takes the best unmatched pending row within the window, scoring
 * description similarity first and date distance second. Two passes:
 *
 * 1. Equal amount, and the descriptions share something (similarity above 0): a row whose
 *    description has nothing in common with the posted item is another purchase, whatever its
 *    amount (audit a5-ingest-transfers-07).
 * 2. Unless `changedAmounts` is false, the posted items still unmatched may take a row of the
 *    same merchant (similarity at least `STRONG_SIMILARITY`) whose amount is within half of
 *    theirs in the same direction: a tip, or a hold that settled for another amount (audit
 *    a5-ingest-transfers-06). The closest amount wins, then the date.
 */
export function matchPendingToPosted<R extends PendingRow, P extends PostedIncoming>(
  pending: readonly R[],
  posted: readonly P[],
  options: MatchPendingOptions<R, P> = {},
): Map<string, string> {
  const maxDays = options.maxDays ?? 5;
  const minSimilarity = options.minSimilarity ?? 0;
  const days = options.dayDistance ?? ((row: R, item: P) => Math.abs(dayDiff(row.date, item.date)));
  const near = options.dayDistance === undefined ? { row: (r: R) => [r.date], item: (p: P) => [p.date] } : options.near;
  const dayNumbers = (dates: readonly IsoDate[]) => [...new Set(dates)].map((d) => isoDateToUtcMs(d) / 86_400_000);
  const texts = new Map<string, Described>();
  const textOf = (text: string) => {
    let t = texts.get(text);
    if (!t) texts.set(text, (t = described(text)));
    return t;
  };

  // Rows of one amount, with the same days and description, are one group: a file of 20,000 fares of one price has a few groups a day.
  const byAmount = new Map<bigint, DayIndex<R>>();
  const everything = new DayIndex<R>();
  const groups = new Map<string, Alike<R>>();
  pending.forEach((row, order) => {
    const dates = near ? near.row(row) : null;
    const key = dates ? `${row.amountCents}|${dates.join(",")}|${row.description}` : `#${order}`;
    let group = groups.get(key);
    if (!group) {
      groups.set(key, (group = { rows: [], taken: 0, amountCents: row.amountCents, text: textOf(row.description) }));
      const numbers = dates && dayNumbers(dates);
      let index = byAmount.get(row.amountCents);
      if (!index) byAmount.set(row.amountCents, (index = new DayIndex()));
      index.add(group, numbers);
      everything.add(group, numbers);
    }
    group.rows.push({ row, order });
  });
  const result = new Map<string, string>();
  const ordered = [...posted].sort((a, b) => compareIsoDate(a.date, b.date) || a.externalId.localeCompare(b.externalId));
  const itemDays = (item: P) => (near ? dayNumbers(near.item(item)) : null);
  const take = (item: P, group: Alike<R>) => result.set(item.externalId, group.rows[group.taken++]!.row.id);

  for (const item of ordered) {
    const index = byAmount.get(item.amountCents);
    if (!index) continue;
    const text = textOf(item.description);
    let best: Alike<R> | undefined;
    let bestScore = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestOrder = 0;
    for (const group of index.near(itemDays(item), maxDays)) {
      const first = group.rows[group.taken];
      if (!first) continue;
      const distance = days(first.row, item);
      if (!(distance <= maxDays)) continue;
      const score = similarity(group.text, text);
      if ((score === 0 && !options.anyText) || score < minSimilarity) continue;
      if (score > bestScore || (score === bestScore && (distance < bestDistance || (distance === bestDistance && first.order < bestOrder)))) {
        best = group;
        bestScore = score;
        bestDistance = distance;
        bestOrder = first.order;
      }
    }
    if (best) take(item, best);
  }
  if (options.changedAmounts === false) return result;

  const abs = (v: bigint) => (v < 0n ? -v : v);
  for (const item of ordered) {
    if (result.has(item.externalId)) continue;
    const text = textOf(item.description);
    let best: Alike<R> | undefined;
    let bestScore = 0;
    let bestGap = 0n;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestOrder = 0;
    for (const group of everything.near(itemDays(item), maxDays)) {
      const first = group.rows[group.taken];
      if (!first || !isChangedAmountMatch(group.amountCents, item.amountCents)) continue;
      const distance = days(first.row, item);
      if (!(distance <= maxDays)) continue;
      const score = similarity(group.text, text);
      if (score < STRONG_SIMILARITY) continue;
      const gap = abs(group.amountCents - item.amountCents);
      const better =
        !best || score > bestScore || (score === bestScore && (gap < bestGap || (gap === bestGap && (distance < bestDistance || (distance === bestDistance && first.order < bestOrder)))));
      if (better) {
        best = group;
        bestScore = score;
        bestGap = gap;
        bestDistance = distance;
        bestOrder = first.order;
      }
    }
    if (best) take(item, best);
  }
  return result;
}

/**
 * For each item, by date and then in the order given, the nearest free row of its amount at most
 * `maxDays` away: the earlier of two at one distance, then the smaller id. Each row once. (The
 * bank row an investment row is linked to; the import's preview and the import both ask here.)
 */
export function nearestSameAmount<R extends { id: string; date: IsoDate; amountCents: bigint }, I extends { date: IsoDate; amountCents: bigint }>(items: readonly I[], rows: readonly R[], maxDays: number): Map<I, R> {
  const keyOf = (amountCents: bigint, date: IsoDate) => `${amountCents}|${date}`;
  const free = new Map<string, { rows: R[]; taken: number }>();
  for (const row of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const key = keyOf(row.amountCents, row.date);
    const list = free.get(key);
    if (list) list.rows.push(row);
    else free.set(key, { rows: [row], taken: 0 });
  }
  const out = new Map<I, R>();
  for (const item of [...items].sort((a, b) => compareIsoDate(a.date, b.date))) {
    for (let d = 0; d <= maxDays && !out.has(item); d++) {
      for (const date of d === 0 ? [item.date] : [addDays(item.date, -d), addDays(item.date, d)]) {
        const list = free.get(keyOf(item.amountCents, date));
        const row = list?.rows[list.taken];
        if (!row) continue;
        list!.taken++;
        out.set(item, row);
        break;
      }
    }
  }
  return out;
}
