import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { IsoDate } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { account, importLog, investmentTxn, lotPick, transaction, transactionAlias } from "../schema/index.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { FILE_IMPORT_KINDS, namedImportAccount } from "./csvImport.js";
import { handOnImportDay, requestValuation, restoreImportDay, type ImportDayRecord } from "./holdings.js";
import { chunks, currentImages, followInJournals, Journal, journaled } from "./importJournal.js";
import { CATEGORY, GROUP, releaseFromLaterImports, RowRestore, type RestoreCounts } from "./importRestore.js";
import { restoreBankRows, restoreMarkedRows, restoreTradeRows, type MarkedLedgerRow, type UpdatedBankRow, type UpdatedTradeRow } from "./importUndoLegacy.js";
import { removeCreatedMasters, type MastersResult } from "./importUndoMasters.js";
import { feedCategory } from "./investmentIncome.js";
import { investmentTxnAuditJson, pairInvestmentTransfers } from "./investmentTxns.js";
import { enqueueJob } from "./jobs.js";
import { joinAgain, type ApartRecord } from "./joinedRows.js";
import { lockLedger } from "./ledgerLock.js";
import { rebuildLotsForAccounts } from "./lots.js";
import { loadRules } from "./rules.js";
import { pairTransfersInDb, releaseTransferPairs } from "./transfers.js";

export interface UndoImportOutcome {
  /** Ledger rows and investment rows the import had created, removed. */
  removed: number;
  /** Rows the import had changed (a corrected day, amount, text or security), as they were again. */
  rowsRestored: number;
  /** Ids the import had recorded for rows the ledger already had, forgotten again. */
  forgotten: number;
  /** The day's positions are the ones from before the import again. */
  positionsRestored: boolean;
  /** The day's balance is the one from before the import again. */
  balanceRestored: boolean;
}

/** What an undo takes back and what it leaves, in detail (`previewImportUndo`). */
export interface UndoReport extends UndoImportOutcome, RestoreCounts {
  ledgerRemoved: number;
  tradesRemoved: number;
  /** Removed rows the household worked on: ledger rows with a category, payee, note, transfer mark or split of its own, and investment rows edited by hand. */
  workedOn: number;
  /** Of those, the investment rows: undoing asks once more for them (`edited_rows`). */
  editedTrades: number;
  /** The day whose positions or balance the import wrote. */
  day: IsoDate | null;
  /** The import wrote a balance that was changed since, which stays. */
  balanceKept: boolean;
  created: MastersResult;
  /** Later imports into the same account that are not undone: rows their files also list go with this one. */
  laterImports: number;
  /** Made before imports kept what they changed: payees, securities, split lines and lot picks stay as they are now. */
  old: boolean;
}

/** What an import kept of the state it changed (`rememberBefore`; `marked`, `updated` and `trades` before imports had a journal). */
function beforeOf(rawPayload: unknown): { day?: ImportDayRecord; marked?: MarkedLedgerRow[]; updated?: UpdatedBankRow[]; trades?: UpdatedTradeRow[]; apart?: ApartRecord[] } {
  if (typeof rawPayload !== "object" || rawPayload === null) return {};
  return ((rawPayload as Record<string, unknown>)["before"] ?? {}) as ReturnType<typeof beforeOf>;
}

/** Investment rows of the import the household worked on: a changed row, a note, a basis carried in, lots picked by hand. */
async function editedRowIds(tx: DbOrTx, importLogId: string): Promise<string[]> {
  const picked = tx.select({ id: lotPick.sellTxnId }).from(lotPick);
  const rows = await tx
    .select({ id: investmentTxn.id })
    .from(investmentTxn)
    .where(
      and(
        eq(investmentTxn.importLogId, importLogId),
        or(eq(investmentTxn.userEdited, true), isNotNull(investmentTxn.memo), isNotNull(investmentTxn.costBasisCents), isNotNull(investmentTxn.acquiredDate), inArray(investmentTxn.id, picked)),
      ),
    );
  return rows.map((r) => r.id);
}

