import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { csvIdText, sha256Hex, similarityCache, STRONG_SIMILARITY, type IsoDate, type MappedRow, type OfxBankMapping, type OfxBankRow, type OfxStatement } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { importLog, transaction, transactionAlias } from "../schema/index.js";
import { csvDuplicates, importCsvRows, namedImportAccount, type CsvImportResult } from "./csvImport.js";
import { importStatementBalance } from "./holdings.js";
import { journaled } from "./importJournal.js";
import { DUPLICATE_MAX_DAYS, PENDING_POSTS_WITHIN_DAYS, type TxnRow } from "./ingest.js";
import type { Part } from "./joinedRows.js";
import { lockLedger } from "./ledgerLock.js";
import { daysBetween, fileIdsOf, ledgerRowsNear, matchOtherDays } from "./otherDay.js";
import { keepFileRows, leaveOut, probablyInHistory } from "./purchaseQuestions.js";

/**
 * Bank and card statements of OFX and QFX files (docs/design/phase-6/polish.md §2.6, §2.8). The
 * rows go through the CSV import (`importCsvRows`): ledger rows of source `csv` with ids `ofx:`
 * and `ofx0:`. What is OFX's own is here: rows whose bank id changed or whose day differs
 * (*suspects*), bank ids used again for another purchase, corrections,
 * the statement's balance and the account a statement went into before.
 */

type Coverage = Pick<OfxStatement, "start" | "end">;

export interface OfxBankMatches {
  /** The file's rows, with the ids they are imported under (`reused`). */
  rows: OfxBankRow[];
  /** Ids of the rows whose bank id the ledger has for another purchase: they are told apart by their content. */
  reused: Set<string>;
  /** Rows the ledger has by their id, which the import would change: a corrected day, amount or text. */
  changed: Set<string>;
  /** External ids the ledger has: by id, or the same purchase from the feed, a CSV file or by hand. */
  duplicates: Set<string>;
  /** Rows whose purchase the ledger probably has: under a bank id this file no longer lists, under another day, or in another app's words. */
  suspects: Map<string, TxnRow>;
  /** Of those, the ones that are one part of a history's joined row. */
  parts: Map<string, Part>;
  /** The duplicates that are rows of another app's history (`CsvFileMatches.inHistory`). */
  inHistory: Map<string, TxnRow>;
  /** By the id a correction names: the ledger row, when there is one. */
  corrected: Map<string, TxnRow>;
}

/** An `ofx:` id of the file that the ledger has. */
type Known = { row: TxnRow; own: boolean };

async function rowsByFileId(tx: DbOrTx, accountId: string, externalIds: readonly string[]): Promise<Map<string, Known>> {
  const out = new Map<string, Known>();
  for (let i = 0; i < externalIds.length; i += 500) {
    const slice = externalIds.slice(i, i + 500);
    const aliased = await tx
      .select({ externalId: transactionAlias.externalId, row: transaction })
      .from(transactionAlias)
      .innerJoin(transaction, eq(transaction.id, transactionAlias.transactionId))
      .where(and(eq(transactionAlias.accountId, accountId), inArray(transactionAlias.externalId, slice)));
    for (const a of aliased) out.set(a.externalId, { row: a.row, own: false });
    for (const r of await tx.select().from(transaction).where(and(eq(transaction.accountId, accountId), inArray(transaction.externalId, slice)))) out.set(r.externalId!, { row: r, own: true });
  }
  return out;
}

/**
 * Whether a file's row is the purchase the ledger has under its bank id (Phase 6 review, OFX-4:
 * some banks start their ids again with every file, and `1` is another purchase each month).
 *
 * A row a statement brought keeps the statement's own day, amount and text, and a bank that
 * corrects a row under its id changes little: at most `DUPLICATE_MAX_DAYS` apart, and no more
 * than one of the three is different. A row the feed, a CSV file or the household brought has
 * their day and text, so there the amount within those days is enough, and for a charge still
 * pending or a row entered by hand, whose amount may change, a strongly similar text.
 */
function sameById({ row, own }: Known, item: MappedRow, similarity: (a: string, b: string) => number): boolean {
  const similar = similarity(row.rawDescription, item.description) >= STRONG_SIMILARITY;
  const days = daysBetween(row, item);
  const equal = row.amountCents === item.amountCents;
  if (own) return days <= DUPLICATE_MAX_DAYS && Number(days > 0) + Number(!equal) + Number(!similar) <= 1;
  if (equal && days <= DUPLICATE_MAX_DAYS) return true;
  return similar && days <= PENDING_POSTS_WITHIN_DAYS && (row.pending || row.source === "manual");
}

