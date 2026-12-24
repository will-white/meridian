import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { goalOwnedMonthRanges, monthStart, type Bucket, type GoalAccountLink, type IsoDate } from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { account, category, payee, savingsGoal, split, transaction, transactionAlias } from "../schema/index.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { resolvePayee } from "./payees.js";
import { hasUncategorizedLine, ledgerFilterSql, lineCategory, onBudgetOrFeedCategory, uncategorizedLine } from "./planScope.js";
import { readHouseholdToday } from "./settings.js";
import { containsPattern, decodeCursor, encodeCursor } from "./queryText.js";
import { setTransactionTags, tagsForTransactions } from "./tags.js";
import { lockLedger } from "./ledgerLock.js";
import { loadRules } from "./rules.js";
import { pairTransfersInDb, releaseTransferPartners, unpairTransfer } from "./transfers.js";
import { dropTransferSplits } from "./transferSplits.js";

export interface ListTransactionsQuery {
  q?: string;
  accountId?: string;
  /** Phase 6: rows of any of these accounts, and rows with any of these tags (`ledgerFilterSql`, as the reports filter). */
  accountIds?: readonly string[];
  tagIds?: readonly string[];
  /** Phase 6: rows of this payee; null: rows without a payee. */
  payeeId?: string | null;
  /** Phase 6: non-transfer rows with a line in a category of one of these buckets (the list behind a payee's figure). */
  buckets?: readonly Bucket[];
  /** Phase 6: the transfer legs any goal counts (the list behind the reports' "Transfers to goals"). */
  goalTransfers?: boolean;
  /** Rows that count in this category: categorized to it, or split with a line in it. */
  categoryId?: string;
  /** Non-transfer rows with a line that has no category: the row itself, or a split line (`uncategorizedLine`). */
  uncategorized?: boolean;
  transfers?: "include" | "exclude" | "only";
  from?: IsoDate;
  to?: IsoDate;
  /**
   * Phase 2: a goal's rows: its category's non-transfer rows plus the transfer legs in its
   * linked account for the months the goal owns that account (`goalOwnedMonthRanges`).
   */
  goalId?: string;
  /** Phase 2: charges linked to one recurring item. */
  recurringId?: string;
  /**
   * Only what the spending plan reads, so the drill-down behind a plan cell adds up to the
   * cell's actual. With `categoryId`, the row's line in that category must be one the plan
   * counts (on budget, or the category is the feed: `onBudgetOrFeedCategory`), so a split row
   * of an off-budget account is listed only under its feed line. With `goalId`, the goal's
   * categorized rows follow the same rule and the transfer legs in its linked account are kept
   * whatever that account's budget flag, as the goal's cell counts them. With neither, a row
   * the plan counts anywhere (on budget, or a feed line).
   */
  planScope?: boolean;
  limit: number;
  cursor?: string;
}

/** One line of a split transaction. */
export interface TransactionSplitRow {
  id: string;
  categoryId: string | null;
  categoryName: string | null;
  amountCents: bigint;
  memo: string | null;
}

export interface TransactionListRow {
  id: string;
  accountId: string;
  accountName: string;
  date: IsoDate;
  amountCents: bigint;
  payeeId: string | null;
  payeeName: string | null;
  rawDescription: string;
  memo: string | null;
  categoryId: string | null;
  categoryName: string | null;
  categoryLocked: boolean;
  pending: boolean;
  isTransfer: boolean;
  transferPairId: string | null;
  notes: string | null;
  source: (typeof transaction.$inferSelect)["source"];
  recurringId: string | null;
  tags: string[];
  /** The split lines that replace this row in the plan (empty when the row is not split). */
  splits: TransactionSplitRow[];
  /**
   * The other leg of a paired transfer: its account and date, so the register can show which
   * row this one is paired with (audit a8-ledger-ui-12). Null for a row that is not paired,
   * including a transfer marked without its other leg.
   */
  transferPartner: TransferPartnerRow | null;
}

