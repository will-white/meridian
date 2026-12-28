import { sql, type SQL } from "drizzle-orm";
import type { IsoDate } from "@meridian/shared";
import { account, balanceSnapshot, householdSetting, split, transaction, transactionTag } from "../schema/index.js";

/**
 * What the spending plan reads (Phase 3, plan decision 15): rows of on-budget accounts, plus
 * rows in the household's investment income category (the feed) from any account. The query
 * must join `account` on the transaction's account. `categoryExpr` is the row's effective
 * category (a split line's, else the transaction's). The grid's actuals, its uncategorized
 * badge, the dashboard's review count and the drill-down behind a cell all use this one
 * predicate, line by line, so a cell and the list behind it always agree. A goal's transfer
 * legs in its linked account are not under it: the goal's cell and its list count them
 * whatever the account's budget flag (`loadGoalNets`, `listTransactions`).
 */
export function onBudgetOrFeedCategory(categoryExpr: SQL): SQL {
  return sql`(${account.onBudget} = true or ${categoryExpr} = (select ${householdSetting.investmentIncomeCategoryId} from ${householdSetting} limit 1))`;
}

/**
 * The ledger's lines: `transaction left join split`, a split row by its lines and any other row by
 * itself. These two are a line's category and amount in that join.
 */
export const lineCategory = sql<string | null>`coalesce(${split.categoryId}, ${transaction.categoryId})`;
export const lineAmount = sql<bigint>`coalesce(${split.amountCents}, ${transaction.amountCents})`;

/**
 * A line without a category (phase 6, decision 3), over `transaction left join split`: a row
 * nobody categorized, or a split line whose category was deleted. The one definition behind the
 * plan's badge, the reports' uncategorized figure, the dashboard's review count, the register's
 * filter and the retirement baseline.
 */
export function uncategorizedLine(): SQL {
  return sql`(${transaction.isTransfer} = false and ${lineCategory} is null)`;
}

/** The same rule for a whole register row, with no join of `split`: at least one of its lines has no category. */
export function hasUncategorizedLine(): SQL {
  return sql`exists (select 1 from (select 1) as one left join ${split} on ${split.transactionId} = ${transaction.id} where ${uncategorizedLine()})`;
}

/** The reports' and the register's filter: accounts, and tags (a row with any of them). An absent or empty list does not filter. */
export interface LedgerFilter {
  accountIds?: readonly string[] | undefined;
  tagIds?: readonly string[] | undefined;
}

const uuidArray = (ids: readonly string[]): SQL =>
  sql`array[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

/**
 * The filter as a condition on `transaction`; undefined when it filters nothing. A tag belongs to
 * the transaction, so it applies to every split line. `exists`, not a join: a row with two of the
 * tags counts once.
 */
export function ledgerFilterSql(filter?: LedgerFilter): SQL | undefined {
  const parts: SQL[] = [];
  if (filter?.accountIds && filter.accountIds.length > 0) parts.push(sql`${transaction.accountId} = any(${uuidArray(filter.accountIds)})`);
  if (filter?.tagIds && filter.tagIds.length > 0) {
    parts.push(sql`exists (select 1 from ${transactionTag} where ${transactionTag.transactionId} = ${transaction.id} and ${transactionTag.tagId} = any(${uuidArray(filter.tagIds)}))`);
  }
  return parts.length === 0 ? undefined : sql`(${sql.join(parts, sql` and `)})`;
}

/**
 * Phase 6, decision 4: whether `account` counts in a past net worth figure of day `asOf`. An open
 * account does. A closed one does up to its last activity, the later of its last snapshot and its
 * last transaction (the schema has no closing date): carried further, its money would stay for
 * ever. Used by the net worth report; the dashboard's year-ago figure follows the same rule.
 */
export function countsInPastNetWorth(asOf: SQL | IsoDate): SQL {
  const day = typeof asOf === "string" ? sql`${asOf}::date` : asOf;
  return sql`(${account.closed} = false or ${day} <= greatest((select max(b.date) from ${balanceSnapshot} b where b.account_id = ${account.id}), (select max(x.date) from ${transaction} x where x.account_id = ${account.id})))`;
}
