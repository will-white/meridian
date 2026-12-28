import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { IsoDate, MappedRow } from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { account, connection, importLog, investmentTxn, transaction, transactionAlias } from "../schema/index.js";
import { journaled } from "./importJournal.js";
import { asIncoming, findSameTransactions, ingestTransactions, isHistoryRow, type IncomingTransaction, type TxnRow } from "./ingest.js";
import { findParts, type Part } from "./joinedRows.js";
import { lockLedger } from "./ledgerLock.js";
import { fileIdsOf, ledgerRowsNear, matchOtherDays } from "./otherDay.js";
import { keepFileRows, leaveOut, probablyInHistory } from "./purchaseQuestions.js";
import { loadRules } from "./rules.js";
import { pairTransfersInDb } from "./transfers.js";

export interface CsvImportResult {
  created: number;
  updated: number;
  replacedPending: number;
  removedPending: number;
  skipped: number;
  /** Rows the ledger already had from the feed or by hand (audit a5-ingest-transfers-01), or rows the household deleted. */
  duplicates: number;
  transfersPaired: number;
}

const toIncoming = (r: MappedRow): IncomingTransaction => {
  const item: IncomingTransaction = { externalId: r.externalId, date: r.date, amountCents: r.amountCents, description: r.description, pending: false };
  if (r.memo) item.memo = r.memo;
  return item;
};

/**
 * Import mapped CSV rows into one account. Rows are posted; dedupe is by content hash, then by
 * purchase: a row that is the same purchase as one the feed or the household already has
 * (`findSameTransactions`) is not inserted, and its id is kept so a re-import knows it.
 */
export async function importCsvRows(db: DbOrTx, options: ImportCsvRowsOptions): Promise<CsvImportResult> {
  const { importLogId } = options;
  if (!importLogId) return writeCsvRows(db, options);
  return db.transaction(async (tx) => {
    await lockLedger(tx);
    // Every row it changes, or that goes because of it, is kept with the import, so an undo puts it back.
    return journaled(tx, importLogId, () => writeCsvRows(tx, options));
  });
}

export interface ImportCsvRowsOptions {
  accountId: string;
  rows: readonly MappedRow[];
  importLogId?: string;
  /** Only a row of the same day is the same purchase (`findSameTransactions`). */
  sameDay?: boolean;
}

async function writeCsvRows(db: DbOrTx, options: ImportCsvRowsOptions): Promise<CsvImportResult> {
  const rules = await loadRules(db);
  const ingestOptions: Parameters<typeof ingestTransactions>[2] = { accountId: options.accountId, source: "csv", rules, sameDay: options.sameDay ?? false };
  if (options.importLogId) ingestOptions.importLogId = options.importLogId;
  const stats = await ingestTransactions(db, options.rows.map(toIncoming), ingestOptions);
  let transfersPaired = 0;
  // New rows, or legs released because a bank id came back with another amount (a10-conformance-ledger-06), may pair.
  if (stats.created > 0 || stats.releasedTransfers > 0) {
    const dates = [...options.rows.map((r) => r.date), ...(stats.earliestReleased ? [stats.earliestReleased] : [])].sort();
    const since = dates[0];
    const until = dates[dates.length - 1];
    transfersPaired = await db.transaction((tx) => pairTransfersInDb(tx, since && until ? { since, until } : {}));
  }
  const { insertedIds: _ignored, releasedTransfers: _released, earliestReleased: _earliest, ...rest } = stats;
  return { ...rest, transfersPaired };
}

/**
 * The external ids of rows a commit would not insert because the ledger has them (the Import
 * page's duplicates): the same id, an id kept for another row or for a deleted one, or the same
 * purchase from the feed or entered by hand (audit a5-ingest-transfers-01). The same rules as
 * `importCsvRows`, read only.
 */
export async function csvDuplicateIds(db: DbOrTx, accountId: string, rows: readonly MappedRow[]): Promise<Set<string>> {
  return (await csvDuplicates(db, accountId, rows)).externalIds;
}