export interface TransferPartnerRow {
  id: string;
  accountId: string;
  accountName: string;
  date: IsoDate;
}

/** The other leg of each paired row among `rows`, by the row's id. */
async function transferPartnersFor(db: DbOrTx, rows: ReadonlyArray<{ id: string; transferPairId: string | null }>): Promise<Map<string, TransferPartnerRow>> {
  const out = new Map<string, TransferPartnerRow>();
  const pairIds = [...new Set(rows.flatMap((r) => (r.transferPairId ? [r.transferPairId] : [])))];
  if (pairIds.length === 0) return out;
  const legs = await db
    .select({ id: transaction.id, transferPairId: transaction.transferPairId, accountId: transaction.accountId, accountName: account.name, date: transaction.date })
    .from(transaction)
    .innerJoin(account, eq(account.id, transaction.accountId))
    .where(inArray(transaction.transferPairId, pairIds));
  for (const r of rows) {
    if (!r.transferPairId) continue;
    const other = legs.find((l) => l.transferPairId === r.transferPairId && l.id !== r.id);
    if (other) out.set(r.id, { id: other.id, accountId: other.accountId, accountName: other.accountName, date: other.date });
  }
  return out;
}

/** The (date, id) a page ended on; a cursor this server did not issue is a 400, never a query. */
function transactionCursor(cursor: string): { date: string; id: string } {
  const fields = decodeCursor(cursor, ["date", "uuid"]);
  if (!fields) throw new PlanError(400, "invalid_cursor", "That page marker is not valid; reload the list");
  return { date: fields[0]!, id: fields[1]! };
}

/** The split lines of the given transactions, in a stable order (amount, then id). */
async function splitsForTransactions(db: DbOrTx, ids: readonly string[]): Promise<Map<string, TransactionSplitRow[]>> {
  const out = new Map<string, TransactionSplitRow[]>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ id: split.id, transactionId: split.transactionId, categoryId: split.categoryId, categoryName: category.name, amountCents: split.amountCents, memo: split.memo })
    .from(split)
    .leftJoin(category, eq(category.id, split.categoryId))
    .where(inArray(split.transactionId, [...ids]))
    .orderBy(asc(split.transactionId), asc(split.amountCents), asc(split.id));
  for (const { transactionId, ...line } of rows) {
    const list = out.get(transactionId) ?? [];
    list.push(line);
    out.set(transactionId, list);
  }
  return out;
}

const hasSplits = sql`exists (select 1 from ${split} where ${split.transactionId} = ${transaction.id})`;

/** The row counts in the category: categorized to it and not split, or split with a line in it. */
function inCategory(categoryId: string): SQL {
  return sql`((${transaction.categoryId} = ${categoryId} and not ${hasSplits}) or exists (select 1 from ${split} where ${split.transactionId} = ${transaction.id} and ${split.categoryId} = ${categoryId}))`;
}

/**
 * The row counts in the category as the plan counts it: its line there (the row, or a split
 * line) is on budget or the category is the feed. Every line in the category shares that
 * category, so the plan's per-line rule (`loadActuals`) reduces to one test on the category.
 */
function inCategoryInPlanScope(categoryId: string): SQL {
  return sql`(${inCategory(categoryId)} and ${onBudgetOrFeedCategory(sql`${categoryId}::uuid`)})`;
}

/** The plan-scope rule for a whole row: on budget, or (via the row or any of its split lines) in the feed category. */
function inPlanScope(): SQL {
  return sql`(${onBudgetOrFeedCategory(sql`${transaction.categoryId}`)} or exists (select 1 from ${split} where ${split.transactionId} = ${transaction.id} and ${onBudgetOrFeedCategory(sql`${split.categoryId}`)}))`;
}

/** Every goal's link data in creation order (the tie order of `goalForAccountMonth`). */
async function goalLinks(db: DbOrTx) {
  return db
    .select({ id: savingsGoal.id, categoryId: savingsGoal.categoryId, linkedAccountId: savingsGoal.linkedAccountId, startMonth: savingsGoal.startMonth, status: savingsGoal.status })
    .from(savingsGoal)
    .orderBy(asc(savingsGoal.createdAt), asc(savingsGoal.id));
}

