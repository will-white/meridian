import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { IsoDate } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { account, importLog, investmentTxn, lotPick, transaction, transactionAlias } from "../schema/index.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { bankFields, FILE_IMPORT_KINDS, namedImportAccount, type UpdatedBankRow } from "./csvImport.js";
import { requestValuation, restoreImportDay, type ImportDayRecord } from "./holdings.js";
import { investmentTxnAuditJson, restoreTradeRows, type MarkedLedgerRow, type UpdatedTradeRow } from "./investmentTxns.js";
import { enqueueJob } from "./jobs.js";
import { lockLedger } from "./ledgerLock.js";
import { rebuildLotsForAccounts } from "./lots.js";
import { loadRules } from "./rules.js";
import { dropSplitsAfterAmountChange } from "./transactions.js";
import { pairTransfersInDb, releaseTransferPairs, releaseTransferPartners } from "./transfers.js";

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

const chunks = <T>(items: readonly T[], size = 500): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** What an import kept of the state it changed (`rememberBefore`). */
function beforeOf(rawPayload: unknown): { day?: ImportDayRecord; marked?: MarkedLedgerRow[]; updated?: UpdatedBankRow[]; trades?: UpdatedTradeRow[] } {
  if (typeof rawPayload !== "object" || rawPayload === null) return {};
  return ((rawPayload as Record<string, unknown>)["before"] ?? {}) as ReturnType<typeof beforeOf>;
}