/** The days a file covers, from its first row to its last, those the ledger has included. */
const listedDays = (rows: readonly MappedRow[]) => {
  const days = rows.map((r) => r.date).sort();
  return days.length > 0 ? { listed: { from: days[0]!, to: days[days.length - 1]! } } : {};
};

/** `csvDuplicateIds`, with the ledger rows (their ids) that the duplicates are, and those of them that are rows of another app's history. */
export async function csvDuplicates(db: DbOrTx, accountId: string, rows: readonly MappedRow[], options: { sameDay?: boolean } = {}): Promise<{ externalIds: Set<string>; rowIds: Set<string>; inHistory: Map<string, TxnRow> }> {
  const out = new Set<string>();
  const named = new Set<string>();
  const ids = [...new Set(rows.map((r) => r.externalId))];
  for (let i = 0; i < ids.length; i += 500) {
    const slice = ids.slice(i, i + 500);
    const known = await db
      .select({ externalId: transaction.externalId, id: transaction.id })
      .from(transaction)
      .where(and(eq(transaction.accountId, accountId), inArray(transaction.externalId, slice)));
    for (const k of known) {
      if (k.externalId) out.add(k.externalId);
      named.add(k.id);
    }
    const aliases = await db
      .select({ externalId: transactionAlias.externalId, transactionId: transactionAlias.transactionId })
      .from(transactionAlias)
      .where(and(eq(transactionAlias.accountId, accountId), inArray(transactionAlias.externalId, slice)));
    for (const a of aliases) {
      out.add(a.externalId);
      if (a.transactionId) named.add(a.transactionId);
    }
  }
  const unknown = rows.filter((r) => !out.has(r.externalId));
  const same = await findSameTransactions(db, accountId, "csv", unknown.map(toIncoming), { exclude: named, sameDay: options.sameDay ?? false, ...listedDays(rows) });
  for (const [id, row] of same) {
    out.add(id);
    named.add(row.id);
  }
  for (const [id, part] of await findParts(db, accountId, unknown.filter((r) => !out.has(r.externalId)).map((r) => asIncoming(toIncoming(r))), new Set(named))) {
    out.add(id);
    named.add(part.row.id);
  }
  return { externalIds: out, rowIds: named, inHistory: new Map([...same].filter(([, row]) => isHistoryRow(row))) };
}

export interface CsvFileMatches {
  /** External ids of the rows the ledger has. */
  duplicates: Set<string>;
  /** Rows whose purchase an OFX statement probably brought under another day (`matchOtherDays`), or another app's history under another text (`probablyInHistory`). */
  suspects: Map<string, TxnRow>;
  /** Of those, the ones that are one part of a history's joined row. */
  parts: Map<string, Part>;
  /** The duplicates that are rows of another app's history. They were found together with the suspects, so the import keeps to them (`leaveOut`). */
  inHistory: Map<string, TxnRow>;
}

/**
 * What the ledger has of a bank CSV file's rows (read only; the rules of `importCsvFile`): its
 * duplicates, and the rows an OFX statement dated by another day (Phase 6 review, OFX-6). A CSV
 * file states no range, so it covers the days from its first row to its last.
 */
export async function matchCsvFile(db: DbOrTx, accountId: string, rows: readonly MappedRow[]): Promise<CsvFileMatches> {
  const { externalIds: duplicates, rowIds: taken, inHistory } = await csvDuplicates(db, accountId, rows);
  const open = rows.filter((r) => !duplicates.has(r.externalId));
  if (open.length === 0) return { duplicates, suspects: new Map(), parts: new Map(), inHistory };
  const ledger = (await ledgerRowsNear(db, accountId, rows, 0)).filter((r) => !r.pending);
  const ids = await fileIdsOf(db, ledger);
  const days = rows.map((r) => r.date).sort();
  // The feed's rows and the household's were compared above, over the same days.
  const eligible = (r: TxnRow) => r.source === "csv" && ids.get(r.id)!.every((id) => id.startsWith("ofx"));
  const suspects = matchOtherDays({ rows, open, ledger, taken, eligible, start: days[0]!, end: days[days.length - 1]! });
  const history = await probablyInHistory(db, accountId, open.filter((r) => !suspects.has(r.externalId)), new Set([...taken, ...[...suspects.values()].map((r) => r.id)]));
  return { duplicates, suspects: new Map([...suspects, ...history.rows]), parts: history.parts, inHistory };
}

