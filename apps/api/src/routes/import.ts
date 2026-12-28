import { setImmediate as nextTurn } from "node:timers/promises";
import { and, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  account,
  balanceSnapshot,
  cashSecurity,
  connection,
  createSecurity,
  enqueueJob,
  errorMessageOf,
  getSnapshot,
  HOLDING_SOURCE_RANK,
  importCsvFile,
  importLog,
  findSameTrades,
  finishTradesImport,
  importHoldingSnapshot,
  historyImportState,
  previewHistory,
  queueHistoryImport,
  journaled,
  importOfxBankRows,
  importTradesInTx,
  listImports,
  LEDGER_LINK_DAYS,
  matchCsvFile,
  matchOfxBankRows,
  rememberOfxAccount,
  suggestedOfxAccounts,
  importTrades,
  investmentTxn,
  learnAliases,
  loadInvestmentAccount,
  PlanError,
  qtyFromDb,
  rebuildImpliedPrices,
  requestPriceRefresh,
  requestValuation,
  resolveSecurity,
  security,
  transaction,
  previewImportUndo,
  undoImport,
  unlistedSecurities,
  type AuditContext,
  type DbOrTx,
  type ImportHistoryRow,
  type ImportTradesResult,
  type ReplaceHoldingSnapshotResult,
  type SnapshotPosition,
} from "@meridian/db";
import {
  addDays,
  CsvCommitBody,
  CsvImportError,
  CsvImportHistoryItem,
  CsvMapping,
  CsvPreviewBody,
  CsvPreviewResponse,
  formatCents,
  guessBankCsv,
  HistoryCommitBody,
  HistoryMappingError,
  HistoryPreviewBody,
  HistoryPreviewResponse,
  HistoryRunView,
  MAX_SUMMARY_LINES,
  previewCells,
  guessBelowTitleLines,
  guessPositionsMapping,
  guessTradesMapping,
  ImportResult,
  isCashKey,
  ImportHistoryItem,
  isInvestmentAccountType,
  mapCsvRows,
  mapOfxBankRows,
  mapOfxPositions,
  mapOfxTrades,
  maskedOfxAccount,
  ofxAccountKey,
  OfxCommitBody,
  OfxError,
  OfxImportResult,
  OfxPreviewBody,
  OfxPreviewResponse,
  nearestSameAmount,
  parseOfx,
  mapPositionsCsvRows,
  mapTradesCsvRows,
  matchesToDollar,
  parseCsv,
  PositionsCommitBody,
  PositionsCsvMapping,
  PositionsImportResult,
  PositionsPreviewBody,
  PositionsPreviewResponse,
  readPositionsCsvRows,
  sanitizeText,
  TradesCommitBody,
  TradesCsvMapping,
  TradesImportResult,
  TradesPreviewBody,
  TradesPreviewResponse,
  tradeSecurityKey,
  UndoImportBody,
  UndoImportResponse,
  UndoPreviewResponse,
  UndoImportResult,
  UuidParams,
  type AccountType,
  type CsvMappingInput,
  type ImportRowError,
  type OfxFile,
  type OfxStatement,
  type OfxStatementView,
  type Fixed8,
  type IsoDate,
  type LedgerMatchView,
  type MappedPosition,
  type MappedRow,
  type MappedPositions,
  type MappedTrade,
  type MappedTrades,
  type PositionsCsvMappingInput,
  type PreviewSecurityRef,
  type ReadPositions,
  type RowChoice,
  type SecurityChoice,
  type SecurityKey,
  type TradesCsvMappingInput,
} from "@meridian/shared";
import { badRequest, notFound } from "../lib/errors.js";
import { BODY_LIMIT } from "../lib/limits.js";
import { toActionFoundView, toMappedPositionView, toMappedTradeView, toPositionsImportResult, toRowErrors, toTradesImportResult } from "../views/investments.js";
import { auditContext, resolveToday, serverToday, usePlanErrors } from "./plan.js";
import { priceProviderConfigured, resolveWithoutCreating } from "./securities.js";

/**
 * Phase 3 additions (imports design §3.7, §3.9; plan decision 17): the positions and trades
 * CSV previews and commits under /api/import/positions and /api/import/trades. A preview
 * resolves securities without creating any, and a positions file without a date is answered
 * with its mapping and `asOfRequired` instead of a refusal (audit decision A9; only the commit
 * is 400 `as_of_required`); a commit writes the `import_log` row first,
 * runs everything else in one transaction (securities, snapshot or trades, ledger rows,
 * implied prices, balance, lots) and marks the log row `error` with the message on failure,
 * as the Phase 1 bank-CSV commit does. Mapping profiles are `csv` connections typed by
 * `csv_kind`.
 */

type Choice = SecurityChoice | undefined;
type TradeRow = typeof investmentTxn.$inferSelect;
type MappingKind = "positions" | "trades";

function choiceMap(choices: readonly RowChoice[]): Map<number, RowChoice> {
  return new Map(choices.map((c) => [c.rowIndex, c]));
}

/** The file's rows, or none when nothing but whitespace was uploaded (400 `empty_csv`). */
function parseRows(csvText: string): string[][] {
  const rows = parseCsv(csvText);
  return rows.some((row) => row.some((cell) => cell.trim() !== "")) ? rows : [];
}

function dataRowCount(rows: readonly string[][], mapping: { hasHeader: boolean; skipRows: number }): number {
  return Math.max(rows.length - mapping.skipRows - (mapping.hasHeader ? 1 : 0), 0);
}

function headerNames(headers: readonly string[], hasHeader: boolean): string[] {
  return hasHeader ? [...headers] : headers.map((_, i) => `Column ${i + 1}`);
}

const positionKey = (p: MappedPosition): SecurityKey => ({ ticker: p.ticker, cusip: p.cusip, name: p.name });
const tradeKey = (t: MappedTrade): SecurityKey => ({ ticker: t.ticker, cusip: t.cusip, name: t.name });
/** A cash transfer row names no security. */
const isCashTrade = (t: MappedTrade): boolean => t.type === "transfer" && t.ticker === null && t.name === null && t.cusip === null;
/** Interest on cash and account fees name no security, and the commit stores none (`upsertInvestmentTxns`). */
const namesSecurity = (k: SecurityKey): boolean => Boolean(k.ticker || k.name || k.cusip);
/** Rows the commit links to a ledger row (`linkToLedger`): income, fees and cash transfers. */
const linkable = (t: MappedTrade): boolean => t.type === "dividend" || t.type === "interest" || t.type === "fee" || isCashTrade(t);

async function securityRow(db: DbOrTx, id: string) {
  const [row] = await db
    .select({ id: security.id, ticker: security.ticker, name: security.name, type: security.type, needsReview: security.needsReview })
    .from(security)
    .where(eq(security.id, id));
  return row;
}

/** The preview's security reference for a row: the owner's choice first, else a read-only resolution cached per key. Nothing is created. */
async function previewRef(db: DbOrTx, key: SecurityKey, choice: Choice, cache: Map<string, PreviewSecurityRef>): Promise<PreviewSecurityRef> {
  if (choice?.kind === "existing") {
    const row = await securityRow(db, choice.securityId);
    if (!row) throw notFound("Chosen security not found");
    return { id: row.id, ticker: row.ticker, name: row.name, matchedBy: "choice", isNew: false, needsReview: row.needsReview, isCash: row.type === "cash", suggestion: null };
  }
  if (choice?.kind === "create") {
    const s = choice.security;
    return { id: null, ticker: s.ticker, name: s.name, matchedBy: "choice", isNew: true, needsReview: false, isCash: s.type === "cash" || isCashKey({ ticker: s.ticker, name: s.name }), suggestion: s };
  }
  const cacheKey = `${key.ticker ?? ""}|${key.cusip ?? ""}|${key.name ?? ""}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  const resolved = await resolveWithoutCreating(db, key);
  let ref: PreviewSecurityRef;
  if (resolved.id === null) {
    const s = resolved.suggestion;
    ref = { id: null, ticker: s.ticker, name: s.name, matchedBy: resolved.cash ? "cash" : "new", isNew: true, needsReview: !resolved.cash, isCash: resolved.cash, suggestion: s };
  } else {
    const row = await securityRow(db, resolved.id);
    if (!row) throw notFound("Security not found");
    ref = { id: row.id, ticker: row.ticker, name: row.name, matchedBy: resolved.matchedBy, isNew: false, needsReview: row.needsReview, isCash: row.type === "cash", suggestion: null };
  }
  cache.set(cacheKey, ref);
  return ref;
}

/** The security a trade already has in the ledger, when the file names it by its number only. */
async function storedRef(db: DbOrTx, securityId: string, cache: Map<string, PreviewSecurityRef>): Promise<PreviewSecurityRef> {
  const hit = cache.get(`#${securityId}`);
  if (hit) return hit;
  const ref: PreviewSecurityRef = { ...(await previewRef(db, { ticker: null, cusip: null, name: null }, { kind: "existing", securityId }, cache)), matchedBy: "alias" };
  cache.set(`#${securityId}`, ref);
  return ref;
}

