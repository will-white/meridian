import { and, eq, inArray, sql } from "drizzle-orm";
import { addDays, matchPendingToPosted, similarityCache, STRONG_SIMILARITY, type IsoDate, type MappedRow } from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { transaction, transactionAlias } from "../schema/index.js";
import { asCandidate, DUPLICATE_MAX_DAYS, laterForm, purchaseDates, purchaseDays, type Item, type TxnRow } from "./ingest.js";

/**
 * A purchase the ledger and a file date by different days (Phase 6 review, OFX-5 and OFX-6). An
 * equal amount and a similar text on another day is only probably the same purchase: a coffee
 * every morning looks the same. So these pairs are *suspects*, shown to the household and not
 * imported unless it says so, and there must be a reason to think of one:
 *
 * 1. The file covers the ledger row's day (the day it posted, when that is known), yet none of
 *    the file's rows was matched to it by its day. The file should list it, so a row of the file
 *    the ledger lacks, at most `DUPLICATE_MAX_DAYS` away, is that row. One to one.
 * 2. The ledger row's day is outside the file's, and the two are alone: the only row of the
 *    ledger and the only row of the file with that amount and a similar text within
 *    `DUPLICATE_MAX_DAYS` of each other. (A row on each side of a statement's edge.)
 * 3. The feed still has the charge pending and the file has it posted, with its tip or weeks
 *    later (decision 44).
 *
 * The text must be strongly similar for a row another file brought, and share something for one
 * the feed or the household did, as for duplicates.
 */
export interface OtherDayInput {
  /** Every row of the file. */
  rows: readonly MappedRow[];
  /** Those the ledger does not have by their id or their day. */
  open: readonly MappedRow[];
  /** The ledger's rows of these amounts around the file's days (`ledgerRowsNear`). */
  ledger: readonly TxnRow[];
  /** Ledger rows that other rows of the file are. */
  taken: ReadonlySet<string>;
  /** Rows no id of the file's kind names: an id already says which purchase a row is. */
  eligible: (row: TxnRow) => boolean;
  start: IsoDate | null;
  end: IsoDate | null;
}

const asItem = (r: MappedRow): Item => ({ externalId: r.externalId, amountCents: r.amountCents, date: r.date, description: r.description, postedDate: null });
const minimum = (r: TxnRow): number => (r.source === "csv" ? STRONG_SIMILARITY : 0);

export function matchOtherDays(input: OtherDayInput): Map<string, TxnRow> {
  const out = new Map<string, TxnRow>();
  const byId = new Map(input.ledger.map((r) => [r.id, r]));
  const used = new Set(input.taken);
  const take = (rows: readonly TxnRow[], options: Parameters<typeof matchPendingToPosted<ReturnType<typeof asCandidate>, Item>>[2]) => {
    const left = input.open.filter((r) => !out.has(r.externalId));
    const free = rows.filter((r) => !used.has(r.id));
    if (left.length === 0 || free.length === 0) return;
    for (const [externalId, id] of matchPendingToPosted(free.map(asCandidate), left.map(asItem), options)) {
      out.set(externalId, byId.get(id)!);
      used.add(id);
    }
  };
  const open = input.ledger.filter((r) => !used.has(r.id) && input.eligible(r));
  const { start, end } = input;
  const covered = (r: TxnRow) => {
    const day = asCandidate(r).postedDate ?? r.date;
    return !r.pending && start !== null && end !== null && day >= start && day <= end;
  };
  const near = { changedAmounts: false, maxDays: DUPLICATE_MAX_DAYS, dayDistance: purchaseDays, near: purchaseDates };
  take(open.filter((r) => covered(r) && r.source !== "csv"), near);
  take(open.filter((r) => covered(r) && r.source === "csv"), { ...near, minSimilarity: STRONG_SIMILARITY });

  // Alone on both sides, over every row of the amount, matched ones too.
  const similarity = similarityCache();
  const group = <T extends { amountCents: bigint }>(items: readonly T[], daysOf: (t: T) => readonly IsoDate[]) => {
    const map = new Map<string, T[]>();
    for (const item of items) {
      for (const day of daysOf(item)) {
        const key = `${item.amountCents}|${day}`;
        const list = map.get(key);
        if (list) list.push(item);
        else map.set(key, [item]);
      }
    }
    /** The one item of the amount within the days around `days` that `fits`; undefined for none or several. */
    return (amountCents: bigint, days: readonly IsoDate[], fits: (t: T) => boolean): T | undefined => {
      const seen = new Set<T>();
      for (const day of days) {
        for (let d = -DUPLICATE_MAX_DAYS; d <= DUPLICATE_MAX_DAYS; d++) {
          for (const t of map.get(`${amountCents}|${addDays(day, d)}`) ?? []) {
            if (seen.has(t) || !fits(t)) continue;
            seen.add(t);
            if (seen.size > 1) return undefined;
          }
        }
      }
      return [...seen][0];
    };
  };
  const rowDays = (r: TxnRow) => purchaseDates.row(asCandidate(r));
  const onlyOfFile = group(input.rows, (r) => [r.date]);
  const onlyOfLedger = group(input.ledger, rowDays);
  const isOpen = new Set(input.open.map((r) => r.externalId));
  const similar = (r: TxnRow, i: MappedRow) => {
    const s = similarity(r.rawDescription, i.description);
    return s > 0 && s >= minimum(r);
  };
  for (const r of open) {
    if (used.has(r.id) || covered(r)) continue;
    const item = onlyOfFile(r.amountCents, rowDays(r), (i) => similar(r, i));
    if (!item || !isOpen.has(item.externalId) || out.has(item.externalId)) continue;
    if (onlyOfLedger(item.amountCents, [item.date], (x) => similar(x, item)) !== r) continue;
    out.set(item.externalId, r);
    used.add(r.id);
  }
  take(open.filter((r) => r.pending && r.source === "simplefin"), laterForm((row, item) => [row.date, item.date]));
  return out;
}

