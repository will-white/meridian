import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { addDays, isJoinedRow, matchPendingToPosted, type IsoDate, type MatchPendingOptions } from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { importLog, split, transaction, transactionAlias, transactionTag } from "../schema/index.js";
import { chunks, journaled } from "./importJournal.js";
import { asCandidate, DUPLICATE_MAX_DAYS, historyEnds, inOwnWords, purchaseDates, purchaseDays, type Candidate, type Item, type TxnRow } from "./ingest.js";

/**
 * Rows of another app's history that stand for several purchases of the bank (docs/improvements.md,
 * "Import lane", 3). That app writes a split purchase, and two purchases at one shop on one day,
 * the same way: rows alike but for the category. The history import joins them into one split row.
 * When the bank's own rows turn out to be the parts, the joined row is taken apart again, so each
 * purchase is there once, with its category.
 */

export type SplitLine = typeof split.$inferSelect;

/** The split lines of these rows, in one fixed order. */
export async function linesOf(tx: DbOrTx, ids: readonly string[]): Promise<Map<string, SplitLine[]>> {
  const out = new Map<string, SplitLine[]>();
  for (const batch of chunks(ids)) {
    for (const l of await tx.select().from(split).where(inArray(split.transactionId, batch)).orderBy(asc(split.amountCents), asc(split.id))) out.set(l.transactionId, [...(out.get(l.transactionId) ?? []), l]);
  }
  return out;
}

export interface Part {
  row: TxnRow;
  lines: readonly SplitLine[];
  /** Which of the lines. */
  index: number;
}

/** A line of a split row as a row to match: its amount, with the row's days and text. */
export const lineCandidates = (row: TxnRow, lines: readonly SplitLine[]): Candidate[] => lines.map((l, i) => ({ ...asCandidate(row), id: `${row.id}#${i}`, amountCents: l.amountCents }));
export const lineOf = (id: string): { rowId: string; index: number } => {
  const at = id.lastIndexOf("#");
  return { rowId: id.slice(0, at), index: Number(id.slice(at + 1)) };
};

/**
 * Which bank items are the parts of a history's split rows (read only): asked for the items that
 * no whole row answers for. By amount, days and text as a whole row would be, then over the days
 * the history covers by the amount alone. One part is enough for a row that was joined only
 * because its rows looked alike (purchases of one day may post on different days); a split the
 * other app marks as one, or made by hand, needs all of its parts.
 *
 * With `probable` the amount alone is enough on any day it calls near (the distance between a
 * history's row, by its id, and an item): parts that are only probably the items.
 */
