import { addDays, dayDiff, type IsoDate } from "./dates.js";
import { similarityCache, STRONG_SIMILARITY } from "./pending.js";

/**
 * Which rows of another app's history are which rows of the bank (docs/improvements.md, "The end of
 * a history"). For an amount met once this is the nearest day. For one that repeats (a coffee every
 * morning) the nearest day is wrong as soon as the bank dates a purchase by the day it posts: the
 * bank's row of the 9th is the coffee of the 8th, but the history has one on the 9th, and so on to
 * the history's last coffee, which is then left over next to a bank row "after the end". So the
 * rows of one amount are matched as two sequences: the likeliest order-preserving pairing, given
 * how long this bank takes to post, which the amounts met only once show.
 *
 * A bank row dated after the history's end may be the history's last coffee or a new one. It is paired
 * for certain only when the other reading is clearly less likely; else the pair is said to be unsure.
 */

export interface AlignRow {
  id: string;
  amountCents: bigint;
  date: IsoDate;
  description: string;
  /** Only an item whose text shares something with this row's can be it, on any day. */
  needsText?: boolean;
  /**
   * The bank is known to have this purchase, so its row is not missing there: a file of the bank named it
   * (its row may still be dated before this list begins), or the bank listed it as pending and does so no longer.
   */
  atBank?: "file" | "posted" | undefined;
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
  /** The days the bank's list covers, from its first row to its last: a history row within them should have its bank row. */
  listed: { from: IsoDate; to: IsoDate };
}
export interface AlignedPair {
  rowId: string;
  /** False: as likely, or nearly, the item is a new purchase, and the history has a row the bank does not. Only of an item dated after the end. */
  sure: boolean;
}

const MAX_POSTING_DAYS = 31;
type Shares = Readonly<Record<number, number>>;
/**
 * How long banks take to date a purchase after the other app, as shares of the purchases by days: one
 * of which nothing is known (nearer is likelier, and a bank is rarely earlier than the other app), one that gives
 * the day of the purchase, one that posts the next day, and one that takes up to three days, any alike.
 */
const BANKS: readonly Shares[] = [
  { 0: 0.45, 1: 0.22, 2: 0.13, 3: 0.1, 4: 0.04, 5: 0.02, [-1]: 0.02, [-2]: 0.008, [-3]: 0.004, [-4]: 0.002, [-5]: 0.001 },
  { 0: 0.92, 1: 0.03, 2: 0.015, 3: 0.01, 4: 0.005, 5: 0.003, [-1]: 0.01, [-2]: 0.003, [-3]: 0.002, [-4]: 0.001, [-5]: 0.001 },
  { 0: 0.05, 1: 0.8, 2: 0.07, 3: 0.05, 4: 0.01, 5: 0.005, [-1]: 0.01, [-2]: 0.002, [-3]: 0.001, [-4]: 0.001, [-5]: 0.001 },
  { 0: 0.24, 1: 0.24, 2: 0.23, 3: 0.22, 4: 0.03, 5: 0.015, [-1]: 0.015, [-2]: 0.004, [-3]: 0.003, [-4]: 0.002, [-5]: 0.001 },
];
/** How many observed delays the prior is worth. */
const PRIOR_WEIGHT = 3;
/** Costs are minus the logarithm of a probability. A history row the bank should list and does not (cash, another card): about one in a hundred. */
const MISSING_AT_BANK = 4.6;
/** The same for a row the bank is known to have. */
const KNOWN_AT_BANK = 20;
/** A bank row the history should have and does not; less strange in its last two days; and after its end nothing strange. */
const MISSING_IN_HISTORY = 4;
const MISSING_AT_THE_END = 2;
const NEW_AFTER_END = 0.7;
/** An amount each side has once is rarely met again within days. */
const ANOTHER_AFTER_END = 4;
/** What texts that share little cost at most, so that a day rather than a word is given up for an equal one. */
const OTHER_TEXT = 2;
/** What is likelier by less than this (e^3 is 20 to 1) is not certain: the kind of bank, and that an item after the end is a row of the history. */
const LIKELY = 3;
/** The other way round the doubt goes further (e^5 is 150 to 1): a row that is probably new is still asked about, or listed. */
const SURE = 5;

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

/** The share of purchases per delay, from the amounts that each side has once; and what those cost under each kind of bank, each foretold from the ones before it. */
function delayModel(rows: ReadonlyMap<bigint, readonly AlignRow[]>, items: ReadonlyMap<bigint, readonly AlignItem[]>, maxDays: number): (bank: Shares) => { share: (days: number) => number; cost: number } {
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
  return (bank) => {
    const prior = (days: number) => PRIOR_WEIGHT * (bank[days] ?? 0.001);
    let cost = 0;
    for (const [days, times] of seen) for (let k = 0; k < times; k++) cost -= Math.log(prior(days) + k);
    for (let k = 0; k < total; k++) cost += Math.log(PRIOR_WEIGHT + k);
    return { share: (days) => ((seen.get(days) ?? 0) + prior(days)) / (total + PRIOR_WEIGHT), cost };
  };
}