/** The ledger rows `matchOtherDays` looks at: of the file's amounts around its days, and the feed's pending rows its rows may be the later form of. */
export async function ledgerRowsNear(tx: DbOrTx, accountId: string, rows: readonly MappedRow[], reachBackDays: number): Promise<TxnRow[]> {
  if (rows.length === 0) return [];
  const found = new Map<string, TxnRow>();
  const dates = rows.map((r) => r.date).sort();
  // Two times the days: a row on each side of the edge has neighbours of its own.
  const from = addDays(dates[0]!, -2 * DUPLICATE_MAX_DAYS);
  const to = addDays(dates[dates.length - 1]!, 2 * DUPLICATE_MAX_DAYS);
  const day = sql`coalesce((${transaction.postedAt} at time zone 'UTC')::date, ${transaction.date})`;
  const amounts = [...new Set(rows.map((r) => r.amountCents))];
  for (let i = 0; i < amounts.length; i += 500) {
    const slice = amounts.slice(i, i + 500);
    const near = sql`(${transaction.date} between ${from}::date and ${to}::date or ${day} between ${from}::date and ${to}::date)`;
    for (const r of await tx.select().from(transaction).where(and(eq(transaction.accountId, accountId), inArray(transaction.amountCents, slice), near)).orderBy(transaction.date, transaction.id)) found.set(r.id, r);
  }
  const pending = and(eq(transaction.accountId, accountId), eq(transaction.source, "simplefin"), eq(transaction.pending, true), sql`${transaction.date} between ${addDays(dates[0]!, -reachBackDays)}::date and ${to}::date`);
  for (const r of await tx.select().from(transaction).where(pending).orderBy(transaction.date, transaction.id)) found.set(r.id, r);
  return [...found.values()];
}

/** The ids of files that name each row: its own, when a file brought it, and those recorded for it. */
export async function fileIdsOf(tx: DbOrTx, rows: readonly TxnRow[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(rows.map((r) => [r.id, r.source === "csv" && r.externalId !== null ? [r.externalId] : []]));
  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += 500) {
    const slice = and(inArray(transactionAlias.transactionId, ids.slice(i, i + 500)), eq(transactionAlias.source, "csv"));
    for (const a of await tx.select({ id: transactionAlias.transactionId, externalId: transactionAlias.externalId }).from(transactionAlias).where(slice)) out.get(a.id!)!.push(a.externalId);
  }
  return out;
}

/** Days between a ledger row and a file's row (`purchaseDays`). */
export const daysBetween = (row: TxnRow, item: MappedRow): number => purchaseDays(asCandidate(row), asItem(item));
