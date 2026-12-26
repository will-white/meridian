import { and, eq, isNull, sql } from "drizzle-orm";
import type { IsoDate } from "@meridian/shared";
import type { DbOrTx } from "../index.js";
import { investmentTxn, security, transaction } from "../schema/index.js";
import { loadInvestmentAccount } from "./holdings.js";
import { followOwnedTwin, ownedLedgerTwin, pairInvestmentTransfers, settleLedgerSide } from "./investmentTxns.js";
import { writeLotPicks } from "./lots.js";
import { loadRules } from "./rules.js";
import { dropSplitsAfterAmountChange } from "./transactions.js";
import { releaseTransferPairs } from "./transfers.js";

/**
 * Undo of what an import changed before imports had a journal (`import_change`): their logs keep
 * lists of the changed rows in `raw_payload.before`. Split lines, lot picks, and the payees and
 * securities such an import made are not in them, so those stay as they are. Read only by
 * `undoImport`; nothing writes these lists any more.
 */

type TxnRow = typeof investmentTxn.$inferSelect;
type TxnInsert = typeof investmentTxn.$inferInsert;

/** A bank row an import marked as a transfer when it linked a cash movement to it. */
export interface MarkedLedgerRow {
  id: string;
  categoryId: string | null;
}

/** Give a bank row marked as a transfer its category back; one paired or decided by hand since stays, and so does one another row is linked to. */
export async function restoreMarkedRows(tx: DbOrTx, rows: readonly MarkedLedgerRow[]): Promise<void> {
  for (const row of rows) {
    const linked = tx.select({ one: sql`1` }).from(investmentTxn).where(eq(investmentTxn.ledgerTransactionId, transaction.id));
    const open = and(eq(transaction.id, row.id), eq(transaction.isTransfer, true), eq(transaction.transferLocked, false), isNull(transaction.transferPairId), sql`not exists ${linked}`);
    await tx.update(transaction).set({ isTransfer: false, categoryId: sql`(select id from category where id = ${row.categoryId}::uuid)`, updatedAt: new Date() }).where(open);
  }
}

/** The bank's own fields of a ledger row, as an import log keeps them. */
export interface BankFields {
  date: IsoDate;
  amountCents: string;
  rawDescription: string;
  memo: string | null;
}
export interface UpdatedBankRow {
  id: string;
  was: BankFields;
  left: BankFields;
}

const bankFields = (r: Pick<typeof transaction.$inferSelect, "date" | "amountCents" | "rawDescription" | "memo">): BankFields => ({ date: r.date, amountCents: r.amountCents.toString(), rawDescription: r.rawDescription, memo: r.memo });

/** Put back the bank rows an import changed, except one changed since: by a later import or the feed. */
export async function restoreBankRows(tx: DbOrTx, rows: readonly UpdatedBankRow[]): Promise<{ restored: number; dates: IsoDate[] }> {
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

/** The columns a file's import may change, as an import log keeps them (bigints as text). */
const TRADE_FIELDS = ["date", "sequence", "type", "securityId", "quantity", "price", "amountCents", "feeCents", "splitNum", "splitDen", "transferDirection", "rawDescription", "costBasisCents", "acquiredDate"] as const;
type TradeFields = Record<(typeof TRADE_FIELDS)[number], string | number | null>;
export interface UpdatedTradeRow {
  id: string;
  was: TradeFields;
  left: TradeFields;
}

const tradeFields = (r: TxnRow): TradeFields => Object.fromEntries(TRADE_FIELDS.map((k) => [k, typeof r[k] === "bigint" ? r[k].toString() : r[k]])) as TradeFields;

/**
 * Put back the investment rows an import changed, except one changed since (by hand or by a
 * later import). Its ledger row follows as after an edit. Lots picked by hand that the import
 * dropped are not brought back. The caller holds the ledger lock and rebuilds the lots.
 */
export async function restoreTradeRows(tx: DbOrTx, rows: readonly UpdatedTradeRow[]): Promise<{ restored: number; accountIds: string[] }> {
  const accounts = new Set<string>();
  let restored = 0;
  const transferDates: IsoDate[] = [];
  for (const { id, was, left } of rows) {
    const [row] = await tx.select().from(investmentTxn).where(eq(investmentTxn.id, id)).for("update");
    if (!row || row.userEdited) continue;
    const now = tradeFields(row);
    if (TRADE_FIELDS.some((k) => now[k] !== left[k])) continue;
    if (was.securityId !== null && (await tx.select({ id: security.id }).from(security).where(eq(security.id, String(was.securityId)))).length === 0) continue;
    const cents = (v: string | number | null) => (v === null ? null : BigInt(v));
    const set = { ...was, amountCents: cents(was.amountCents)!, feeCents: cents(was.feeCents)!, costBasisCents: cents(was.costBasisCents) } as Partial<TxnInsert> & Pick<TxnRow, "type" | "securityId" | "date" | "amountCents">;
    if (row.transferGroupId && (["type", "securityId", "quantity", "transferDirection"] as const).some((k) => was[k] !== left[k])) {
      const legs = await tx.update(investmentTxn).set({ transferGroupId: null, counterpartyAccountId: null, updatedAt: new Date() }).where(eq(investmentTxn.transferGroupId, row.transferGroupId)).returning({ accountId: investmentTxn.accountId });
      for (const l of legs) accounts.add(l.accountId);
    }
    if (set.securityId !== row.securityId) await writeLotPicks(tx, id, []);
    const twin = row.ledgerTransactionId ? await ownedLedgerTwin(tx, row) : null;
    if (twin && (await followOwnedTwin(tx, twin, set, row))) set.ledgerTransactionId = null;
    const [back] = await tx.update(investmentTxn).set({ ...set, updatedAt: new Date() }).where(eq(investmentTxn.id, id)).returning();
    if (back!.ledgerTransactionId === null) await settleLedgerSide(tx, back!, await loadInvestmentAccount(tx, row.accountId), null);
    if (back!.type === "transfer" && back!.securityId !== null) transferDates.push(back!.date);
    accounts.add(row.accountId);
    restored++;
  }
  if (transferDates.length > 0) {
    transferDates.sort();
    for (const a of (await pairInvestmentTransfers(tx, { since: transferDates[0]!, until: transferDates[transferDates.length - 1]! })).touchedAccounts) accounts.add(a);
  }
  return { restored, accountIds: [...accounts] };
}