/** Put back the bank rows an import changed, except one changed since: by a later import or the feed. */
async function restoreBankRows(tx: DbOrTx, rows: readonly UpdatedBankRow[]): Promise<{ restored: number; dates: IsoDate[] }> {
  const dates: IsoDate[] = [];
  let restored = 0;
  const rules = rows.length > 0 ? await loadRules(tx) : [];
  for (const { id, was, left } of rows) {
    const [row] = await tx.select().from(transaction).where(eq(transaction.id, id)).for("update");
    if (!row || row.source !== "csv" || JSON.stringify(bankFields(row)) !== JSON.stringify(bankFields({ ...left, amountCents: BigInt(left.amountCents) }))) continue;
    await tx.update(transaction).set({ ...was, amountCents: BigInt(was.amountCents), updatedAt: new Date() }).where(eq(transaction.id, id));
    // As when the bank changes an amount: split lines and a pair no longer fit it.
    if (was.amountCents !== left.amountCents) {
      await dropSplitsAfterAmountChange(tx, id);
      if (row.transferPairId !== null) dates.push(...(await releaseTransferPairs(tx, [id], rules)).map((r) => r.date));
      dates.push(was.date);
    }
    restored++;
  }
  return { restored, dates };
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
 * OFX design §2.8), in one transaction:
 *
 * - The ledger rows it created (still a file's rows: one the feed has taken over since is the
 *   feed's) are deleted, their transfer partners released, and the ids it recorded for rows the
 *   ledger already had are forgotten, so the same file can be imported again.
 * - The investment rows it created are deleted with the ledger rows written for them, bank rows
 *   it marked as transfers get their category back, share transfers of other accounts lose their
 *   pairing with them, and the lots are rebuilt once.
 * - The rows it changed under an id the account had are put back as they were, except one that
 *   was changed since (Phase 6 review, OFX-1). Split lines and lot picks a changed amount or
 *   security dropped are not brought back.
 * - The positions and the balance of the day it wrote are put back as they were.
 *
 * The import log keeps the file and says when it was undone. 404 for an unknown import, 400
 * `not_undoable` for a log that is not a file's, 409 `already_undone`, 409 `edited_rows` when
 * investment rows were worked on by hand (unless `force`), 409 `superseded` when the day's
 * positions changed since. Audited as `import_log`; a row worked on by hand is audited itself.
 */
export async function undoImport(db: Db, importLogId: string, audit: AuditContext, options: { force?: boolean } = {}): Promise<UndoImportOutcome> {
  return db.transaction(async (tx) => {
    await lockLedger(tx);
    const [log] = await tx.select().from(importLog).where(eq(importLog.id, importLogId)).for("update");
    if (!log) throw new PlanError(404, "not_found", "Import not found");
    if (!(FILE_IMPORT_KINDS as readonly string[]).includes(log.kind)) throw new PlanError(400, "not_undoable", "Only the import of a file can be undone here");
    if (typeof log.stats?.["undoneAt"] === "number") throw new PlanError(409, "already_undone", "This import was undone already");
    const before = beforeOf(log.rawPayload);
    if (log.kind === "csv.positions" && !before.day) throw new PlanError(409, "not_undoable", "This import was made before imports kept what they replaced; correct the positions on the Investments page");
    const edited = await editedRowIds(tx, importLogId);
    if (edited.length > 0 && !options.force) {
      throw new PlanError(409, "edited_rows", `${edited.length} ${edited.length === 1 ? "row of this import was" : "rows of this import were"} edited by hand; undoing it removes ${edited.length === 1 ? "it" : "them"} too`);
    }

    const trades = await tx.select().from(investmentTxn).where(eq(investmentTxn.importLogId, importLogId));
    // Rows written for the investment rows: a cash movement's own ledger row, the income feed's row (`ownedLedgerTwin`).
    const twins = await tx
      .select({ id: transaction.id })
      .from(transaction)
      .innerJoin(investmentTxn, eq(investmentTxn.ledgerTransactionId, transaction.id))
      .where(and(eq(investmentTxn.importLogId, importLogId), or(eq(transaction.source, "investment"), eq(transaction.externalId, sql`'inv:' || ${investmentTxn.id}::text`))));
    const created = await tx
      .select({ id: transaction.id, accountId: transaction.accountId })
      .from(transaction)
      .where(and(eq(transaction.importLogId, importLogId), eq(transaction.source, "csv")));
    const ledgerIds = [...new Set([...created, ...twins].map((r) => r.id))];

    let accountId = namedImportAccount(log.rawPayload);
    // The log keeps the account it went into, so the Import page's history still names it once its rows are gone (second round).
    if (!accountId) {
      accountId =
        created[0]?.accountId ??
        trades[0]?.accountId ??
        (await tx.select({ accountId: transactionAlias.accountId }).from(transactionAlias).where(eq(transactionAlias.importLogId, importLogId)).limit(1))[0]?.accountId ??
        null;
      if (accountId) await tx.update(importLog).set({ rawPayload: sql`coalesce(${importLog.rawPayload}, '{}'::jsonb) || jsonb_build_object('accountId', ${accountId}::text)` }).where(eq(importLog.id, importLogId));
    }

    // The investment rows.
    const touched = new Set(trades.map((r) => r.accountId));
    const groups = [...new Set(trades.flatMap((r) => (r.transferGroupId ? [r.transferGroupId] : [])))];
    const byHand = new Set(edited);
    for (const r of trades) if (byHand.has(r.id)) await writeAudit(tx, { ...audit, entity: "investment_txn", entityId: r.id, action: "delete", before: investmentTxnAuditJson(r), after: null });
    for (const ids of chunks(trades.map((r) => r.id))) await tx.delete(investmentTxn).where(inArray(investmentTxn.id, ids));
    for (const ids of chunks(groups)) {
      const legs = await tx.update(investmentTxn).set({ transferGroupId: null, counterpartyAccountId: null, updatedAt: new Date() }).where(inArray(investmentTxn.transferGroupId, ids)).returning({ accountId: investmentTxn.accountId });
      for (const l of legs) touched.add(l.accountId);
    }

    // The ledger rows.
    const released = await releaseTransferPartners(tx, ledgerIds, await loadRules(tx));
    for (const ids of chunks(ledgerIds)) await tx.delete(transaction).where(inArray(transaction.id, ids));
    const forgotten = await tx
      .delete(transactionAlias)
      .where(and(eq(transactionAlias.importLogId, importLogId), isNotNull(transactionAlias.transactionId)))
      .returning({ id: transactionAlias.id });
    // A bank row marked as a transfer because of a removed row; one paired or decided by hand since stays, and so does one another row is linked to.
    for (const row of before.marked ?? []) {
      const linked = tx.select({ one: sql`1` }).from(investmentTxn).where(eq(investmentTxn.ledgerTransactionId, transaction.id));
      const open = and(eq(transaction.id, row.id), eq(transaction.isTransfer, true), eq(transaction.transferLocked, false), isNull(transaction.transferPairId), sql`not exists ${linked}`);
      await tx.update(transaction).set({ isTransfer: false, categoryId: sql`(select id from category where id = ${row.categoryId}::uuid)`, updatedAt: new Date() }).where(open);
    }

    // The rows it changed.
    const changed = await restoreTradeRows(tx, before.trades ?? []);
    for (const id of changed.accountIds) touched.add(id);
    const bank = await restoreBankRows(tx, before.updated ?? []);

    if (touched.size > 0) {
      await rebuildLotsForAccounts(tx, [...touched]);
      // A removed reinvestment leaves its dividend paid in cash: the next feed pass sees it (as `deleteInvestmentTxn`).
      const feeds = await tx.select({ id: account.id }).from(account).where(and(inArray(account.id, [...touched]), ne(account.investmentIncomeFeed, "off")));
      if (feeds.length > 0) await enqueueJob(tx, "investments.income_feed", { reason: "manual", dedupeKey: "investments.income_feed" }, { dedupe: true });
    }

    // The day's positions and balance.
    const day = before.day && accountId ? await restoreImportDay(tx, accountId, before.day) : { positionsRestored: false, balanceRestored: false };
    if (day.positionsRestored && accountId) touched.add(accountId);
    for (const id of touched) await requestValuation(tx, { reason: "import_undone", accountId: id });

    const removed = created.length + trades.length;
    const rowsRestored = changed.restored + bank.restored;
    await tx
      .update(importLog)
      .set({ stats: sql`coalesce(${importLog.stats}, '{}'::jsonb) || ${JSON.stringify({ undoneAt: Date.now(), rowsRemoved: removed, rowsRestored })}::jsonb` })
      .where(eq(importLog.id, importLogId));
    await writeAudit(tx, {
      ...audit,
      entity: "import_log",
      entityId: importLogId,
      action: "delete",
      before: { kind: log.kind, rows: created.length, ids: forgotten.length, trades: trades.length, restored: rowsRestored, edited: edited.length, positionsDate: day.positionsRestored ? before.day!.date : null },
      after: null,
    });
    if (released.length + bank.dates.length > 0) {
      const dates = [...released.map((r) => r.date), ...bank.dates].sort();
      await pairTransfersInDb(tx, { since: dates[0]!, until: dates[dates.length - 1]! });
    }
    return { removed, rowsRestored, forgotten: forgotten.length, ...day };
  });
}
