import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { addDays, csvIdScheme, matchPendingToPosted, type IsoDate, type MappedRow, type PurchaseQuestionView } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { purchaseQuestion, transaction, transactionAlias } from "../schema/index.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { recordSuspects } from "./csvImport.js";
import { chunks } from "./importJournal.js";
import { asCandidate, DUPLICATE_MAX_DAYS, foldInto, historyEnds, isHistoryRow, purchaseDates, purchaseDays, type Item, type TxnRow } from "./ingest.js";
import { findParts, linesOf, takeApart, type Part } from "./joinedRows.js";
import { lockLedger } from "./ledgerLock.js";
import { fileIdsOf } from "./otherDay.js";
import { unlinkTransactionFromRecurring } from "./recurring.js";
import { loadRules } from "./rules.js";
import { pairTransfersInDb } from "./transfers.js";

/**
 * The end of another app's history (docs/improvements.md, "The end of a history"). Over the days
 * a history covers, the amount alone says that the bank's row is one of its rows. After its last
 * day it does not: "Book, 15.00" of the 10th and the bank's "PAGES AND CO, 15.00" of the 11th are
 * one purchase that posted a day later, or two. Nothing in the data decides that, so the
 * household does: a file's row is listed in the preview as probably there; a feed's row, which
 * has no preview, is added, and the two rows are asked about until they are answered.
 */

const asItem = (r: TxnRow): Item => ({ ...asCandidate(r), externalId: r.id });
const rowItem = (r: MappedRow): Item => ({ externalId: r.externalId, amountCents: r.amountCents, date: r.date, description: r.description, postedDate: null });
const never = Number.POSITIVE_INFINITY;

// ---- A bank's file ----

export interface ProbablyThere {
  /** By the id of the file's row: the history's row; of a joined one, the part, as a row of its amount. */
  rows: Map<string, TxnRow>;
  /** Of those, the parts of joined rows. */
  parts: Map<string, Part>;
}

/** Which of a bank file's `open` rows a history probably has under another text (read only). `taken` rows are other purchases of the file. */
export async function probablyInHistory(tx: DbOrTx, accountId: string, open: readonly MappedRow[], taken: ReadonlySet<string>): Promise<ProbablyThere> {
  const out: ProbablyThere = { rows: new Map(), parts: new Map() };
  if (open.length === 0) return out;
  const days = open.map((r) => r.date).sort();
  const found = await tx
    .select()
    .from(transaction)
    .where(
      and(
        eq(transaction.accountId, accountId),
        eq(transaction.source, "csv"),
        sql`${transaction.externalId} like 'hist:%'`,
        sql`${transaction.date} between ${addDays(days[0]!, -DUPLICATE_MAX_DAYS)}::date and ${addDays(days[days.length - 1]!, DUPLICATE_MAX_DAYS)}::date`,
      ),
    )
    .orderBy(transaction.date, transaction.id);
  if (found.length === 0) return out;
  // A row that a file of this kind named is that file's purchase.
  const kinds = new Set(open.map((r) => csvIdScheme(r.externalId)));
  const ids = await fileIdsOf(tx, found);
  const free = found.filter((r) => !taken.has(r.id) && ids.get(r.id)!.every((id) => csvIdScheme(id) === "hist" || !kinds.has(csvIdScheme(id))));
  const byId = new Map(free.map((r) => [r.id, r]));
  for (const [externalId, id] of matchPendingToPosted(free.map(asCandidate), open.map(rowItem), { changedAmounts: false, anyText: true, maxDays: DUPLICATE_MAX_DAYS, dayDistance: purchaseDays, near: purchaseDates })) {
    out.rows.set(externalId, byId.get(id)!);
  }
  const used = new Set([...taken, ...[...out.rows.values()].map((r) => r.id)]);
  const left = open.filter((r) => !out.rows.has(r.externalId)).map(rowItem);
  out.parts = await findParts(tx, accountId, left, used, (rowId, item) => (byId.has(rowId) ? purchaseDays(asCandidate(byId.get(rowId)!), item) : never));
  for (const [externalId, { row, lines, index }] of out.parts) out.rows.set(externalId, { ...row, amountCents: lines[index]!.amountCents });
  return out;
}

