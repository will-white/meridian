import { isInvestmentAccountType } from "@meridian/shared";
import type { AccountView, OfxCommitBody, OfxImportResult, OfxPreviewResponse, OfxStatementView, RowChoice } from "@meridian/shared";
import { queryOptions } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { money, shortDate } from "../../lib/format.js";
import { positionsResultText, tradesResultText } from "../../lib/importMapping.js";
import { INVESTMENTS_STALE_MS } from "../investments/queries.js";
import { PREVIEW_KEY } from "./previewQuery.js";

/** The parser's own limit (docs/design/phase-6/polish.md §2.1), checked before the file is sent. */
export const MAX_OFX_BYTES = 5_000_000;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A file's bytes in base64: the parser reads the encoding from the file, so it must not be read as text here. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In pieces: a call takes a limited number of arguments.
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** What the household chose about one statement. */
export interface OfxChoices {
  accountId: string;
  flipSigns: boolean;
  importSuspects: boolean;
  /** Null: the default (off for a bank or card statement, the server's for positions). */
  setBalance: boolean | null;
  flipBalance: boolean;
  importPositions: boolean;
  cashChoice: "positions" | "available" | null;
  acceptIncomplete: boolean;
  rows: ReadonlyMap<number, RowChoice>;
}

export function initialOfxChoices(s: Pick<OfxStatementView, "accountId">): OfxChoices {
  return { accountId: s.accountId ?? "", flipSigns: false, importSuspects: false, setBalance: null, flipBalance: false, importPositions: true, cashChoice: null, acceptIncomplete: false, rows: new Map() };
}

/** The part of the choices that changes what a preview says; the rest only matters to the commit. */
export interface OfxPreviewRequest {
  statementIndex?: number;
  accountId?: string;
  flipSigns?: boolean;
  cashChoice?: "positions" | "available";
  choices?: RowChoice[];
  today: string;
}

/** The preview of one statement with the choices, or null when the whole file's preview already answers it. */
export function ofxStatementRequest(s: Pick<OfxStatementView, "index" | "accountId">, c: OfxChoices, today: string): OfxPreviewRequest | null {
  if (c.accountId === (s.accountId ?? "") && !c.flipSigns && c.cashChoice === null && c.rows.size === 0) return null;
  return {
    statementIndex: s.index,
    ...(c.accountId ? { accountId: c.accountId } : {}),
    flipSigns: c.flipSigns,
    ...(c.cashChoice ? { cashChoice: c.cashChoice } : {}),
    choices: [...c.rows.values()],
    today,
  };
}

/** A preview of the file (`request` names a statement, or none for all of them); the key holds the file's number, not its content. */
export function ofxPreviewOptions(fileBase64: string, fileKey: number, request: OfxPreviewRequest | null) {
  return queryOptions({
    queryKey: [...PREVIEW_KEY, "/import/ofx/preview", fileKey, request] as const,
    queryFn: () => api<OfxPreviewResponse>("/import/ofx/preview", { method: "POST", body: { fileBase64, ...request }, read: true }),
    enabled: fileBase64 !== "" && request !== null,
    staleTime: INVESTMENTS_STALE_MS,
    gcTime: 60_000,
    // The last answer about the same statement stays on screen while a choice is previewed.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[3] === fileKey && previousQuery.queryKey[4]?.statementIndex === request?.statementIndex ? previous : undefined),
    refetchOnWindowFocus: false,
  });
}

/** The accounts a statement can go into: investment statements into investment accounts, the others not. */
export function accountsFor(s: Pick<OfxStatementView, "kind">, accounts: readonly AccountView[]): AccountView[] {
  return accounts.filter((a) => !a.closed && isInvestmentAccountType(a.type) === (s.kind === "investment"));
}

const KIND_LABELS: Record<OfxStatementView["kind"], string> = { bank: "Bank account", card: "Card", investment: "Investment account" };

/** "Bank account …6789 · 10/01/26 to 10/15/26 · 4 rows". */
export function ofxStatementLabel(s: Pick<OfxStatementView, "kind" | "maskedAccount" | "start" | "end" | "rowCount">): string {
  const range = s.start && s.end ? `${shortDate(s.start)} to ${shortDate(s.end)}` : s.start ? `from ${shortDate(s.start)}` : s.end ? `to ${shortDate(s.end)}` : null;
  return [`${KIND_LABELS[s.kind]} ${s.maskedAccount}`, ...(range ? [range] : []), plural(s.rowCount, "row")].join(" · ");
}

/** Asked before a statement goes into another account than the last time; null when there is nothing to ask. */
export function otherAccountQuestion(s: Pick<OfxStatementView, "suggestedAccountId" | "maskedAccount">, accountId: string, accounts: readonly Pick<AccountView, "id" | "name">[]): string | null {
  if (s.suggestedAccountId === null || s.suggestedAccountId === accountId) return null;
  const name = (id: string) => accounts.find((a) => a.id === id)?.name ?? "another account";
  return `The statement of account ${s.maskedAccount} went into ${name(s.suggestedAccountId)} the last time. Import it into ${name(accountId)} instead?`;
}