interface Costs {
  free: (r: AlignRow) => number;
  fresh: (i: AlignItem) => number;
  pair: (r: AlignRow, i: AlignItem) => number;
}

/** The likeliest pairing of two sequences, both in date order; only pairs within the days. */
function alignSequences(rows: readonly AlignRow[], items: readonly AlignItem[], costs: Costs): Array<[AlignItem, AlignRow]> {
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
 * `alignSequences`, with what is in doubt at the end of the history. The number of purchases is what
 * matters: a pair more is a purchase less. So the sequences are paired twice, with a history row
 * that has no bank row made less likely by `SURE` and likelier by `LIKELY`. The first pairs more. As many
 * pairs as the second does without, the last ones of items dated after the end, are unsure.
 */
function alignEnds(rows: readonly AlignRow[], items: readonly AlignItem[], end: IsoDate, costs: Costs): Array<{ item: AlignItem; row: AlignRow; sure: boolean }> {
  const [most, fewest] = [SURE, -LIKELY].map((more) => alignSequences(rows, items, { ...costs, free: (r) => costs.free(r) + more })) as [Array<[AlignItem, AlignRow]>, Array<[AlignItem, AlignRow]>];
  const late = (pairs: ReadonlyArray<readonly [AlignItem, AlignRow]>) => pairs.filter(([item]) => item.date > end).length;
  let unsure = Math.min(most.length - fewest.length, late(most) - late(fewest));
  // The last pair comes first.
  return most.map(([item, row]) => ({ item, row, sure: item.date <= end || unsure-- <= 0 }));
}

/** Texts put together that `alike` says belong together, directly or through another text. */
function shopsOf(rowTexts: readonly string[], itemTexts: readonly string[], alike: (row: string, item: string) => boolean): Array<{ rows: Set<string>; items: Set<string> }> {
  const shops: Array<{ rows: Set<string>; items: Set<string> }> = [];
  for (const text of rowTexts) {
    const theirs = itemTexts.filter((t) => alike(text, t));
    if (theirs.length === 0) continue;
    const joined = { rows: new Set([text]), items: new Set(theirs) };
    for (let k = shops.length - 1; k >= 0; k--) {
      if (!theirs.some((t) => shops[k]!.items.has(t))) continue;
      for (const t of shops[k]!.rows) joined.rows.add(t);
      for (const t of shops[k]!.items) joined.items.add(t);
      shops.splice(k, 1);
    }
    shops.push(joined);
  }
  return shops;
}

/**
 * Item external id -> its row, each used once. First rows and items whose texts are each other's
 * closest and strongly alike, then those whose texts share something, then what is left by the amount
 * alone. The caller decides what a pair without a common text is worth after the history's end.
 * Of the `BANKS` the ones count under which the rows and items together are likeliest.
 */
export function alignPurchases(rows: readonly AlignRow[], items: readonly AlignItem[], options: AlignOptions): Map<string, AlignedPair> {
  const rowsOf = byAmount(rows);
  const itemsOf = byAmount(items);
  const model = delayModel(rowsOf, itemsOf, options.maxDays);
  const similarity = similarityCache();
  const found = BANKS.map((bank) => alignFor(rowsOf, itemsOf, model(bank), similarity, options));
  const least = Math.min(...found.map((f) => f.cost));
  const likely = found.filter((f) => f.cost < least + LIKELY).sort((a, b) => a.cost - b.cost);
  // Of the likely ones the one that pairs most after the end is told, and what another does without is unsure.
  const lateItems = [...itemsOf.values()].map((list) => list.filter((i) => i.date > options.end).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.externalId < b.externalId ? 1 : -1)));
  const late = (pairs: Map<string, AlignedPair>, list: readonly AlignItem[]) => list.filter((i) => pairs.get(i.externalId)?.sure);
  const paired = (f: (typeof found)[number]) => lateItems.flat().filter((i) => f.pairs.has(i.externalId)).length;
  const best = likely.reduce((most, f) => (paired(f) > paired(most) ? f : most));
  for (const list of lateItems) {
    const mine = late(best.pairs, list);
    const everywhere = Math.min(...likely.map((f) => late(f.pairs, list).length));
    for (const item of mine.slice(0, mine.length - everywhere)) best.pairs.set(item.externalId, { ...best.pairs.get(item.externalId)!, sure: false });
  }
  return best.pairs;
}