/**
 * The household left a file's suspects out: their ids point at the rows they are. So do the ids of
 * its duplicates in the history, which were found together with them: without the suspects the rest
 * could be paired otherwise than the preview said. A row of a
 * history also gets the bank's words, as when the feed names it, so the feed's own row of that
 * purchase finds it and nothing is asked again. Inside `journaled`, so the file's undo takes both back.
 */
export async function leaveOut(tx: DbOrTx, accountId: string, suspects: ReadonlyMap<string, TxnRow>, parts: ReadonlyMap<string, Part>, file: readonly MappedRow[], importLogId: string | undefined): Promise<void> {
  const rows = new Map([...suspects, ...(await takeApart(tx, parts))]);
  await recordSuspects(tx, accountId, rows, importLogId);
  for (const item of file) {
    const row = rows.get(item.externalId);
    if (row && isHistoryRow(row)) await tx.update(transaction).set({ rawDescription: item.description }).where(eq(transaction.id, row.id));
  }
}

/** The household imported these rows beside the ones they look like: two purchases, so the feed's row of either asks nothing about the other. */
export async function keepBoth(tx: DbOrTx, pairs: ReadonlyArray<{ historyId: string; bankId: string }>): Promise<void> {
  for (const batch of chunks(pairs)) {
    await tx
      .insert(purchaseQuestion)
      .values(batch.map((p) => ({ ...p, twoAt: new Date() })))
      .onConflictDoUpdate({ target: [purchaseQuestion.historyId, purchaseQuestion.bankId], set: { twoAt: sql`excluded.two_at` } });
  }
}

/** `keepBoth` for the suspects of a bank's file that were imported all the same. */
export async function keepFileRows(tx: DbOrTx, accountId: string, suspects: ReadonlyMap<string, TxnRow>): Promise<void> {
  for (const batch of chunks([...suspects].filter(([, row]) => isHistoryRow(row)))) {
    const made = new Map((await tx.select({ id: transaction.id, externalId: transaction.externalId }).from(transaction).where(and(eq(transaction.accountId, accountId), inArray(transaction.externalId, batch.map(([id]) => id))))).map((r) => [r.externalId, r.id]));
    await keepBoth(tx, batch.flatMap(([externalId, row]) => (made.has(externalId) ? [{ historyId: row.id, bankId: made.get(externalId)! }] : [])));
  }
}

// ---- The bank feed ----

const namesHistory = sql`exists (select 1 from ${transactionAlias} a where a.transaction_id = ${transaction.id} and a.external_id like 'hist:%')`;

/**
 * Bring an account's open questions up to date: each row of the feed that no history row became,
 * around the last days of a history or in `changed`, with a history row of the same amount within
 * `DUPLICATE_MAX_DAYS` that no feed row took. One to one, the closest text and then the closest
 * day; a pair the household called two purchases is never one. A question whose reason is gone (the
 * bank's own row of that purchase came, the amount changed) goes. `linked`: the account just took
 * the feed's rows over, so they are asked about although the ledger had them before the history.
 *
 * Only a posted row is asked about. A pending one may still go, with whatever an answer made of the
 * history's row, or post under another id, which an answer about it would not reach.
 *
 * A posted row of the feed takes a history's row over, so a feed id that points at a row still of
 * the history is a pending copy's. While the feed lists it (`listed`, the ids of this sync) the row is
 * that purchase's; once it is gone and its posted form did not take the row, the row can be asked about.
 */