/** Whether the balance will be recorded: the household's choice, else off for a bank or card statement and the server's default for positions. */
export function willSetBalance(s: OfxStatementView, c: Pick<OfxChoices, "setBalance">): boolean {
  if (s.bank) return Boolean(s.bank.balance?.canRecord) && (c.setBalance ?? false);
  return c.setBalance ?? s.investment?.setBalanceDefault ?? false;
}

/** Why the statement on screen cannot be imported yet, or null. */
export function ofxCommitIssue(s: OfxStatementView, c: OfxChoices): string | null {
  if (s.refusal) return s.refusal.message;
  if (!c.accountId) return "Choose the account the statement belongs to.";
  if (s.bank) {
    if (s.bank.totalRows > 0 || willSetBalance(s, c)) return null;
    return s.bank.balance?.canRecord ? "The statement has no transactions; its balance can still be recorded." : "The statement has no transactions to import.";
  }
  const inv = s.investment;
  if (!inv) return "Nothing in this statement can be imported.";
  const positions = c.importPositions && inv.asOf !== null && inv.totalPositions > 0;
  if (inv.totalTrades === 0 && !positions) return "Nothing in this statement can be imported.";
  if (inv.trades.some((t) => t.type === "split" && (t.splitNum === null || t.splitDen === null))) return "Enter the ratio of each split.";
  if (positions && !inv.willReplace) return `Positions entered by hand exist for ${shortDate(inv.asOf!)}: import the transactions only, or delete them on the account's page first.`;
  if (positions && inv.cash.choiceNeeded && inv.cash.used === null) return "The statement states its cash twice: choose which figure to use.";
  if (positions && inv.incomplete && !c.acceptIncomplete) return "Some positions cannot be imported: confirm to import the rest.";
  return null;
}

export function ofxCommitBody(fileBase64: string, s: OfxStatementView, c: OfxChoices, today: string): OfxCommitBody {
  const base = { fileBase64, statementIndex: s.index, accountId: c.accountId, today };
  if (s.kind !== "investment") return { ...base, flipSigns: c.flipSigns, importSuspects: c.importSuspects, setBalance: willSetBalance(s, c), flipBalance: c.flipBalance };
  return { ...base, setBalance: willSetBalance(s, c), importPositions: c.importPositions, acceptIncomplete: c.acceptIncomplete, choices: [...c.rows.values()], ...(c.cashChoice ? { cashChoice: c.cashChoice } : {}) };
}

/** "Import 3 transactions" · "Import 14 trades and 3 positions". */
export function ofxCommitLabel(s: OfxStatementView, c: OfxChoices): string {
  if (s.bank) {
    const fresh = `Import ${plural(s.bank.totalRows - s.bank.duplicateCount - (c.importSuspects ? 0 : s.bank.suspectCount), "new transaction")}`;
    return s.bank.changedCount > 0 ? `${fresh} and change ${s.bank.changedCount}` : fresh;
  }
  const inv = s.investment;
  if (!inv) return "Import";
  const trades = plural(Math.max(inv.totalTrades - inv.duplicateCount, 0), "new trade");
  return c.importPositions && inv.asOf !== null && inv.totalPositions > 0 ? `Import ${trades} and ${plural(inv.totalPositions, "position")}` : `Import ${trades}`;
}

export function ofxResultText(r: OfxImportResult): string {
  if (r.bank) {
    const b = r.bank;
    const parts = [`Imported ${b.created} new, ${b.duplicates} already there, paired ${plural(b.transfersPaired, "transfer")}`];
    if (b.updated > 0) parts.push(`${plural(b.updated, "transaction")} changed as the bank now has ${b.updated === 1 ? "it" : "them"}`);
    if (b.suspects > 0) parts.push(`${b.suspects} left out as probably already in the ledger`);
    if (b.corrections > 0) parts.push(`${plural(b.corrections, "correction")} for you to make by hand`);
    if (b.errors.length > 0) parts.push(`${plural(b.errors.length, "row")} could not be read`);
    if (b.balanceWritten) parts.push("the statement's balance recorded");
    return `${parts.join("; ")}.`;
  }
  const trades = r.trades ? `${tradesResultText(r.trades)}${r.trades.alreadyThere > 0 ? ` ${r.trades.alreadyThere} of the unchanged came from another file or by hand.` : ""}` : null;
  return [trades, r.positions ? positionsResultText(r.positions) : null].filter((t) => t !== null).join(" ");
}

/** What a correction of the bank asks for; Meridian lists it and changes nothing. */
export function correctionText(c: { action: "REPLACE" | "DELETE" | null; date: string; amountCents: string; description: string; ledger: { date: string; amountCents: string; description: string } | null }): string {
  const row = (x: { date: string; amountCents: string; description: string }) => `${shortDate(x.date)} · ${x.description} · ${money(x.amountCents)}`;
  const target = c.ledger ? row(c.ledger) : "a transaction that is not in this account";
  return c.action === "DELETE" ? `The bank took back ${target}` : `The bank replaced ${target} with ${row(c)}`;
}