/**
 * The commit's security for a positions row (§3.7 step 4): an `existing` choice learns the
 * row's identifiers as aliases; a `create` choice creates the edited suggestion without review
 * (audited); a row without a choice resolves or is created with `needs_review` (source csv).
 */
async function commitSecurity(tx: DbOrTx, p: MappedPosition, choice: Choice, ctx: AuditContext): Promise<{ id: string; created: boolean }> {
  if (choice?.kind === "existing") {
    const row = await securityRow(tx, choice.securityId);
    if (!row) throw notFound("Chosen security not found");
    try {
      await learnAliases(tx, row.id, positionKey(p));
    } catch (err) {
      if (!(err instanceof PlanError && err.code === "alias_taken")) throw err;
    }
    return { id: row.id, created: false };
  }
  if (choice?.kind === "create") {
    const s = choice.security;
    if (s.type === "cash" || isCashKey({ ticker: s.ticker, name: s.name })) {
      const { row, created } = await cashSecurity(tx);
      return { id: row.id, created };
    }
    const found = await resolveWithoutCreating(tx, { ticker: s.ticker, cusip: s.cusip, isin: s.isin, name: s.name });
    if (found.id !== null) return { id: found.id, created: false };
    const created = await createSecurity(tx, { ticker: s.ticker, name: s.name, type: s.type, assetClass: s.assetClass, cusip: s.cusip, isin: s.isin }, ctx, { needsReview: false });
    return { id: created.id, created: true };
  }
  if (p.isCash) {
    const { row, created } = await cashSecurity(tx);
    return { id: row.id, created };
  }
  const resolved = await resolveSecurity(tx, positionKey(p), { createIfMissing: true, source: "csv" });
  if (resolved.id === null) throw new PlanError(409, "conflict", "Security could not be created");
  return { id: resolved.id, created: resolved.created };
}

/** Sub-lot rows of one security add up; a dollar-only row makes the set dollar-only; an unknown cost makes the cost unknown. */
interface PositionAggregate {
  securityId: string;
  quantity: Fixed8 | null;
  dollarOnly: boolean;
  price: Fixed8 | null;
  valueCents: bigint;
  costBasisCents: bigint | null;
  costUnknown: boolean;
}

function aggregatePosition(map: Map<string, PositionAggregate>, securityId: string, p: MappedPosition): void {
  const a = map.get(securityId);
  if (!a) {
    map.set(securityId, { securityId, quantity: p.quantity, dollarOnly: p.quantity === null, price: p.price, valueCents: p.valueCents, costBasisCents: p.costBasisCents, costUnknown: p.costBasisCents === null });
    return;
  }
  a.dollarOnly ||= p.quantity === null;
  a.quantity = a.dollarOnly || a.quantity === null || p.quantity === null ? null : a.quantity + p.quantity;
  // The reported price is kept only when every sub-lot shares it; otherwise the service derives impliedPrice(value, quantity).
  a.price = a.price !== null && p.price !== null && a.price === p.price ? a.price : null;
  a.valueCents += p.valueCents;
  a.costUnknown ||= p.costBasisCents === null;
  a.costBasisCents = a.costUnknown || a.costBasisCents === null || p.costBasisCents === null ? null : a.costBasisCents + p.costBasisCents;
}

function toSnapshotPosition(a: PositionAggregate): SnapshotPosition {
  return {
    securityId: a.securityId,
    quantity: a.dollarOnly ? null : a.quantity,
    price: a.dollarOnly ? null : a.price,
    valueCents: a.valueCents,
    reportedCostBasisCents: a.costUnknown ? null : a.costBasisCents,
  };
}

interface PositionsWritten {
  result: ReplaceHoldingSnapshotResult;
  securitiesCreated: number;
  impliedPrices: number;
  positions: number;
}

/** The positions of a file as the account's set of one day (§3.7): securities resolved or created, sub-lots added up, implied prices rebuilt, the valuation queued. */
function commitPositions(tx: DbOrTx, o: PositionsCommit): Promise<PositionsWritten> {
  return journaled(tx, o.importLogId, () => writePositions(tx, o));
}

interface PositionsCommit {
  accountId: string;
  asOf: IsoDate;
  positions: readonly MappedPosition[];
  choices: readonly RowChoice[];
  importLogId: string;
  setBalance?: boolean | undefined;
  statementTotalCents?: bigint | undefined;
  today: IsoDate;
  ctx: AuditContext;
}

async function writePositions(tx: DbOrTx, o: PositionsCommit): Promise<PositionsWritten> {
  const choices = choiceMap(o.choices);
  const created = new Set<string>();
  const aggregates = new Map<string, PositionAggregate>();
  for (const p of o.positions) {
    const resolved = await commitSecurity(tx, p, choices.get(p.rowIndex)?.security, o.ctx);
    if (resolved.created) created.add(resolved.id);
    aggregatePosition(aggregates, resolved.id, p);
  }
  const result = await importHoldingSnapshot(tx, {
    accountId: o.accountId,
    date: o.asOf,
    source: "csv",
    importLogId: o.importLogId,
    positions: [...aggregates.values()].map(toSnapshotPosition),
    ...(o.setBalance !== undefined ? { setBalance: o.setBalance } : {}),
    ...(o.statementTotalCents !== undefined ? { statementTotalCents: o.statementTotalCents } : {}),
    today: o.today,
  });
  const implied = await rebuildImpliedPrices(tx, { securityIds: result.securityIds, dates: [o.asOf] });
  await requestValuation(tx, { reason: "positions", accountId: o.accountId });
  return { result, securitiesCreated: created.size, impliedPrices: implied.written, positions: aggregates.size };
}

const positionsStats = (w: PositionsWritten): Record<string, number> => ({
  positions: w.positions,
  inserted: w.result.inserted,
  updated: w.result.updated,
  unchanged: w.result.unchanged,
  deleted: w.result.deleted,
  securitiesCreated: w.securitiesCreated,
  impliedPrices: w.impliedPrices,
  balanceWritten: w.result.balanceWritten ? 1 : 0,
});

function positionsMessage(asOf: IsoDate, { positions, result }: PositionsWritten): string {
  const bridge = result.knownBalanceCents === null || result.differenceCents === null ? "" : ` (Bridge balance $${formatCents(result.knownBalanceCents)}, difference $${formatCents(result.differenceCents)})`;
  return `Snapshot ${asOf}: ${positions} positions, $${formatCents(result.totalValueCents)}${bridge}`;
}

const tradesStats = (r: ImportTradesResult): Record<string, number> => ({
  created: r.created,
  updated: r.updated,
  unchanged: r.unchanged,
  alreadyThere: r.alreadyThere,
  skippedEdited: r.skippedEdited,
  linked: r.linked,
  ledgerCreated: r.ledgerCreated,
  ledgerSkipped: r.ledgerSkipped,
  transfersPaired: r.transfersPaired,
  securitiesCreated: r.securitiesCreated,
  lotsRebuilt: r.lotsRebuilt,
});

const tradesMessage = (r: ImportTradesResult): string =>
  `Trades: ${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged, ${r.skippedEdited} edited by hand${r.alreadyThere > 0 ? `, ${r.alreadyThere} there already` : ""}`;

type PositionsMapOptions = { asOfDate?: IsoDate | undefined; accountFilterValue?: string | undefined };

function positionsMapOptions(opts: PositionsMapOptions): { asOfDate?: IsoDate; accountFilterValue?: string } {
  return {
    ...(opts.asOfDate !== undefined ? { asOfDate: opts.asOfDate } : {}),
    ...(opts.accountFilterValue !== undefined ? { accountFilterValue: opts.accountFilterValue } : {}),
  };
}