/**
 * A goal's rows; `false` when the goal does not exist. In plan scope the categorized rows are
 * the ones its cell counts (`inCategoryInPlanScope`); the transfer legs in its linked account
 * count whatever the account's budget flag (`loadGoalNets`), so plan scope never drops them.
 */
async function goalRowsFilter(db: DbOrTx, goalId: string, planScope: boolean): Promise<SQL> {
  const goals = await goalLinks(db);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) return sql`false`;
  const categorized = sql`(${transaction.isTransfer} = false and ${planScope ? inCategoryInPlanScope(goal.categoryId) : inCategory(goal.categoryId)})`;
  const transfers = goalTransferLegs(goals, goal);
  return transfers === null ? categorized : sql`(${categorized} or ${transfers})`;
}

/** The transfer legs in the goal's linked account for the months it owns that account; null when there are none. */
function goalTransferLegs(goals: readonly GoalAccountLink[], goal: GoalAccountLink): SQL | null {
  const ranges = goal.linkedAccountId === null ? [] : goalOwnedMonthRanges(goals, goal.id);
  if (ranges.length === 0) return null;
  const owned = ranges.map((r) => {
    // [from, to) in months → dates; an open end has no bound.
    const lower = r.from === null ? sql`true` : gte(transaction.date, monthStart(r.from));
    const upper = r.to === null ? sql`true` : lt(transaction.date, monthStart(r.to));
    return sql`(${lower} and ${upper})`;
  });
  return sql`(${transaction.isTransfer} = true and ${transaction.accountId} = ${goal.linkedAccountId} and (${sql.join(owned, sql` or `)}))`;
}

/** The transfer legs that count in some goal: what the reports' "Transfers to goals" adds up. */
async function allGoalTransferLegs(db: DbOrTx): Promise<SQL> {
  const goals = await goalLinks(db);
  const legs = goals.flatMap((g) => goalTransferLegs(goals, g) ?? []);
  return legs.length === 0 ? sql`false` : sql`(${sql.join(legs, sql` or `)})`;
}

/**
 * The row has a line in a category of one of the buckets, as the plan counts it with `planScope`:
 * a split row of an off-budget account only by its feed line.
 */
function inBuckets(buckets: readonly Bucket[], planScope: boolean): SQL {
  const list = sql.join(
    buckets.map((b) => sql`${b}`),
    sql`, `,
  );
  return sql`(${transaction.isTransfer} = false and exists (select 1 from (select 1) as one left join ${split} on ${split.transactionId} = ${transaction.id} where ${lineCategory} in (select c.id from ${category} c where c.bucket in (${list}))${planScope ? sql` and ${onBudgetOrFeedCategory(lineCategory)}` : sql``}))`;
}