/**
 * The file's rows with the ids the ledger is to know them by. One whose bank id names another
 * purchase there gets an id of the bank id and its own content instead, the same one every time
 * the file is read. (An id kept for a row the household deleted has nothing to compare with and
 * keeps the row out, as before.)
 */
async function ownIds(tx: DbOrTx, accountId: string, mapping: Pick<OfxBankMapping, "rows" | "listedIds">): Promise<{ rows: OfxBankRow[]; listedIds: ReadonlySet<string>; reused: Set<string>; changed: Set<string> }> {
  const known = await rowsByFileId(tx, accountId, mapping.rows.map((r) => r.externalId).filter((id) => id.startsWith("ofx:")));
  const similarity = similarityCache();
  const listedIds = new Set(mapping.listedIds);
  const reused = new Set<string>();
  const changed = new Set<string>();
  const rows: OfxBankRow[] = [];
  for (const item of mapping.rows) {
    const there = known.get(item.externalId);
    if (!there || sameById(there, item, similarity)) {
      rows.push(item);
      const r = there?.own ? there.row : undefined;
      if (r && (r.date !== item.date || r.amountCents !== item.amountCents || r.rawDescription !== item.description || (r.memo ?? null) !== (item.memo ?? null))) changed.add(item.externalId);
      continue;
    }
    // Without the sign: the switch for the signs does not make another row of it.
    const amount = item.amountCents < 0n ? -item.amountCents : item.amountCents;
    const externalId = `ofx0:${await sha256Hex(`${item.externalId}|${item.date}|${amount}|${csvIdText(item.description)}`)}`;
    listedIds.delete(item.externalId);
    reused.add(externalId);
    rows.push({ ...item, externalId });
  }
  return { rows, listedIds, reused, changed };
}

/**
 * Rows of the file whose purchase the ledger probably has.
 *
 * Banks that renumber: a file claims to list every row between `DTSTART` and `DTEND`. A ledger
 * row of those days that came by an `ofx:` id the file does not list was given a new id, so a
 * new row of the same day, amount and description is that row. One to one. A row the feed or
 * the household brought first keeps its own date and text, so with such an id it is looked for
 * like one no statement has named: under another day (`matchOtherDays`).
 */
async function findSuspects(tx: DbOrTx, accountId: string, rows: readonly MappedRow[], open: readonly MappedRow[], listedIds: ReadonlySet<string>, range: Coverage, taken: ReadonlySet<string>): Promise<Map<string, TxnRow>> {
  const out = new Map<string, TxnRow>();
  if (open.length === 0) return out;
  const { start, end } = range;
  const ledger = await ledgerRowsNear(tx, accountId, rows, PENDING_POSTS_WITHIN_DAYS);
  const ids = await fileIdsOf(tx, ledger);
  const fileIds = (r: TxnRow) => ids.get(r.id)!.filter((id) => id.startsWith("ofx"));
  const inRange = (r: TxnRow) => start !== null && end !== null && r.date >= start && r.date <= end;
  const renumbered = (r: TxnRow) => inRange(r) && !taken.has(r.id) && fileIds(r).length > 0 && fileIds(r).every((id) => id.startsWith("ofx:") && !listedIds.has(id));
  const keyOf = (date: IsoDate, amountCents: bigint, description: string) => `${date}|${amountCents}|${csvIdText(description)}`;
  const byContent = new Map<string, { rows: TxnRow[]; next: number }>();
  for (const r of ledger) {
    if (!renumbered(r)) continue;
    const key = keyOf(r.date, r.amountCents, r.rawDescription);
    const list = byContent.get(key);
    if (list) list.rows.push(r);
    else byContent.set(key, { rows: [r], next: 0 });
  }
  const used = new Set(taken);
  for (const item of open) {
    const list = item.externalId.startsWith("ofx:") ? byContent.get(keyOf(item.date, item.amountCents, item.description)) : undefined;
    const row = list?.rows[list.next];
    if (!row) continue;
    list!.next++;
    used.add(row.id);
    out.set(item.externalId, row);
  }
  const eligible = (r: TxnRow) => fileIds(r).length === 0 || (r.source !== "csv" && renumbered(r));
  const left = open.filter((r) => !out.has(r.externalId));
  for (const [id, row] of matchOtherDays({ rows, open: left, ledger, taken: used, eligible, start, end })) out.set(id, row);
  return out;
}