export async function askAboutPurchases(tx: DbOrTx, accountId: string, options: { changed?: readonly string[]; linked?: boolean; listed?: ReadonlySet<string> } = {}): Promise<void> {
  const ends = [...new Set((await historyEnds(tx, accountId)).values())];
  if (ends.length === 0) return;
  const pairs = await tx
    .select({ historyId: purchaseQuestion.historyId, bankId: purchaseQuestion.bankId, twoAt: purchaseQuestion.twoAt })
    .from(purchaseQuestion)
    .innerJoin(transaction, eq(transaction.id, purchaseQuestion.historyId))
    .where(eq(transaction.accountId, accountId));
  const key = (historyId: string, bankId: string) => `${historyId}:${bankId}`;
  const two = new Set(pairs.filter((p) => p.twoAt !== null).map((p) => key(p.historyId, p.bankId)));
  const open = new Set(pairs.filter((p) => p.twoAt === null).map((p) => key(p.historyId, p.bankId)));
  const changed = new Set(options.changed ?? []);

  const bank = new Map<string, TxnRow>();
  const fed = and(eq(transaction.accountId, accountId), eq(transaction.source, "simplefin"), eq(transaction.pending, false), sql`not ${namesHistory}`);
  const around = or(...ends.map((end) => sql`${transaction.date} between ${addDays(end, -DUPLICATE_MAX_DAYS)}::date and ${addDays(end, DUPLICATE_MAX_DAYS)}::date`));
  for (const r of await tx.select().from(transaction).where(and(fed, around))) bank.set(r.id, r);
  for (const ids of chunks([...changed, ...pairs.map((p) => p.bankId)])) for (const r of await tx.select().from(transaction).where(and(fed, inArray(transaction.id, ids)))) bank.set(r.id, r);

  const wanted = new Set<string>();
  if (bank.size > 0) {
    const items = [...bank.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    const days = items.flatMap((r) => purchaseDates.row(asCandidate(r))).sort();
    const history = await tx
      .select()
      .from(transaction)
      .where(
        and(
          eq(transaction.accountId, accountId),
          eq(transaction.source, "csv"),
          sql`${transaction.externalId} like 'hist:%'`,
          sql`${transaction.date} between ${addDays(days[0]!, -DUPLICATE_MAX_DAYS)}::date and ${addDays(days[days.length - 1]!, DUPLICATE_MAX_DAYS)}::date`,
        ),
      )
      .orderBy(transaction.date, transaction.id);
    const pendingCopy = new Set<string>();
    for (const ids of chunks(history.map((r) => r.id))) {
      const named = await tx.select({ id: transactionAlias.transactionId, externalId: transactionAlias.externalId }).from(transactionAlias).where(and(inArray(transactionAlias.transactionId, ids), eq(transactionAlias.source, "simplefin")));
      for (const a of named) if (options.listed === undefined || options.listed.has(a.externalId)) pendingCopy.add(a.id!);
    }
    const byId = new Map(history.map((r) => [r.id, r]));
    const distance = (historyId: string, item: Item): number => {
      const row = byId.get(historyId);
      const other = bank.get(item.externalId)!;
      if (!row || two.has(key(historyId, other.id))) return never;
      if (pendingCopy.has(historyId) && !(options.listed === undefined && open.has(key(historyId, other.id)))) return never;
      // A row the ledger had before the history was compared with it when the history was imported.
      if (!options.linked && !changed.has(other.id) && other.createdAt < row.createdAt && !open.has(key(historyId, other.id))) return never;
      return purchaseDays(asCandidate(row), item);
    };
    const whole = matchPendingToPosted(history.map(asCandidate), items.map(asItem), { changedAmounts: false, anyText: true, maxDays: DUPLICATE_MAX_DAYS, dayDistance: (row, item) => distance(row.id, item) });
    for (const [bankId, historyId] of whole) wanted.add(key(historyId, bankId));
    const parts = await findParts(tx, accountId, items.filter((r) => !whole.has(r.id)).map(asItem), new Set(whole.values()), distance);
    for (const [bankId, { row }] of parts) wanted.add(key(row.id, bankId));
  }
  for (const p of pairs) {
    if (p.twoAt === null && !wanted.has(key(p.historyId, p.bankId))) await tx.delete(purchaseQuestion).where(and(eq(purchaseQuestion.historyId, p.historyId), eq(purchaseQuestion.bankId, p.bankId)));
  }
  const fresh = [...wanted].filter((k) => !open.has(k)).map((k) => ({ historyId: k.split(":")[0]!, bankId: k.split(":")[1]! }));
  if (fresh.length > 0) await tx.insert(purchaseQuestion).values(fresh).onConflictDoNothing();
}

/** What waits for an answer, the latest purchase first. */
export async function listPurchaseQuestions(db: DbOrTx, limit = 200): Promise<PurchaseQuestionView[]> {
  const rows = await db.execute<{ account_id: string; account_name: string; history: PurchaseQuestionView["history"]; bank: PurchaseQuestionView["bank"]; part: boolean; with_other_half: boolean }>(sql`
    select a.id::text as account_id, a.name as account_name, h.amount_cents <> b.amount_cents as part,
      json_build_object('id', h.id, 'date', h.date, 'amountCents', h.amount_cents::text, 'description', coalesce(nullif(h.raw_description, ''), hp.name, ''), 'payeeName', hp.name, 'categoryName', c.name) as history,
      json_build_object('id', b.id, 'date', b.date, 'amountCents', b.amount_cents::text, 'description', b.raw_description, 'payeeName', bp.name, 'categoryName', bc.name) as bank,
      exists (${otherHalf(sql`h`, sql`b`)}) as with_other_half
    from purchase_question q
    join "transaction" h on h.id = q.history_id join "transaction" b on b.id = q.bank_id join account a on a.id = b.account_id
    left join payee hp on hp.id = h.payee_id left join payee bp on bp.id = b.payee_id left join category c on c.id = h.category_id left join category bc on bc.id = b.category_id
    where q.two_at is null and not b.pending order by b.date desc, b.id limit ${limit}`);
  return rows.map((r) => ({ accountId: r.account_id, accountName: r.account_name, history: r.history, bank: r.bank, part: r.part, withOtherHalf: r.with_other_half }));
}

/** The open question about the other halves, when both rows are legs of transfers whose other legs are asked about too. */
const otherHalf = (h: ReturnType<typeof sql>, b: ReturnType<typeof sql>) => sql`
  select q2.history_id::text as history_id, q2.bank_id::text as bank_id from purchase_question q2
  join "transaction" h2 on h2.id = q2.history_id join "transaction" b2 on b2.id = q2.bank_id
  where q2.two_at is null and h2.transfer_pair_id = ${h}.transfer_pair_id and h2.id <> ${h}.id and b2.transfer_pair_id = ${b}.transfer_pair_id and b2.id <> ${b}.id`;

export async function countPurchaseQuestions(db: DbOrTx): Promise<number> {
  return db.$count(purchaseQuestion, and(isNull(purchaseQuestion.twoAt), sql`not exists (select 1 from ${transaction} b where b.id = ${purchaseQuestion.bankId} and b.pending)`));
}

export interface PurchaseAnswer {
  historyId: string;
  bankId: string;
  same: boolean;
}

/**
 * The household's answer. Two purchases: both rows stay, and the two are never asked about again.
 * The same purchase: the history's row is folded into the bank's (`foldInto`), which keeps the
 * bank's id, day and text and gets the history's payee, category, split lines, notes, tags and
 * transfer; of a joined row only the part of that amount, after it is taken apart. A transfer whose
 * other half is asked about as well is answered as a whole. 404 for rows that are not asked about
 * (another person answered, or the reason is gone).
 */
export async function answerPurchaseQuestion(db: Db, answer: PurchaseAnswer, audit: AuditContext, clock: { today: IsoDate; now: Date }): Promise<void> {
  await db.transaction(async (tx) => {
    await lockLedger(tx);
    const [half] = await tx.execute<{ history_id: string; bank_id: string }>(sql`
      select o.* from "transaction" h, "transaction" b, lateral (${otherHalf(sql`h`, sql`b`)}) o
      where h.id = ${answer.historyId}::uuid and b.id = ${answer.bankId}::uuid limit 1`);
    const released: IsoDate[] = [];
    const accountIds = new Set([await answerOne(tx, answer, audit, clock, released)]);
    if (half) accountIds.add(await answerOne(tx, { historyId: half.history_id, bankId: half.bank_id, same: answer.same }, audit, clock, released));
    // A leg whose other half was folded away may pair again.
    released.sort();
    if (released.length > 0) await pairTransfersInDb(tx, { since: released[0]!, until: released[released.length - 1]! });
    for (const id of accountIds) await askAboutPurchases(tx, id);
  });
}

async function answerOne(tx: DbOrTx, { historyId, bankId, same }: PurchaseAnswer, audit: AuditContext, clock: { today: IsoDate; now: Date }, released: IsoDate[]): Promise<string> {
  const gone = () => new PlanError(404, "not_asked", "This question is no longer open: it was answered already, or the rows changed");
  const which = and(eq(purchaseQuestion.historyId, historyId), eq(purchaseQuestion.bankId, bankId));
  const [question] = await tx.select().from(purchaseQuestion).where(and(which, isNull(purchaseQuestion.twoAt)));
  if (!question) throw gone();
  const rows = new Map((await tx.select().from(transaction).where(inArray(transaction.id, [historyId, bankId]))).map((r) => [r.id, r]));
  let from = rows.get(historyId)!;
  let into = rows.get(bankId)!;
  if (into.pending) throw gone();
  const auditRow = (r: TxnRow) => ({ date: r.date, amountCents: r.amountCents, rawDescription: r.rawDescription, categoryId: r.categoryId, notes: r.notes });
  if (!same) {
    await tx.update(purchaseQuestion).set({ twoAt: clock.now }).where(which);
    await writeAudit(tx, { ...audit, entity: "transaction", entityId: into.id, action: "update", before: null, after: { otherPurchaseThan: from.id } });
    return into.accountId;
  }
  if (from.amountCents !== into.amountCents) {
    // One part of a joined row: the parts become rows, and the other questions about it are about theirs.
    const lines = (await linesOf(tx, [from.id])).get(from.id) ?? [];
    const index = lines.findIndex((l) => l.amountCents === into.amountCents);
    if (index < 0) throw gone();
    const waiting = await tx
      .select({ bankId: purchaseQuestion.bankId, twoAt: purchaseQuestion.twoAt, amountCents: transaction.amountCents })
      .from(purchaseQuestion)
      .innerJoin(transaction, eq(transaction.id, purchaseQuestion.bankId))
      .where(eq(purchaseQuestion.historyId, from.id));
    const all = await takeApart(tx, new Map(lines.map((_, i) => [String(i), { row: from, lines, index: i }])));
    const made = lines.map((_, i) => all.get(String(i))!);
    await tx.delete(purchaseQuestion).where(eq(purchaseQuestion.historyId, from.id));
    from = made[index]!;
    const others = waiting.filter((w) => w.bankId !== into.id).flatMap((w) => made.filter((r) => r.id !== from.id && r.amountCents === w.amountCents).map((r) => ({ historyId: r.id, bankId: w.bankId, twoAt: w.twoAt })));
    if (others.length > 0) await tx.insert(purchaseQuestion).values(others).onConflictDoNothing();
  }
  const before = { history: auditRow(from), bank: auditRow(into) };
  // Both in one recurring item: it counts the purchase once from here on.
  if (from.recurringId !== null && into.recurringId !== null) {
    await unlinkTransactionFromRecurring(tx, from.id, clock);
    from = { ...from, recurringId: null };
  }
  // The history's transfer keeps its other half, unless the household said otherwise on the bank's row.
  if (from.transferPairId !== null && into.transferPairId === null && !into.categoryLocked && !(into.transferLocked && !into.isTransfer)) {
    const pair = { transferPairId: from.transferPairId, isTransfer: true, transferLocked: from.transferLocked || into.transferLocked, notTransfer: false, categoryId: null };
    await tx.update(transaction).set({ transferPairId: null }).where(eq(transaction.id, from.id));
    await tx.update(transaction).set(pair).where(eq(transaction.id, into.id));
    from = { ...from, transferPairId: null };
    into = { ...into, ...pair };
  }
  into = await foldInto(tx, from, into, into.amountCents, { rules: await loadRules(tx), noteReleased: (list) => void released.push(...list.map((r) => r.date)) });
  // As when the feed takes a history's row over: the payee is the history's, unless one was picked by hand.
  if (!into.payeeLocked && from.payeeId !== null) {
    into = { ...into, payeeId: from.payeeId };
    await tx.update(transaction).set({ payeeId: from.payeeId }).where(eq(transaction.id, into.id));
  }
  await writeAudit(tx, { ...audit, entity: "transaction", entityId: into.id, action: "update", before, after: { ...auditRow(into), samePurchaseAs: from.id } });
  return into.accountId;
}