/** Register query: newest first, keyset-paginated on (date, id). */
export async function listTransactions(db: DbOrTx, query: ListTransactionsQuery): Promise<{ items: TransactionListRow[]; nextCursor: string | null }> {
  const cursor = query.cursor !== undefined ? transactionCursor(query.cursor) : undefined;
  const q = query.q?.trim();
  const pattern = q ? containsPattern(q) : undefined;
  const planScope = query.planScope === true;
  const goalFilter = query.goalId ? await goalRowsFilter(db, query.goalId, planScope) : undefined;
  const goalTransfers = query.goalTransfers ? await allGoalTransferLegs(db) : undefined;

  const rows = await db
    .select({
      id: transaction.id,
      accountId: transaction.accountId,
      accountName: account.name,
      date: transaction.date,
      amountCents: transaction.amountCents,
      payeeId: transaction.payeeId,
      payeeName: payee.name,
      rawDescription: transaction.rawDescription,
      memo: transaction.memo,
      categoryId: transaction.categoryId,
      categoryName: category.name,
      categoryLocked: transaction.categoryLocked,
      pending: transaction.pending,
      isTransfer: transaction.isTransfer,
      transferPairId: transaction.transferPairId,
      notes: transaction.notes,
      source: transaction.source,
      recurringId: transaction.recurringId,
    })
    .from(transaction)
    .innerJoin(account, eq(account.id, transaction.accountId))
    .leftJoin(payee, eq(payee.id, transaction.payeeId))
    .leftJoin(category, eq(category.id, transaction.categoryId))
    .where(
      and(
        query.accountId ? eq(transaction.accountId, query.accountId) : undefined,
        query.categoryId ? (planScope ? inCategoryInPlanScope(query.categoryId) : inCategory(query.categoryId)) : undefined,
        // The plan counts an uncategorized line on budget only: a line without a category is never in the feed category.
        query.uncategorized ? and(hasUncategorizedLine(), planScope ? eq(account.onBudget, true) : undefined) : undefined,
        ledgerFilterSql(query),
        query.payeeId === null ? isNull(transaction.payeeId) : query.payeeId !== undefined ? eq(transaction.payeeId, query.payeeId) : undefined,
        query.buckets !== undefined && query.buckets.length > 0 ? inBuckets(query.buckets, planScope) : undefined,
        goalTransfers,
        query.transfers === "exclude" ? eq(transaction.isTransfer, false) : undefined,
        query.transfers === "only" ? eq(transaction.isTransfer, true) : undefined,
        query.from ? gte(transaction.date, query.from) : undefined,
        query.to ? lte(transaction.date, query.to) : undefined,
        goalFilter,
        query.recurringId ? eq(transaction.recurringId, query.recurringId) : undefined,
        // A category, a bucket or a goal carries its own plan-scope rule (above).
        planScope && !query.categoryId && !query.goalId && !query.goalTransfers && !query.buckets?.length ? inPlanScope() : undefined,
        pattern
          ? or(
              ilike(transaction.rawDescription, pattern),
              ilike(payee.name, pattern),
              ilike(transaction.notes, pattern),
              ilike(transaction.memo, pattern),
              ilike(category.name, pattern),
            )
          : undefined,
        cursor ? or(sql`${transaction.date} < ${cursor.date}`, and(eq(transaction.date, cursor.date), sql`${transaction.id} < ${cursor.id}`)) : undefined,
      ),
    )
    .orderBy(desc(transaction.date), desc(transaction.id))
    .limit(query.limit + 1);

  const page = rows.slice(0, query.limit);
  const ids = page.map((r) => r.id);
  const tags = await tagsForTransactions(db, ids);
  const splits = await splitsForTransactions(db, ids);
  const partners = await transferPartnersFor(db, page);
  const items: TransactionListRow[] = page.map((r) => ({ ...r, tags: tags.get(r.id) ?? [], splits: splits.get(r.id) ?? [], transferPartner: partners.get(r.id) ?? null }));
  const last = page[page.length - 1];
  const nextCursor = rows.length > query.limit && last ? encodeCursor([last.date, last.id]) : null;
  return { items, nextCursor };
}

export async function getTransaction(db: DbOrTx, id: string): Promise<TransactionListRow | undefined> {
  const { items } = await listTransactionsById(db, id);
  return items[0];
}

async function listTransactionsById(db: DbOrTx, id: string) {
  const rows = await db
    .select({
      id: transaction.id,
      accountId: transaction.accountId,
      accountName: account.name,
      date: transaction.date,
      amountCents: transaction.amountCents,
      payeeId: transaction.payeeId,
      payeeName: payee.name,
      rawDescription: transaction.rawDescription,
      memo: transaction.memo,
      categoryId: transaction.categoryId,
      categoryName: category.name,
      categoryLocked: transaction.categoryLocked,
      pending: transaction.pending,
      isTransfer: transaction.isTransfer,
      transferPairId: transaction.transferPairId,
      notes: transaction.notes,
      source: transaction.source,
      recurringId: transaction.recurringId,
    })
    .from(transaction)
    .innerJoin(account, eq(account.id, transaction.accountId))
    .leftJoin(payee, eq(payee.id, transaction.payeeId))
    .leftJoin(category, eq(category.id, transaction.categoryId))
    .where(eq(transaction.id, id));
  const ids = rows.map((r) => r.id);
  const tags = await tagsForTransactions(db, ids);
  const splits = await splitsForTransactions(db, ids);
  const partners = await transferPartnersFor(db, rows);
  return { items: rows.map((r) => ({ ...r, tags: tags.get(r.id) ?? [], splits: splits.get(r.id) ?? [], transferPartner: partners.get(r.id) ?? null })) };
}