/** The ids of suspects point at the rows they probably are, so the next import of the file knows them. */
export async function recordSuspects(tx: DbOrTx, accountId: string, suspects: ReadonlyMap<string, TxnRow>, importLogId: string | undefined): Promise<void> {
  const aliases = [...suspects].map(([externalId, row]) => ({ accountId, externalId, transactionId: row.id, source: "csv" as const, importLogId: importLogId ?? null }));
  for (let i = 0; i < aliases.length; i += 500) await tx.insert(transactionAlias).values(aliases.slice(i, i + 500)).onConflictDoNothing();
}

export interface CsvFileImportResult extends CsvImportResult {
  /** Rows the ledger probably has under another day or another text: recorded, not imported. */
  suspects: number;
}

/** Import a bank's CSV file: `importCsvRows`, with the suspects left out unless they are asked for. */
export async function importCsvFile(db: DbOrTx, input: { accountId: string; rows: readonly MappedRow[]; importSuspects?: boolean; importLogId?: string }): Promise<CsvFileImportResult> {
  const { importSuspects, ...rest } = input;
  return db.transaction(async (tx) => {
    await lockLedger(tx);
    const { suspects, parts, inHistory } = await matchCsvFile(tx, input.accountId, input.rows);
    const left = importSuspects ? 0 : suspects.size;
    const result = await journaled(tx, input.importLogId, async () => {
      if (!importSuspects) await leaveOut(tx, input.accountId, new Map([...inHistory, ...suspects]), parts, input.rows, input.importLogId);
      const imported = await importCsvRows(tx, rest);
      if (importSuspects) await keepFileRows(tx, input.accountId, suspects);
      return imported;
    });
    return { ...result, duplicates: result.duplicates - left, suspects: left };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The account a bank CSV import's stored payload names (commits record it since the second round of the audit). */
export function namedImportAccount(rawPayload: unknown): string | null {
  if (typeof rawPayload !== "object" || rawPayload === null) return null;
  const id = (rawPayload as Record<string, unknown>)["accountId"];
  return typeof id === "string" && UUID.test(id) ? id : null;
}

/** The imports of files: each is one log row and is undone by it (`undoImport`). */
export const FILE_IMPORT_KINDS = ["csv", "csv.trades", "csv.positions", "ofx", "csv.history"] as const;
export type FileImportKind = (typeof FILE_IMPORT_KINDS)[number];

export interface ImportHistoryRow {
  id: string;
  kind: FileImportKind;
  startedAt: Date;
  status: string;
  accountId: string | null;
  accountName: string | null;
  profileName: string | null;
  rowsRead: number;
  created: number;
  duplicates: number;
  /** Ledger rows the import created that are still a file's rows, and investment rows it created: what an undo removes. */
  rowsHeld: number;
  /** The day whose positions the import wrote, when it did. */
  positionsDate: IsoDate | null;
  /** False for a positions import made before an import kept what it replaced. */
  undoable: boolean;
  undoneAt: Date | null;
}

/**
 * Audit a5-ingest-transfers, second round: the latest imports of files, newest first, for the
 * Import page's history, so an import can be undone (`undoImport`) after the page that made
 * it is gone: the account it went into (the one its log names, else the account of a row it
 * created or of an id it recorded, for imports made before commits named it), its saved
 * mapping, what it did, the rows it still holds and when it was undone. A handful of queries
 * over the listed imports, whatever the size of the ledger's history.
 */
export async function listImports(db: DbOrTx, limit = 25, kinds: readonly FileImportKind[] = FILE_IMPORT_KINDS): Promise<ImportHistoryRow[]> {
  const logs = await db
    .select({ id: importLog.id, kind: importLog.kind, startedAt: importLog.startedAt, status: importLog.status, stats: importLog.stats, connectionId: importLog.connectionId })
    .from(importLog)
    .where(inArray(importLog.kind, [...kinds]))
    .orderBy(desc(importLog.startedAt), desc(importLog.id))
    .limit(limit);
  if (logs.length === 0) return [];
  const ids = logs.map((l) => l.id);
  const accountOf = new Map<string, string>();
  const dayOf = new Map<string, IsoDate>();
  const payloadParts = {
    id: importLog.id,
    accountId: sql<string | null>`${importLog.rawPayload} ->> 'accountId'`,
    day: sql<IsoDate | null>`case when ${importLog.rawPayload} #>> '{before,day,positions}' = 'true' then ${importLog.rawPayload} #>> '{before,day,date}' end`,
  };
  for (const r of await db.select(payloadParts).from(importLog).where(inArray(importLog.id, ids))) {
    const named = namedImportAccount({ accountId: r.accountId });
    if (named) accountOf.set(r.id, named);
    if (r.day) dayOf.set(r.id, r.day);
  }
  // Trades imported before commits named the account: the account of a row they created.
  for (const r of await db.selectDistinctOn([investmentTxn.importLogId], { id: investmentTxn.importLogId, accountId: investmentTxn.accountId }).from(investmentTxn).where(inArray(investmentTxn.importLogId, ids))) {
    if (r.id && !accountOf.has(r.id)) accountOf.set(r.id, r.accountId);
  }
  const unnamed = ids.filter((id) => !accountOf.has(id));
  if (unnamed.length > 0) {
    for (const r of await db.selectDistinctOn([transaction.importLogId], { id: transaction.importLogId, accountId: transaction.accountId }).from(transaction).where(inArray(transaction.importLogId, unnamed))) {
      if (r.id) accountOf.set(r.id, r.accountId);
    }
    const still = unnamed.filter((id) => !accountOf.has(id));
    if (still.length > 0) {
      for (const r of await db.selectDistinctOn([transactionAlias.importLogId], { id: transactionAlias.importLogId, accountId: transactionAlias.accountId }).from(transactionAlias).where(inArray(transactionAlias.importLogId, still))) {
        if (r.id) accountOf.set(r.id, r.accountId);
      }
    }
  }
  const held = new Map(
    (
      await db
        .select({ id: transaction.importLogId, n: sql<number>`count(*)::int` })
        .from(transaction)
        .where(and(inArray(transaction.importLogId, ids), eq(transaction.source, "csv")))
        .groupBy(transaction.importLogId)
    ).map((r) => [r.id, r.n]),
  );
  for (const r of await db.select({ id: investmentTxn.importLogId, n: sql<number>`count(*)::int` }).from(investmentTxn).where(inArray(investmentTxn.importLogId, ids)).groupBy(investmentTxn.importLogId)) held.set(r.id, (held.get(r.id) ?? 0) + r.n);
  const accountIds = [...new Set(accountOf.values())];
  const accountNames = new Map(accountIds.length > 0 ? (await db.select({ id: account.id, name: account.name }).from(account).where(inArray(account.id, accountIds))).map((a) => [a.id, a.name]) : []);
  const profileIds = [...new Set(logs.flatMap((l) => (l.connectionId ? [l.connectionId] : [])))];
  const profileNames = new Map(profileIds.length > 0 ? (await db.select({ id: connection.id, name: connection.name }).from(connection).where(inArray(connection.id, profileIds))).map((c) => [c.id, c.name]) : []);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return logs.map((l) => {
    const accountId = accountOf.get(l.id) ?? null;
    return {
      id: l.id,
      kind: l.kind as FileImportKind,
      startedAt: l.startedAt,
      status: l.status,
      accountId,
      accountName: accountId ? (accountNames.get(accountId) ?? null) : null,
      profileName: l.connectionId ? (profileNames.get(l.connectionId) ?? null) : null,
      rowsRead: num(l.stats?.["rowsRead"]),
      created: num(l.stats?.["created"]),
      duplicates: num(l.stats?.["duplicates"]),
      rowsHeld: held.get(l.id) ?? 0,
      positionsDate: dayOf.get(l.id) ?? null,
      undoable: l.kind !== "csv.positions" || dayOf.has(l.id),
      undoneAt: typeof l.stats?.["undoneAt"] === "number" ? new Date(l.stats["undoneAt"]) : null,
    };
  });
}