/**
 * Take an import of a file back out, whatever its kind (audit a5-ingest-transfers-09; Phase 6,
 * OFX design §2.8; docs/improvements.md, import lane), in one transaction:
 *
 * - The ledger rows it created (still a file's rows: one the feed has taken over since is the
 *   feed's) and the investment rows it created go, with the ledger rows written for them, and the
 *   ids it recorded for rows the ledger already had, so the same file can be imported again.
 * - The rows it changed go back to what they were: values, category, payee, tags, transfer pair,
 *   links, split lines, lots picked by hand. What was changed since, by hand or by the feed,
 *   stays; what a later import changed goes back when that one is undone (`RowRestore`).
 * - The positions and the balance of the day it wrote are put back as they were.
 * - The securities (with their prices), payees, tags and identifiers it created go, unless
 *   something uses them now or the household edited them (`removeCreatedMasters`).
 *
 * The import log keeps the file and says when it was undone. 404 for an unknown import, 400
 * `not_undoable` for a log that is not a file's, 409 `already_undone`, 409 `edited_rows` when
 * investment rows were worked on by hand (unless `force`), 409 `superseded` when the day's
 * positions changed since. Audited as `import_log`; a row worked on by hand is audited itself.
 */
export async function undoImport(db: Db, importLogId: string, audit: AuditContext, options: { force?: boolean } = {}): Promise<UndoImportOutcome> {
  const { removed, rowsRestored, forgotten, positionsRestored, balanceRestored } = await db.transaction((tx) => takeBack(tx, importLogId, audit, options.force ?? false));
  return { removed, rowsRestored, forgotten, positionsRestored, balanceRestored };
}

class RolledBack extends Error {}

/** What `undoImport` (with `force`) would do now: it is done and rolled back, so the two cannot disagree. Throws what the undo would. */
export async function previewImportUndo(db: Db, importLogId: string, audit: AuditContext): Promise<UndoReport> {
  let report: UndoReport | undefined;
  await db
    .transaction(async (tx) => {
      report = await takeBack(tx, importLogId, audit, true);
      throw new RolledBack();
    })
    .catch((err: unknown) => {
      if (!(err instanceof RolledBack)) throw err;
    });
  return report!;
}

/** Imports of files that are done and not undone, but this one: newest first. */
const otherImports = (importLogId: string) => and(inArray(importLog.kind, [...FILE_IMPORT_KINDS]), eq(importLog.status, "ok"), ne(importLog.id, importLogId), sql`not coalesce(${importLog.stats}, '{}'::jsonb) ? 'undoneAt'`);

