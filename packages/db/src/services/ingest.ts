import { and, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  addDays,
  alignPurchases,
  classifyInvestmentInflow,
  compareIsoDate,
  csvIdScheme,
  dayDiff,
  evaluateRules,
  matchPendingToPosted,
  normalizePayee,
  similarityCache,
  STRONG_SIMILARITY,
  toIsoDate,
  type AccountType,
  type CsvIdScheme,
  type IsoDate,
  type MatchPendingOptions,
  type PendingRow,
  type PostedIncoming,
  type RuleLike,
} from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { account, importLog, investmentTxn, split, transaction, transactionAlias } from "../schema/index.js";
import { PayeeCache } from "./payees.js";
import { addTransactionTags, tagsForTransactions } from "./tags.js";
import { findParts, takeApart } from "./joinedRows.js";
import { lockLedger } from "./ledgerLock.js";
import { askAboutPurchases } from "./purchaseQuestions.js";
import { applyRulesToRow } from "./rules.js";
import { dropSplitsAfterAmountChange } from "./transactions.js";
import { releaseTransferPairs, releaseTransferPartners } from "./transfers.js";

export interface IncomingTransaction {
  externalId: string;
  date: IsoDate;
  amountCents: bigint;
  description: string;
  payee?: string;
  memo?: string;
  pending: boolean;
  postedAt?: Date;
  /**
   * The feed's `transacted_at` (Unix seconds), when it gave one: the moment of the purchase. A
   * pending item and its posted form share it; two purchases at one merchant rarely do (audit
   * a5-ingest-transfers-11, second round).
   */
  transactedAt?: number;
  /**
   * The feed gave the item no date (a pending item with neither `transacted_at` nor `posted`):
   * `date` is the household's day it was read (plan decision 33). A row already stored keeps
   * its date, the day the item was first seen, so a hold pending for weeks is not moved to each
   * sync's day (audit a10-conformance-ledger-05).
   */
  undated?: boolean;
}

export interface IngestOptions {
  accountId: string;
  source: "simplefin" | "csv";
  importLogId?: string;
  /**
   * Start of the fetched window (SimpleFIN). Local pending rows the feed no longer returns and
   * that did not post are deleted, whatever their date (audit a5-ingest-transfers-03: the
   * feed's pending list is not bounded by the window). Posted feed rows dated in the window
   * that the feed no longer lists by id are the candidates for a re-keyed account (decision
   * 43). CSV imports leave this unset: a file is never a complete view of pending items.
   */
  windowStart?: IsoDate;
  /**
   * The feed's list for this account is known to be incomplete (the Bridge reported a problem
   * with the account or its bank connection): a pending row it does not return has not
   * vanished, so none is deleted. A posted item still replaces its pending row in place.
   */
  keepUnmatchedPending?: boolean;
  rules: readonly RuleLike[];
  /**
   * Phase 3: the account's type, for the contribution classifier (an inflow into an
   * investment-type account that reads like a contribution is an unpaired transfer).
   * Looked up once from the account row when the caller does not pass it.
   */
  accountType?: AccountType;
  /** A file's items: only a row of the same day is the same purchase (`findSameTransactions`). */
  sameDay?: boolean;
  /**
   * Replaying a stored payload (audit a5-ingest-transfers-13): posted items are found by id (or
   * as duplicates) and inserted when the ledger lacks them; pending items are never inserted, no
   * pending row is removed, no re-keyed row is looked for and a known row's bank-owned fields are
   * not refreshed, because an old payload is not the feed's current view. What a pending row
   * goes through when its purchase posts is done as the sync does it (audit a8-ledger-ui-02,
   * second round: an account closed while a purchase was pending got none of the payloads in
   * which it posted): a posted item under the row's id posts the row, and a posted item under a
   * new id replaces, in place, a pending row the payload no longer lists. Posting is final, so
   * an older payload cannot undo a newer view; a row the ledger got after the payload was
   * fetched (`replayFetchedAt`) is never matched to it.
   */
  replay?: boolean;
  /** Replay: when the payload was fetched (its sync's start). Pending rows the ledger got from a later sync are not its candidates. */
  replayFetchedAt?: Date;
}