export interface TransactionPatch {
  categoryId?: string | null;
  payeeName?: string;
  notes?: string | null;
  isTransfer?: boolean;
  tags?: string[];
}

/** Apply a user edit. Hand-picked category and payee are locked against later automation; picking a category, or marking the row a transfer, removes a split. */
export async function updateTransaction(db: Db, id: string, patch: TransactionPatch): Promise<TransactionListRow | undefined> {
  await db.transaction(async (tx) => {
    // A transfer marked or undone, or a hand category, changes what the pairing pass may take (a10-conformance-ledger-01).
    if (patch.isTransfer !== undefined || patch.categoryId !== undefined) await lockLedger(tx);
    const set: Partial<typeof transaction.$inferInsert> = { updatedAt: new Date() };
    if (patch.categoryId !== undefined) {
      await assertCategoryExists(tx, patch.categoryId);
      set.categoryId = patch.categoryId;
      set.categoryLocked = true;
      // One category for the whole row replaces a split (the lines would otherwise still win in the plan).
      await tx.delete(split).where(eq(split.transactionId, id));
    }
    if (patch.payeeName !== undefined) {
      const p = await resolvePayee(tx, patch.payeeName);
      set.payeeId = p.id;
      set.payeeLocked = true;
    }
    if (patch.notes !== undefined) set.notes = patch.notes;
    if (patch.isTransfer !== undefined) {
      // The household decided by hand: the rules leave the row's transfer state alone from now on (a10-conformance-ledger-03, second round).
      set.transferLocked = true;
      set.notTransfer = false;
    }
    if (patch.isTransfer === true) {
      set.isTransfer = true;
      // A transfer leaves the plan, so a category automation gave it goes, as pairing clears it (audit a5-ingest-transfers-12).
      const [row] = await tx.select({ categoryLocked: transaction.categoryLocked }).from(transaction).where(eq(transaction.id, id));
      if (row && !row.categoryLocked && patch.categoryId === undefined) set.categoryId = null;
    }
    if (patch.isTransfer === false) {
      // The other leg of a pair the household undoes goes back to automation: the household's word was about this row.
      const [row] = await tx.select({ pairId: transaction.transferPairId }).from(transaction).where(eq(transaction.id, id));
      const others = row?.pairId ? (await tx.select({ id: transaction.id }).from(transaction).where(eq(transaction.transferPairId, row.pairId))).map((r) => r.id).filter((other) => other !== id) : [];
      await unpairTransfer(tx, id);
      if (others.length > 0) await tx.update(transaction).set({ transferLocked: false }).where(inArray(transaction.id, others));
    }
    await tx.update(transaction).set(set).where(eq(transaction.id, id));
    // A transfer has no split (audit a8-ledger-ui-10).
    if (patch.isTransfer === true) await dropTransferSplits(tx, [id]);
    if (patch.tags !== undefined) await setTransactionTags(tx, id, patch.tags);
  });
  return getTransaction(db, id);
}

/**
 * Audit a5-ingest-transfers-09: the household deletes a row (a duplicate, a manual entry with a
 * typo, a row imported by mistake). A transfer partner is released and may pair again; a row
 * from the feed or a file leaves its ids behind as removed (`transaction_alias` with no row), so
 * the next sync or a re-import does not bring it back. Investment rows belong to the
 * investment flows (400 `investment_row`). Returns false when the row does not exist. Audited
 * as `transaction`.
 */
