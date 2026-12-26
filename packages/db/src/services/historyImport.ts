import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  addDays,
  defaultTaxTreatment,
  evaluateRules,
  guessDelimiter,
  guessHistoryMapping,
  historyCategoryParts,
  HistoryMapping,
  HistoryRunResult,
  isInvestmentAccountType,
  isJoinedRow,
  mapHistoryRows,
  matchPendingToPosted,
  monthKey,
  normalizePayee,
  parseDelimited,
  similarityCache,
  type AccountType,
  type Bucket,
  type HistoryAccountChoice,
  type HistoryCategoryChoice,
  type HistoryCommitBody,
  type HistoryCounts,
  type HistoryFile,
  type HistoryOptions,
  type HistoryRow,
  type HistoryPreviewResponse,
  type HistoryRunView,
  type IsoDate,
  type MonthKey,
  type Pause,
} from "@meridian/shared";
import type { Db, DbOrTx } from "../index.js";
import { account, balanceSnapshot, category, categoryGroup, importLog, payee, split, tag, transaction, transactionAlias, transactionTag } from "../schema/index.js";
import { defaultOnBudget, guessAccountType, manualBalanceProblem } from "./accounts.js";
import { PlanError, writeAudit, type AuditContext } from "./audit.js";
import { insertCategory } from "./categories.js";
import { insertCategoryGroup } from "./categoryGroups.js";
import { recordSuspects } from "./csvImport.js";
import { journaled } from "./importJournal.js";
import { asCandidate, DUPLICATE_MAX_DAYS, isHistoryRow, laterForm, PENDING_POSTS_WITHIN_DAYS, purchaseDates, purchaseDays, type Candidate, type HistoryCover, type Item, type TxnRow } from "./ingest.js";
import { enqueueJob } from "./jobs.js";
import { lineCandidates, lineOf, linesOf } from "./joinedRows.js";
import { lockLedger } from "./ledgerLock.js";
import { keepBoth } from "./purchaseQuestions.js";
import { loadRules } from "./rules.js";
import { getHouseholdSetting } from "./settings.js";
import { pairTransfersInDb } from "./transfers.js";

/**
 * The import of another budgeting app's whole history (docs/improvements.md, "Import lane", 3):
 * one file with every account. `packages/shared/src/historyCsv.ts` reads it; here its accounts and
 * categories get suggestions, its rows are compared with the ledger, and the worker writes what is
 * new in one transaction that `undoImport` takes back whole.
 */