async function takeBack(tx: DbOrTx, importLogId: string, audit: AuditContext, force: boolean): Promise<UndoReport> {
  await lockLedger(tx);
  // The journal keeps times in UTC; the rows are compared with it as text.
  await tx.execute(sql`select set_config('TimeZone', 'UTC', true)`);
  const [log] = await tx.select().from(importLog).where(eq(importLog.id, importLogId)).for("update");
  if (!log) throw new PlanError(404, "not_found", "Import not found");
  if (!(FILE_IMPORT_KINDS as readonly string[]).includes(log.kind)) throw new PlanError(400, "not_undoable", "Only the import of a file can be undone here");
  if (typeof log.stats?.["undoneAt"] === "number") throw new PlanError(409, "already_undone", "This import was undone already");
  if (log.kind === "csv.history" && log.status === "running") throw new PlanError(409, "still_running", "This import is still running");
  const before = beforeOf(log.rawPayload);
  if (log.kind === "csv.positions" && !before.day) throw new PlanError(409, "not_undoable", "This import was made before imports kept what they replaced; correct the positions on the Investments page");
  const edited = await editedRowIds(tx, importLogId);
  if (edited.length > 0 && !force) {
    throw new PlanError(409, "edited_rows", `${edited.length} ${edited.length === 1 ? "row of this import was" : "rows of this import were"} edited by hand; undoing it removes ${edited.length === 1 ? "it" : "them"} too`);
  }

  const trades = await tx.select().from(investmentTxn).where(eq(investmentTxn.importLogId, importLogId));
  const ledgerColumns = { id: transaction.id, accountId: transaction.accountId, date: transaction.date, pairId: transaction.transferPairId };
  // Rows written for the investment rows: a cash movement's own ledger row, the income feed's row (`ownedLedgerTwin`).
  const twins = await tx
    .select(ledgerColumns)
    .from(transaction)
    .innerJoin(investmentTxn, eq(investmentTxn.ledgerTransactionId, transaction.id))
    .where(and(eq(investmentTxn.importLogId, importLogId), or(eq(transaction.source, "investment"), eq(transaction.externalId, sql`'inv:' || ${investmentTxn.id}::text`))));
  const created = await tx
    .select(ledgerColumns)
    .from(transaction)
    .where(and(eq(transaction.importLogId, importLogId), eq(transaction.source, "csv")));
  const goingRows = [...new Map([...created, ...twins].map((r) => [r.id, r])).values()];
  const goingIds = goingRows.map((r) => r.id);
  const [journalSize] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from (select 1 from import_change where import_log_id = ${importLogId}::uuid limit 1) c`);
  const old = journalSize!.n === 0 && (goingIds.length + trades.length > 0 || before.marked !== undefined || before.updated !== undefined || before.trades !== undefined);

  let accountId = namedImportAccount(log.rawPayload);
  // The log keeps the account it went into, so the Import page's history still names it once its rows are gone (second round).
  if (!accountId && log.kind !== "csv.history") {
    accountId =
      created[0]?.accountId ??
      trades[0]?.accountId ??
      (await tx.select({ accountId: transactionAlias.accountId }).from(transactionAlias).where(eq(transactionAlias.importLogId, importLogId)).limit(1))[0]?.accountId ??
      null;
    if (accountId) await tx.update(importLog).set({ rawPayload: sql`coalesce(${importLog.rawPayload}, '{}'::jsonb) || jsonb_build_object('accountId', ${accountId}::text)` }).where(eq(importLog.id, importLogId));
  }

  // What goes back is decided before anything changes.
  const restore = await RowRestore.plan(tx, await Journal.load(tx, importLogId), { feedCategoryId: (await feedCategory(tx)).id });
  const workedOn = (await countWorkedOn(tx, goingIds, log.kind === "csv.history")) + edited.length;
  const picksOnRemoved = await salesPickingFrom(tx, importLogId);

  // The rows it created.
  const touched = restore.accounts;
  for (const r of trades) {
    touched.add(r.accountId);
    if (r.transferGroupId) restore.groups.add(r.transferGroupId);
  }
  const byHand = new Set(edited);
  for (const r of trades) if (byHand.has(r.id)) await writeAudit(tx, { ...audit, entity: "investment_txn", entityId: r.id, action: "delete", before: investmentTxnAuditJson(r), after: null });
  for (const ids of chunks(trades.map((r) => r.id))) await tx.delete(investmentTxn).where(inArray(investmentTxn.id, ids));
  for (const r of goingRows) {
    restore.dates.push(r.date);
    if (r.pairId) restore.pairs.add(r.pairId);
  }
  // Investment rows that were linked to a bank row that goes: the income feed looks at them again.
  const fed = new Set<string>();
  for (const ids of chunks(goingIds)) {
    for (const r of await tx.selectDistinct({ accountId: investmentTxn.accountId }).from(investmentTxn).where(inArray(investmentTxn.ledgerTransactionId, ids))) fed.add(r.accountId);
    await tx.delete(transaction).where(inArray(transaction.id, ids));
  }
  const forgotten = await tx
    .delete(transactionAlias)
    .where(and(eq(transactionAlias.importLogId, importLogId), isNotNull(transactionAlias.transactionId)))
    .returning({ id: transactionAlias.id });

  // The rows it changed or dropped.
  await restore.apply(tx);
  const journal = restore.journal;
  await journal.flush(tx);
  await restoreMarkedRows(tx, before.marked ?? []);
  const oldTrades = await restoreTradeRows(tx, before.trades ?? []);
  for (const id of oldTrades.accountIds) touched.add(id);
  const oldBank = await restoreBankRows(tx, before.updated ?? []);
  restore.dates.push(...oldBank.dates);
  const whole = await joinAgain(tx, before.apart ?? []);
  restore.dates.push(...whole.dates);

  // Rows left without their other half: the pair goes, and the rules run again (`releaseTransferPairs`).
  const alone = await releaseFromLaterImports(tx, [...restore.pairs], restore.unfit);
  const pairedRows = await currentImages(tx, "transaction", alone);
  const released = await releaseTransferPairs(tx, alone, await loadRules(tx));
  for (const [id, now] of await currentImages(tx, "transaction", alone)) await followInJournals(tx, "transaction", id, CATEGORY, pairedRows.get(id)!, now);
  await restore.waitForPartners(tx);
  const lonely: string[] = [];
  for (const ids of chunks([...restore.groups])) lonely.push(...(await tx.execute<{ id: string }>(sql`select transfer_group_id::text as id from investment_txn where transfer_group_id in ${ids} group by transfer_group_id having count(*) = 1`)).map((r) => r.id));
  const freed: IsoDate[] = [];
  for (const ids of chunks(lonely)) {
    const legs = await tx
      .select({ id: investmentTxn.id, accountId: investmentTxn.accountId, date: investmentTxn.date })
      .from(investmentTxn)
      .where(inArray(investmentTxn.transferGroupId, ids));
    const pairedLegs = await currentImages(tx, "investment_txn", legs.map((l) => l.id));
    await tx.update(investmentTxn).set({ transferGroupId: null, counterpartyAccountId: null, updatedAt: new Date() }).where(inArray(investmentTxn.transferGroupId, ids));
    for (const l of legs) {
      touched.add(l.accountId);
      freed.push(l.date);
      await followInJournals(tx, "investment_txn", l.id, GROUP, pairedLegs.get(l.id)!, {});
    }
  }

  // Rows that came after the import may be the other half of one that is free again. Such a pair belongs to the newest import: undoing that one takes it back.
  const [newest] = await tx.select({ id: importLog.id }).from(importLog).where(otherImports(importLogId)).orderBy(desc(importLog.startedAt), desc(importLog.id)).limit(1);
  const [since] = await tx.execute<{ ledger: boolean; trades: boolean }>(sql`
    select exists (select 1 from "transaction" where created_at > ${log.startedAt.toISOString()}::timestamptz) as ledger,
           exists (select 1 from investment_txn where created_at > ${log.startedAt.toISOString()}::timestamptz) as trades`);
  await journaled(tx, newest?.id, async () => {
    const days = [...restore.dates, ...released.map((r) => r.date)].sort();
    if (days.length > 0 && (since!.ledger || released.length + oldBank.dates.length > 0)) await pairTransfersInDb(tx, { since: days[0]!, until: days[days.length - 1]! });
    freed.sort();
    if (freed.length > 0 && since!.trades) for (const id of (await pairInvestmentTransfers(tx, { since: freed[0]!, until: freed[freed.length - 1]! })).touchedAccounts) touched.add(id);
  });

  // Lots, and picks on them, that go now but come back once that import is undone too, are kept with it.
  const rebuild = () => journaled(tx, newest?.id, () => rebuildLotsForAccounts(tx, [...touched]));
  if (touched.size > 0) await rebuild();
  if (await restore.pickAgain(tx)) await rebuild();
  for (const id of touched) fed.add(id);
  if (fed.size > 0) {
    // A removed reinvestment leaves its dividend paid in cash: the next feed pass sees it (as `deleteInvestmentTxn`).
    const feeds = await tx.select({ id: account.id }).from(account).where(and(inArray(account.id, [...fed]), ne(account.investmentIncomeFeed, "off")));
    if (feeds.length > 0) await enqueueJob(tx, "investments.income_feed", { reason: "manual", dedupeKey: "investments.income_feed" }, { dedupe: true });
  }
  await restore.countPicks(tx);

  // The day's positions and balance.
  const day = before.day && accountId ? await restoreImportDay(tx, accountId, before.day) : { positionsRestored: false, balanceRestored: false };
  if (before.day && accountId) await handOnImportDay(tx, accountId, { id: importLogId, startedAt: log.startedAt }, before.day);
  if (day.positionsRestored && accountId) touched.add(accountId);
  for (const id of touched) await requestValuation(tx, { reason: "import_undone", accountId: id });

  const masters = await removeCreatedMasters(tx, journal, audit);
  await journal.drop(tx);

  const removed = created.length + trades.length;
  const rowsRestored = restore.counts.rowsRestored + oldTrades.restored + oldBank.restored + whole.joined;
  await tx
    .update(importLog)
    .set({ stats: sql`coalesce(${importLog.stats}, '{}'::jsonb) || ${JSON.stringify({ undoneAt: Date.now(), rowsRemoved: removed, rowsRestored })}::jsonb` })
    .where(eq(importLog.id, importLogId));
  await writeAudit(tx, {
    ...audit,
    entity: "import_log",
    entityId: importLogId,
    action: "delete",
    before: {
      kind: log.kind,
      rows: created.length,
      ids: forgotten.length,
      trades: trades.length,
      restored: rowsRestored,
      edited: edited.length,
      positionsDate: day.positionsRestored ? before.day!.date : null,
      securities: masters.securities.length,
      payees: masters.payees.length,
      kept: masters.kept.length,
    },
    after: null,
  });
  const accountIds = accountId ? [accountId] : log.kind === "csv.history" ? [...new Set(goingRows.map((r) => r.accountId))] : [];
  const laterImports = accountIds.length > 0 ? await tx.select({ id: importLog.id }).from(importLog).where(and(otherImports(importLogId), sql`${importLog.startedAt} > ${log.startedAt.toISOString()}::timestamptz`, or(eq(importLog.kind, "csv.history"), sql`${importLog.rawPayload} ->> 'accountId' in ${accountIds}`))) : [];
  return {
    ...restore.counts,
    picksLost: restore.counts.picksLost + picksOnRemoved,
    removed,
    rowsRestored,
    forgotten: forgotten.length,
    ...day,
    ledgerRemoved: goingIds.length,
    tradesRemoved: trades.length,
    workedOn,
    editedTrades: edited.length,
    day: before.day?.date ?? null,
    balanceKept: before.day !== undefined && !day.balanceRestored && JSON.stringify(before.day.was.balance) !== JSON.stringify(before.day.left.balance),
    created: masters,
    laterImports: laterImports.length,
    old,
  };
}

/** Of these ledger rows, the ones that carry the household's own work. The categories, notes and splits another app's history came with are not: only what changed after the import counts. */
async function countWorkedOn(tx: DbOrTx, ids: readonly string[], sinceImport: boolean): Promise<number> {
  let n = 0;
  for (const batch of chunks(ids)) {
    const [row] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from "transaction" t
      where t.id in ${batch} and ${sinceImport ? sql`t.updated_at > t.created_at` : sql`true`} and (t.category_locked or t.payee_locked or t.transfer_locked or t.notes is not null or exists (select 1 from split s where s.transaction_id = t.id))`);
    n += row!.n;
  }
  return n;
}

/** Sales of other imports, or entered by hand, whose hand-picked lots were bought by a row of this one. */
async function salesPickingFrom(tx: DbOrTx, importLogId: string): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`
    select count(distinct p.sell_txn_id)::int as n
    from lot_pick p join lot l on l.id = p.lot_id join investment_txn b on b.id = l.opened_by_txn_id join investment_txn s on s.id = p.sell_txn_id
    where b.import_log_id = ${importLogId}::uuid and s.import_log_id is distinct from ${importLogId}::uuid`);
  return row!.n;
}