export async function deleteTransaction(db: Db, id: string, audit: AuditContext): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockLedger(tx);
    const [row] = await tx.select().from(transaction).where(eq(transaction.id, id));
    if (!row) return false;
    if (row.source === "investment") throw new PlanError(400, "investment_row", "This row comes from an investment transaction; remove that one instead");
    const released = await releaseTransferPartners(tx, [id], await loadRules(tx));
    // Its own ids and the ids that pointed at it are remembered as removed.
    await tx.update(transactionAlias).set({ transactionId: null }).where(eq(transactionAlias.transactionId, id));
    await tx.delete(transaction).where(eq(transaction.id, id));
    if (row.externalId !== null && (row.source === "simplefin" || row.source === "csv")) {
      await tx
        .insert(transactionAlias)
        .values({ accountId: row.accountId, externalId: row.externalId, transactionId: null, source: row.source })
        .onConflictDoUpdate({ target: [transactionAlias.accountId, transactionAlias.externalId], set: { transactionId: null } });
    }
    await writeAudit(tx, {
      ...audit,
      entity: "transaction",
      entityId: id,
      action: "delete",
      before: { accountId: row.accountId, date: row.date, amountCents: row.amountCents, rawDescription: row.rawDescription, source: row.source, externalId: row.externalId, categoryId: row.categoryId, notes: row.notes },
      after: null,
    });
    if (released.length > 0) {
      const dates = released.map((r) => r.date).sort();
      await pairTransfersInDb(tx, { since: dates[0]!, until: dates[dates.length - 1]! });
    }
    return true;
  });
}

/** A category id the household sent must name a category (400 `unknown_category`, never the foreign key's 500). */
async function assertCategoryExists(tx: DbOrTx, categoryId: string | null | undefined): Promise<void> {
  if (categoryId === null || categoryId === undefined) return;
  const [found] = await tx.select({ id: category.id }).from(category).where(eq(category.id, categoryId));
  if (!found) throw new PlanError(400, "unknown_category", "That category does not exist (it may have been deleted); choose another");
}

/**
 * Add transaction (plan decision 93): a row entered by hand into an account. Refused before
 * anything is written (audit a10-conformance-ledger-07): a zero amount (400 `zero_amount`), a
 * date after the household's `today` (400 `future_date`), an account that does not exist (404)
 * and a category that does not (400 `unknown_category`).
 */
export async function createManualTransaction(
  db: Db,
  input: { accountId: string; date: IsoDate; amountCents: bigint; payeeName: string; categoryId?: string | null; notes?: string; today?: IsoDate },
): Promise<TransactionListRow> {
  if (input.amountCents === 0n) throw new PlanError(400, "zero_amount", "Enter an amount other than zero: negative for money out, positive for money in");
  // The household's day (the API passes its clock's); by default the household's day now.
  const today = input.today ?? (await readHouseholdToday(db, new Date()));
  if (input.date > today) throw new PlanError(400, "future_date", `The date can be today (${today}) at the latest`);
  const id = await db.transaction(async (tx) => {
    const [acct] = await tx.select({ id: account.id }).from(account).where(eq(account.id, input.accountId));
    if (!acct) throw new PlanError(404, "not_found", "Account not found");
    await assertCategoryExists(tx, input.categoryId);
    const p = await resolvePayee(tx, input.payeeName);
    const [row] = await tx
      .insert(transaction)
      .values({
        accountId: input.accountId,
        source: "manual",
        date: input.date,
        amountCents: input.amountCents,
        payeeId: p.id,
        payeeLocked: true,
        rawDescription: input.payeeName,
        categoryId: input.categoryId ?? p.defaultCategoryId ?? null,
        categoryLocked: input.categoryId !== undefined,
        notes: input.notes ?? null,
      })
      .returning({ id: transaction.id });
    return row!.id;
  });
  return (await getTransaction(db, id))!;
}