/** What the ledger has of a statement's rows: read only, the same rules as `importOfxBankRows`. */
export async function matchOfxBankRows(db: DbOrTx, accountId: string, mapping: OfxBankMapping, range: Coverage): Promise<OfxBankMatches> {
  const { rows, listedIds, reused, changed } = await ownIds(db, accountId, mapping);
  const { externalIds: duplicates, rowIds, inHistory } = await csvDuplicates(db, accountId, rows, { sameDay: true });
  const open = rows.filter((r) => !duplicates.has(r.externalId));
  const suspects = await findSuspects(db, accountId, rows, open, listedIds, range, rowIds);
  const history = await probablyInHistory(db, accountId, open.filter((r) => !suspects.has(r.externalId)), new Set([...rowIds, ...[...suspects.values()].map((r) => r.id)]));
  const named = await rowsByFileId(db, accountId, [...new Set(mapping.corrections.map((c) => c.correctsId))]);
  return { rows, reused, changed, duplicates, suspects: new Map([...suspects, ...history.rows]), parts: history.parts, inHistory, corrected: new Map([...named].map(([id, k]) => [id, k.row])) };
}

export interface OfxBankImportResult extends CsvImportResult {
  /** Rows the ledger probably has under another bank id or another day: recorded, not imported. */
  suspects: number;
  /** Null when no balance was asked for; false when a balance typed by hand for the day stays. */
  balanceWritten: boolean | null;
}

export interface ImportOfxBankInput {
  accountId: string;
  mapping: OfxBankMapping;
  range: Coverage;
  /** Import the suspects as new rows. */
  importSuspects?: boolean;
  /** The statement's balance as the account stores it (what is owed is negative). */
  balance?: { date: IsoDate; amountCents: bigint } | null;
  importLogId: string;
  today: IsoDate;
}

/** Import a bank or card statement into an account, in one transaction. */
export async function importOfxBankRows(db: Db, input: ImportOfxBankInput): Promise<OfxBankImportResult> {
  return db.transaction(async (tx) => {
    await lockLedger(tx);
    const found = await matchOfxBankRows(tx, input.accountId, { ...input.mapping, corrections: [] }, input.range);
    const suspects = input.importSuspects ? 0 : found.suspects.size;
    if (!input.importSuspects) await journaled(tx, input.importLogId, () => leaveOut(tx, input.accountId, new Map([...found.inHistory, ...found.suspects]), found.parts, found.rows, input.importLogId));
    const result = await importCsvRows(tx, { accountId: input.accountId, rows: found.rows, importLogId: input.importLogId, sameDay: true });
    if (input.importSuspects) await keepFileRows(tx, input.accountId, found.suspects);
    const balanceWritten = input.balance ? await importStatementBalance(tx, { accountId: input.accountId, date: input.balance.date, balanceCents: input.balance.amountCents, importLogId: input.importLogId, today: input.today }) : null;
    return { ...result, duplicates: result.duplicates - suspects, suspects, balanceWritten };
  });
}

/** Keep the statement's account key (`ofxAccountKey`) with the finished import. */
export async function rememberOfxAccount(db: DbOrTx, importLogId: string, ofxKey: string): Promise<void> {
  await db
    .update(importLog)
    .set({ stats: sql`coalesce(${importLog.stats}, '{}'::jsonb) || ${JSON.stringify({ ofxKey })}::jsonb` })
    .where(eq(importLog.id, importLogId));
}

/** The account each statement key went into last, by its latest import that worked and was not undone. */
export async function suggestedOfxAccounts(db: DbOrTx, ofxKeys: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const key of new Set(ofxKeys)) {
    const [row] = await db
      .select({ accountId: sql<string | null>`(select a.id::text from account a where a.id::text = ${importLog.rawPayload} ->> 'accountId')` })
      .from(importLog)
      .where(and(eq(importLog.kind, "ofx"), eq(importLog.status, "ok"), sql`${importLog.stats} ->> 'ofxKey' = ${key}`, sql`${importLog.stats} ->> 'undoneAt' is null`))
      .orderBy(desc(importLog.startedAt), desc(importLog.id))
      .limit(1);
    const id = namedImportAccount(row);
    if (id) out.set(key, id);
  }
  return out;
}