/** `mapPositionsCsvRows` with the file-level refusals mapped: `CsvImportError` keeps its code (`as_of_required`), anything else is `bad_mapping`. */
function mapPositions(rows: readonly string[][], mapping: PositionsCsvMappingInput, opts: PositionsMapOptions): MappedPositions {
  try {
    return mapPositionsCsvRows(rows, mapping, positionsMapOptions(opts));
  } catch (err) {
    if (err instanceof CsvImportError) throw badRequest(err.message, err.code);
    throw badRequest((err as Error).message, "bad_mapping");
  }
}

/** The preview's read: a file without a date is not refused (`asOf` null); a mapping the file does not fit is `bad_mapping`. */
function readPositions(rows: readonly string[][], mapping: PositionsCsvMappingInput, opts: PositionsMapOptions): ReadPositions {
  try {
    return readPositionsCsvRows(rows, mapping, positionsMapOptions(opts));
  } catch (err) {
    throw badRequest((err as Error).message, "bad_mapping");
  }
}

async function mapTrades(rows: readonly string[][], mapping: TradesCsvMappingInput, opts: { accountFilterValue?: string | undefined; choices: readonly RowChoice[] }): Promise<MappedTrades> {
  try {
    return await mapTradesCsvRows(rows, mapping, { choices: opts.choices, ...(opts.accountFilterValue !== undefined ? { accountFilterValue: opts.accountFilterValue } : {}) });
  } catch (err) {
    if (err instanceof CsvImportError) throw badRequest(err.message, err.code);
    throw badRequest((err as Error).message, "bad_mapping");
  }
}

/** The latest Bridge balance on or before the date (the preview's reconciliation line for SimpleFIN-fed accounts). */
async function knownSimplefinBalance(db: DbOrTx, accountId: string, date: IsoDate): Promise<bigint | null> {
  const [row] = await db
    .select({ balanceCents: balanceSnapshot.balanceCents })
    .from(balanceSnapshot)
    .where(and(eq(balanceSnapshot.accountId, accountId), eq(balanceSnapshot.source, "simplefin"), lte(balanceSnapshot.date, date)))
    .orderBy(desc(balanceSnapshot.date))
    .limit(1);
  return row?.balanceCents ?? null;
}

async function existingTradeRows(db: DbOrTx, accountId: string, externalIds: readonly string[]): Promise<Map<string, TradeRow>> {
  const out = new Map<string, TradeRow>();
  for (let i = 0; i < externalIds.length; i += 500) {
    const rows = await db
      .select()
      .from(investmentTxn)
      .where(and(eq(investmentTxn.accountId, accountId), inArray(investmentTxn.externalId, externalIds.slice(i, i + 500))));
    for (const row of rows) if (row.externalId) out.set(row.externalId, row);
  }
  return out;
}

/** The source-owned columns the commit diffs (`upsertInvestmentTxns`): the preview's `changed` flag mirrors that comparison. */
function tradeChanged(t: MappedTrade, row: TradeRow, securityId: string | null): boolean {
  if (row.date !== t.date || row.sequence !== t.sequence || row.type !== t.type) return true;
  if (securityId !== null && row.securityId !== securityId) return true;
  if (isCashTrade(t) && row.securityId !== null) return true;
  if (qtyFromDb(row.quantity) !== t.quantity || qtyFromDb(row.price) !== t.price) return true;
  if (row.amountCents !== t.amountCents || row.feeCents !== t.feeCents) return true;
  if (row.splitNum !== t.splitNum || row.splitDen !== t.splitDen || row.transferDirection !== t.transferDirection) return true;
  return !t.securityUnlisted && row.rawDescription !== (sanitizeText(t.rawDescription, 500) || null);
}

/** How a file's trades compare with the account: what a commit would write, link and leave. Read only. */
async function previewTrades(db: DbOrTx, accountId: string, trades: readonly MappedTrade[], rowChoices: readonly RowChoice[], cache: Map<string, PreviewSecurityRef>) {
  const existing = await existingTradeRows(db, accountId, trades.map((t) => t.externalId));
  const linkedDates = await ledgerDates(db, [...existing.values()].map((row) => row.ledgerTransactionId).filter((id): id is string => id !== null));
  const choices = choiceMap(rowChoices);
  // Indexed by position in `trades`: a combined reinvest row yields two trades with one rowIndex.
  const storedSecurity = unlistedSecurities(trades, existing);
  const contexts: Array<{ security: PreviewSecurityRef | null; stored: TradeRow | undefined; changed: boolean; userEdited: boolean; duplicate: boolean }> = [];
  for (const t of trades) {
    const chosen = choices.get(t.rowIndex)?.security;
    const own = chosen || isCashTrade(t) || !namesSecurity(t) ? undefined : storedSecurity(t);
    const sec = isCashTrade(t) || !namesSecurity(t) ? null : own ? await storedRef(db, own, cache) : await previewRef(db, tradeKey(t), chosen, cache);
    const stored = existing.get(t.externalId);
    const userEdited = stored?.userEdited ?? false;
    contexts.push({ security: sec, stored, changed: stored !== undefined && !userEdited && tradeChanged(t, stored, sec?.id ?? null), userEdited, duplicate: stored !== undefined });
  }
  // Rows the account has from another kind of file, or by hand (Phase 6). A security that is not in the database has no rows.
  const open = trades.flatMap((t, i) => (contexts[i]!.stored === undefined && (contexts[i]!.security === null || contexts[i]!.security!.id !== null) ? [{ ...t, securityId: contexts[i]!.security?.id ?? null }] : []));
  const same = await findSameTrades(db, accountId, open, new Set([...existing.values()].map((r) => r.id)));
  const candidates: LinkItem[] = [];
  trades.forEach((t, index) => {
    const c = contexts[index]!;
    if (same.has(t.externalId)) c.duplicate = true;
    if (!c.duplicate && linkable(t)) candidates.push({ index, date: t.date, amountCents: t.amountCents });
  });
  const matches = await previewLedgerMatches(db, accountId, candidates);
  const views = trades.map((t, index) => {
    const c = contexts[index]!;
    const storedLink = c.stored?.ledgerTransactionId ?? null;
    const storedDate = storedLink === null ? undefined : linkedDates.get(storedLink);
    const ledgerMatch = c.stored ? (storedLink !== null && storedDate !== undefined ? { ledgerTransactionId: storedLink, date: storedDate } : null) : (matches.get(index) ?? null);
    return toMappedTradeView(t, { security: c.security, duplicate: c.duplicate, changed: c.changed, userEdited: c.userEdited, ledgerMatch });
  });
  return {
    views,
    duplicateCount: contexts.filter((c) => c.duplicate).length,
    changedCount: contexts.filter((c) => c.changed).length,
    userEditedCount: contexts.filter((c) => c.stored !== undefined && c.userEdited).length,
  };
}

async function ledgerDates(db: DbOrTx, ids: readonly string[]): Promise<Map<string, IsoDate>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: transaction.id, date: transaction.date }).from(transaction).where(inArray(transaction.id, [...ids]));
  return new Map(rows.map((r) => [r.id, r.date]));
}

interface LinkItem {
  index: number;
  date: IsoDate;
  amountCents: bigint;
}

/**
 * The ledger row each new row would link to on commit, read-only (the rule of
 * `linkToLedger`: same account, equal amount, within 3 days, posted, not a feed row, not
 * already linked; nearest date then earliest id; each ledger row used once).
 */
async function previewLedgerMatches(db: DbOrTx, accountId: string, items: readonly LinkItem[]): Promise<Map<number, LedgerMatchView>> {
  const out = new Map<number, LedgerMatchView>();
  if (items.length === 0) return out;
  const dates = items.map((i) => i.date).sort();
  const lo = addDays(dates[0]!, -LEDGER_LINK_DAYS);
  const hi = addDays(dates[dates.length - 1]!, LEDGER_LINK_DAYS);
  const amounts = [...new Set(items.map((i) => i.amountCents))];
  const taken = db.select({ id: investmentTxn.ledgerTransactionId }).from(investmentTxn).where(sql`${investmentTxn.ledgerTransactionId} is not null`);
  const candidates = await db
    .select({ id: transaction.id, date: transaction.date, amountCents: transaction.amountCents })
    .from(transaction)
    .where(
      and(
        eq(transaction.accountId, accountId),
        inArray(transaction.amountCents, amounts),
        gte(transaction.date, lo),
        lte(transaction.date, hi),
        eq(transaction.pending, false),
        ne(transaction.source, "investment"),
        sql`${transaction.id} not in ${taken}`,
      ),
    );
  for (const [item, row] of nearestSameAmount([...items].sort((a, b) => a.index - b.index), candidates, LEDGER_LINK_DAYS)) out.set(item.index, { ledgerTransactionId: row.id, date: row.date });
  return out;
}