/** `alignPurchases` for one bank, with what it costs. */
function alignFor(rowsOf: ReadonlyMap<bigint, readonly AlignRow[]>, itemsOf: ReadonlyMap<bigint, readonly AlignItem[]>, { share, cost: ofOnes }: { share: (days: number) => number; cost: number }, similarity: ReturnType<typeof similarityCache>, options: AlignOptions): { pairs: Map<string, AlignedPair>; cost: number } {
  const out = new Map<string, AlignedPair>();
  const { maxDays, end, listed } = options;
  let cost = ofOnes;
  const pairBy = (text: (row: AlignRow, item: AlignItem) => number) => (row: AlignRow, item: AlignItem): number => {
    const days = delay(row, item);
    return Math.abs(days) > maxDays ? Number.POSITIVE_INFINITY : text(row, item) - Math.log(share(days));
  };
  const byText = pairBy((row, item) => OTHER_TEXT * (1 - similarity(row.description, item.description)));
  const byAmountAlone = pairBy(() => 0);
  const free = (row: AlignRow): number => {
    if (row.atBank === "posted") return KNOWN_AT_BANK;
    // Its bank row may be dated before the bank's list begins, or still be coming.
    const [before, after] = [dayDiff(row.date, listed.from), dayDiff(row.date, listed.to)];
    let outside = 0;
    for (let days = -maxDays; days <= maxDays; days++) if ((before > 0 && days < before) || (days > after && row.atBank === undefined)) outside += share(days);
    return before > maxDays ? 0 : Math.min(row.atBank === "file" ? KNOWN_AT_BANK : MISSING_AT_BANK, -Math.log(Math.min(1, outside) + 1e-12));
  };
  const lateFrom = addDays(end, -1);
  const fresh = (repeats: boolean) => (item: AlignItem): number => (item.date > end ? (repeats ? NEW_AFTER_END : ANOTHER_AFTER_END) : item.date >= lateFrom ? MISSING_AT_THE_END : MISSING_IN_HISTORY);
  const usedRows = new Set<string>();
  const seen: Array<{ rows: Set<string>; items: Set<string> }> = [];
  const run = (mine: readonly AlignRow[], theirs: readonly AlignItem[], costOf: Costs["pair"], repeats: boolean) => {
    // An item after the end that the sequence of its own shop left over is a new purchase there, not an older row that is left over too.
    const pair: Costs["pair"] = (row, item) => (item.date > end && seen.some((s) => s.rows.has(row.description) && s.items.has(item.description)) ? Number.POSITIVE_INFINITY : costOf(row, item));
    const r = mine.filter((x) => !usedRows.has(x.id)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const i = theirs.filter((x) => !out.has(x.externalId)).sort((a, b) => (a.date === b.date ? (a.externalId < b.externalId ? -1 : 1) : a.date < b.date ? -1 : 1));
    if (r.length === 0 || i.length === 0) return;
    for (const { item, row, sure } of alignEnds(r, i, end, { free, fresh: fresh(repeats), pair })) {
      out.set(item.externalId, { rowId: row.id, sure });
      usedRows.add(row.id);
      if (repeats) cost += pair(row, item);
    }
  };
  for (const [amount, mine] of rowsOf) {
    const theirs = itemsOf.get(amount);
    if (!theirs) continue;
    seen.length = 0;
    const repeats = mine.length + theirs.length > 2;
    const rowTexts = [...new Set(mine.map((r) => r.description))];
    const itemTexts = [...new Set(theirs.map((i) => i.description))];
    const closest = (text: string, others: readonly string[]) => others.reduce((most, t) => Math.max(most, similarity(text, t)), 0);
    const ofRow = new Map(rowTexts.map((t) => [t, closest(t, itemTexts)]));
    const ofItem = new Map(itemTexts.map((t) => [t, closest(t, rowTexts)]));
    const strongly = (row: string, item: string) => {
      const alike = similarity(row, item);
      return alike >= STRONG_SIMILARITY && alike === ofRow.get(row) && alike === ofItem.get(item);
    };
    for (const alike of [strongly, (row: string, item: string) => similarity(row, item) > 0]) {
      const shops = shopsOf(rowTexts, itemTexts, alike);
      for (const shop of shops) run(mine.filter((r) => shop.rows.has(r.description)), theirs.filter((i) => shop.items.has(i.description)), byText, repeats);
      seen.push(...shops);
    }
    run(mine.filter((r) => !r.needsText), theirs, byAmountAlone, repeats);
    // An amount met once on each side is in the cost already.
    if (!repeats) continue;
    const isNew = fresh(true);
    for (const r of mine) if (!usedRows.has(r.id)) cost += free(r);
    for (const i of theirs) if (!out.has(i.externalId)) cost += isNew(i);
  }
  return { pairs: out, cost };
}