export async function findParts(tx: DbOrTx, accountId: string, items: readonly Item[], exclude: ReadonlySet<string>, probable?: (rowId: string, item: Item) => number): Promise<Map<string, Part>> {
  const out = new Map<string, Part>();
  if (items.length === 0) return out;
  const days = items.flatMap((i) => (i.postedDate ? [i.date, i.postedDate] : [i.date])).sort();
  const rows = (
    await tx
      .select()
      .from(transaction)
      .where(
        and(
          eq(transaction.accountId, accountId),
          eq(transaction.source, "csv"),
          sql`${transaction.externalId} like 'hist:%'`,
          eq(transaction.isTransfer, false),
          gte(transaction.date, addDays(days[0]!, -DUPLICATE_MAX_DAYS)),
          lte(transaction.date, addDays(days[days.length - 1]!, DUPLICATE_MAX_DAYS)),
          sql`exists (select 1 from ${split} s where s.transaction_id = ${transaction.id})`,
          // A row of the bank that is this one as a whole says it is one purchase.
          sql`not exists (select 1 from ${transactionAlias} a where a.transaction_id = ${transaction.id} and a.external_id not like 'hist:%')`,
        ),
      )
      .orderBy(asc(transaction.date), asc(transaction.id))
  ).filter((r) => !exclude.has(r.id));
  if (rows.length === 0) return out;
  const lines = await linesOf(tx, rows.map((r) => r.id));
  const ends = await historyEnds(tx, accountId);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const joined of [true, false]) {
    const candidates = rows.filter((r) => isJoinedRow(r.externalId) === joined).flatMap((r) => lineCandidates(r, lines.get(r.id)!));
    if (candidates.length === 0) continue;
    const rowOfLine = new Map(candidates.map((c) => [c.id, byId.get(lineOf(c.id).rowId)!]));
    const taken = new Map<string, string>();
    const passes: Array<MatchPendingOptions<Candidate, Item>> = probable
      ? [{ changedAmounts: false, anyText: true, maxDays: DUPLICATE_MAX_DAYS, dayDistance: (line, item) => probable(lineOf(line.id).rowId, item) }]
      : [{ changedAmounts: false, maxDays: DUPLICATE_MAX_DAYS, dayDistance: purchaseDays, near: purchaseDates }, inOwnWords(ends, rowOfLine)];
    for (const options of passes) {
      const used = new Set(taken.values());
      const found = matchPendingToPosted(
        candidates.filter((c) => !used.has(c.id)),
        items.filter((i) => !out.has(i.externalId) && !taken.has(i.externalId)),
        options,
      );
      for (const [item, line] of found) taken.set(item, line);
    }
    const count = new Map<string, number>();
    for (const line of taken.values()) count.set(lineOf(line).rowId, (count.get(lineOf(line).rowId) ?? 0) + 1);
    for (const [item, line] of taken) {
      const { rowId, index } = lineOf(line);
      if (joined || count.get(rowId) === lines.get(rowId)!.length) out.set(item, { row: byId.get(rowId)!, lines: lines.get(rowId)!, index });
    }
  }
  return out;
}

/** What the undo of a bank's file needs to put a row that the file took apart together again. */
export interface ApartRecord {
  /** The rows made of the split row, in the order of its lines; the first is the split row itself. */
  rows: string[];
  notes: string | null;
  payeeId: string | null;
  lines: Array<{ id: string; amountCents: string; categoryId: string | null; memo: string | null }>;
}

const keepRecords = (tx: DbOrTx, importLogId: string, records: readonly ApartRecord[]) =>
  tx.execute(sql`
    update import_log set raw_payload = jsonb_set(jsonb_set(coalesce(raw_payload, '{}'::jsonb), '{before}', coalesce(raw_payload -> 'before', '{}'::jsonb)), '{before,apart}', coalesce(raw_payload #> '{before,apart}', '[]'::jsonb) || ${JSON.stringify(records)}::jsonb)
    where id = ${importLogId}::uuid`);

/**
 * Replace the split rows of `parts` by one row for each of their lines, still the history's rows
 * (its undo takes them), and return the row each item is. The rows are the household's purchases
 * told apart, not something the bank's file brought: the journal of that import does not have
 * them, but its log keeps what `joinAgain` needs.
 */