const toHistoryItem = (h: ImportHistoryRow) => ({
  id: h.id,
  startedAt: h.startedAt.toISOString(),
  status: h.status,
  accountId: h.accountId,
  accountName: h.accountName,
  profileName: h.profileName,
  rowsRead: h.rowsRead,
  created: h.created,
  duplicates: h.duplicates,
  rowsHeld: h.rowsHeld,
  undoneAt: h.undoneAt ? h.undoneAt.toISOString() : null,
  canUndo: h.status === "ok" && h.undoneAt === null && h.undoable,
});

// ---- Phase 6: OFX and QFX files (docs/design/phase-6/polish.md §2) ----

/** Rows of each list a preview shows. */
const OFX_PREVIEW_ROWS = 200;

function readOfx(fileBase64: string): OfxFile {
  try {
    return parseOfx(new Uint8Array(Buffer.from(fileBase64, "base64")));
  } catch (err) {
    if (err instanceof OfxError) throw badRequest(err.message, err.code);
    throw err;
  }
}

interface OfxAccount {
  id: string;
  type: AccountType;
  /** Its balance is the feed's. */
  fed: boolean;
}

async function ofxAccount(db: DbOrTx, id: string): Promise<OfxAccount> {
  const [row] = await db.select({ id: account.id, name: account.name, type: account.type, connectionId: account.connectionId }).from(account).where(eq(account.id, id));
  if (!row) throw notFound("Account not found");
  return { id: row.id, type: row.type, fed: row.connectionId !== null };
}

/** Investment statements go to accounts that hold securities, bank and card statements to the others. */
const fitsAccount = (s: OfxStatement, acct: OfxAccount): boolean => (s.kind === "investment") === isInvestmentAccountType(acct.type);

function requireFit(s: OfxStatement, acct: OfxAccount): void {
  if (!fitsAccount(s, acct)) throw badRequest(s.kind === "investment" ? "An investment statement goes into an investment account" : "A bank or card statement does not go into an investment account", "wrong_account_type");
}

/** A security chosen for one row counts for every row of the statement that names the same security. */
function spreadChoices(choices: readonly RowChoice[], rows: ReadonlyArray<SecurityKey & { rowIndex: number }>): RowChoice[] {
  const keyOf = new Map(rows.map((r) => [r.rowIndex, namesSecurity(r) ? tradeSecurityKey(r) : null]));
  const chosen = new Map<string, SecurityChoice>();
  const splits = new Map(choices.flatMap((c) => (c.split ? [[c.rowIndex, c.split] as const] : [])));
  for (const c of choices) {
    const key = keyOf.get(c.rowIndex);
    if (c.security && key) chosen.set(key, c.security);
  }
  const out: RowChoice[] = [];
  for (const [rowIndex, key] of keyOf) {
    const sec = key === null ? undefined : chosen.get(key);
    const split = splits.get(rowIndex);
    if (sec || split) out.push({ rowIndex, ...(sec ? { security: sec } : {}), ...(split ? { split } : {}) });
  }
  return out;
}

type OfxOptions = Pick<z.output<typeof OfxPreviewBody>, "flipSigns" | "cashChoice" | "choices">;

const ledgerRef = (r: { id: string; date: IsoDate; amountCents: bigint; rawDescription: string }) => ({ id: r.id, date: r.date, amountCents: r.amountCents.toString(), description: r.rawDescription });

type LedgerRef = Parameters<typeof ledgerRef>[0];
const suspectViews = (rows: readonly MappedRow[], suspects: ReadonlyMap<string, LedgerRef>) =>
  rows.flatMap((row) => {
    const there = suspects.get(row.externalId);
    return there ? [{ rowIndex: row.rowIndex, date: row.date, amountCents: row.amountCents.toString(), description: row.description, ledger: ledgerRef(there) }] : [];
  });

async function previewOfxBank(db: DbOrTx, s: OfxStatement, acct: OfxAccount | null, today: IsoDate, flipSigns: boolean) {
  const m = await mapOfxBankRows(s, { today, flipSigns });
  const found = acct ? await matchOfxBankRows(db, acct.id, m, s) : null;
  const rows = found?.rows ?? m.rows;
  const suspects = found ? suspectViews(rows, found.suspects) : [];
  const reused = found?.reused.size ?? 0;
  return {
    warnings: [
      ...m.warnings,
      ...(reused > 0 ? [`${reused === 1 ? "1 row has" : `${reused} rows have`} a bank id the ledger knows for a different purchase; ${reused === 1 ? "it is" : "they are"} compared by day, amount and text instead.`] : []),
    ],
    errors: m.errors,
    bank: {
      rows: rows.slice(0, OFX_PREVIEW_ROWS).map((row) => ({
        rowIndex: row.rowIndex,
        date: row.date,
        amountCents: row.amountCents.toString(),
        description: row.description,
        ...(row.memo ? { memo: row.memo } : {}),
        externalId: row.externalId,
        duplicate: found?.duplicates.has(row.externalId) ?? false,
        suspect: found?.suspects.has(row.externalId) ?? false,
        changed: found?.changed.has(row.externalId) ?? false,
        note: row.note,
      })),
      totalRows: rows.length,
      duplicateCount: found?.duplicates.size ?? 0,
      changedCount: found?.changed.size ?? 0,
      suspects: suspects.slice(0, OFX_PREVIEW_ROWS),
      suspectCount: suspects.length,
      corrections: m.corrections.slice(0, OFX_PREVIEW_ROWS).map((c) => {
        const row = found?.corrected.get(c.correctsId);
        return { rowIndex: c.rowIndex, date: c.date, amountCents: c.amountCents.toString(), description: c.description, action: c.action, ledger: row ? ledgerRef(row) : null };
      }),
      balance: m.balance ? { date: m.balance.date, amountCents: m.balance.amountCents.toString(), canRecord: acct !== null && !acct.fed } : null,
    },
  };
}

async function readOfxInvestment(s: OfxStatement, today: IsoDate, o: OfxOptions) {
  const t = await mapOfxTrades(s, { today, choices: o.choices });
  const p = mapOfxPositions(s, { today, ...(o.cashChoice ? { cashChoice: o.cashChoice } : {}) });
  return { t, p, choices: spreadChoices(o.choices, [...t.trades, ...p.positions]) };
}

async function previewOfxInvestment(db: DbOrTx, s: OfxStatement, acct: OfxAccount | null, today: IsoDate, o: OfxOptions) {
  const { t, p, choices } = await readOfxInvestment(s, today, o);
  const cache = new Map<string, PreviewSecurityRef>();
  // Without an account nothing is compared: an id no account has.
  const compared = await previewTrades(db, acct?.id ?? "00000000-0000-0000-0000-000000000000", t.trades, choices, cache);
  const snapshot = acct && p.asOf ? await getSnapshot(db, acct.id, p.asOf) : undefined;
  const existingRows = new Map(snapshot?.rows.map((row) => [row.securityId, row]) ?? []);
  const chosen = choiceMap(choices);
  const securities = new Map<string, { rowIndex: number; rows: number; security: PreviewSecurityRef }>();
  const note = (row: SecurityKey & { rowIndex: number }, ref: PreviewSecurityRef | null) => {
    if (!ref || (!ref.isNew && ref.matchedBy !== "choice") || (ref.isCash && ref.matchedBy !== "choice")) return;
    const key = tradeSecurityKey(row);
    const seen = securities.get(key);
    if (seen) seen.rows++;
    else securities.set(key, { rowIndex: row.rowIndex, rows: 1, security: ref });
  };
  t.trades.forEach((trade, i) => note(trade, compared.views[i]!.security));
  const positions = [];
  for (const pos of p.positions) {
    const ref = await previewRef(db, positionKey(pos), chosen.get(pos.rowIndex)?.security, cache);
    note(pos, ref);
    const existing = ref.id === null ? undefined : existingRows.get(ref.id);
    if (positions.length < OFX_PREVIEW_ROWS) positions.push(toMappedPositionView(pos, { security: ref, existing: existing ? { quantity: existing.quantity, valueCents: existing.valueCents } : null }));
  }
  return {
    warnings: [...t.warnings, ...p.warnings],
    errors: [...t.errors, ...p.errors],
    investment: {
      trades: compared.views.slice(0, OFX_PREVIEW_ROWS),
      totalTrades: t.trades.length,
      duplicateCount: compared.duplicateCount,
      changedCount: compared.changedCount,
      userEditedCount: compared.userEditedCount,
      skipped: t.skipped.slice(0, 50),
      asOf: p.asOf,
      positions,
      totalPositions: p.positions.length,
      totalValueCents: p.totalValueCents.toString(),
      cash: { availableCents: p.cash.availableCents?.toString() ?? null, positionsCents: p.cash.positionsCents.toString(), choiceNeeded: p.cash.choiceNeeded, used: p.cash.used },
      existingSource: snapshot?.source ?? null,
      willReplace: snapshot === undefined || HOLDING_SOURCE_RANK.csv >= HOLDING_SOURCE_RANK[snapshot.source],
      setBalanceDefault: acct !== null && !acct.fed,
      incomplete: p.errors.length > 0,
      securities: [...securities.values()],
    },
  };
}