export interface IngestStats {
  created: number;
  updated: number;
  replacedPending: number;
  removedPending: number;
  skipped: number;
  /**
   * Items the ledger already had under another id (audit a5-ingest-transfers-01, -02, -11): a
   * CSV row the feed or the household had, a feed item that took over a CSV or manual row or a
   * row the feed re-keyed, a pending copy of a posted row, or an id the household deleted.
   */
  duplicates: number;
  /** Transfer partners of removed or re-amounted rows, released so that they can pair again (a5-ingest-transfers-05). */
  releasedTransfers: number;
  insertedIds: string[];
  /** The earliest date of a released partner: the pairing pass after the ingest covers it. */
  earliestReleased?: IsoDate;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The days around an item within which another row can be the same purchase (decision 42). */
export const DUPLICATE_MAX_DAYS = 5;

/**
 * How long after the day its pending row is dated a purchase may post (audit
 * a5-ingest-transfers-01, second round): a bank's file dates a posted row by its posting day,
 * which for a hotel or car-rental hold is often weeks after the day the feed dates the pending
 * row by (decision 44).
 */
export const PENDING_POSTS_WITHIN_DAYS = 31;

export type TxnRow = typeof transaction.$inferSelect;
/** A row or an item to match, with the day it posted when that is known (a feed row's `posted_at`, in UTC as the Bridge dates). */
export type Candidate = PendingRow & { postedDate: IsoDate | null };
export type Item = PostedIncoming & { postedDate: IsoDate | null };

export const asCandidate = (r: TxnRow): Candidate => ({ id: r.id, amountCents: r.amountCents, date: r.date, description: r.rawDescription, postedDate: r.postedAt ? toIsoDate(r.postedAt) : null });
export const asIncoming = (i: IncomingTransaction): Item => ({ externalId: i.externalId, amountCents: i.amountCents, date: i.date, description: i.description, postedDate: i.postedAt ? toIsoDate(i.postedAt) : null });

/**
 * Days between two rows of one purchase from two sources (second round): their dates, or the
 * posting day of one against the other's date. The feed dates a row by the day of the purchase
 * and keeps the day it posted; a bank's file dates it by the posting day.
 */
export const purchaseDays = (row: Candidate, item: Item): number => {
  let days = Math.abs(dayDiff(row.date, item.date));
  if (row.postedDate) days = Math.min(days, Math.abs(dayDiff(row.postedDate, item.date)));
  if (item.postedDate) days = Math.min(days, Math.abs(dayDiff(row.date, item.postedDate)));
  return days;
};

/** The dates `purchaseDays` compares. */
export const purchaseDates = { row: (r: Candidate) => (r.postedDate ? [r.date, r.postedDate] : [r.date]), item: (i: Item) => (i.postedDate ? [i.date, i.postedDate] : [i.date]) };
const ownDate = { row: (r: Candidate) => [r.date], item: (i: Item) => [i.date] };

/**
 * Days from the date of a purchase's pending form to the date of its posted form from another
 * source, which may be up to `PENDING_POSTS_WITHIN_DAYS` later; a posted row dated more than
 * `DUPLICATE_MAX_DAYS` before the pending one is another purchase.
 */
const postingDays = (pendingDate: IsoDate, postedDate: IsoDate): number => {
  const days = dayDiff(pendingDate, postedDate);
  return days < -DUPLICATE_MAX_DAYS ? Number.POSITIVE_INFINITY : Math.abs(days);
};

/** Whether a row came with the history of another budgeting app (`historyImport.ts`): its text is that app's, not the bank's. */
export const isHistoryRow = (r: Pick<TxnRow, "source" | "externalId">): boolean => r.source === "csv" && csvIdScheme(r.externalId) === "hist";

/** The days of a history import's file in one account, kept in its log (`stats.covers`). */
export interface HistoryCover {
  first: IsoDate;
  last: IsoDate;
}

/**
 * The last day each history import covers in an account, by its log id, as the import itself
 * recorded it: the rows it still has say less once the feed has taken some over. A later export
 * that goes on where one ends covers for its rows too.
 */
export async function historyEnds(tx: DbOrTx, accountId: string): Promise<Map<string | null, IsoDate>> {
  const rows = await tx
    .select({ log: transaction.importLogId, end: sql<IsoDate>`max(${transaction.date})::text` })
    .from(transaction)
    .where(and(eq(transaction.accountId, accountId), eq(transaction.source, "csv"), sql`${transaction.externalId} like 'hist:%'`))
    .groupBy(transaction.importLogId);
  if (rows.length === 0) return new Map();
  const covers = await tx
    .select({ log: importLog.id, cover: sql<HistoryCover>`${importLog.stats} -> 'covers' -> ${accountId}` })
    .from(importLog)
    .where(and(eq(importLog.kind, "csv.history"), eq(importLog.status, "ok"), sql`${importLog.stats} -> 'covers' ? ${accountId}`, sql`not ${importLog.stats} ? 'undoneAt'`));
  covers.sort((a, b) => compareIsoDate(a.cover.first, b.cover.first));
  const own = new Map(covers.map((c) => [c.log as string | null, c.cover.last]));
  return new Map(
    rows.map((r) => {
      let end = own.get(r.log) ?? r.end;
      for (const { cover } of covers) if (cover.first <= addDays(end, 1) && cover.last > end) end = cover.last;
      return [r.log, end];
    }),
  );
}

/**
 * Equal amounts whatever the texts: another app writes a purchase in its own words ("Groceries at
 * the corner" for "SQ *CRNR MKT 0231"). Only for days the history covers: up to its last one,
 * each purchase of the account is in it, so the bank's item is one of its rows.
 */
export const inOwnWords = (ends: ReadonlyMap<string | null, IsoDate>, rows: ReadonlyMap<string, TxnRow>): MatchPendingOptions<Candidate, Item> => ({
  changedAmounts: false,
  anyText: true,
  maxDays: DUPLICATE_MAX_DAYS,
  near: purchaseDates,
  dayDistance: (row, item) => (item.date <= (ends.get(rows.get(row.id)?.importLogId ?? null) ?? "") ? purchaseDays(row, item) : Number.POSITIVE_INFINITY),
});

/** The days a bank's list covers: those of its first row and its last. What was asked for says less, a bank may give fewer days. */
export interface ListedDays {
  from: IsoDate;
  to: IsoDate;
}

/**
 * Which of these rows of another app's history the bank's items are: the rows of one amount against
 * the items of it, as sequences (`alignPurchases`). A pair counts when the texts share something,
 * and without that when the item's day is one the history covers: up to its last one, each purchase of
 * the account is in it, whatever it calls it. After that day an equal amount alone is a question for
 * the household (`purchaseQuestions.ts`), so such a pair is left out, and so is one that
 * may as well be a new purchase (not `sure`). `rows` may hold rows of other sources too,
 * which need a common text: a bank file's coffee of today is not yesterday's. `feedLists`: the ids
 * the feed lists now; a row named by another one was pending there and has posted.
 */
export async function matchHistoryRows(tx: DbOrTx, accountId: string, rows: readonly TxnRow[], items: readonly Item[], listed: ListedDays, feedLists?: ReadonlySet<string>): Promise<Map<string, TxnRow>> {
  const out = new Map<string, TxnRow>();
  if (!rows.some(isHistoryRow) || items.length === 0) return out;
  const ends = await historyEnds(tx, accountId);
  const endOf = (r: TxnRow) => ends.get(r.importLogId) ?? r.date;
  const end = rows.filter(isHistoryRow).map(endOf).reduce((a, b) => (a > b ? a : b));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const itemOf = new Map(items.map((i) => [i.externalId, i]));
  const similarity = similarityCache();
  const atBank = new Map<string, "file" | "posted">();
  for (const ids of chunk([...byId.keys()], 500)) {
    const named = await tx
      .select({ id: transactionAlias.transactionId, externalId: transactionAlias.externalId, source: transactionAlias.source })
      .from(transactionAlias)
      .where(and(inArray(transactionAlias.transactionId, ids), sql`${transactionAlias.externalId} not like 'hist:%'`));
    for (const a of named) {
      if (a.source !== "simplefin" || feedLists === undefined) atBank.set(a.id!, atBank.get(a.id!) ?? "file");
      else if (!feedLists.has(a.externalId)) atBank.set(a.id!, "posted");
    }
  }
  for (const [externalId, { rowId, sure }] of alignPurchases(rows.map((r) => ({ ...asCandidate(r), needsText: !isHistoryRow(r), atBank: atBank.get(r.id) })), items, { maxDays: DUPLICATE_MAX_DAYS, end, listed })) {
    if (!sure) continue;
    const row = byId.get(rowId)!;
    const item = itemOf.get(externalId)!;
    if ((isHistoryRow(row) && item.date <= endOf(row)) || similarity(row.rawDescription, item.description) > 0) out.set(externalId, row);
  }
  return out;
}

/** Pending in one source, posted in the other (second round): strongly similar texts, also another amount. */
export const laterForm = (pendingDate: (row: Candidate, item: Item) => [IsoDate, IsoDate]): MatchPendingOptions<Candidate, Item> => ({
  minSimilarity: STRONG_SIMILARITY,
  maxDays: PENDING_POSTS_WITHIN_DAYS,
  dayDistance: (row, item) => postingDays(...pendingDate(row, item)),
  near: ownDate,
});

/**
 * The rows of an account that are the same purchases as `items` from another source (decision
 * 42): equal amount, dates at most `DUPLICATE_MAX_DAYS` apart, descriptions that share something
 * (best similarity, then the closest date; each row once). Returns item external id -> row.
 *
 * Second round of the audit: the dates compared are a row's date and, for a feed row, the day it
 * posted (a bank's file dates a hold by its posting day, the feed by the day it was made). And a
 * purchase still pending in one source may be posted in the other with another amount (a tip, a
 * settled hold) and up to `PENDING_POSTS_WITHIN_DAYS` after its pending date: that is the same
 * purchase when the descriptions match strongly (`STRONG_SIMILARITY`) and the amount is in the
 * same direction and within half of it (`isChangedAmountMatch`), as for a pending row the feed
 * replaces (decision 45).
 *
 * - Items from a CSV file match rows from the feed (pending or posted) or entered by hand that
 *   no CSV id of the item's id scheme points at yet (`csvIdScheme`). Audit
 *   a10-conformance-ledger-02: within one scheme the ids decide (two equal coffees of one file
 *   are two rows), but the same file read with another id column, or rows stored under the ids
 *   the payee normalizer used to shape, carry ids of another scheme, so across schemes the
 *   content decides. In order: a CSV row of another scheme with the same date, amount and
 *   description (similarity at least `STRONG_SIMILARITY`); a feed or manual row no CSV id points
 *   at; a feed or manual row only ids of another scheme point at; a pending feed row no CSV id
 *   points at whose posted form the file's row is.
 * - Items from the feed match CSV and manual rows that no feed id points at yet; a pending item
 *   only a posted row, its posted form. `rekeyed` adds the account's posted feed rows that the
 *   feed stopped listing by id (a re-keyed account); `unlisted` adds the posted feed rows of the
 *   window the feed no longer lists while it lists others, for an item of the same day, amount
 *   and merchant (a re-key seen in part, second round).
 *
 * Rows from another budgeting app's history (`isHistoryRow`) are matched like rows entered by hand,
 * within the days also under `sameDay`, and, over the days that history covers, by the amount
 * alone (`matchHistoryRows`; `listed` are the days the source's list covers, by default its items'). After its last day the amount alone decides nothing: a file's row is
 * shown as probably there (`probablyInHistory`), a feed's row is asked about (`askAboutPurchases`). An item that is one part of such a row is found by `findParts`.
 *
 * `sameDay` (a bank statement of an OFX file, Phase 6 review OFX-5): only a row dated or posted
 * on the item's own day counts; the caller asks the household about the others (`otherDay.ts`).
 */
export async function findSameTransactions(
  tx: DbOrTx,
  accountId: string,
  source: "simplefin" | "csv",
  items: readonly IncomingTransaction[],
  options: { exclude?: ReadonlySet<string>; rekeyed?: readonly TxnRow[]; unlisted?: readonly TxnRow[]; sameDay?: boolean; listed?: ListedDays; feedLists?: ReadonlySet<string> } = {},
): Promise<Map<string, TxnRow>> {
  const out = new Map<string, TxnRow>();
  if (items.length === 0) return out;
  const days = items.flatMap((i) => (i.postedAt ? [i.date, toIsoDate(i.postedAt)] : [i.date])).sort();
  const from = addDays(days[0]!, -DUPLICATE_MAX_DAYS);
  const to = addDays(days[days.length - 1]!, DUPLICATE_MAX_DAYS);
  const amounts = [...new Set(items.map((i) => i.amountCents))];
  const otherSources = source === "csv" ? (["simplefin", "manual", "csv"] as const) : (["csv", "manual"] as const);
  const found = new Map<string, TxnRow>();
  for (let i = 0; i < amounts.length; i += 500) {
    const rows = await tx
      .select()
      .from(transaction)
      .where(
        and(
          eq(transaction.accountId, accountId),
          inArray(transaction.source, [...otherSources]),
          inArray(transaction.amountCents, amounts.slice(i, i + 500)),
          or(and(gte(transaction.date, from), lte(transaction.date, to)), sql`(${transaction.postedAt} at time zone 'UTC')::date between ${from}::date and ${to}::date`),
        ),
      );
    for (const r of rows) found.set(r.id, r);
  }
  // The other form of a purchase pending in one source: any amount (a tip, a settled hold), posted up to PENDING_POSTS_WITHIN_DAYS after its pending date.
  const pendingSide = source === "csv" ? items : items.filter((i) => i.pending);
  if (pendingSide.length > 0) {
    const dates = pendingSide.map((i) => i.date).sort();
    const lo = dates[0]!;
    const hi = dates[dates.length - 1]!;
    const rows =
      source === "csv"
        ? // The feed's pending rows a file's posted row may be the later form of.
          await tx
            .select()
            .from(transaction)
            .where(
              and(
                eq(transaction.accountId, accountId),
                eq(transaction.source, "simplefin"),
                eq(transaction.pending, true),
                gte(transaction.date, addDays(lo, -PENDING_POSTS_WITHIN_DAYS)),
                lte(transaction.date, addDays(hi, DUPLICATE_MAX_DAYS)),
              ),
            )
        : // The posted rows of a file or the household a pending item of the feed may be the earlier form of.
          await tx
            .select()
            .from(transaction)
            .where(
              and(
                eq(transaction.accountId, accountId),
                inArray(transaction.source, ["csv", "manual"]),
                eq(transaction.pending, false),
                gte(transaction.date, addDays(lo, -DUPLICATE_MAX_DAYS)),
                lte(transaction.date, addDays(hi, PENDING_POSTS_WITHIN_DAYS)),
              ),
            );
    for (const r of rows) found.set(r.id, r);
  }
  const rows = [...found.values()];
  // The ids of this source that already point at each row: that id's purchase, not this one's (for a CSV file, per id scheme).
  const pointing = new Map<string, string[]>();
  if (rows.length > 0) {
    for (let i = 0; i < rows.length; i += 500) {
      const ids = rows.slice(i, i + 500).map((r) => r.id);
      const aliases = await tx
        .select({ transactionId: transactionAlias.transactionId, externalId: transactionAlias.externalId })
        .from(transactionAlias)
        .where(and(inArray(transactionAlias.transactionId, ids), eq(transactionAlias.source, source)));
      for (const a of aliases) {
        if (!a.transactionId) continue;
        const list = pointing.get(a.transactionId);
        if (list) list.push(a.externalId);
        else pointing.set(a.transactionId, [a.externalId]);
      }
    }
  }
  const exclude = options.exclude ?? new Set<string>();
  const open = rows.filter((r) => !exclude.has(r.id));
  const used = new Set<string>();
  type Match = MatchPendingOptions<Candidate, Item>;
  /** Match the items left to `candidates`; each match is kept and its row taken. */
  const take = (candidates: readonly TxnRow[], left: readonly IncomingTransaction[], match: Match) => {
    const free = candidates.filter((r) => !used.has(r.id));
    const waiting = left.filter((i) => !out.has(i.externalId));
    if (free.length === 0 || waiting.length === 0) return;
    const byId = new Map(free.map((r) => [r.id, r]));
    for (const [ext, id] of matchPendingToPosted(free.map(asCandidate), waiting.map(asIncoming), match)) {
      out.set(ext, byId.get(id)!);
      used.add(id);
    }
  };

  const history = open.filter(isHistoryRow);
  const listed = options.listed ?? { from: days[0]!, to: days[days.length - 1]! };
  const takeHistory = async (candidates: readonly TxnRow[], left: readonly IncomingTransaction[]) => {
    const waiting = left.filter((i) => !out.has(i.externalId));
    for (const [ext, row] of await matchHistoryRows(tx, accountId, candidates.filter((r) => !used.has(r.id)), waiting.map(asIncoming), listed, options.feedLists)) {
      out.set(ext, row);
      used.add(row.id);
    }
  };

  if (source === "csv") {
    const maxDays = options.sameDay ? 0 : DUPLICATE_MAX_DAYS;
    const schemesOf = (r: TxnRow): Set<CsvIdScheme> => {
      // A history's id says nothing about which row of a bank's file it is.
      const ids = [...(pointing.get(r.id) ?? []), ...(r.source === "csv" && r.externalId ? [r.externalId] : [])].filter((id) => csvIdScheme(id) !== "hist");
      return new Set(ids.map((id) => csvIdScheme(id) ?? "csv"));
    };
    const byScheme = new Map<CsvIdScheme, IncomingTransaction[]>();
    for (const item of items) {
      const scheme = csvIdScheme(item.externalId) ?? "csv2";
      const group = byScheme.get(scheme);
      if (group) group.push(item);
      else byScheme.set(scheme, [item]);
    }
    for (const [scheme, group] of byScheme) {
      // The same file under another id scheme: one of its rows, the same day, amount and description.
      take(
        open.filter((r) => r.source === "csv" && !isHistoryRow(r) && !schemesOf(r).has(scheme)),
        group,
        { changedAmounts: false, maxDays: 0, minSimilarity: STRONG_SIMILARITY },
      );
      // A feed or manual row no file has named yet (decision 42), dated or posted within the days around the file's row.
      take(
        open.filter((r) => r.source !== "csv" && schemesOf(r).size === 0),
        group,
        { changedAmounts: false, maxDays, dayDistance: purchaseDays, near: purchaseDates },
      );
      // A feed or manual row only another id scheme named: the same file's purchase, read before under another id.
      take(
        open.filter((r) => r.source !== "csv" && schemesOf(r).size > 0 && !schemesOf(r).has(scheme)),
        group,
        { changedAmounts: false, maxDays, dayDistance: purchaseDays, near: purchaseDates },
      );
      await takeHistory(history.filter((r) => !schemesOf(r).has(scheme)), group);
      if (options.sameDay) continue;
      // A charge the feed still has pending that the file shows posted, with its tip or weeks later (second round).
      take(
        open.filter((r) => r.source === "simplefin" && r.pending && schemesOf(r).size === 0),
        group,
        laterForm((row, item) => [row.date, item.date]),
      );
    }
    return out;
  }
  const claimed = new Set(pointing.keys());
  // A feed id pointing at a CSV or manual row is a pending copy (a posted item takes the row over), so the posted form may still take it.
  const postedItems = items.filter((i) => !i.pending);
  if (history.length > 0) {
    // A bank file's own row of the day the item posted is that item, so it is no part of the sequences below.
    const sameRow = (row: Candidate, item: Item) => (row.date === (item.postedDate ?? item.date) ? 0 : Number.POSITIVE_INFINITY);
    take(open.filter((r) => r.source === "csv" && !isHistoryRow(r)), postedItems, { changedAmounts: false, maxDays: 0, minSimilarity: STRONG_SIMILARITY, dayDistance: sameRow });
    await takeHistory(open.filter((r) => !r.pending), postedItems);
  }
  take([...open.filter((r) => !r.pending && !isHistoryRow(r)), ...(options.rekeyed ?? []).filter((r) => !exclude.has(r.id))], postedItems, {
    changedAmounts: false,
    maxDays: DUPLICATE_MAX_DAYS,
    dayDistance: purchaseDays,
    near: purchaseDates,
  });
  // A posted row the feed listed by another id before, while it lists other rows of the window by theirs (second round).
  take((options.unlisted ?? []).filter((r) => !exclude.has(r.id)), postedItems, { changedAmounts: false, maxDays: 0, minSimilarity: STRONG_SIMILARITY });
  // The feed may still list a purchase as pending that the bank's CSV or the household already has posted, also with its tip or weeks later.
  const pendingItems = items.filter((i) => i.pending);
  const postedRows = open.filter((r) => !claimed.has(r.id) && !r.pending);
  take(postedRows.filter((r) => !isHistoryRow(r)), pendingItems, { changedAmounts: false, maxDays: DUPLICATE_MAX_DAYS });
  await takeHistory(postedRows.filter(isHistoryRow), pendingItems);
  take(postedRows, pendingItems, laterForm((row, item) => [item.date, row.date]));
  return out;
}

/**
 * Second round of the audit (a5-ingest-transfers-01): `from`, a row a file brought or the
 * household entered, is the same purchase as the posted item (of `amountCents`) that is
 * replacing the pending row `into`. The pending row stays, as the feed's row with the edits on
 * it, and what the household did on `from` counts where `into` has nothing of its own: a category
 * (one set by hand wins over an automatic one), notes, a payee picked by hand, tags, a recurring
 * link, a bucket, a split of the posted amount, a transfer mark without a pair. The ids that
 * pointed at `from`, and its own, point at `into`, so the file's next import knows it; an
 * investment row linked to it is linked to `into`; its transfer partner is released (the pairing
 * pass after the ingest pairs it again). Then `from` is deleted. Returns `into` as it now is.
 */
export async function foldInto(
  tx: DbOrTx,
  from: TxnRow,
  into: TxnRow,
  amountCents: bigint,
  ctx: { rules: readonly RuleLike[]; noteReleased: (released: ReadonlyArray<{ date: IsoDate }>) => void },
): Promise<TxnRow> {
  const merged: TxnRow = { ...into };
  const takesTransfer = from.isTransfer && from.transferPairId === null && !into.isTransfer && !into.categoryLocked;
  // A transfer has no category, and no split lines.
  const takesCategory = !takesTransfer && !into.isTransfer && !into.categoryLocked && (from.categoryLocked || (into.categoryId === null && from.categoryId !== null));
  if (takesTransfer) {
    merged.isTransfer = true;
    merged.categoryId = null;
  } else if (takesCategory) {
    merged.categoryId = from.categoryId;
    merged.categoryLocked = from.categoryLocked;
    // A split of the posted amount comes with it (a split row's own category is empty and locked).
    if (from.categoryLocked && from.categoryId === null && from.amountCents === amountCents) await tx.update(split).set({ transactionId: into.id }).where(eq(split.transactionId, from.id));
  }
  // The household's own transfer decision on `from` comes with it where the merged row agrees with it (a10-conformance-ledger-03, second round).
  if (!into.transferLocked && from.transferLocked && merged.isTransfer === from.isTransfer && from.transferPairId === null) merged.transferLocked = true;
  if (into.notes === null && from.notes !== null) merged.notes = from.notes;
  if (!into.payeeLocked && from.payeeLocked) {
    merged.payeeId = from.payeeId;
    merged.payeeLocked = true;
  }
  if (into.recurringId === null && from.recurringId !== null) merged.recurringId = from.recurringId;
  if (into.bucketOverride === null && from.bucketOverride !== null) merged.bucketOverride = from.bucketOverride;
  const tags = (await tagsForTransactions(tx, [from.id])).get(from.id) ?? [];
  if (tags.length > 0) await addTransactionTags(tx, into.id, tags);
  await tx.update(transactionAlias).set({ transactionId: into.id }).where(eq(transactionAlias.transactionId, from.id));
  if (from.externalId !== null) {
    await tx
      .insert(transactionAlias)
      .values({ accountId: into.accountId, externalId: from.externalId, transactionId: into.id, source: from.source === "csv" ? "csv" : "simplefin", importLogId: from.source === "csv" ? from.importLogId : null })
      .onConflictDoNothing();
  }
  await tx.update(investmentTxn).set({ ledgerTransactionId: into.id }).where(eq(investmentTxn.ledgerTransactionId, from.id));
  ctx.noteReleased(await releaseTransferPartners(tx, [from.id], ctx.rules));
  await tx.delete(transaction).where(eq(transaction.id, from.id));
  await tx
    .update(transaction)
    .set({
      isTransfer: merged.isTransfer,
      transferLocked: merged.transferLocked,
      categoryId: merged.categoryId,
      categoryLocked: merged.categoryLocked,
      notes: merged.notes,
      payeeId: merged.payeeId,
      payeeLocked: merged.payeeLocked,
      recurringId: merged.recurringId,
      bucketOverride: merged.bucketOverride,
      updatedAt: new Date(),
    })
    .where(eq(transaction.id, into.id));
  return merged;
}

/**
 * Upsert a batch of bank transactions for one account.
 *
 * - Dedupe key is (account, external id). Known rows get their bank-owned fields refreshed. An
 *   id kept in `transaction_alias` (a copy of another row, or a row the household deleted) is
 *   counted as a duplicate and left alone.
 * - Feed only: a posted item with a new id replaces a matching local pending row in place (same
 *   row id, user edits kept): any pending row of the account the feed no longer lists, by equal
 *   amount (or a changed one for a tip or a settled hold, `matchPendingToPosted`), then a
 *   pending row the feed still lists next to its posted form with the same moment of purchase
 *   (`transactedAt`), whose pending id is then ignored. A CSV or manual row that is the same
 *   purchase as the posted item is folded into the replaced row (`foldInto`).
 * - An item that is the same purchase as a row from another source (`findSameTransactions`) is
 *   not inserted: a CSV item's id points at that row; a posted feed item takes the row over
 *   (its id, source and bank-owned fields; the household's edits stay; the old id points at
 *   the row); a pending feed item's id points at the posted row.
 * - New rows get a normalized payee, resolved through aliases, the rules (evaluated against the
 *   resolved payee), and the payee's default category.
 * - Phase 3 (plan decision 15): after the rules, when no rule set a transfer or a category,
 *   an inflow into an investment-type account that reads like a contribution is inserted
 *   with `is_transfer = true` and no category (`classifyInvestmentInflow`); cross-account
 *   pairing may still pair it later.
 * - Pending rows the feed stopped returning are removed (SimpleFIN only, and only when the
 *   feed's list for the account is complete: `keepUnmatchedPending`), after their transfer
 *   partners are released.
 *
 * Takes a db or a transaction handle (a nested call becomes a savepoint), so the trades
 * importer can write the cash rows of a file inside its own transaction.
 */
export async function ingestTransactions(db: DbOrTx, incoming: readonly IncomingTransaction[], options: IngestOptions): Promise<IngestStats> {
  const stats: IngestStats = { created: 0, updated: 0, replacedPending: 0, removedPending: 0, skipped: 0, duplicates: 0, releasedTransfers: 0, insertedIds: [] };
  let accountType = options.accountType;
  if (accountType === undefined) {
    const [row] = await db.select({ type: account.type }).from(account).where(eq(account.id, options.accountId));
    if (!row) throw new Error(`Account ${options.accountId} not found`);
    accountType = row.type;
  }
  const resolvedAccountType = accountType;
  const feed = options.source === "simplefin";

  // Last occurrence wins when a feed repeats an id inside one payload.
  const byId = new Map<string, IncomingTransaction>();
  for (const item of incoming) {
    if (byId.has(item.externalId)) stats.skipped++;
    byId.set(item.externalId, item);
  }
  const items = [...byId.values()];
  const incomingIds = items.map((i) => i.externalId);
  const noteReleased = (released: ReadonlyArray<{ date: IsoDate }>) => {
    stats.releasedTransfers += released.length;
    for (const r of released) if (!stats.earliestReleased || r.date < stats.earliestReleased) stats.earliestReleased = r.date;
  };

  await db.transaction(async (tx) => {
    // One ingest at a time (a10-conformance-ledger-01): a CSV commit and a sync of the same days must each see the other's rows.
    await lockLedger(tx);
    const payees = new PayeeCache(tx);
    const existing = new Map<string, TxnRow>();
    const aliased = new Set<string>();
    const aliasedRows: string[] = [];
    for (const ids of chunk(incomingIds, 500)) {
      const rows = await tx
        .select()
        .from(transaction)
        .where(and(eq(transaction.accountId, options.accountId), inArray(transaction.externalId, ids)));
      for (const r of rows) existing.set(r.externalId!, r);
      const aliases = await tx
        .select({ externalId: transactionAlias.externalId, transactionId: transactionAlias.transactionId })
        .from(transactionAlias)
        .where(and(eq(transactionAlias.accountId, options.accountId), inArray(transactionAlias.externalId, ids)));
      for (const a of aliases) {
        aliased.add(a.externalId);
        if (a.transactionId) aliasedRows.push(a.transactionId);
      }
    }

    const fresh: IncomingTransaction[] = [];
    // Rows of the feed that are new or say something else now: one may be a purchase another app's history has in its own words.
    const changed: string[] = [];
    for (const item of items) {
      const row = existing.get(item.externalId);
      if (!row) {
        if (aliased.has(item.externalId)) stats.duplicates++;
        else if (options.replay && item.pending) stats.skipped++;
        else fresh.push(item);
        continue;
      }
      // A replayed payload is older than the live feed, which keeps a known row's bank-owned fields current,
      // except for a pending row that the payload shows posted (a8-ledger-ui-02, second round): posting is final.
      if (options.replay && !(row.pending && !item.pending)) continue;
      const patch: Partial<typeof transaction.$inferInsert> = {};
      if (row.date !== item.date && !item.undated) patch.date = item.date;
      // The last day an undated hold was listed (second round): its posted form is looked for over the days it was seen. Not a change of the bank's fields.
      const seenThrough = item.undated && item.pending && row.pending ? (row.pendingSeenThrough !== null && row.pendingSeenThrough > item.date ? row.pendingSeenThrough : item.date) : null;
      if ((row.pendingSeenThrough ?? null) !== seenThrough) await tx.update(transaction).set({ pendingSeenThrough: seenThrough }).where(eq(transaction.id, row.id));
      if (row.amountCents !== item.amountCents) patch.amountCents = item.amountCents;
      if (row.rawDescription !== item.description) patch.rawDescription = item.description;
      if ((row.memo ?? null) !== (item.memo ?? null)) patch.memo = item.memo ?? null;
      if (row.pending !== item.pending) patch.pending = item.pending;
      const postedAt = item.postedAt ?? null;
      if ((row.postedAt?.getTime() ?? null) !== (postedAt?.getTime() ?? null)) patch.postedAt = postedAt;
      if (Object.keys(patch).length > 0) {
        patch.updatedAt = new Date();
        await tx.update(transaction).set(patch).where(eq(transaction.id, row.id));
        // Split lines must add up to the row: a changed amount sends a split row back to review.
        if (patch.amountCents !== undefined) {
          await dropSplitsAfterAmountChange(tx, row.id);
          changed.push(row.id);
        }
        // A pair is no longer equal and opposite (a10-conformance-ledger-06, as for a replaced pending row): both legs are released and may pair again.
        if (patch.amountCents !== undefined && row.transferPairId !== null) {
          const released = await releaseTransferPairs(tx, [row.id], options.rules);
          noteReleased(released.filter((r) => r.id !== row.id));
          for (const r of released) if (!stats.earliestReleased || r.date < stats.earliestReleased) stats.earliestReleased = r.date;
        }
        stats.updated++;
      }
    }

    // Pending rows the feed might have re-issued under a new id: every pending row of the account (a5-ingest-transfers-03);
    // in a replay, those the ledger already held when the payload was fetched (a8-ledger-ui-02, second round).
    const pendingOfAccount = and(eq(transaction.accountId, options.accountId), eq(transaction.pending, true));
    const fetchedAt = options.replayFetchedAt;
    const localPending: TxnRow[] = !feed
      ? []
      : options.replay && fetchedAt
        ? (
            await tx
              .select()
              .from(transaction)
              .leftJoin(importLog, eq(importLog.id, transaction.importLogId))
              .where(and(pendingOfAccount, or(isNull(transaction.importLogId), isNull(importLog.id), lte(importLog.startedAt, fetchedAt))))
          ).map((r) => r.transaction)
        : await tx.select().from(transaction).where(pendingOfAccount);
    const replacements = new Map<string, { local: TxnRow; listed: boolean }>();
    if (localPending.length > 0) {
      const freshPosted = fresh.filter((f) => !f.pending).map(asIncoming);
      const unlisted = localPending.filter((p) => p.externalId === null || !byId.has(p.externalId));
      // An undated hold is dated by the day it was first seen (decision 108); its posted form, dated by the purchase or by the
      // posting day, is near some day it was seen (a10-conformance-ledger-05, second round): the days from its date to the last.
      const seenThrough = new Map(unlisted.flatMap((p) => (p.pendingSeenThrough !== null ? [[p.id, p.pendingSeenThrough] as const] : [])));
      const daysSeen = (row: Candidate, item: Item): number => {
        const through = seenThrough.get(row.id);
        if (through === undefined || item.date < row.date) return Math.abs(dayDiff(row.date, item.date));
        return item.date > through ? Math.abs(dayDiff(through, item.date)) : 0;
      };
      for (const [ext, id] of matchPendingToPosted(unlisted.map(asCandidate), freshPosted, { dayDistance: daysSeen })) replacements.set(ext, { local: unlisted.find((p) => p.id === id)!, listed: false });
      // A pending item the feed still lists next to its posted form (a5-ingest-transfers-11): equal amount, the same merchant, and
      // (second round) the same moment of purchase: a posted fare of Monday next to Tuesday's still pending is another purchase.
      const momentOf = (externalId: string | null) => (externalId === null ? undefined : byId.get(externalId)?.transactedAt);
      const listed = localPending.filter((p) => p.externalId !== null && byId.get(p.externalId)?.pending === true && momentOf(p.externalId) !== undefined);
      const listedMoment = new Map(listed.map((p) => [p.id, momentOf(p.externalId)]));
      const rest = freshPosted.filter((f) => !replacements.has(f.externalId) && momentOf(f.externalId) !== undefined);
      const sameMoment = (row: Candidate, item: Item) => (listedMoment.get(row.id) === momentOf(item.externalId) ? 0 : Number.POSITIVE_INFINITY);
      for (const [ext, id] of matchPendingToPosted(listed.map(asCandidate), rest, { changedAmounts: false, minSimilarity: STRONG_SIMILARITY, maxDays: 0, dayDistance: sameMoment })) {
        replacements.set(ext, { local: listed.find((p) => p.id === id)!, listed: true });
      }
    }

    // A re-keyed account (decision 43): none of its posted feed rows in the window is listed by id any more, yet the feed sends posted items.
    let rekeyed: TxnRow[] = [];
    // Second round: some of them are not listed while others are (a re-key the last regular sync saw in its window, then a full
    // resync over older days): each is a candidate for a posted item of the same day, amount and merchant.
    let unlistedPosted: TxnRow[] = [];
    if (feed && !options.replay && options.windowStart && !options.keepUnmatchedPending && fresh.some((f) => !f.pending)) {
      const inWindow = await tx
        .select()
        .from(transaction)
        .where(and(eq(transaction.accountId, options.accountId), eq(transaction.source, "simplefin"), eq(transaction.pending, false), gte(transaction.date, options.windowStart)));
      const notListed = inWindow.filter((r) => r.externalId === null || !byId.has(r.externalId));
      if (inWindow.length > 0 && notListed.length === inWindow.length) rekeyed = inWindow;
      else unlistedPosted = notListed;
    }
    const replacedIds = new Set([...replacements.values()].map((r) => r.local.id));
    // Second round (a5-ingest-transfers-01): a row a file brought or the household entered that is the same purchase as a posted
    // item replacing its pending row is folded into that row, so the purchase is one row.
    const replacing = fresh.filter((f) => replacements.has(f.externalId));
    // An OFX file can hold ids of two schemes (its own and content ids): a row one of its ids names is that id's purchase, not another's.
    const named = feed ? [] : [...[...existing.values()].map((r) => r.id), ...aliasedRows];
    const dates = items.map((i) => i.date).sort();
    const listed = dates.length > 0 ? { listed: { from: dates[0]!, to: dates[dates.length - 1]! }, ...(feed ? { feedLists: new Set(byId.keys()) } : {}) } : {};
    const folds = await findSameTransactions(tx, options.accountId, options.source, replacing, { exclude: replacedIds, ...listed });
    const remaining = fresh.filter((f) => !replacements.has(f.externalId));
    const sameAs = await findSameTransactions(tx, options.accountId, options.source, remaining, {
      exclude: new Set([...replacedIds, ...[...folds.values()].map((r) => r.id), ...named]),
      sameDay: options.sameDay ?? false,
      ...listed,
      rekeyed,
      unlisted: unlistedPosted,
    });
    // Items that are the parts of a history's joined row: it is taken apart, and each item is the row of its part.
    const single = fresh.filter((f) => !folds.has(f.externalId) && !sameAs.has(f.externalId));
    const parts = await findParts(tx, options.accountId, single.map(asIncoming), new Set([...replacedIds, ...[...folds.values(), ...sameAs.values()].map((r) => r.id), ...named]));
    for (const [externalId, row] of await takeApart(tx, parts)) (replacements.has(externalId) ? folds : sameAs).set(externalId, row);

    for (const item of fresh) {
      const replacement = replacements.get(item.externalId);
      if (replacement) {
        const { listed } = replacement;
        let local = replacement.local;
        if (item.amountCents !== local.amountCents) {
          // A tip or a settled hold (a5-ingest-transfers-06): split lines no longer add up, and a pair is no longer equal and opposite.
          await dropSplitsAfterAmountChange(tx, local.id);
          if (local.transferPairId) {
            noteReleased(await releaseTransferPartners(tx, [local.id], options.rules));
            // A row the household marked or paired by hand stays a transfer, without the pair (a10-conformance-ledger-03, second round).
            const isTransfer = local.transferLocked ? local.isTransfer : false;
            await tx.update(transaction).set({ transferPairId: null, isTransfer }).where(eq(transaction.id, local.id));
            local = { ...local, transferPairId: null, isTransfer };
            if (!stats.earliestReleased || item.date < stats.earliestReleased) stats.earliestReleased = item.date;
          }
        }
        const fold = folds.get(item.externalId);
        if (fold) {
          local = await foldInto(tx, fold, local, item.amountCents, { rules: options.rules, noteReleased });
          stats.duplicates++;
        }
        const patch: Partial<typeof transaction.$inferInsert> = {
          externalId: item.externalId,
          date: item.date,
          amountCents: item.amountCents,
          rawDescription: item.description,
          memo: item.memo ?? local.memo,
          pending: false,
          postedAt: item.postedAt ?? null,
          source: options.source,
          pendingSeenThrough: null,
          updatedAt: new Date(),
        };
        if (options.importLogId) patch.importLogId = options.importLogId;
        let payeeName = "";
        let payeeAliases: readonly string[] = [];
        let payeeId = local.payeeId;
        let payeeDefaultCategoryId: string | null = null;
        if (!local.payeeLocked) {
          const p = await payees.resolve(normalizePayee(item.payee?.trim() || item.description) || "Unknown");
          patch.payeeId = p.id;
          payeeName = p.name;
          payeeAliases = p.aliases;
          payeeId = p.id;
          payeeDefaultCategoryId = p.defaultCategoryId;
        }
        await tx.update(transaction).set(patch).where(eq(transaction.id, local.id));
        // The pending copy the feed still lists is this row now: its id is ignored from here on.
        if (listed && local.externalId) {
          await tx.insert(transactionAlias).values({ accountId: options.accountId, externalId: local.externalId, transactionId: local.id, source: "simplefin", importLogId: options.importLogId ?? null }).onConflictDoNothing();
        }
        if (!local.categoryLocked) {
          const releasedByRule: Array<{ id: string; date: IsoDate }> = [];
          await applyRulesToRow(
            tx,
            options.rules,
            {
              id: local.id,
              accountId: options.accountId,
              date: item.date,
              amountCents: item.amountCents,
              rawDescription: item.description,
              payeeName,
              payeeAliases,
              payeeId,
              payeeDefaultCategoryId,
              categoryId: local.categoryId,
              categoryLocked: local.categoryLocked,
              payeeLocked: local.payeeLocked,
              isTransfer: local.isTransfer,
              notTransfer: local.notTransfer,
              transferPairId: local.transferPairId,
              transferLocked: local.transferLocked,
            },
            { payees, released: releasedByRule },
          );
          noteReleased(releasedByRule);
        }
        stats.replacedPending++;
        changed.push(local.id);
        continue;
      }

      const same = sameAs.get(item.externalId);
      if (same) {
        stats.duplicates++;
        if (!feed || item.pending) {
          // A CSV row the ledger has, or the feed's pending copy of a posted row: the id points at the row.
          await tx.insert(transactionAlias).values({ accountId: options.accountId, externalId: item.externalId, transactionId: same.id, source: options.source, importLogId: options.importLogId ?? null }).onConflictDoNothing();
          // Another app's row gets the bank's words now, so the posted form finds it by them, also after the last day the history covers.
          if (isHistoryRow(same)) await tx.update(transaction).set({ rawDescription: item.description }).where(eq(transaction.id, same.id));
          continue;
        }
        // The feed's posted item takes the row over; the household's edits stay, the old id points at the row.
        const patch: Partial<typeof transaction.$inferInsert> = {
          externalId: item.externalId,
          source: "simplefin",
          date: item.date,
          rawDescription: item.description,
          memo: item.memo ?? same.memo,
          pending: false,
          postedAt: item.postedAt ?? null,
          updatedAt: new Date(),
        };
        if (options.importLogId) patch.importLogId = options.importLogId;
        await tx.update(transaction).set(patch).where(eq(transaction.id, same.id));
        if (same.externalId) {
          await tx
            .insert(transactionAlias)
            .values({ accountId: options.accountId, externalId: same.externalId, transactionId: same.id, source: same.source === "csv" ? "csv" : "simplefin", importLogId: same.source === "csv" ? same.importLogId : null })
            .onConflictDoNothing();
        }
        continue;
      }

      // Rules see the payee the name resolves to, aliases included (a5-ingest-transfers-08).
      const baseName = normalizePayee(item.payee?.trim() || item.description) || "Unknown";
      const known = await payees.find(baseName);
      const outcome = evaluateRules(options.rules, {
        payee: known?.name ?? baseName,
        payeeAliases: known?.aliases ?? [],
        description: item.description,
        amountCents: item.amountCents,
        accountId: options.accountId,
        date: item.date,
      });
      const p = outcome.payee !== undefined ? await payees.resolve(outcome.payee) : (known ?? (await payees.resolve(baseName)));
      // The contribution classifier runs after the rules and only when no rule decided the row.
      const contribution =
        outcome.transfer === undefined && outcome.categoryId === undefined
          ? classifyInvestmentInflow(resolvedAccountType, item.payee?.trim() || item.description, item.amountCents)
          : null;
      const categoryId = contribution !== null ? null : outcome.categoryId !== undefined ? outcome.categoryId : p.defaultCategoryId;
      const [inserted] = await tx
        .insert(transaction)
        .values({
          accountId: options.accountId,
          externalId: item.externalId,
          source: options.source,
          importLogId: options.importLogId ?? null,
          date: item.date,
          postedAt: item.postedAt ?? null,
          amountCents: item.amountCents,
          payeeId: p.id,
          rawDescription: item.description,
          memo: item.memo ?? null,
          categoryId: categoryId ?? null,
          pending: item.pending,
          isTransfer: contribution !== null ? true : (outcome.transfer ?? false),
          // A rule's "not a transfer" holds over the pairing pass (a10-conformance-ledger-03).
          notTransfer: outcome.transfer === false,
          // An undated hold: dated by the day it was first seen, and seen through that day so far (a10-conformance-ledger-05, second round).
          pendingSeenThrough: item.undated && item.pending ? item.date : null,
        })
        .onConflictDoNothing()
        .returning({ id: transaction.id });
      if (!inserted) {
        stats.skipped++;
        continue;
      }
      if (outcome.tags.length > 0) await addTransactionTags(tx, inserted.id, outcome.tags);
      stats.created++;
      stats.insertedIds.push(inserted.id);
    }

    if (feed && options.windowStart && !options.keepUnmatchedPending && !options.replay) {
      const stale = localPending.filter((p) => !replacedIds.has(p.id) && (p.externalId === null || !byId.has(p.externalId))).map((p) => p.id);
      if (stale.length > 0) {
        noteReleased(await releaseTransferPartners(tx, stale, options.rules));
        await tx.delete(transaction).where(inArray(transaction.id, stale));
        stats.removedPending = stale.length;
      }
    }
    if (feed) await askAboutPurchases(tx, options.accountId, { changed: [...changed, ...stats.insertedIds], ...(options.replay ? {} : { listed: new Set(byId.keys()) }) });
  });

  return stats;
}