const noPause: Pause = async () => {};
const BATCH = 1000;
const batches = <T>(items: readonly T[], size = BATCH): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const fold = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const words = (s: string) => fold(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export type RowState = "new" | "duplicate" | "suspect" | "pending" | "future" | "later" | "skipped" | "excludedOut";
export interface HistoryMatch {
  /** The file's rows, those joined by their looks taken apart where the ledger has only some of them. */
  rows: HistoryRow[];
  /** By position in `rows`. */
  states: RowState[];
  /** The ledger row a duplicate or a suspect is; a duplicate the household deleted has none. */
  ledger: Map<HistoryRow, TxnRow>;
  counts: HistoryCounts;
  /** The payee the ledger uses for a name of the file, where every row of that name says the same. */
  payeeOf: Map<string, string>;
}

/** Compare the file's rows with the ledger (read only). `accounts` names every account of the file. */
export async function matchHistory(db: DbOrTx, file: HistoryFile, accounts: readonly HistoryAccountChoice[], options: HistoryOptions, today: IsoDate, pause: Pause = noPause): Promise<HistoryMatch> {
  const choiceOf = new Map(accounts.map((a) => [a.name, a]));
  const stateOf = (row: HistoryRow): RowState => {
    const choice = choiceOf.get(row.account);
    return !choice || choice.action === "skip" ? "skipped" : row.pending ? "pending" : row.date > today ? "future" : options.until && row.date > options.until ? "later" : row.excluded && options.excluded === "skip" ? "excludedOut" : "new";
  };
  const into = new Map<string, HistoryRow[]>();
  for (const row of file.rows) {
    const choice = choiceOf.get(row.account);
    if (choice?.action === "existing" && stateOf(row) === "new") into.set(choice.accountId, pushed(into.get(choice.accountId), row));
  }
  const ledger = new Map<HistoryRow, TxnRow>();
  const votes = new Map<string, Set<string>>();
  const known = new Map<HistoryRow, RowState>();
  const apart = new Set<HistoryRow>();
  for (const [accountId, rows] of into) {
    await pause();
    const found = await matchAccount(db, accountId, rows, pause);
    for (const row of found.apart) apart.add(row);
    for (const [row, { state, there }] of found.known) {
      known.set(row, state);
      if (there) ledger.set(row, there);
      if (there?.payeeId && state === "duplicate" && row.payee !== "") pushed2(votes, fold(row.payee), there.payeeId);
    }
  }
  const rows = apart.size === 0 ? file.rows : file.rows.flatMap((r) => (apart.has(r) ? r.apart! : [r]));
  const states = rows.map((r) => known.get(r) ?? stateOf(r));
  const counts: HistoryCounts = { read: rows.length, splits: 0, transferParts: 0, transfers: 0, balanceEntries: 0, excluded: 0, pending: 0, future: 0, later: 0, skipped: 0, excludedOut: 0, duplicates: 0, suspects: 0, fresh: 0 };
  rows.forEach((row, i) => {
    const state = states[i]!;
    if (row.lines) counts.splits++;
    if (row.transfer) counts.transfers++;
    if (row.balanceEntry) counts.balanceEntries++;
    if (row.excluded) counts.excluded++;
    if (state === "new" || state === "suspect") counts.transferParts += (row.lines ?? []).filter((l) => l.transfer).length;
    if (state !== "new" && state !== "duplicate" && state !== "suspect") counts[state]++;
  });
  for (const s of states) {
    if (s === "duplicate") counts.duplicates++;
    else if (s === "suspect") counts.suspects++;
    else if (s === "new") counts.fresh++;
  }
  const payeeOf = new Map([...votes].flatMap(([name, ids]) => (ids.size === 1 ? [[name, [...ids][0]!] as const] : [])));
  return { rows, states, ledger, counts, payeeOf };
}

type MatchOptions = Parameters<typeof matchPendingToPosted<Candidate, Item>>[2];
const pushed = <T>(list: T[] | undefined, item: T): T[] => (list ? (list.push(item), list) : [item]);
const pushed2 = <T>(map: Map<string, Set<T>>, key: string, item: T): void => {
  const set = map.get(key);
  if (set) set.add(item);
  else map.set(key, new Set([item]));
};

type Known = Map<HistoryRow, { state: "duplicate" | "suspect"; there: TxnRow | null }>;

/**
 * One account's rows against its ledger rows, each used once: by id; a row of an earlier history
 * import of the same day and amount that this file does not name; a row of the feed, a bank's
 * file or the household with the same amount, at most `DUPLICATE_MAX_DAYS` away, whose text has
 * something in common; the feed's pending row whose posted form it is; and part by part, where the
 * file and the ledger do not join the same rows (`matchParts`). What is left with an equal amount
 * near by, but another text, is probably the same purchase and is shown as such.
 *
 * `apart` are joined rows of which the ledger has some parts only: `known` then speaks of the parts.
 */
async function matchAccount(db: DbOrTx, accountId: string, rows: readonly HistoryRow[], pause: Pause): Promise<{ known: Known; apart: Set<HistoryRow> }> {
  const out: Known = new Map();
  const dates = rows.map((r) => r.date).sort();
  const [from, to] = [addDays(dates[0]!, -DUPLICATE_MAX_DAYS), addDays(dates[dates.length - 1]!, DUPLICATE_MAX_DAYS)];
  const near = sql`(${transaction.date} between ${from}::date and ${to}::date or (${transaction.postedAt} at time zone 'UTC')::date between ${from}::date and ${to}::date or (${transaction.pending} and ${transaction.date} >= ${addDays(from, -PENDING_POSTS_WITHIN_DAYS)}::date))`;
  const stored = await db.select().from(transaction).where(and(eq(transaction.accountId, accountId), sql`${transaction.source} <> 'investment'`, near)).orderBy(transaction.date, transaction.id);
  const byRowId = new Map(stored.map((r) => [r.id, r]));
  const byExternal = new Map<string, TxnRow | null>();
  for (const r of stored) if (r.externalId) byExternal.set(r.externalId, r);
  const fromHistory = new Set(stored.filter(isHistoryRow).map((r) => r.id));
  for (const a of await db.select({ externalId: transactionAlias.externalId, transactionId: transactionAlias.transactionId }).from(transactionAlias).where(and(eq(transactionAlias.accountId, accountId), sql`${transactionAlias.externalId} like 'hist:%'`))) {
    byExternal.set(a.externalId, a.transactionId === null ? null : (byRowId.get(a.transactionId) ?? null));
    if (a.transactionId) fromHistory.add(a.transactionId);
  }
  // The rows a joined one was taken apart into (`takeApart`): its id means all of them.
  const siblings = new Map<string, string[]>();
  for (const [id, row] of byExternal) {
    const at = id.indexOf("#");
    if (at > 0 && row) siblings.set(id.slice(0, at), pushed(siblings.get(id.slice(0, at)), row.id));
  }
  const used = new Set<string>();
  const byItsId = (row: HistoryRow): boolean => {
    if (!byExternal.has(row.externalId)) return false;
    const there = byExternal.get(row.externalId)!;
    out.set(row, { state: "duplicate", there });
    if (there) used.add(there.id);
    for (const id of siblings.get(row.externalId) ?? []) used.add(id);
    return true;
  };
  const apart = new Set<HistoryRow>();
  for (const row of rows) {
    if (byItsId(row) || !row.apart) continue;
    // An earlier export had the rows of this one by themselves.
    if (row.apart.map(byItsId).includes(true)) apart.add(row);
  }
  if (stored.length > 0) {
    const asItem = (r: HistoryRow): Item => ({ externalId: r.externalId, amountCents: r.amountCents, date: r.date, description: r.original, postedDate: null });
    const byPayee = (r: HistoryRow): Item => ({ ...asItem(r), description: r.payee || r.original });
    const open = () => rows.filter((r) => !out.has(r) && !apart.has(r));
    const take = async (candidates: readonly TxnRow[], options: MatchOptions, state: "duplicate" | "suspect" = "duplicate", item = asItem, left: readonly HistoryRow[] = open()) => {
      const free = candidates.filter((r) => !used.has(r.id));
      if (free.length === 0 || left.length === 0) return;
      const byId = new Map(left.map((r) => [r.externalId, r]));
      for (const [externalId, id] of matchPendingToPosted(free.map(asCandidate), left.map(item), options)) {
        out.set(byId.get(externalId)!, { state, there: byRowId.get(id)! });
        used.add(id);
      }
      await pause();
    };
    // A row an earlier export named: this one names it too if it covers its day, unless it was edited in the other app.
    const others = stored.filter((r) => !isHistoryRow(r) && (!fromHistory.has(r.id) || (r.date > dates[0]! && r.date < dates[dates.length - 1]!)));
    const days = { changedAmounts: false, maxDays: DUPLICATE_MAX_DAYS, dayDistance: purchaseDays, near: purchaseDates };
    const sameDay = { changedAmounts: false, maxDays: 0, anyText: true };
    const history = stored.filter(isHistoryRow);
    await take(history, sameDay);
    await take(others, days);
    // The bank's text says nothing, but the payee's name does.
    await take(others, days, "duplicate", byPayee);
    await take(others.filter((r) => r.source === "simplefin" && r.pending), laterForm((row, item) => [row.date, item.date]));

    // Part by part: the ledger has the rows of a joined one by themselves ...
    const parts = () => rows.flatMap((r) => (r.apart && !out.has(r) ? r.apart.filter((p) => !out.has(p)) : []));
    await take(history, sameDay, "duplicate", asItem, parts());
    await take(others, days, "duplicate", asItem, parts());
    await take(others, days, "duplicate", byPayee, parts());
    // ... or has rows of this file, joined or not, as the lines of one that an earlier export joined.
    const split = stored.filter((r) => fromHistory.has(r.id) && !used.has(r.id));
    const lines = await linesOf(db, split.map((r) => r.id));
    const intoLines = async (candidates: readonly TxnRow[], options: MatchOptions, whole: boolean) => {
      const left = [...open().filter((r) => !r.apart), ...parts()];
      const free = candidates.filter((r) => lines.has(r.id) && !used.has(r.id));
      if (left.length === 0 || free.length === 0) return;
      const byId = new Map(left.map((r) => [r.externalId, r]));
      const found = new Map<string, HistoryRow[]>();
      for (const [externalId, line] of matchPendingToPosted(free.flatMap((r) => lineCandidates(r, lines.get(r.id)!)), left.map(asItem), options)) {
        const { rowId } = lineOf(line);
        found.set(rowId, pushed(found.get(rowId), byId.get(externalId)!));
      }
      for (const [id, mine] of found) {
        if (whole && (mine.length !== lines.get(id)!.length || mine.some((r) => r.date !== mine[0]!.date))) continue;
        for (const r of mine) out.set(r, { state: "duplicate", there: byRowId.get(id)! });
        used.add(id);
      }
      await pause();
    };
    await intoLines(split.filter((r) => isHistoryRow(r) && isJoinedRow(r.externalId)), sameDay, false);
    await intoLines(split.filter(isHistoryRow), sameDay, true);
    await intoLines(split.filter((r) => !isHistoryRow(r)), { ...days, anyText: true }, true);
    for (const r of rows) if (r.apart?.some((p) => out.has(p))) apart.add(r);

    // Every row the bank or the household has, also one that an earlier export named and this one does not.
    const probable = stored.filter((r) => !isHistoryRow(r));
    // And a row of an earlier export that this one should name and does not: the other app dates or names the purchase otherwise
    // by now (a pending one that posted). Before this export's first day its absence says nothing; there only another text
    // counts, as for the bank (a coffee every day keeps its name).
    const earlier = history.filter((r) => r.date <= dates[dates.length - 1]!);
    const similarity = similarityCache();
    const texts = new Map(rows.flatMap((r) => [r, ...(r.apart ?? [])]).map((r) => [r.externalId, r]));
    const renamed = (row: Candidate, item: Item): number => {
      const { payee: name, original } = texts.get(item.externalId)!;
      if (row.date < dates[0]! && (similarity(row.description, original) > 0 || similarity(row.description, name) > 0)) return Number.POSITIVE_INFINITY;
      return purchaseDays(row, item);
    };
    const anyText = { ...days, anyText: true };
    for (const [candidates, options] of [[probable, anyText], [earlier, { ...anyText, dayDistance: renamed }]] as const) {
      await take(candidates, options, "suspect", asItem, [...open(), ...[...apart].flatMap((r) => r.apart!).filter((p) => !out.has(p))]);
      await take(candidates, options, "suspect", asItem, open().flatMap((r) => r.apart ?? []));
    }
    for (const r of rows) if (r.apart?.some((p) => out.has(p))) apart.add(r);
  }
  // The ledger has all of its parts, or probably has: that is said of the row as a whole.
  for (const r of apart) {
    const mine = r.apart!.map((p) => out.get(p));
    const state = mine.find((m) => m?.state !== "duplicate") ?? mine[0];
    if (!state || !mine.every((m) => m?.state === state.state)) continue;
    out.set(r, { state: state.state, there: mine.find((m) => m!.there)?.there ?? null });
    for (const p of r.apart!) out.delete(p);
    apart.delete(r);
  }
  return { known: out, apart };
}

// ---- Suggestions ----

export interface LedgerNames {
  accounts: Array<{ id: string; name: string; type: AccountType; closed: boolean }>;
  categories: Array<{ id: string; name: string; bucket: Bucket; hidden: boolean }>;
  /** What the last import of this kind did with each name. */
  remembered: { accounts: Record<string, string>; categories: Record<string, string> };
}

export async function historyNames(db: DbOrTx): Promise<LedgerNames> {
  const accounts = await db.select({ id: account.id, name: account.name, type: account.type, closed: account.closed }).from(account).orderBy(account.closed, account.name, account.id);
  const categories = await db.select({ id: category.id, name: category.name, bucket: category.bucket, hidden: category.hidden }).from(category).orderBy(category.name);
  const [last] = await db
    .select({ resolved: sql<LedgerNames["remembered"] | null>`${importLog.rawPayload} -> 'resolved'` })
    .from(importLog)
    .where(and(eq(importLog.kind, "csv.history"), eq(importLog.status, "ok"), sql`not coalesce(${importLog.stats}, '{}'::jsonb) ? 'undoneAt'`))
    .orderBy(desc(importLog.startedAt))
    .limit(1);
  return { accounts, categories, remembered: { accounts: last?.resolved?.accounts ?? {}, categories: last?.resolved?.categories ?? {} } };
}

/** A budgeting app's "Joint" is an account the household spends from, not a brokerage registration. */
const historyAccountType = (name: string): AccountType => (/^(?:joint|individual)$/i.test(name.trim()) ? "checking" : guessAccountType(name));

/** The account a name of the file means: the last import's, one of the same name, one with the same last digits, or a new one. */
export function suggestAccount(name: string, known: LedgerNames): HistoryAccountChoice {
  const open = known.accounts.filter((a) => !isInvestmentAccountType(a.type));
  const before = known.remembered.accounts[name];
  if (before === "skip") return { name, action: "skip" };
  if (before && open.some((a) => a.id === before)) return { name, action: "existing", accountId: before };
  const same = known.accounts.find((a) => words(a.name) === words(name));
  if (same) return isInvestmentAccountType(same.type) ? { name, action: "skip" } : { name, action: "existing", accountId: same.id };
  const digits = /(\d{4})\D*$/.exec(name)?.[1];
  const byDigits = digits ? open.filter((a) => a.name.includes(digits)) : [];
  if (byDigits.length === 1) return { name, action: "existing", accountId: byDigits[0]!.id };
  const within = words(name).length > 3 ? open.filter((a) => ` ${words(a.name)} `.includes(` ${words(name)} `) || ` ${words(name)} `.includes(` ${words(a.name)} `)) : [];
  if (within.length === 1) return { name, action: "existing", accountId: within[0]!.id };
  const type = historyAccountType(name);
  if (isInvestmentAccountType(type)) return { name, action: "skip" };
  return { name, action: "new", newName: name, type, closed: false };
}

const TRANSFER_NAME = /^(?:(?:internal |account |balance )?transfers?|transfers? (?:in|out|between accounts)|credit card payments?|cc payments?|loan payment transfer|balance adjustments?|starting balances?)$/i;
const NO_CATEGORY = /^(?:uncategori[sz]ed|no category|none|category pending|needs? (?:a )?category|unknown)$/i;
const BUCKET_WORDS: ReadonlyArray<readonly [Bucket, RegExp]> = [
  ["income", /\b(?:income|pay ?checks?|salary|payroll|wages|bonus|dividends?|interest (?:earned|income)|ready to assign|to be budgeted|refunds?|reimbursements?)\b/i],
  ["savings", /\b(?:savings?|invest(?:ments?|ing)?|retirement|goals?|emergency fund|sinking funds?)\b/i],
  ["bills", /\b(?:bills?|utilit(?:y|ies)|insurance|mortgage|rent|loans?|subscriptions?|internet|phone|mobile|electric(?:ity)?|water|gas & electric|fixed|taxes|housing|childcare)\b/i],
];

/** The category a name of the file means. A new one is named without its group, unless that name is taken twice (`uniqueNames`). */
export function suggestCategory(key: string, totalCents: bigint, known: LedgerNames): HistoryCategoryChoice {
  const { group, name } = historyCategoryParts(key);
  const before = known.remembered.categories[key];
  if (before === "none" || before === "transfer") return { key, action: before };
  const visible = known.categories;
  if (before && visible.some((c) => c.id === before)) return { key, action: "existing", categoryId: before };
  const same = visible.find((c) => fold(c.name) === fold(key)) ?? visible.find((c) => fold(c.name) === fold(name) || words(c.name) === words(name));
  if (same) return { key, action: "existing", categoryId: same.id };
  if (TRANSFER_NAME.test(name) || TRANSFER_NAME.test(key) || /^transfers?$/i.test(group)) return { key, action: "transfer" };
  if (NO_CATEGORY.test(name)) return { key, action: "none" };
  if (/^(?:ready to assign|to be budgeted|available (?:this|next) month)$/i.test(name)) {
    const income = visible.find((c) => c.bucket === "income" && !c.hidden && /pay ?check|salary|income/i.test(c.name)) ?? visible.find((c) => c.bucket === "income" && !c.hidden);
    return income ? { key, action: "existing", categoryId: income.id } : { key, action: "new", name: "Income", bucket: "income", group: "" };
  }
  const bucket = BUCKET_WORDS.find(([, words]) => words.test(name))?.[0] ?? BUCKET_WORDS.find(([, words]) => words.test(group))?.[0] ?? (totalCents > 0n ? "income" : "spending");
  return { key, action: "new", name: name.slice(0, 100), bucket, group: /^inflow$/i.test(group) ? "" : group.slice(0, 100) };
}

/** Two groups of the file may each have an "Other": such new categories are named "Group: Other". */
export function uniqueNames(choices: readonly HistoryCategoryChoice[]): HistoryCategoryChoice[] {
  const count = new Map<string, number>();
  for (const c of choices) if (c.action === "new") count.set(fold(c.name), (count.get(fold(c.name)) ?? 0) + 1);
  return choices.map((c) => (c.action === "new" && count.get(fold(c.name))! > 1 ? { ...c, name: c.key.slice(0, 100) } : c));
}

/** The file's categories with how often each is used and what they add up to; "" for rows without one is left out. */
export function historyCategories(rows: readonly HistoryRow[]): Array<{ key: string; rows: number; totalCents: bigint }> {
  const out = new Map<string, { key: string; rows: number; totalCents: bigint }>();
  for (const r of rows) {
    if (r.transfer || r.balanceEntry) continue;
    for (const part of r.lines ?? [r]) {
      if (part.category === "") continue;
      const c = out.get(part.category) ?? { key: part.category, rows: 0, totalCents: 0n };
      c.rows++;
      c.totalCents += part.amountCents;
      out.set(part.category, c);
    }
  }
  return [...out.values()].sort((a, b) => b.rows - a.rows || (a.key < b.key ? -1 : 1));
}

/** The plan's first month as the import will leave it: an empty ledger's plan starts now, not with the history. */
export async function planStart(db: DbOrTx, today: IsoDate): Promise<{ startMonth: MonthKey; rollover: string[] }> {
  const rows = await db.execute<{ start: string | null; first: string | null }>(sql`select (select plan_start_month from household_setting where id = 1) as start, (select min(date)::text from "transaction") as first`);
  const startMonth = rows[0]?.start ?? (rows[0]?.first ? monthKey(rows[0].first) : monthKey(today));
  const rollover = (await db.select({ name: category.name }).from(category).where(sql`${category.rolloverMode} <> 'none'`).orderBy(category.name)).map((c) => c.name);
  return { startMonth, rollover };
}

// ---- The preview ----

const PREVIEW_ROWS = 60;
const PREVIEW_SUSPECTS = 200;

/** What an import of the file would do. `chosen` accounts win over the suggestions. Nothing is written. */
export async function previewHistory(
  db: DbOrTx,
  input: { csvText: string; mapping?: HistoryMapping | undefined; accounts?: readonly HistoryAccountChoice[]; options: HistoryOptions; today: IsoDate; pause?: Pause },
): Promise<HistoryPreviewResponse> {
  const pause = input.pause ?? noPause;
  const delimiter = input.mapping?.delimiter ?? guessDelimiter(input.csvText);
  const table = await parseDelimited(input.csvText, delimiter, pause);
  const guess = guessHistoryMapping(table, delimiter);
  // The defaults of the schema filled in.
  const mapping = input.mapping ?? (guess ? HistoryMapping.parse(guess.mapping) : null);
  const skip = mapping?.skipRows ?? 0;
  const file: HistoryFile = mapping ? await mapHistoryRows(table, mapping, pause) : { rows: [], errors: [], looksSplit: 0 };
  const known = await historyNames(db);
  const names = [...new Set(file.rows.map((r) => r.account))];
  const accounts = names.map((name) => input.accounts?.find((a) => a.name === name) ?? suggestAccount(name, known));
  const match = await matchHistory(db, file, accounts, input.options, input.today, pause);
  const plan = await planStart(db, input.today);

  interface Totals {
    rows: number;
    first: IsoDate;
    last: IsoDate;
    inCents: bigint;
    outCents: bigint;
  }
  const add = (t: Totals | undefined, r: HistoryRow): Totals => {
    const to = t ?? { rows: 0, first: r.date, last: r.date, inCents: 0n, outCents: 0n };
    to.rows++;
    if (r.date < to.first) to.first = r.date;
    if (r.date > to.last) to.last = r.date;
    if (r.amountCents > 0n) to.inCents += r.amountCents;
    else to.outCents -= r.amountCents;
    return to;
  };
  const byAccount = new Map<string, Totals>();
  const states = new Map(names.map((n) => [n, { new: 0, duplicate: 0, suspect: 0 }]));
  const byMonth = new Map<string, { account: string; month: MonthKey; totals: Totals }>();
  let before = 0;
  let within = 0;
  const suspects: HistoryPreviewResponse["suspects"] = [];
  const rows: HistoryPreviewResponse["rows"] = [];
  match.rows.forEach((r, i) => {
    const state = match.states[i]!;
    byAccount.set(r.account, add(byAccount.get(r.account), r));
    if (state !== "new" && state !== "duplicate" && state !== "suspect") return;
    states.get(r.account)![state]++;
    if (rows.length < PREVIEW_ROWS) {
      const { rowIndex, account: name, date, amountCents, payee: to, original, category: is, tags, notes, transfer, balanceEntry } = r;
      rows.push({ rowIndex, account: name, date, amountCents: amountCents.toString(), payee: to, original, category: is, tags, notes, transfer: transfer || balanceEntry, state, lines: (r.lines ?? []).map((l) => ({ amountCents: l.amountCents.toString(), category: l.category, memo: l.memo })) });
    }
    const there = match.ledger.get(r);
    if (state === "suspect" && there && suspects.length < PREVIEW_SUSPECTS) {
      suspects.push({ account: r.account, rowIndex: r.rowIndex, date: r.date, amountCents: r.amountCents.toString(), description: r.payee || r.original, ledger: { id: there.id, date: there.date, amountCents: there.amountCents.toString(), description: there.rawDescription } });
    }
    if (state === "duplicate" || (state === "suspect" && !input.options.importSuspects)) return;
    const month = monthKey(r.date);
    if (month < plan.startMonth) before++;
    else within++;
    const key = `${month}|${r.account}`;
    byMonth.set(key, { account: r.account, month, totals: add(byMonth.get(key)?.totals, r) });
  });
  return {
    headers: table[skip] ?? [],
    delimiter,
    sampleRows: table.slice(skip, skip + 6).map((r) => r.map((c) => c.slice(0, 200))),
    mapping,
    reasons: guess?.reasons ?? [],
    looksSplit: file.looksSplit,
    errors: file.errors.slice(0, 50),
    errorCount: file.errors.length,
    accounts: names.map((name) => {
      const t = byAccount.get(name)!;
      const s = states.get(name)!;
      const guessed = historyAccountType(name);
      return { name, suggestion: suggestAccount(name, known), guessedType: isInvestmentAccountType(guessed) ? "asset" : guessed, rows: t.rows, firstDate: t.first, lastDate: t.last, inCents: t.inCents.toString(), outCents: t.outCents.toString(), fresh: s.new, duplicates: s.duplicate, suspects: s.suspect };
    }),
    categories: categorySuggestions(file.rows, known),
    counts: match.counts,
    months: [...byMonth.values()].sort((a, b) => (a.month === b.month ? (a.account < b.account ? -1 : 1) : a.month < b.month ? 1 : -1)).map(({ account: name, month, totals: t }) => ({ account: name, month, rows: t.rows, inCents: t.inCents.toString(), outCents: t.outCents.toString() })),
    suspects,
    rows,
    plan: { startMonth: plan.startMonth, before, within, rollover: plan.rollover },
    remembered: names.some((n) => n in known.remembered.accounts),
  };
}

function categorySuggestions(rows: readonly HistoryRow[], known: LedgerNames): HistoryPreviewResponse["categories"] {
  const all = historyCategories(rows);
  const suggestions = uniqueNames(all.map((c) => suggestCategory(c.key, c.totalCents, known)));
  return all.map((c, i) => ({ key: c.key, rows: c.rows, totalCents: c.totalCents.toString(), suggestion: suggestions[i]! }));
}

// ---- The import ----

/** Keep the file with the owner's choices and queue the import: the worker does it, so a large file does not hold the API. */
export async function queueHistoryImport(db: Db, body: HistoryCommitBody, userId: string | null): Promise<string> {
  return db.transaction(async (tx) => {
    const [log] = await tx.insert(importLog).values({ kind: "csv.history", rawPayload: { ...body, userId } }).returning({ id: importLog.id });
    await enqueueJob(tx, "import.history", { importLogId: log!.id }, { maxAttempts: 2 });
    return log!.id;
  });
}

/** An import that will not go on: its file stays with the message. */
export async function failHistoryImport(db: DbOrTx, importLogId: string, message: string): Promise<void> {
  await db.update(importLog).set({ status: "error", finishedAt: new Date(), message }).where(and(eq(importLog.id, importLogId), eq(importLog.kind, "csv.history"), eq(importLog.status, "running")));
}

/** How far a queued import is. One whose job is gone (it failed for good, or the worker died twice) reads as failed. */
export async function historyImportState(db: Db, importLogId: string): Promise<HistoryRunView | null> {
  const [log] = await db.select({ status: importLog.status, message: importLog.message, stats: importLog.stats }).from(importLog).where(and(eq(importLog.id, importLogId), eq(importLog.kind, "csv.history")));
  if (!log) return null;
  if (log.status === "running") {
    const waiting = await db.execute(sql`select 1 from job where type = 'import.history' and status in ('queued', 'running') and payload ->> 'importLogId' = ${importLogId} limit 1`);
    if (waiting.length > 0) return { importLogId, status: "running", message: null, result: null };
    // It may have ended between the two reads.
    const [again] = await db.select({ status: importLog.status }).from(importLog).where(eq(importLog.id, importLogId));
    if (again?.status !== "running") return historyImportState(db, importLogId);
    return { importLogId, status: "error", message: "The import stopped before it was done. Nothing was added; try again.", result: null };
  }
  const result = log.status === "ok" ? HistoryRunResult.safeParse(log.stats) : null;
  return { importLogId, status: log.status === "ok" ? "ok" : "error", message: log.message, result: result?.success ? result.data : null };
}

export type HistoryPayload = Required<HistoryCommitBody> & { userId?: string | null };

/** Read the stored file again and write what is new, in one transaction. A log that is no longer running is left alone, so a job that ran twice imports once. */
export async function runHistoryImport(db: Db, importLogId: string, input: { today: IsoDate; pause?: Pause }): Promise<HistoryRunResult | null> {
  const [log] = await db.select({ status: importLog.status, kind: importLog.kind, payload: importLog.rawPayload }).from(importLog).where(eq(importLog.id, importLogId));
  if (!log || log.kind !== "csv.history" || log.status !== "running") return null;
  const payload = log.payload as unknown as HistoryPayload;
  const pause = input.pause ?? noPause;
  const file = await mapHistoryRows(await parseDelimited(payload.csvText, payload.mapping.delimiter ?? ",", pause), payload.mapping, pause);
  return db.transaction(async (tx) => {
    await lockLedger(tx);
    const [now] = await tx.select({ status: importLog.status }).from(importLog).where(eq(importLog.id, importLogId)).for("update");
    if (now?.status !== "running") return null;
    // Before any row is there: without a stored start the plan would begin with the oldest imported month (docs/improvements.md).
    await getHouseholdSetting(tx, input.today);
    const { result, resolved, covers } = await journaled(tx, importLogId, () => write(tx, importLogId, file, payload, { ...input, pause }));
    await tx
      .update(importLog)
      .set({ status: "ok", finishedAt: new Date(), stats: sql`${JSON.stringify({ ...result, rowsRead: result.read, covers })}::jsonb`, rawPayload: sql`${importLog.rawPayload} || ${JSON.stringify({ resolved })}::jsonb` })
      .where(eq(importLog.id, importLogId));
    return result;
  });
}

async function write(tx: DbOrTx, importLogId: string, file: HistoryFile, payload: HistoryPayload, { today, pause }: { today: IsoDate; pause: Pause }): Promise<{ result: HistoryRunResult; resolved: LedgerNames["remembered"]; covers: Record<string, HistoryCover> }> {
  const audit: AuditContext = { userId: payload.userId ?? null, batchId: randomUUID() };
  const options = payload.options as HistoryOptions;
  const names = [...new Set(file.rows.map((r) => r.account))];
  const choices = payload.accounts as HistoryAccountChoice[];
  const missing = names.filter((n) => !choices.some((c) => c.name === n));
  if (missing.length > 0) throw new PlanError(400, "missing_choice", `Say where the rows of "${missing[0]}" go`);
  const wanted = choices.flatMap((c) => (c.action === "existing" ? [c.accountId] : []));
  const known = new Map(wanted.length > 0 ? (await tx.select({ id: account.id, type: account.type }).from(account).where(inArray(account.id, wanted))).map((a) => [a.id, a.type]) : []);
  for (const c of choices) {
    if (c.action === "existing" && !known.has(c.accountId)) throw new PlanError(409, "account_gone", `The account chosen for "${c.name}" is no longer there`);
    const type = c.action === "existing" ? known.get(c.accountId)! : c.action === "new" ? c.type : null;
    if (type && isInvestmentAccountType(type)) throw new PlanError(400, "wrong_account_type", `"${c.name}" is an investment account; import its trades and positions instead`);
  }
  // The same choices sent twice would add everything a second time to accounts of the same names.
  const taken = new Set((await tx.select({ name: account.name }).from(account)).map((a) => fold(a.name)));
  for (const c of choices) if (c.action === "new" && taken.has(fold(c.newName))) throw new PlanError(409, "account_exists", `There is an account named "${c.newName}" already: choose it for "${c.name}", or give the new one another name`);
  const match = await matchHistory(tx, file, choices, options, today, pause);
  const going = match.rows.filter((_, i) => match.states[i] === "new" || (match.states[i] === "suspect" && options.importSuspects));

  // Accounts, categories, payees and tags: only those a row needs.
  const usedAccounts = new Set(going.map((r) => r.account));
  const accountIds = new Map<string, string>();
  const resolved: LedgerNames["remembered"] = { accounts: {}, categories: {} };
  let accountsCreated = 0;
  for (const c of choices) {
    if (c.action === "existing") accountIds.set(c.name, c.accountId);
    else if (c.action === "skip") resolved.accounts[c.name] = "skip";
    else if (usedAccounts.has(c.name)) {
      const balance = c.balanceCents === undefined ? null : BigInt(c.balanceCents);
      const problem = balance === null ? null : manualBalanceProblem(c.type, balance);
      if (problem) throw new PlanError(400, "debt_balance_positive", problem);
      const [row] = await tx
        .insert(account)
        .values({ name: c.newName, type: c.type, taxTreatment: defaultTaxTreatment[c.type], onBudget: defaultOnBudget(c.type), closed: c.closed, balanceCents: balance, balanceDate: balance === null ? null : today })
        .returning({ id: account.id });
      if (balance !== null) await tx.insert(balanceSnapshot).values({ accountId: row!.id, date: today, balanceCents: balance, source: "manual" });
      await writeAudit(tx, { ...audit, entity: "account", entityId: row!.id, action: "create", before: null, after: { name: c.newName, type: c.type } });
      accountIds.set(c.name, row!.id);
      accountsCreated++;
    }
  }
  for (const [name, id] of accountIds) resolved.accounts[name] = id;

  const used = new Set(historyCategories(going.filter((r) => !(r.excluded && options.excluded === "transfer"))).map((c) => c.key));
  const { targets, created: categoriesCreated } = await resolveCategories(tx, (payload.categories as HistoryCategoryChoice[]).filter((c) => used.has(c.key)), audit);
  for (const c of payload.categories) {
    const target = targets.get(c.key) ?? (c.action === "existing" ? c.categoryId : c.action === "new" ? undefined : c.action);
    if (target) resolved.categories[c.key] = target;
  }
  await pause();
  const payees = await resolvePayees(tx, going, match.payeeOf);
  await pause();

  // Rows.
  const rules = await loadRules(tx);
  const tagNames = new Map<string, Set<string>>();
  const lines: Array<typeof split.$inferInsert> = [];
  const values = going.map((r): typeof transaction.$inferInsert => {
    const id = randomUUID();
    const p = payees.of(r);
    const target = (key: string) => (key === "" ? "none" : (targets.get(key) ?? "none"));
    const own = r.lines ? "none" : target(r.category);
    const asTransfer = r.balanceEntry || (r.excluded && options.excluded === "transfer") || (r.lines === null && (r.transfer || own === "transfer"));
    const row: typeof transaction.$inferInsert = {
      id,
      accountId: accountIds.get(r.account)!,
      externalId: r.externalId,
      source: "csv",
      importLogId,
      date: r.date,
      amountCents: r.amountCents,
      payeeId: p.id,
      rawDescription: r.original,
      notes: r.notes || null,
      isTransfer: asTransfer,
      transferLocked: asTransfer,
      categoryId: null,
      categoryLocked: false,
    };
    const tags = new Set(r.tags);
    if (asTransfer) {
      // Nothing to categorize.
    } else if (r.lines) {
      row.categoryLocked = true;
      for (const l of r.lines) {
        const to = target(l.category);
        lines.push({ transactionId: id, amountCents: l.amountCents, categoryId: to === "none" || to === "transfer" ? null : to, memo: l.memo || null });
      }
    } else if (own !== "none") {
      row.categoryId = own;
      row.categoryLocked = true;
    } else {
      // The file does not say: the household's rules, then the payee's usual category.
      const outcome = evaluateRules(rules, { payee: p.name, payeeAliases: p.aliases, description: r.original, amountCents: r.amountCents, accountId: row.accountId, date: r.date });
      if (outcome.transfer === true) row.isTransfer = true;
      else row.categoryId = outcome.categoryId !== undefined ? outcome.categoryId : p.defaultCategoryId;
      if (outcome.transfer === false) row.notTransfer = true;
      for (const t of outcome.tags) tags.add(t);
    }
    if (tags.size > 0) tagNames.set(id, tags);
    return row;
  });
  for (const batch of batches(values)) {
    await tx.insert(transaction).values(batch);
    await pause();
  }
  for (const batch of batches(lines)) await tx.insert(split).values(batch);
  await writeTags(tx, tagNames);

  // Rows that were probably there and came in all the same are other purchases: the feed's row is not asked about again.
  const idOf = new Map(going.map((r, i) => [r, values[i]!.id!]));
  await keepBoth(tx, [...match.ledger].flatMap(([row, there]) => (idOf.has(row) && !isHistoryRow(there) ? [{ historyId: idOf.get(row)!, bankId: there.id }] : [])));

  // The ids of rows the ledger has point at them, so the next export of the same app knows them.
  const byAccount = new Map<string, Map<string, TxnRow>>();
  const stateOf = new Map(match.rows.map((r, i) => [r, match.states[i]!]));
  for (const [row, there] of match.ledger) {
    if (stateOf.get(row) !== "duplicate" || there.externalId === row.externalId) continue;
    const id = accountIds.get(row.account)!;
    if (!byAccount.has(id)) byAccount.set(id, new Map());
    byAccount.get(id)!.set(row.externalId, there);
  }
  for (const [id, rows] of byAccount) await recordSuspects(tx, id, rows, importLogId);
  await pause();

  // Which days of each account the file covers: later bank rows of those days are among its rows (`inOwnWords`).
  const covers: Record<string, HistoryCover> = {};
  match.rows.forEach((r, i) => {
    const id = accountIds.get(r.account);
    if (!id || !["new", "duplicate", "suspect"].includes(match.states[i]!)) return;
    const c = (covers[id] ??= { first: r.date, last: r.date });
    if (r.date < c.first) c.first = r.date;
    if (r.date > c.last) c.last = r.date;
  });

  const days = going.map((r) => r.date).sort();
  const transfersPaired = days.length > 0 ? await pairTransfersInDb(tx, { since: days[0]!, until: days[days.length - 1]! }) : 0;
  // Pairing is part of the import, not work on its rows (`countWorkedOn`).
  await tx.execute(sql`update "transaction" set updated_at = created_at where import_log_id = ${importLogId}::uuid and updated_at <> created_at and source = 'csv'`);
  return {
    result: { ...match.counts, created: values.length, accountsCreated, categoriesCreated, payeesCreated: payees.created, transfersPaired, errors: file.errors.length },
    resolved,
    covers,
  };
}

/** Each category name of the file → a category's id, "none" or "transfer"; new ones are made, with their groups. */
async function resolveCategories(tx: DbOrTx, choices: readonly HistoryCategoryChoice[], audit: AuditContext): Promise<{ targets: Map<string, string>; created: number }> {
  const targets = new Map<string, string>();
  const byName = new Map((await tx.select({ id: category.id, name: category.name }).from(category)).map((c) => [fold(c.name), c.id]));
  const ids = new Set(byName.values());
  const groups = new Map((await tx.select().from(categoryGroup)).map((g) => [`${g.bucket}|${fold(g.name)}`, g.id]));
  let created = 0;
  for (const c of choices) {
    if (c.action !== "new") {
      if (c.action === "existing" && !ids.has(c.categoryId)) throw new PlanError(409, "category_gone", `The category chosen for "${c.key}" is no longer there`);
      targets.set(c.key, c.action === "existing" ? c.categoryId : c.action);
      continue;
    }
    let id = byName.get(fold(c.name));
    if (!id) {
      let groupId: string | null = null;
      if (c.group !== "") {
        const key = `${c.bucket}|${fold(c.group)}`;
        groupId = groups.get(key) ?? (await insertCategoryGroup(tx, { name: c.group, bucket: c.bucket }, audit));
        groups.set(key, groupId);
      }
      id = await insertCategory(tx, { name: c.name, bucket: c.bucket, groupId }, audit);
      byName.set(fold(c.name), id);
      created++;
    }
    targets.set(c.key, id);
  }
  return { targets, created };
}

interface KnownPayee {
  id: string;
  name: string;
  aliases: string[];
  defaultCategoryId: string | null;
}

/**
 * A payee for every row: one of the file's name; the one the ledger uses for that name's
 * purchases; the one the bank's text means; else a new one of the file's name, which learns the
 * bank's text as another name when that text always means it. So the bank's later rows of the
 * same shop join it.
 */
async function resolvePayees(tx: DbOrTx, rows: readonly HistoryRow[], learned: ReadonlyMap<string, string>): Promise<{ of: (r: HistoryRow) => KnownPayee; created: number }> {
  const byName = new Map<string, KnownPayee>();
  const byId = new Map<string, KnownPayee>();
  const all = await tx.select({ id: payee.id, name: payee.name, aliases: payee.aliases, defaultCategoryId: payee.defaultCategoryId }).from(payee);
  for (const p of all) {
    byId.set(p.id, p);
    for (const a of p.aliases) byName.set(fold(a), p);
  }
  for (const p of all) byName.set(fold(p.name), p);
  const normal = new Map<string, string>();
  const bankName = (text: string) => {
    let n = normal.get(text);
    if (n === undefined) normal.set(text, (n = normalizePayee(text)));
    return n;
  };
  const nameOf = (r: HistoryRow) => (r.payee || bankName(r.original) || "Unknown").replace(/\s+/g, " ").trim();
  const find = (r: HistoryRow): KnownPayee | undefined => {
    const name = nameOf(r);
    const taught = learned.get(fold(r.payee));
    return byName.get(fold(name)) ?? (taught ? byId.get(taught) : undefined) ?? byName.get(fold(bankName(r.original))) ?? byName.get(fold(bankName(name)));
  };
  // The new names, and which of them each bank text goes with.
  const fresh = new Map<string, string>();
  const meanings = new Map<string, Set<string>>();
  for (const r of rows) {
    const name = nameOf(r);
    if (!find(r) && !fresh.has(fold(name))) fresh.set(fold(name), name);
    if (r.payee !== "" && r.original !== r.payee) pushed2(meanings, bankName(r.original), fold(name));
  }
  const names = new Map<string, string[]>();
  for (const [text, means] of meanings) {
    const [only] = means;
    if (means.size === 1 && text !== "" && fold(text) !== only && fresh.has(only!) && !fresh.has(fold(text)) && !byName.has(fold(text))) names.set(only!, pushed(names.get(only!), text));
  }
  for (const batch of batches([...fresh])) {
    const made = await tx
      .insert(payee)
      .values(batch.map(([key, name]) => ({ name, aliases: names.get(key) ?? [] })))
      .onConflictDoUpdate({ target: payee.name, set: { name: sql`excluded.name` } })
      .returning({ id: payee.id, name: payee.name, aliases: payee.aliases, defaultCategoryId: payee.defaultCategoryId });
    for (const p of made) byName.set(fold(p.name), p);
  }
  return { of: (r) => find(r)!, created: fresh.size };
}

async function writeTags(tx: DbOrTx, names: ReadonlyMap<string, ReadonlySet<string>>): Promise<void> {
  if (names.size === 0) return;
  const ids = new Map((await tx.select({ id: tag.id, name: tag.name }).from(tag)).map((t) => [fold(t.name), t.id]));
  const fresh = new Map<string, string>();
  for (const set of names.values()) for (const n of set) if (!ids.has(fold(n))) fresh.set(fold(n), n);
  for (const batch of batches([...fresh.values()])) for (const t of await tx.insert(tag).values(batch.map((name) => ({ name }))).returning({ id: tag.id, name: tag.name })) ids.set(fold(t.name), t.id);
  const links = [...names].flatMap(([transactionId, set]) => [...new Set([...set].map((n) => ids.get(fold(n))!))].map((tagId) => ({ transactionId, tagId })));
  for (const batch of batches(links)) await tx.insert(transactionTag).values(batch);
}