export async function importRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  usePlanErrors(app);

  r.post("/import/csv/preview", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: CsvPreviewBody, response: { 200: CsvPreviewResponse } } }, async (request) => {
    const rows = parseCsv(request.body.csvText);
    if (rows.length === 0) throw badRequest("The file is empty", "empty_csv");
    let mapping: CsvMappingInput | undefined = request.body.mapping;
    if (!mapping && request.body.profileId) {
      const [profile] = await app.db.select().from(connection).where(eq(connection.id, request.body.profileId));
      if (!profile?.csvMapping) throw notFound("Mapping profile not found");
      const parsed = CsvMapping.safeParse(profile.csvMapping);
      if (!parsed.success) throw badRequest("The saved mapping is no longer valid; rebuild it", "bad_profile");
      mapping = parsed.data;
    }
    const [acct] = request.body.accountId ? await app.db.select({ type: account.type }).from(account).where(eq(account.id, request.body.accountId)) : [];
    const proposed = guessBankCsv(rows, acct?.type);
    const guess = proposed ? { mapping: CsvMapping.parse(proposed.mapping), layout: proposed.layout, reasons: proposed.reasons } : null;
    if (!mapping) mapping = guess?.mapping;
    // What the preview shows is sanitized (audit a6-text-rules-accounts-15); a mapping built from these names still finds the raw headers (`headerKey`).
    const topRows = previewCells(rows.slice(0, MAX_SUMMARY_LINES + 1));
    // The table as the mapping reads it, below any summary lines.
    const sampleRows = previewCells(rows.slice(mapping?.skipRows ?? 0, (mapping?.skipRows ?? 0) + 6));
    const headers = sampleRows[0] ?? topRows[0]!;
    if (!mapping) return { headers, sampleRows, mapping: null, rows: [], totalRows: Math.max(rows.length - 1, 0), duplicateCount: 0, suspects: [], suspectCount: 0, errors: [], topRows, guess };

    let mapped: Awaited<ReturnType<typeof mapCsvRows>>;
    try {
      mapped = await mapCsvRows(rows, mapping);
    } catch (err) {
      throw badRequest((err as Error).message, "bad_mapping");
    }
    // The rows a commit would not insert: the same id, or the same purchase from the feed or by hand (audit a5-ingest-transfers-01).
    const found = request.body.accountId ? await matchCsvFile(app.db, request.body.accountId, mapped.rows) : null;
    const dupes = found?.duplicates ?? new Set<string>();
    const suspects = found ? suspectViews(mapped.rows, found.suspects) : [];
    return {
      headers: mapping.hasHeader === false ? headers.map((_, i) => `Column ${i + 1}`) : headers,
      sampleRows,
      mapping: CsvMapping.parse(mapping),
      rows: mapped.rows.slice(0, 200).map((m) => ({
        rowIndex: m.rowIndex,
        date: m.date,
        amountCents: m.amountCents.toString(),
        description: m.description,
        ...(m.memo ? { memo: m.memo } : {}),
        externalId: m.externalId,
        duplicate: dupes.has(m.externalId),
      })),
      totalRows: mapped.rows.length,
      duplicateCount: mapped.rows.filter((m) => dupes.has(m.externalId)).length,
      suspects: suspects.slice(0, 200),
      suspectCount: suspects.length,
      errors: mapped.errors.slice(0, 50),
      topRows,
      guess,
    };
  });

  r.post("/import/csv/commit", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: CsvCommitBody, response: { 200: ImportResult } } }, async (request) => {
    const [acct] = await app.db.select({ id: account.id }).from(account).where(eq(account.id, request.body.accountId));
    if (!acct) throw notFound("Account not found");
    const rows = parseCsv(request.body.csvText);
    let mapped: Awaited<ReturnType<typeof mapCsvRows>>;
    try {
      mapped = await mapCsvRows(rows, request.body.mapping);
    } catch (err) {
      throw badRequest((err as Error).message, "bad_mapping");
    }
    if (mapped.rows.length === 0) throw badRequest("No rows could be read with this mapping", "no_rows");

    let profileId: string | null = null;
    if (request.body.saveProfile) {
      const name = request.body.saveProfile.name.trim();
      if (request.body.saveProfile.id) {
        const [updated] = await app.db
          .update(connection)
          .set({ name, csvMapping: request.body.mapping, updatedAt: new Date() })
          .where(and(eq(connection.id, request.body.saveProfile.id), eq(connection.type, "csv")))
          .returning({ id: connection.id });
        profileId = updated?.id ?? null;
      }
      if (!profileId) {
        const [created] = await app.db.insert(connection).values({ type: "csv", name, csvMapping: request.body.mapping }).returning({ id: connection.id });
        profileId = created!.id;
      }
    }

    const [log] = await app.db
      .insert(importLog)
      // The account it goes into is kept with the file, for the Import page's history (audit a5-ingest-transfers, second round).
      .values({ connectionId: profileId, kind: "csv", rawPayload: { csvText: request.body.csvText, mapping: request.body.mapping, accountId: acct.id } })
      .returning({ id: importLog.id });
    let result: Awaited<ReturnType<typeof importCsvFile>>;
    try {
      result = await importCsvFile(app.db, { accountId: acct.id, rows: mapped.rows, importSuspects: request.body.importSuspects, importLogId: log!.id });
      await app.db
        .update(importLog)
        .set({ status: "ok", finishedAt: new Date(), stats: { ...result, rowsRead: mapped.rows.length, rowsRejected: mapped.errors.length } })
        .where(eq(importLog.id, log!.id));
      if (profileId) await app.db.update(connection).set({ lastSyncAt: new Date(), status: "ok" }).where(eq(connection.id, profileId));
    } catch (err) {
      await app.db.update(importLog).set({ status: "error", finishedAt: new Date(), message: errorMessageOf(err) }).where(eq(importLog.id, log!.id));
      throw err;
    }
    // The "match recurring" pipeline step runs for every ingest path (design C5); one queued job covers any number of commits.
    await enqueueJob(app.db, "recurring.detect", { reason: "ledger" }, { dedupe: true });
    return { ...result, importLogId: log!.id, errors: mapped.errors };
  });

  /**
   * Audit a5-ingest-transfers-09: take a bank CSV import back out by its import log id (the
   * commit's `importLogId`): the rows it created go, the ids it recorded for rows the ledger
   * had are forgotten, so the file can be imported again. 409 `already_undone`.
   */
  r.post("/import/csv/:id/undo", { schema: { params: UuidParams, response: { 200: UndoImportResult } } }, async (request) => {
    const result = await undoImport(app.db, request.params.id, auditContext(request));
    await enqueueJob(app.db, "recurring.detect", { reason: "ledger" }, { dedupe: true });
    return result;
  });

  /**
   * Audit a5-ingest-transfers, second round: the latest bank CSV imports (newest first), so the
   * Import page can undo one after the page that made it is gone.
   */
  r.get("/import/csv/history", { schema: { response: { 200: z.array(CsvImportHistoryItem) } } }, async () => {
    return (await listImports(app.db, 25, ["csv"])).map(toHistoryItem);
  });

  // ---- Another app's history (docs/improvements.md, "Import lane", 3) ----

  /** What an import of the file would do; without a mapping the file's own layout is guessed. The work is done in slices, so other requests go on. */
  r.post("/import/app/preview", { bodyLimit: BODY_LIMIT.historyImport, schema: { body: HistoryPreviewBody, response: { 200: HistoryPreviewResponse } } }, async (request) => {
    const { csvText, mapping, accounts, options } = request.body;
    const today = await serverToday(app);
    try {
      return await previewHistory(app.db, { csvText, mapping, accounts, options, today, pause: nextTurn });
    } catch (err) {
      if (err instanceof HistoryMappingError) throw badRequest(err.message, "bad_mapping");
      throw err;
    }
  });

  /** Queue the import; the page asks `GET /import/app/:id` until it is done. */
  r.post("/import/app/commit", { bodyLimit: BODY_LIMIT.historyImport, schema: { body: HistoryCommitBody, response: { 200: HistoryRunView } } }, async (request) => {
    const importLogId = await queueHistoryImport(app.db, request.body, auditContext(request).userId);
    return { importLogId, status: "running" as const, message: null, result: null };
  });

  r.get("/import/app/:id", { schema: { params: UuidParams, response: { 200: HistoryRunView } } }, async (request) => {
    const state = await historyImportState(app.db, request.params.id);
    if (!state) throw notFound("Import not found");
    return state;
  });

  /** Phase 6: undo an import of a file, whatever its kind. 409 `edited_rows` (send `force`), `superseded`, `already_undone`. */
  r.post("/import/:id/undo", { schema: { params: UuidParams, body: UndoImportBody, response: { 200: UndoImportResponse } } }, async (request) => {
    const result = await undoImport(app.db, request.params.id, auditContext(request), { force: request.body.force });
    await enqueueJob(app.db, "recurring.detect", { reason: "ledger" }, { dedupe: true });
    return result;
  });

  /** What that undo would take back and what it would leave. Nothing is changed. */
  r.post("/import/:id/undo/preview", { schema: { params: UuidParams, response: { 200: UndoPreviewResponse } } }, (request) => previewImportUndo(app.db, request.params.id, auditContext(request)));

  /** Phase 6: the latest imports of files, whatever their kind, newest first. */
  r.get("/import/history", { schema: { response: { 200: z.array(ImportHistoryItem) } } }, async () => {
    return (await listImports(app.db, 25)).map((h) => ({ ...toHistoryItem(h), kind: h.kind, positionsDate: h.positionsDate }));
  });

  // ---- Phase 6: OFX and QFX files ----

  /** §2.8: what a file holds, compared with an account when one is known. Nothing is written, not even the file. */
  r.post("/import/ofx/preview", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: OfxPreviewBody, response: { 200: OfxPreviewResponse } } }, async (request) => {
    const b = request.body;
    const today = await resolveToday(app, b.today);
    const file = readOfx(b.fileBase64);
    const chosen = b.statementIndex === undefined ? file.statements : file.statements.filter((s) => s.index === b.statementIndex);
    if (chosen.length === 0) throw badRequest("The file has no such statement", "bad_statement");
    const keys = await Promise.all(chosen.map(ofxAccountKey));
    const suggested = await suggestedOfxAccounts(app.db, keys.filter((k): k is string => k !== null));
    const given = b.accountId === undefined ? null : await ofxAccount(app.db, b.accountId);
    const statements = [];
    for (const [i, s] of chosen.entries()) {
      const key = keys[i];
      const hint = key ? suggested.get(key) : undefined;
      const hinted = hint ? await ofxAccount(app.db, hint) : null;
      const usable = hinted && fitsAccount(s, hinted) ? hinted : null;
      const acct = given && b.statementIndex !== undefined ? given : usable;
      if (acct) requireFit(s, acct);
      const none = { warnings: [], errors: [] };
      const read: { warnings: string[]; errors: ImportRowError[]; bank?: OfxStatementView["bank"]; investment?: OfxStatementView["investment"] } =
        s.refusal !== null ? none : s.kind === "investment" ? await previewOfxInvestment(app.db, s, acct, today, b) : await previewOfxBank(app.db, s, acct, today, b.flipSigns);
      statements.push({
        index: s.index,
        kind: s.kind,
        maskedAccount: maskedOfxAccount(s.accountNumber),
        accountType: s.accountType,
        start: s.start,
        end: s.end,
        currency: s.currency,
        refusal: s.refusal,
        rowCount: s.rowCount,
        warnings: [...s.warnings, ...read.warnings],
        errors: read.errors.slice(0, 50),
        errorCount: read.errors.length,
        suggestedAccountId: usable?.id ?? null,
        accountId: acct?.id ?? null,
        bank: read.bank ?? null,
        investment: read.investment ?? null,
      });
    }
    return { institution: file.institution, warnings: file.warnings, statements };
  });

  /**
   * §2.8: import one statement. The `import_log` row (kind `ofx`, with the file) comes first,
   * then one transaction: bank rows with their balance, or an investment statement's trades and
   * positions together. A failure marks the log row `error`. Each statement is undone by its log.
   */
  r.post("/import/ofx/commit", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: OfxCommitBody, response: { 200: OfxImportResult } } }, async (request) => {
    const b = request.body;
    const today = await resolveToday(app, b.today);
    const s = readOfx(b.fileBase64).statements.find((x) => x.index === b.statementIndex);
    if (!s) throw badRequest("The file has no such statement", "bad_statement");
    if (s.refusal) throw badRequest(s.refusal.message, s.refusal.code);
    const acct = await ofxAccount(app.db, b.accountId);
    requireFit(s, acct);
    const key = await ofxAccountKey(s);

    /** The log row around `write`; the statement's account is remembered once the import worked. */
    const logged = async <T>(write: (logId: string) => Promise<{ stats: Record<string, number>; message: string; response: T }>): Promise<T> => {
      const { today: _today, ...payload } = b;
      const [log] = await app.db.insert(importLog).values({ kind: "ofx", rawPayload: payload }).returning({ id: importLog.id });
      const logId = log!.id;
      try {
        const done = await write(logId);
        await finishLog(logId, done.stats, done.message);
        if (key) await rememberOfxAccount(app.db, logId, key);
        await enqueueJob(app.db, "recurring.detect", { reason: "ledger" }, { dedupe: true });
        return done.response;
      } catch (err) {
        await failLog(logId, err);
        throw err;
      }
    };

    if (s.kind !== "investment") {
      const kind = s.kind;
      const m = await mapOfxBankRows(s, { today, flipSigns: b.flipSigns });
      const balance = b.setBalance && m.balance ? { date: m.balance.date, amountCents: b.flipBalance ? -m.balance.amountCents : m.balance.amountCents } : null;
      if (m.rows.length === 0 && balance === null) throw badRequest("The statement has no rows that can be imported", "no_rows");
      return logged(async (logId) => {
        const { balanceWritten, ...result } = await importOfxBankRows(app.db, { accountId: acct.id, mapping: m, range: s, importSuspects: b.importSuspects, balance, importLogId: logId, today });
        return {
          stats: { ...result, balanceWritten: balanceWritten ? 1 : 0, rowsRead: m.rows.length, rowsRejected: m.errors.length, corrections: m.corrections.length },
          message: `Statement ${s.start ?? "?"} to ${s.end ?? "?"}: ${result.created} new, ${result.duplicates} there already, ${result.suspects} under a new bank id`,
          response: { importLogId: logId, kind, bank: { ...result, corrections: m.corrections.length, balanceWritten, importLogId: logId, errors: m.errors }, trades: null, positions: null },
        };
      });
    }

    const { t, p, choices } = await readOfxInvestment(s, today, b);
    const splitMissing = t.errors.find((e) => e.code === "split_ratio_required");
    if (splitMissing) throw badRequest(`Row ${splitMissing.rowIndex + 1}: ${splitMissing.message}`, "split_ratio_required");
    const asOf = b.importPositions && p.positions.length > 0 ? p.asOf : null;
    if (b.importPositions && p.errors.length > 0 && !b.acceptIncomplete) {
      throw badRequest(`${p.errors.length} ${p.errors.length === 1 ? "position" : "positions"} cannot be imported, so the total will not match the statement; confirm to import the rest`, "incomplete");
    }
    if (asOf && p.cash.choiceNeeded && p.cash.used === null) throw badRequest("The statement states its cash twice, with different amounts; choose which one to use", "cash_choice_required");
    if (t.trades.length === 0 && asOf === null) throw badRequest("The statement has no rows that can be imported", "no_rows");
    return logged(async (logId) => {
      const ctx = auditContext(request);
      const input = { accountId: acct.id, trades: t.trades, source: "ofx" as const, choices, importLogId: logId, today, ctx, queuePriceRefresh: priceProviderConfigured(app), now: app.now() };
      const written = await app.db.transaction(async (tx) => {
        const trades = await importTradesInTx(tx, input);
        const positions = asOf ? await commitPositions(tx, { accountId: acct.id, asOf, positions: p.positions, choices, importLogId: logId, setBalance: b.setBalance, today, ctx }) : null;
        return { trades, positions };
      });
      const trades = await finishTradesImport(app.db, input, written.trades);
      if (trades.created + trades.updated > 0) await requestValuation(app.db, { reason: "trades", accountId: acct.id });
      if (written.positions && priceProviderConfigured(app)) await requestPriceRefresh(app.db, { reason: "holdings", now: app.now() });
      return {
        stats: {
          rowsRead: t.trades.length + p.positions.length,
          rowsRejected: t.errors.length + p.errors.length,
          rowsSkipped: t.skipped.length,
          ...(written.positions ? positionsStats(written.positions) : {}),
          ...tradesStats(trades),
          duplicates: trades.alreadyThere,
        },
        message: [tradesMessage(trades), ...(asOf && written.positions ? [positionsMessage(asOf, written.positions)] : [])].join("; "),
        response: {
          importLogId: logId,
          kind: "investment" as const,
          bank: null,
          trades: { ...toTradesImportResult(logId, trades, t.errors), alreadyThere: trades.alreadyThere },
          positions: asOf && written.positions ? toPositionsImportResult({ importLogId: logId, asOf, ...written.positions, errors: p.errors }) : null,
        },
      };
    });
  });

  // ---- Phase 3: positions and trade-history CSV ----

  /** A saved `csv` connection of the asked kind, parsed with the kind's schema (400 `bad_profile` when it no longer validates). */
  async function loadMappingProfile<S extends z.ZodTypeAny>(profileId: string, kind: MappingKind, schema: S): Promise<z.infer<S>> {
    const [profile] = await app.db.select().from(connection).where(eq(connection.id, profileId));
    if (!profile?.csvMapping) throw notFound("Mapping profile not found");
    if (profile.csvKind !== kind) throw badRequest(`The saved profile holds a ${profile.csvKind} mapping, not a ${kind} one`, "bad_profile");
    const parsed = schema.safeParse(profile.csvMapping);
    if (!parsed.success) throw badRequest("The saved mapping is no longer valid; rebuild it", "bad_profile");
    return parsed.data as z.infer<S>;
  }

  /** Create or update a `csv` connection carrying the mapping, typed by `csv_kind`; returns its id. */
  async function saveMappingProfile(save: { id?: string | undefined; name: string }, kind: MappingKind, mapping: Record<string, unknown>): Promise<string> {
    const name = save.name.trim();
    if (save.id) {
      const [updated] = await app.db
        .update(connection)
        .set({ name, csvMapping: mapping, csvKind: kind, updatedAt: new Date() })
        .where(and(eq(connection.id, save.id), eq(connection.type, "csv")))
        .returning({ id: connection.id });
      if (updated) return updated.id;
    }
    const [created] = await app.db.insert(connection).values({ type: "csv", name, csvMapping: mapping, csvKind: kind }).returning({ id: connection.id });
    return created!.id;
  }

  async function finishLog(logId: string, stats: Record<string, number>, message: string): Promise<void> {
    await app.db.update(importLog).set({ status: "ok", finishedAt: new Date(), stats, message }).where(eq(importLog.id, logId));
  }

  async function failLog(logId: string, err: unknown): Promise<void> {
    await app.db.update(importLog).set({ status: "error", finishedAt: new Date(), message: errorMessageOf(err) }).where(eq(importLog.id, logId));
  }

  r.post("/import/positions/preview", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: PositionsPreviewBody, response: { 200: PositionsPreviewResponse } } }, async (request) => {
    const b = request.body;
    const rows = parseRows(b.csvText);
    if (rows.length === 0) throw badRequest("The file is empty", "empty_csv");
    const acct = await loadInvestmentAccount(app.db, b.accountId);
    let mapping: PositionsCsvMappingInput | undefined = b.mapping;
    if (!mapping && b.profileId) mapping = await loadMappingProfile(b.profileId, "positions", PositionsCsvMapping);
    if (!mapping) mapping = guessBelowTitleLines(previewCells(rows.slice(0, 20)), guessPositionsMapping);
    // The header the mapping reads by: below the title lines it skips.
    const headers = previewCells([rows[mapping?.skipRows ?? 0] ?? rows[0]!])[0]!;
    const sampleRows = previewCells(rows.slice(0, 6));
    /** What can be said before there is anything to list: no mapping could be guessed, or the file gives no date. */
    const nothingListed = {
      sampleRows,
      asOf: null,
      positions: [],
      totalValueCents: "0",
      knownBalanceCents: null,
      differenceCents: null,
      matchesToDollar: null,
      setBalanceDefault: !acct.simplefinFed,
      snapshotExists: false,
      existingSource: null,
      willReplace: false,
    };
    if (!mapping) {
      return { ...nothingListed, headers, mapping: null, asOfRequired: false, filterValues: [], pendingActivityCents: "0", rowsRead: Math.max(rows.length - 1, 0), errors: [], skipped: [] };
    }
    const parsedMapping = PositionsCsvMapping.parse(mapping);
    const read = readPositions(rows, parsedMapping, b);
    if (read.asOf === null) {
      // No date column (or no row with a readable date) and no date in the request: the owner is asked for one, the file is not refused.
      return {
        ...nothingListed,
        headers: headerNames(headers, parsedMapping.hasHeader),
        mapping: parsedMapping,
        asOfRequired: true,
        filterValues: read.filterValues,
        pendingActivityCents: read.pendingActivityCents.toString(),
        rowsRead: dataRowCount(rows, parsedMapping),
        errors: toRowErrors(read.errors).slice(0, 50),
        skipped: read.skipped.map((s) => ({ rowIndex: s.rowIndex, reason: s.reason })),
      };
    }
    const mapped: MappedPositions = { ...read, asOf: read.asOf };
    const choices = choiceMap(b.choices);
    const snapshot = await getSnapshot(app.db, acct.id, mapped.asOf);
    const existingRows = new Map(snapshot?.rows.map((row) => [row.securityId, row]) ?? []);
    const cache = new Map<string, PreviewSecurityRef>();
    const positions = [];
    let totalValueCents = 0n;
    for (const p of mapped.positions) {
      const ref = await previewRef(app.db, positionKey(p), choices.get(p.rowIndex)?.security, cache);
      const existing = ref.id === null ? undefined : existingRows.get(ref.id);
      positions.push(toMappedPositionView(p, { security: ref, existing: existing ? { quantity: existing.quantity, valueCents: existing.valueCents } : null }));
      totalValueCents += p.valueCents;
    }
    const knownBalanceCents = acct.simplefinFed ? await knownSimplefinBalance(app.db, acct.id, mapped.asOf) : null;
    const differenceCents = knownBalanceCents === null ? null : totalValueCents - knownBalanceCents;
    return {
      headers: headerNames(headers, parsedMapping.hasHeader),
      sampleRows,
      mapping: parsedMapping,
      asOf: mapped.asOf,
      asOfRequired: false,
      positions,
      totalValueCents: totalValueCents.toString(),
      knownBalanceCents: knownBalanceCents === null ? null : knownBalanceCents.toString(),
      differenceCents: differenceCents === null ? null : differenceCents.toString(),
      matchesToDollar: differenceCents === null ? null : matchesToDollar(differenceCents),
      // Positions that leave out a row they could not read do not add up to the account's value (gate finding F4).
      setBalanceDefault: !acct.simplefinFed && mapped.errors.length === 0,
      filterValues: mapped.filterValues,
      pendingActivityCents: mapped.pendingActivityCents.toString(),
      snapshotExists: snapshot !== undefined,
      existingSource: snapshot?.source ?? null,
      willReplace: snapshot === undefined || HOLDING_SOURCE_RANK.csv >= HOLDING_SOURCE_RANK[snapshot.source],
      rowsRead: dataRowCount(rows, parsedMapping),
      errors: toRowErrors(mapped.errors).slice(0, 50),
      skipped: mapped.skipped.map((s) => ({ rowIndex: s.rowIndex, reason: s.reason })),
    };
  });

  /**
   * §3.7 commit: the `import_log` row (kind `csv.positions`) first, then one transaction that
   * resolves or creates the securities, aggregates sub-lots per security, replaces the snapshot
   * set (source `csv`; a `manual` set on that date → 409 `snapshot_precedence`), rebuilds the
   * implied prices of that date and queues the valuation; afterwards the holdings price refresh
   * when a provider is configured.
   */
  r.post("/import/positions/commit", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: PositionsCommitBody, response: { 200: PositionsImportResult } } }, async (request) => {
    const b = request.body;
    const today = await resolveToday(app, b.today);
    const acct = await loadInvestmentAccount(app.db, b.accountId);
    const rows = parseRows(b.csvText);
    if (rows.length === 0) throw badRequest("The file is empty", "empty_csv");
    const mapped = mapPositions(rows, b.mapping, b);
    if (mapped.positions.length === 0) throw badRequest("No positions could be read with this mapping", "no_rows");
    const profileId = b.saveProfile ? await saveMappingProfile(b.saveProfile, "positions", b.mapping) : null;
    const [log] = await app.db
      .insert(importLog)
      .values({
        connectionId: profileId,
        kind: "csv.positions",
        rawPayload: { csvText: b.csvText, mapping: b.mapping, accountId: acct.id, asOfDate: b.asOfDate ?? null, accountFilterValue: b.accountFilterValue ?? null, choices: b.choices },
      })
      .returning({ id: importLog.id });
    const logId = log!.id;
    try {
      const written = await app.db.transaction((tx) =>
        commitPositions(tx, {
          accountId: acct.id,
          asOf: mapped.asOf,
          positions: mapped.positions,
          choices: b.choices,
          importLogId: logId,
          setBalance: b.setBalance ?? (mapped.errors.length > 0 && b.statementTotalCents === undefined ? false : undefined),
          statementTotalCents: b.statementTotalCents === undefined ? undefined : BigInt(b.statementTotalCents),
          today,
          ctx: auditContext(request),
        }),
      );
      await finishLog(
        logId,
        { rowsRead: dataRowCount(rows, PositionsCsvMapping.parse(b.mapping)), rowsRejected: mapped.errors.length, rowsSkipped: mapped.skipped.length, ...positionsStats(written) },
        positionsMessage(mapped.asOf, written),
      );
      if (profileId) await app.db.update(connection).set({ lastSyncAt: new Date(), status: "ok" }).where(eq(connection.id, profileId));
      // Every positions commit asks for the held securities' prices (§3.7 step 5); nothing is queued without a provider.
      if (priceProviderConfigured(app)) await requestPriceRefresh(app.db, { reason: "holdings", now: app.now() });
      return toPositionsImportResult({ importLogId: logId, asOf: mapped.asOf, ...written, errors: mapped.errors });
    } catch (err) {
      await failLog(logId, err);
      throw err;
    }
  });

  r.post("/import/trades/preview", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: TradesPreviewBody, response: { 200: TradesPreviewResponse } } }, async (request) => {
    const b = request.body;
    const rows = parseRows(b.csvText);
    if (rows.length === 0) throw badRequest("The file is empty", "empty_csv");
    const acct = await loadInvestmentAccount(app.db, b.accountId);
    let mapping: TradesCsvMappingInput | undefined = b.mapping;
    if (!mapping && b.profileId) mapping = await loadMappingProfile(b.profileId, "trades", TradesCsvMapping);
    if (!mapping) mapping = guessBelowTitleLines(previewCells(rows.slice(0, 20)), guessTradesMapping);
    // The header the mapping reads by: below the title lines it skips.
    const headers = previewCells([rows[mapping?.skipRows ?? 0] ?? rows[0]!])[0]!;
    const sampleRows = previewCells(rows.slice(0, 6));
    if (!mapping) {
      return { headers, sampleRows, mapping: null, rowOrder: null, trades: [], totalRows: Math.max(rows.length - 1, 0), duplicateCount: 0, changedCount: 0, userEditedCount: 0, actionsFound: [], unknownActions: 0, filterValues: [], errors: [], skipped: [] };
    }
    const parsedMapping = TradesCsvMapping.parse(mapping);
    const mapped = await mapTrades(rows, parsedMapping, b);
    const compared = await previewTrades(app.db, acct.id, mapped.trades, b.choices, new Map());
    return {
      headers: headerNames(headers, parsedMapping.hasHeader),
      sampleRows,
      mapping: parsedMapping,
      rowOrder: mapped.rowOrder,
      trades: compared.views.slice(0, 500),
      totalRows: mapped.trades.length,
      duplicateCount: compared.duplicateCount,
      changedCount: compared.changedCount,
      userEditedCount: compared.userEditedCount,
      actionsFound: mapped.actionsFound.map(toActionFoundView),
      unknownActions: mapped.unknownActions,
      filterValues: mapped.filterValues,
      errors: toRowErrors(mapped.errors).slice(0, 50),
      skipped: mapped.skipped.map((s) => ({ rowIndex: s.rowIndex, reason: s.reason, text: s.text })),
    };
  });

  /**
   * §3.9 commit: the `import_log` row (kind `csv.trades`) first, then `importTrades` (one
   * transaction: upsert by external id, ledger links, derived ledger rows for CSV-only accounts,
   * transfer pairing, lot rebuilds; 400 `unknown_action` / `future_date` /
   * `not_investment_account` mark the log row `error`). A split row without a ratio and a file
   * without readable rows are refused before anything is written.
   */
  r.post("/import/trades/commit", { bodyLimit: BODY_LIMIT.csvImport, schema: { body: TradesCommitBody, response: { 200: TradesImportResult } } }, async (request) => {
    const b = request.body;
    const today = await resolveToday(app, b.today);
    const acct = await loadInvestmentAccount(app.db, b.accountId);
    const rows = parseRows(b.csvText);
    if (rows.length === 0) throw badRequest("The file is empty", "empty_csv");
    const mapped = await mapTrades(rows, b.mapping, b);
    const splitMissing = mapped.errors.find((e) => e.code === "split_ratio_required");
    if (splitMissing) throw badRequest(`Row ${splitMissing.rowIndex}: ${splitMissing.message}`, "split_ratio_required");
    if (mapped.trades.length === 0 && mapped.unknownActions === 0) throw badRequest("No trades could be read with this mapping", "no_rows");
    const profileId = b.saveProfile ? await saveMappingProfile(b.saveProfile, "trades", b.mapping) : null;
    const [log] = await app.db
      .insert(importLog)
      .values({ connectionId: profileId, kind: "csv.trades", rawPayload: { csvText: b.csvText, mapping: b.mapping, accountId: acct.id, accountFilterValue: b.accountFilterValue ?? null, choices: b.choices } })
      .returning({ id: importLog.id });
    const logId = log!.id;
    try {
      const result = await importTrades(app.db, {
        accountId: acct.id,
        trades: mapped.trades,
        unknownActionKeys: mapped.actionsFound.filter((a) => a.kind === null).map((a) => a.key),
        choices: b.choices,
        importLogId: logId,
        today,
        ctx: auditContext(request),
        queuePriceRefresh: priceProviderConfigured(app),
        now: app.now(),
      });
      // The lots the trades rebuilt feed the chain for a lots-basis account (plan decision 9): the computed rows follow.
      if (result.created + result.updated > 0) await requestValuation(app.db, { reason: "trades", accountId: acct.id });
      await finishLog(
        logId,
        {
          rowsRead: dataRowCount(rows, TradesCsvMapping.parse(b.mapping)),
          rowsRejected: mapped.errors.length,
          rowsSkipped: mapped.skipped.length,
          ...tradesStats(result),
        },
        tradesMessage(result),
      );
      if (profileId) await app.db.update(connection).set({ lastSyncAt: new Date(), status: "ok" }).where(eq(connection.id, profileId));
      return toTradesImportResult(logId, result, mapped.errors);
    } catch (err) {
      await failLog(logId, err);
      throw err;
    }
  });
}