export async function takeApart(tx: DbOrTx, parts: ReadonlyMap<string, Part>): Promise<Map<string, TxnRow>> {
  const out = new Map<string, TxnRow>();
  if (parts.size === 0) return out;
  const [running] = await tx.execute<{ id: string | null }>(sql`select nullif(current_setting('meridian.import_log_id', true), '') as id`);
  const made = new Map<string, TxnRow[]>();
  const records: ApartRecord[] = [];
  await journaled(tx, "", async () => {
    for (const { row, lines } of parts.values()) {
      if (made.has(row.id)) continue;
      const tags = await tx.select({ tagId: transactionTag.tagId }).from(transactionTag).where(eq(transactionTag.transactionId, row.id));
      const taken = await tx.select({ externalId: transaction.externalId }).from(transaction).where(and(eq(transaction.accountId, row.accountId), sql`starts_with(${transaction.externalId}, ${`${row.externalId}#`})`));
      let n = Math.max(1, ...taken.map((t) => Number(t.externalId!.split("#").pop())));
      const rows = lines.map((l, i): TxnRow => ({
        ...row,
        ...(i === 0 ? {} : { id: randomUUID(), externalId: `${row.externalId}#${++n}`, transferPairId: null, recurringId: null }),
        amountCents: l.amountCents,
        categoryId: l.categoryId,
        categoryLocked: l.categoryId !== null,
        notes: l.memo ?? row.notes,
      }));
      const [first, ...rest] = rows;
      await tx.delete(split).where(eq(split.transactionId, row.id));
      await tx.update(transaction).set({ amountCents: first!.amountCents, categoryId: first!.categoryId, categoryLocked: first!.categoryLocked, notes: first!.notes }).where(eq(transaction.id, row.id));
      if (rest.length > 0) await tx.insert(transaction).values(rest);
      if (tags.length > 0 && rest.length > 0) await tx.insert(transactionTag).values(rest.flatMap((r) => tags.map((t) => ({ transactionId: r.id, tagId: t.tagId }))));
      made.set(row.id, rows);
      records.push({ rows: rows.map((r) => r.id), notes: row.notes, payeeId: row.payeeId, lines: lines.map((l) => ({ id: l.id, amountCents: l.amountCents.toString(), categoryId: l.categoryId, memo: l.memo })) });
    }
  });
  if (running?.id) await keepRecords(tx, running.id, records);
  for (const [item, { row, index }] of parts) out.set(item, made.get(row.id)![index]!);
  return out;
}

/**
 * The import that took split rows apart is undone, and its ids are forgotten: a row that nothing
 * else of the bank names by its parts is one split row again, with the categories its parts have
 * now. Where another file still names a part, that file's undo does it. Returns how many.
 */
export async function joinAgain(tx: DbOrTx, records: readonly ApartRecord[]): Promise<{ joined: number; dates: IsoDate[] }> {
  let joined = 0;
  const dates: IsoDate[] = [];
  for (const record of records) {
    const found = new Map((await tx.select().from(transaction).where(inArray(transaction.id, record.rows))).map((r) => [r.id, r]));
    const rows = record.rows.flatMap((id) => found.get(id) ?? []);
    const asMade = rows.length === record.rows.length && rows.every((r, i) => r.source === "csv" && r.externalId?.startsWith("hist:") && !r.isTransfer && r.payeeId === record.payeeId && r.amountCents === BigInt(record.lines[i]!.amountCents));
    if (!asMade || (await linesOf(tx, record.rows)).size > 0) continue;
    const [named] = await tx
      .select({ importLogId: transactionAlias.importLogId })
      .from(transactionAlias)
      .leftJoin(importLog, eq(importLog.id, transactionAlias.importLogId))
      .where(and(inArray(transactionAlias.transactionId, record.rows), sql`${transactionAlias.externalId} not like 'hist:%'`))
      .orderBy(sql`${importLog.startedAt} desc nulls first`)
      .limit(1);
    if (named) {
      if (named.importLogId) await keepRecords(tx, named.importLogId, [record]);
      continue;
    }
    const [first, ...rest] = rows;
    // Ids of later exports that point at a part point at the whole again.
    if (rest.length > 0) {
      await tx.update(transactionAlias).set({ transactionId: first!.id }).where(inArray(transactionAlias.transactionId, rest.map((r) => r.id)));
      await tx.delete(transaction).where(inArray(transaction.id, rest.map((r) => r.id)));
    }
    await tx
      .update(transaction)
      .set({ amountCents: rows.reduce((n, r) => n + r.amountCents, 0n), categoryId: null, categoryLocked: true, notes: record.notes })
      .where(eq(transaction.id, first!.id));
    await tx.insert(split).values(record.lines.map((l, i) => ({ id: l.id, transactionId: first!.id, amountCents: BigInt(l.amountCents), categoryId: rows[i]!.categoryId, memo: rows[i]!.notes === (l.memo ?? record.notes) ? l.memo : rows[i]!.notes })));
    joined++;
    dates.push(first!.date);
  }
  return { joined, dates };
}