/**
 * Count of transactions with something uncategorized (the dashboard's review count): the same rows
 * the plan's uncategorized badge counts, a split row once when any of its lines lost its category
 * (`uncategorizedLine`). Phase 3 (plan decision 15): rows of off-budget accounts
 * count only in the household's investment income category, so a brokerage's buys never ask
 * to be categorized.
 */
export async function countUncategorized(db: DbOrTx): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(distinct ${transaction.id})::int` })
    .from(transaction)
    .innerJoin(account, eq(account.id, transaction.accountId))
    .leftJoin(split, eq(split.transactionId, transaction.id))
    .where(and(uncategorizedLine(), onBudgetOrFeedCategory(lineCategory)));
  return row?.n ?? 0;
}

// ---- Splits ----

export const MAX_SPLIT_LINES = 20;

/**
 * Drop a transaction's split lines because its amount changed underneath them (the bank
 * added a tip to a charge it had already sent). Lines that no longer add up to the row would
 * put a wrong number in the plan, so the row goes back to uncategorized and shows up for
 * review. Returns whether there was a split.
 */
export async function dropSplitsAfterAmountChange(tx: DbOrTx, transactionId: string): Promise<boolean> {
  const removed = await tx.delete(split).where(eq(split.transactionId, transactionId)).returning({ id: split.id });
  return removed.length > 0;
}

export interface SplitLineInput {
  categoryId: string;
  /** Signed like the transaction (negative = outflow); never zero. */
  amountCents: bigint;
  memo?: string | null;
}

/**
 * Replace a transaction's split lines. Two or more lines split the row across categories:
 * the lines must add up to the transaction's amount exactly, each needs an existing category
 * and a non-zero amount, and the row's own category is cleared and locked (its lines carry
 * the categories from then on, and rules leave it alone). An empty list removes the split and
 * leaves the row uncategorized. Transfers cannot be split. Returns undefined when the
 * transaction does not exist; rule violations raise PlanError 400 `validation`.
 */
export async function setTransactionSplits(db: Db, id: string, lines: readonly SplitLineInput[]): Promise<TransactionListRow | undefined> {
  if (lines.length === 1) throw new PlanError(400, "validation", "A split needs at least two lines; set the category instead");
  if (lines.length > MAX_SPLIT_LINES) throw new PlanError(400, "validation", `At most ${MAX_SPLIT_LINES} split lines`);
  const found = await db.transaction(async (tx) => {
    const [row] = await tx.select({ id: transaction.id, amountCents: transaction.amountCents, isTransfer: transaction.isTransfer }).from(transaction).where(eq(transaction.id, id));
    if (!row) return false;
    if (lines.length > 0) {
      if (row.isTransfer) throw new PlanError(400, "validation", "A transfer cannot be split");
      let sum = 0n;
      for (const line of lines) {
        if (line.amountCents === 0n) throw new PlanError(400, "validation", "A split line cannot be zero");
        sum += line.amountCents;
      }
      if (sum !== row.amountCents) throw new PlanError(400, "validation", "The split lines must add up to the transaction amount");
      const categoryIds = [...new Set(lines.map((l) => l.categoryId))];
      const known = await tx.select({ id: category.id }).from(category).where(inArray(category.id, categoryIds));
      if (known.length !== categoryIds.length) throw new PlanError(400, "validation", "Category not found");
    }
    await tx.delete(split).where(eq(split.transactionId, id));
    if (lines.length > 0) {
      await tx.insert(split).values(lines.map((l) => ({ transactionId: id, categoryId: l.categoryId, amountCents: l.amountCents, memo: l.memo?.trim() || null })));
      await tx.update(transaction).set({ categoryId: null, categoryLocked: true, updatedAt: new Date() }).where(eq(transaction.id, id));
    } else {
      await tx.update(transaction).set({ updatedAt: new Date() }).where(eq(transaction.id, id));
    }
    return true;
  });
  return found ? getTransaction(db, id) : undefined;
}
