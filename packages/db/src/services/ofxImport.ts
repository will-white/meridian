import { and, desc, eq, gte, inArray, like, lte, sql } from "drizzle-orm";
import { csvIdScheme, csvIdText, matchPendingToPosted, STRONG_SIMILARITY, type IsoDate, type MappedRow, type OfxBankMapping, type OfxStatement } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { importLog, transaction, transactionAlias } from "../schema/index.js";
import { csvDuplicates, importCsvRows, namedImportAccount, type CsvImportResult } from "./csvImport.js";
import { importStatementBalance } from "./holdings.js";
import { DUPLICATE_MAX_DAYS } from "./ingest.js";
import { lockLedger } from "./ledgerLock.js";

/**
 * Bank and card statements of OFX and QFX files (docs/design/phase-6/polish.md §2.6, §2.8). The
 * rows go through the CSV import (`importCsvRows`): ledger rows of source `csv` with ids `ofx:`
 * and `ofx0:`. What is OFX's own is here: rows whose bank id changed (*suspects*), corrections,
 * the statement's balance and the account a statement went into before.
 */

type LedgerRow = typeof transaction.$inferSelect;
type Coverage = Pick<OfxStatement, "start" | "end">;

export interface OfxBankMatches {
  /** External ids the ledger has: by id, or the same purchase from the feed, a CSV file or by hand. */
  duplicates: Set<string>;
  /** Rows whose purchase the ledger probably has: under a bank id this file no longer lists, or from a CSV file under another day. */
  suspects: Map<string, LedgerRow>;
  /** By the id a correction names: the ledger row, when there is one. */
  corrected: Map<string, LedgerRow>;
}

/**
 * Banks that renumber: a file claims to list every row between `DTSTART` and `DTEND`. A ledger
 * row of those days that came by an `ofx:` id the file does not list was given a new id, so a
 * new row of the same day, amount and description is that row. A row the feed or the household
 * brought first keeps its own date and text, so for it the days and the description may differ
 * as they may between two sources. One to one.
 *
 * By the same claim, a row a CSV file brought for those days is one the statement lists too. One
 * that no row of the statement was matched to by its day (`taken` holds those that were) is
 * there under another day, the purchase's in one file and the posting's in the other: a new row
 * of its amount, a strongly similar text and at most `DUPLICATE_MAX_DAYS` away is that row.
 */
async function findRenumbered(tx: DbOrTx, accountId: string, rows: readonly MappedRow[], listedIds: ReadonlySet<string>, range: Coverage, taken: ReadonlySet<string>): Promise<Map<string, LedgerRow>> {
  const out = new Map<string, LedgerRow>();
  const { start, end } = range;
  const items = rows.filter((r) => r.externalId.startsWith("ofx:"));
  if (rows.length === 0 || start === null || end === null) return out;
  const amounts = [...new Set(rows.map((r) => r.amountCents))];
  const candidates: LedgerRow[] = [];
  for (let i = 0; i < amounts.length; i += 500) {
    candidates.push(
      ...(await tx
        .select()
        .from(transaction)
        .where(and(eq(transaction.accountId, accountId), inArray(transaction.amountCents, amounts.slice(i, i + 500)), gte(transaction.date, start), lte(transaction.date, end)))
        .orderBy(transaction.date, transaction.id)),
    );
  }
  const idsOf = new Map<string, string[]>(candidates.map((r) => [r.id, r.externalId?.startsWith("ofx:") ? [r.externalId] : []]));
  const byContentId = new Set(candidates.filter((r) => csvIdScheme(r.externalId) === "ofx0").map((r) => r.id));
  for (let i = 0; i < candidates.length; i += 500) {
    const slice = candidates.slice(i, i + 500).map((r) => r.id);
    const aliases = await tx.select({ id: transactionAlias.transactionId, externalId: transactionAlias.externalId }).from(transactionAlias).where(and(inArray(transactionAlias.transactionId, slice), like(transactionAlias.externalId, "ofx%")));
    for (const a of aliases) {
      if (a.externalId.startsWith("ofx:")) idsOf.get(a.id!)!.push(a.externalId);
      else byContentId.add(a.id!);
    }
  }
  const open = candidates.filter((r) => {
    const ids = idsOf.get(r.id)!;
    return ids.length > 0 && !ids.some((id) => listedIds.has(id));
  });
  const used = new Set<string>();
  const keyOf = (date: IsoDate, amountCents: bigint, description: string) => `${date}|${amountCents}|${csvIdText(description)}`;
  const byContent = new Map<string, LedgerRow[]>();
  for (const r of open) {
    const key = keyOf(r.date, r.amountCents, r.rawDescription);
    byContent.set(key, [...(byContent.get(key) ?? []), r]);
  }
  for (const item of items) {
    const row = byContent.get(keyOf(item.date, item.amountCents, item.description))?.shift();
    if (!row) continue;
    used.add(row.id);
    out.set(item.externalId, row);
  }
  const elsewhere = open.filter((r) => r.source !== "csv" && !used.has(r.id));
  const left = items.filter((i) => !out.has(i.externalId));
  const matched = matchPendingToPosted(
    elsewhere.map((r) => ({ id: r.id, amountCents: r.amountCents, date: r.date, description: r.rawDescription })),
    left.map((i) => ({ externalId: i.externalId, amountCents: i.amountCents, date: i.date, description: i.description })),
    { changedAmounts: false, maxDays: DUPLICATE_MAX_DAYS, minSimilarity: STRONG_SIMILARITY },
  );
  for (const [externalId, id] of matched) out.set(externalId, elsewhere.find((r) => r.id === id)!);
  const fromCsv = candidates.filter((r) => r.source === "csv" && idsOf.get(r.id)!.length === 0 && !byContentId.has(r.id) && !taken.has(r.id));
  const otherDay = matchPendingToPosted(
    fromCsv.map((r) => ({ id: r.id, amountCents: r.amountCents, date: r.date, description: r.rawDescription })),
    rows.filter((r) => !out.has(r.externalId)).map((i) => ({ externalId: i.externalId, amountCents: i.amountCents, date: i.date, description: i.description })),
    { changedAmounts: false, maxDays: DUPLICATE_MAX_DAYS, minSimilarity: STRONG_SIMILARITY },
  );
  for (const [externalId, id] of otherDay) out.set(externalId, fromCsv.find((r) => r.id === id)!);
  return out;
}

/** What the ledger has of a statement's rows: read only, the same rules as `importOfxBankRows`. */
export async function matchOfxBankRows(db: DbOrTx, accountId: string, mapping: OfxBankMapping, range: Coverage): Promise<OfxBankMatches> {
  const { externalIds: duplicates, rowIds } = await csvDuplicates(db, accountId, mapping.rows);
  const suspects = await findRenumbered(db, accountId, mapping.rows.filter((r) => !duplicates.has(r.externalId)), mapping.listedIds, range, rowIds);
  const corrected = new Map<string, LedgerRow>();
  const named = [...new Set(mapping.corrections.map((c) => c.correctsId))];
  for (let i = 0; i < named.length; i += 500) {
    const slice = named.slice(i, i + 500);
    for (const r of await db.select().from(transaction).where(and(eq(transaction.accountId, accountId), inArray(transaction.externalId, slice)))) corrected.set(r.externalId!, r);
    const aliased = await db
      .select({ externalId: transactionAlias.externalId, row: transaction })
      .from(transactionAlias)
      .innerJoin(transaction, eq(transaction.id, transactionAlias.transactionId))
      .where(and(eq(transactionAlias.accountId, accountId), inArray(transactionAlias.externalId, slice)));
    for (const a of aliased) corrected.set(a.externalId, a.row);
  }
  return { duplicates, suspects, corrected };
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
    const { rows } = input.mapping;
    let suspects = 0;
    if (!input.importSuspects) {
      const found = (await matchOfxBankRows(tx, input.accountId, { ...input.mapping, corrections: [] }, input.range)).suspects;
      suspects = found.size;
      const aliases = [...found].map(([externalId, row]) => ({ accountId: input.accountId, externalId, transactionId: row.id, source: "csv" as const, importLogId: input.importLogId }));
      for (let i = 0; i < aliases.length; i += 500) await tx.insert(transactionAlias).values(aliases.slice(i, i + 500)).onConflictDoNothing();
    }
    const result = await importCsvRows(tx, { accountId: input.accountId, rows, importLogId: input.importLogId });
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
